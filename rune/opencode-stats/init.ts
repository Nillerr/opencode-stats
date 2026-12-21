import plugin from "@opencode/plugin"
import ui from "@opencode/ui"

/**
 * Stats, client-only: host CPU, GPU, memory and disk for this computer and every
 * connected OpenCode server in one view, with short history charts. Readings
 * come from the companion server plugin's `opencode-stats` RPC on each server.
 */

const RPC_ID = "opencode-stats"
const LIVE_INTERVAL_MS = 2000
const HISTORY_INTERVAL_MS = 10000
const CHART_BUCKETS = 72
const ANIMATION_MS = 500
const ANIMATION_FRAME = 1 / 30
const ANIMATED_FIELDS = ["cpu", "gpu", "memory", "disk"]

const RANGES = [
    { minutes: 5, label: "5m" },
    { minutes: 15, label: "15m" },
    { minutes: 60, label: "1h" },
    { minutes: 1440, label: "24h" },
    { minutes: 10080, label: "7d" },
]

const MACHINE_COLORS = ["accent", "status-success", "status-info", "status-warning"]

const LINE = Object.freeze({ size: 13, weight: "regular", lineHeight: 16, tracking: -0.04 })
const LINE_MED = Object.freeze({ size: 13, weight: "medium", lineHeight: 16, tracking: -0.04 })
const MUTED = Object.freeze({ ...LINE, color: "text-muted" })
const FAINT = Object.freeze({ size: 11, weight: "regular", lineHeight: 14, color: "text-faint", tabular: true })
const LABEL = Object.freeze({ size: 11, weight: "regular", lineHeight: 14, color: "text-faint" })
const DIVIDER = Object.freeze({ w: "full", h: 0.5, fill: "border-base" })

function num(value) {
    return typeof value === "number" && Number.isFinite(value) ? value : null
}

function clamp(value, min = 0, max = 100) {
    return Math.min(max, Math.max(min, value))
}

function bytes(value) {
    const n = Math.max(0, num(value) ?? 0)
    if (n >= 1024 ** 4) return `${(n / 1024 ** 4).toFixed(1)} TB`
    if (n >= 1024 ** 3) return `${(n / 1024 ** 3).toFixed(1)} GB`
    return `${Math.round(n / 1024 ** 2)} MB`
}

function percentText(value) {
    const n = num(value)
    if (n === null) return "—"
    if (n > 0 && n < 1) return "<1%"
    return `${Math.round(n)}%`
}

function agoSince(now, ms) {
    const seconds = Math.max(0, Math.round((now - ms) / 1000))
    if (seconds < 5) return "just now"
    if (seconds < 60) return `${seconds}s ago`
    const minutes = Math.round(seconds / 60)
    if (minutes < 60) return `${minutes} min ago`
    const hours = Math.round(minutes / 60)
    return `${hours}h ago`
}

function friendlyError(error) {
    const message = String(error?.message ?? error ?? "")
    if (/RPC is unavailable|rpc\.unavailable/i.test(message)) return "Install opencode-stats on this server"
    if (/not found|404/i.test(message)) return "Stats plugin not installed on this server"
    if (/timeout|timed out/i.test(message)) return "Server timed out"
    if (/fetch|network|connect/i.test(message)) return "Server unreachable"
    return message || "Server unavailable"
}

function parseSample(output) {
    if (!output || typeof output !== "object") return null
    const time = num(output.time)
    const cpu = num(output.cpu)
    if (time === null || cpu === null) return null
    const gpu = num(output.gpu)
    return {
        time,
        cpu: clamp(cpu),
        gpu: gpu === null ? null : clamp(gpu),
        memory: clamp(num(output.memory) ?? 0),
        disk: clamp(num(output.disk) ?? 0),
        memoryUsed: Math.max(0, num(output.memoryUsed) ?? 0),
        memoryTotal: Math.max(0, num(output.memoryTotal) ?? 0),
        diskUsed: Math.max(0, num(output.diskUsed) ?? 0),
        diskTotal: Math.max(0, num(output.diskTotal) ?? 0),
        cores: Math.max(0, num(output.cores) ?? 0),
        power: num(output.power),
        temperature: num(output.temperature),
    }
}

function parseChartPoint(value) {
    if (!value || typeof value !== "object") return null
    const time = num(value.time)
    if (time === null) return null
    return {
        time,
        cpu: clamp(num(value.cpu) ?? 0),
        gpu: clamp(num(value.gpu) ?? 0),
        memory: clamp(num(value.memory) ?? 0),
        disk: clamp(num(value.disk) ?? 0),
    }
}

function parseSnapshot(output) {
    if (!output || typeof output !== "object") throw new Error("Invalid stats snapshot")
    const samples = Array.isArray(output.samples)
        ? output.samples.map(parseChartPoint).filter(Boolean)
        : []
    return {
        latest: parseSample(output.latest),
        samples,
        historyError: typeof output.historyError === "string" ? output.historyError : "",
        diskPath: typeof output.diskPath === "string" ? output.diskPath : null,
    }
}

function parseInfo(output) {
    if (!output || typeof output !== "object") return null
    const id = typeof output.id === "string" && output.id ? output.id : ""
    if (!id) return null
    const label = typeof output.label === "string" && output.label ? output.label : id
    let hub = ""
    if (typeof output.hub === "string" && output.hub) {
        try {
            const url = new URL(output.hub)
            if (url.protocol === "http:" || url.protocol === "https:") hub = url.toString().replace(/\/+$/, "")
        } catch {
            hub = ""
        }
    }
    return { id, label, hub }
}

function hubError(error) {
    const message = String(error?.message ?? error ?? "")
    if (/timeout|timed out/i.test(message)) return "Stats hub timed out"
    if (/fetch|network|connect|unreachable/i.test(message)) return "Stats hub unreachable"
    return message || "Stats hub unavailable"
}

function displayLabel(value) {
    return String(value ?? "").replace(/\.local$/i, "")
}

function sortKey(machine) {
    return displayLabel(machine.label || machine.key).toLowerCase()
}

function sortMachines(entries) {
    return entries.sort((a, b) => sortKey(a).localeCompare(sortKey(b)) || String(a.key).localeCompare(String(b.key)))
}

function buildMachines(listed, current) {
    const entries = []
    const seen = new Set()
    for (const server of Array.isArray(listed) ? listed : []) {
        if (!server || server.state !== "ready" || typeof server.key !== "string" || !server.key) continue
        if (seen.has(server.key)) continue
        seen.add(server.key)
        const isLocal = server.isLocal === true || server.key === "local"
        const name = typeof server.name === "string" && server.name
            ? server.name
            : (typeof server.label === "string" && server.label ? server.label : server.key)
        entries.push({ key: server.key, label: displayLabel(name), isLocal })
    }
    if (!entries.some((entry) => entry.isLocal)) {
        entries.unshift({ key: "local", label: "local", isLocal: true })
    }
    if (current && typeof current === "string" && !entries.some((entry) => entry.key === current)) {
        entries.push({ key: current, label: displayLabel(current), isLocal: false })
    }
    return sortMachines(entries)
}

function machineSignature(machines) {
    return machines.map((machine) => `${machine.key}:${machine.label}:${machine.isLocal ? 1 : 0}`).join("|")
}

function bucketSeries(samples, field, from, to, buckets, mode) {
    if (!Array.isArray(samples) || samples.length === 0 || !(to > from)) return null
    const sums = new Array(buckets).fill(0)
    const counts = new Array(buckets).fill(0)
    const maxes = new Array(buckets).fill(-Infinity)
    let seen = false
    for (const sample of samples) {
        if (!sample || sample.time < from || sample.time > to) continue
        const value = num(sample[field])
        if (value === null) continue
        let index = Math.floor(((sample.time - from) / (to - from)) * buckets)
        if (index < 0) index = 0
        if (index >= buckets) index = buckets - 1
        sums[index] += value
        counts[index] += 1
        if (value > maxes[index]) maxes[index] = value
        seen = true
    }
    if (!seen) return null
    const values = new Array(buckets).fill(0)
    let first = null
    for (let index = 0; index < buckets; index += 1) {
        if (counts[index] > 0) {
            first = mode === "max" ? maxes[index] : sums[index] / counts[index]
            break
        }
    }
    let previous = first ?? 0
    for (let index = 0; index < buckets; index += 1) {
        if (counts[index] > 0) previous = mode === "max" ? maxes[index] : sums[index] / counts[index]
        values[index] = previous
    }
    return values
}

function smoothSeries(values, points = 144) {
    if (!Array.isArray(values) || values.length === 0) return []
    if (values.length < 3) return values.slice()
    const n = values.length
    const smoothed = new Array(n)
    for (let index = 0; index < n; index += 1) {
        const a = values[Math.max(0, index - 1)]
        const b = values[index]
        const c = values[Math.min(n - 1, index + 1)]
        const p = values[Math.max(0, index - 2)]
        const q = values[Math.min(n - 1, index + 2)]
        smoothed[index] = (p + 2 * a + 3 * b + 2 * c + q) / 9
    }
    const result = new Array(points)
    for (let step = 0; step < points; step += 1) {
        const position = (step / (points - 1)) * (n - 1)
        const index = Math.min(n - 2, Math.floor(position))
        const t = position - index
        const p0 = smoothed[Math.max(0, index - 1)]
        const p1 = smoothed[index]
        const p2 = smoothed[Math.min(n - 1, index + 1)]
        const p3 = smoothed[Math.min(n - 1, index + 2)]
        const t2 = t * t
        const t3 = t2 * t
        const value = 0.5 * (2 * p1 + (-p0 + p2) * t + (2 * p0 - 5 * p1 + 4 * p2 - p3) * t2 + (-p0 + 3 * p1 - 3 * p2 + p3) * t3)
        result[step] = clamp(value)
    }
    return result
}

module.exports = plugin.defineWindow((ctx) => {
    const Server = ctx.GetService("Server")
    const Servers = ctx.GetService("Servers")
    const Layout = ctx.GetService("Layout")
    const Sessions = ctx.GetService("Sessions")
    const I18n = ctx.GetService("I18n")
    const System = ctx.GetService("System")
    const Theme = ctx.GetService("Theme")
    const App = ctx.GetService("App")
    const Http = ctx.GetService("Http")
    const changed = ctx.CreateSignal()

    let rangeMinutes = 15
    let expanded = {}
    let histStyle = "smooth"
    let machines = []
    let live = {}
    let history = {}
    let displayed = {}
    let animations = {}
    let animationRunning = false
    let visible = true
    let disposed = false
    let hubUrl = ""
    let localId = ""
    let localServerKey = "local"
    let serverMachine = {}
    let serverLabels = {}
    let infoPending = false
    let infoAt = 0
    let hubErrorText = ""
    let historyPending = false

    ctx.BindHotState(
        () => ({ rangeMinutes, expanded, histStyle }),
        (state) => {
            rangeMinutes = RANGES.some((range) => range.minutes === state?.rangeMinutes) ? state.rangeMinutes : 15
            expanded = state?.expanded && typeof state.expanded === "object" ? state.expanded : {}
            histStyle = state?.histStyle === "classic" ? "classic" : "smooth"
        },
    )

    function isExpanded(key) {
        return expanded[key] !== false
    }

    function toggleMachine(key) {
        expanded = { ...expanded, [key]: !isExpanded(key) }
        changed.Fire()
    }

    function toggleAllHistory() {
        const expand = machines.length > 0 && machines.every((machine) => !isExpanded(machine.key))
        const next = { ...expanded }
        for (const machine of machines) next[machine.key] = expand
        expanded = next
        changed.Fire()
    }

    function ensureLive(key) {
        if (!live[key]) live[key] = { sample: null, at: 0, error: "", pending: false }
        return live[key]
    }

    function ensureHistory(key) {
        if (!history[key]) history[key] = { samples: [], latest: null, at: 0, minutes: 0, error: "", pending: false }
        return history[key]
    }

    function hasAnimations() {
        for (const key of Object.keys(animations)) {
            if (Object.keys(animations[key]).length > 0) return true
        }
        return false
    }

    function stepAnimations() {
        const now = System.Now()
        let active = false
        for (const key of Object.keys(animations)) {
            const fields = animations[key]
            const current = displayed[key]
            if (!current) {
                delete animations[key]
                continue
            }
            for (const field of ANIMATED_FIELDS) {
                const animation = fields[field]
                if (!animation) continue
                const progress = Math.min(1, Math.max(0, (now - animation.start) / ANIMATION_MS))
                const eased = 1 - (1 - progress) ** 3
                current[field] = animation.from + (animation.to - animation.from) * eased
                if (progress >= 1) {
                    current[field] = animation.to
                    delete fields[field]
                } else {
                    active = true
                }
            }
            if (Object.keys(fields).length === 0) delete animations[key]
        }
        return active
    }

    function scheduleAnimation() {
        if (animationRunning || disposed) return
        animationRunning = true
        task.spawn(async () => {
            try {
                while (!disposed) {
                    const active = stepAnimations()
                    changed.Fire()
                    if (!active) break
                    await task.wait(ANIMATION_FRAME)
                }
            } finally {
                animationRunning = false
                if (!disposed && hasAnimations()) scheduleAnimation()
            }
        })
    }

    function animateTo(key, sample) {
        const target = {
            cpu: clamp(sample.cpu),
            gpu: sample.gpu === null ? null : clamp(sample.gpu),
            memory: sample.memoryTotal > 0 ? clamp(sample.memory) : null,
            disk: sample.diskTotal > 0 ? clamp(sample.disk) : null,
        }
        const current = displayed[key]
        if (!current) {
            displayed[key] = {
                cpu: target.cpu,
                gpu: target.gpu ?? 0,
                memory: target.memory ?? 0,
                disk: target.disk ?? 0,
            }
            return
        }
        const reduce = typeof System.ReducedMotion === "function" && System.ReducedMotion()
        const animate = panelVisible() && visible && !reduce
        const now = System.Now()
        const fields = animations[key] ?? (animations[key] = {})
        for (const field of ANIMATED_FIELDS) {
            const to = target[field]
            if (to === null) continue
            const from = current[field] ?? to
            if (!animate || Math.abs(to - from) < 0.05) {
                current[field] = to
                delete fields[field]
                continue
            }
            fields[field] = { from, to, start: now }
        }
        if (Object.keys(fields).length > 0) scheduleAnimation()
        else delete animations[key]
    }

    function displayedFor(key, sample) {
        const current = displayed[key]
        if (current) return current
        return {
            cpu: sample ? clamp(sample.cpu) : 0,
            gpu: sample && sample.gpu !== null ? clamp(sample.gpu) : 0,
            memory: sample && sample.memoryTotal > 0 ? clamp(sample.memory) : 0,
            disk: sample && sample.diskTotal > 0 ? clamp(sample.disk) : 0,
        }
    }

    function listMachines() {
        let listed = []
        try {
            const value = Servers.List()
            listed = Array.isArray(value) ? value : []
        } catch {
            listed = []
        }
        let current = null
        try {
            current = Servers.Current()
        } catch {
            current = null
        }
        return buildMachines(listed, current).map((machine) => {
            const label = serverLabels[machine.key]
            return label ? { ...machine, label } : machine
        })
    }

    function directoryFor(key) {
        try {
            const isLocalKey = key === "local"
            const matches = (session) => session && session.directory && (session.serverId === key || (isLocalKey && session.serverId === "sidecar"))
            const routed = Sessions.Routed()
            if (matches(routed)) return routed.directory
            const open = Sessions.Open()
            const openMatch = open.find(matches)
            if (openMatch) return openMatch.directory
            const sessions = Sessions.List({ server: "*" })
            const match = sessions.find(matches)
            if (match) return match.directory
        } catch {
            // Ignore session lookup failures.
        }
        return undefined
    }

    function targetOptions(key, timeout) {
        const directory = directoryFor(key)
        return { server: key, timeout, ...(directory ? { directory } : {}) }
    }

    async function rpc(method, input, options) {
        const response = await Server.RpcAsync(RPC_ID, method, input, options)
        if (!response?.ok) {
            const message = response?.json?.message ?? response?.json?.error ?? response?.error ?? `HTTP ${response?.status ?? 0}`
            throw new Error(message)
        }
        const result = response.json ?? (typeof response.text === "string" && response.text ? JSON.parse(response.text) : null)
        if (!result || !Object.hasOwn(result, "output")) throw new Error("Invalid stats response")
        return result.output
    }

    async function refreshInfo(force = false) {
        if (infoPending) return
        const now = System.Now()
        if (!force && infoAt && now - infoAt < 15000) return
        infoPending = true
        try {
            let listed = []
            try {
                const value = Servers.List()
                listed = Array.isArray(value) ? value : []
            } catch {
                listed = []
            }
            const ready = listed.filter((server) => server && server.state === "ready" && typeof server.key === "string" && server.key)
            const targets = ready.length > 0 ? ready : [{ key: "local", isLocal: true }]
            const results = await Promise.all(targets.map(async (server) => {
                try {
                    const response = await Server.RpcAsync(RPC_ID, "info", {}, { server: server.key, timeout: 4 })
                    if (!response?.ok) return null
                    const result = response.json ?? (typeof response.text === "string" && response.text ? JSON.parse(response.text) : null)
                    if (!result || !Object.hasOwn(result, "output")) return null
                    const info = parseInfo(result.output)
                    if (!info) return null
                    const isLocal = server.isLocal === true || server.key === "local" || server.key === "sidecar"
                    return { key: server.key, isLocal, info }
                } catch {
                    return null
                }
            }))
            let currentKey = null
            try {
                currentKey = Servers.Current()
            } catch {
                currentKey = null
            }
            if (!currentKey) {
                try {
                    currentKey = Sessions.Routed()?.serverId ?? null
                } catch {
                    currentKey = null
                }
            }
            const nextMap = {}
            const nextLabels = {}
            let nextLocalId = ""
            let nextLocalKey = "local"
            let nextHub = ""
            let localResult = null
            let currentResult = null
            let firstResult = null
            for (const item of results) {
                if (!item) continue
                nextMap[item.key] = item.info.id
                nextLabels[item.key] = item.info.label
                if (!firstResult) firstResult = item
                if (item.isLocal) localResult = item
                if (currentKey && item.key === currentKey) currentResult = item
            }
            const chosen = localResult ?? currentResult ?? firstResult
            if (chosen) {
                nextLocalId = chosen.info.id
                nextLocalKey = chosen.isLocal ? chosen.key : (currentKey || chosen.key)
            }
            nextHub = localResult?.info?.hub || currentResult?.info?.hub || firstResult?.info?.hub || ""
            if (!Http) nextHub = ""
            const modeChanged = nextHub !== hubUrl || nextLocalId !== localId
            hubUrl = nextHub
            localId = nextLocalId
            localServerKey = nextLocalKey
            serverMachine = nextMap
            serverLabels = nextLabels
            if (modeChanged) {
                hubErrorText = ""
                changed.Fire()
            }
        } finally {
            infoPending = false
            infoAt = System.Now()
        }
    }

    function hubMode() {
        return Boolean(Http && hubUrl)
    }

    function machineIdForServer(serverKey) {
        if (!serverKey) return ""
        const mapped = serverMachine[serverKey]
        if (mapped) return mapped
        if (serverKey === "local" || serverKey === "sidecar" || serverKey === localServerKey) return localId
        return ""
    }

    async function hubFetch(path, timeout) {
        const response = await Http.FetchAsync({ url: `${hubUrl}${path}`, method: "GET", timeout })
        if (!response?.ok) {
            const message = response?.json?.error ?? response?.error ?? `HTTP ${response?.status ?? 0}`
            throw new Error(message)
        }
        const data = response.json ?? (typeof response.text === "string" && response.text ? JSON.parse(response.text) : null)
        if (!data || typeof data !== "object") throw new Error("Invalid stats hub response")
        return data
    }

    async function refreshLiveHub() {
        const now = System.Now()
        try {
            const data = await hubFetch("/live", 5)
            const listed = Array.isArray(data.machines) ? data.machines : []
            const entries = []
            for (const item of listed) {
                if (!item || typeof item.id !== "string" || !item.id) continue
                const isLocal = item.id === localId
                const label = displayLabel(typeof item.label === "string" && item.label ? item.label : item.id)
                entries.push({
                    key: item.id,
                    label,
                    isLocal,
                    latest: parseSample(item.latest),
                    updatedAt: num(item.updatedAt) ?? 0,
                })
            }
            sortMachines(entries)
            const next = entries.map(({ key, label, isLocal }) => ({ key, label, isLocal }))
            const nextSignature = machineSignature(next)
            const previousSignature = machineSignature(machines)
            machines = next
            hubErrorText = ""
            for (const entry of entries) {
                const state = ensureLive(entry.key)
                if (entry.latest) {
                    state.sample = entry.latest
                    state.at = now
                    animateTo(entry.key, entry.latest)
                }
                if (entry.updatedAt && now - entry.updatedAt > 15000) {
                    state.error = `Last seen ${agoSince(now, entry.updatedAt)}`
                } else {
                    state.error = ""
                }
            }
            if (nextSignature !== previousSignature) changed.Fire()
        } catch (error) {
            hubErrorText = hubError(error)
            for (const machine of machines) {
                ensureLive(machine.key).error = hubErrorText
            }
        }
    }

    async function refreshHistoryHub(force) {
        if (historyPending) return
        const now = System.Now()
        const fresh = machines.length > 0 && machines.every((machine) => {
            const state = ensureHistory(machine.key)
            return state.minutes === rangeMinutes && state.at && now - state.at < HISTORY_INTERVAL_MS
        })
        if (!force && fresh) return
        const targetRange = rangeMinutes
        historyPending = true
        let stale = false
        try {
            const data = await hubFetch(`/history?minutes=${targetRange}`, 10)
            if (targetRange === rangeMinutes) {
                const listed = Array.isArray(data.machines) ? data.machines : []
                const samplesById = new Map()
                for (const item of listed) {
                    if (!item || typeof item.id !== "string") continue
                    const samples = Array.isArray(item.samples) ? item.samples.map(parseChartPoint).filter(Boolean) : []
                    samplesById.set(item.id, samples)
                }
                for (const machine of machines) {
                    const state = ensureHistory(machine.key)
                    state.samples = samplesById.get(machine.key) ?? []
                    state.minutes = targetRange
                    state.error = ""
                    state.at = System.Now()
                }
            } else {
                stale = true
            }
        } catch (error) {
            if (targetRange === rangeMinutes) {
                for (const machine of machines) {
                    const state = ensureHistory(machine.key)
                    state.error = hubError(error)
                    state.at = System.Now()
                }
            } else {
                stale = true
            }
        } finally {
            historyPending = false
        }
        if (stale && !disposed) task.spawn(() => refreshHistoryHub(true).catch(() => {}))
    }

    async function refreshLive(force) {
        const now = System.Now()
        await Promise.all(machines.map(async (machine) => {
            const state = ensureLive(machine.key)
            if (state.pending) return
            if (!force && state.at && now - state.at < LIVE_INTERVAL_MS - 250) return
            state.pending = true
            try {
                const output = await rpc("resources", {}, targetOptions(machine.key, 5))
                const sample = parseSample(output)
                state.sample = sample
                state.error = ""
                if (sample) animateTo(machine.key, sample)
            } catch (error) {
                state.error = friendlyError(error)
            } finally {
                state.at = System.Now()
                state.pending = false
            }
        }))
    }

    async function refreshHistory(force) {
        const now = System.Now()
        await Promise.all(machines.map(async (machine) => {
            const state = ensureHistory(machine.key)
            if (state.pending) return
            const fresh = state.at && state.minutes === rangeMinutes && now - state.at < HISTORY_INTERVAL_MS
            if (!force && fresh) return
            const targetRange = rangeMinutes
            state.pending = true
            let stale = false
            try {
                const output = await rpc("snapshot", { minutes: targetRange }, targetOptions(machine.key, 10))
                if (targetRange === rangeMinutes) {
                    const snapshot = parseSnapshot(output)
                    state.samples = snapshot.samples
                    state.latest = snapshot.latest
                    state.minutes = targetRange
                    state.error = ""
                    state.diskPath = snapshot.diskPath
                    if (snapshot.latest) {
                        const liveState = ensureLive(machine.key)
                        if (!liveState.sample || snapshot.latest.time >= liveState.sample.time) {
                            liveState.sample = snapshot.latest
                            liveState.error = ""
                            animateTo(machine.key, snapshot.latest)
                        }
                    }
                } else {
                    stale = true
                }
            } catch (error) {
                if (targetRange === rangeMinutes) state.error = friendlyError(error)
                else stale = true
            } finally {
                state.at = System.Now()
                state.pending = false
            }
            if (stale && !disposed) task.spawn(() => refreshHistory(true).catch(() => {}))
        }))
    }

    function panelVisible() {
        try {
            return Layout.PanelState("stats") === "visible"
        } catch {
            return false
        }
    }

    async function refresh(force = false) {
        if (disposed) return
        if (hubMode()) {
            changed.Fire()
            try {
                await refreshLiveHub()
                changed.Fire()
                if (panelVisible()) await refreshHistoryHub(force)
            } finally {
                changed.Fire()
            }
            return
        }
        const next = listMachines()
        const nextSignature = machineSignature(next)
        const previousSignature = machineSignature(machines)
        machines = next
        if (nextSignature !== previousSignature) changed.Fire()
        const jobs = [refreshLive(force)]
        if (panelVisible()) jobs.push(refreshHistory(force))
        changed.Fire()
        try {
            await Promise.all(jobs)
        } finally {
            changed.Fire()
        }
    }

    function openPanel() {
        Layout.OpenPanel("stats")
    }

    function selectRange(value) {
        const next = Number(value)
        if (!RANGES.some((range) => range.minutes === next) || next === rangeMinutes) return
        rangeMinutes = next
        changed.Fire()
        task.spawn(() => refresh(true).catch(() => {}))
    }

    function selectHistStyle(value) {
        const next = value === "classic" ? "classic" : "smooth"
        if (next === histStyle) return
        histStyle = next
        changed.Fire()
    }

    function localeId() {
        try {
            const locale = I18n.Locale()
            if (typeof locale === "string") return locale
            if (locale && typeof locale.id === "string") return locale.id
        } catch {
            // Ignore a locale lookup failure.
        }
        return ""
    }

    function track(fill, danger, key) {
        const f = Math.min(Math.max(fill, 0), 1)
        return ui.progressBar({
            ...(key ? { key } : {}),
            w: "full",
            value: f * 100,
            max: 100,
            height: 4,
            tone: danger ? "danger" : "neutral",
        })
    }

    function metricValue(value, color, size = 13, weight = "medium", key) {
        const pct = num(value)
        if (pct === null) {
            return ui.text("—", {
                ...(key ? { key } : {}),
                size,
                weight,
                lineHeight: 16,
                tracking: -0.04,
                tabular: true,
                noWrap: true,
                color: "text-muted",
            })
        }
        const rounded = pct > 0 && pct < 1 ? 0 : Math.round(pct)
        return ui.metric({
            ...(key ? { key } : {}),
            value: rounded,
            text: percentText(pct),
            animate: true,
            tabular: true,
            size,
            weight,
            lineHeight: 16,
            tracking: -0.04,
            color,
        })
    }

    function panel(children, py = 14) {
        return ui.frame(
            { w: "full", py, gap: 16, radius: 8, fill: "bg-base", border: "border-base", borderWidth: 0.5 },
            children,
        )
    }

    function metricCell(icon, value, bar, detail, key) {
        const pct = value === null ? null : clamp(value)
        const danger = pct !== null && pct >= 90
        const color = pct === null ? "text-muted" : danger ? "status-danger-strong" : "text-chrome"
        return ui.col({ grow: 1, minW: 0, gap: 5, help: detail, label: detail }, [
            ui.row({ gap: 5, align: "center", h: 18 }, [
                ui.icon(`stats-rune:${icon}`, { size: 13 }),
                metricValue(pct, color, 13, "medium", `metric-${icon}`),
            ]),
            track(bar === null ? 0 : bar / 100, danger, key ? `bar-${key}-${icon}` : undefined),
        ])
    }

    function metricCells(sample, key) {
        const shown = displayedFor(key, sample)
        const placeholder = 20
        const memory = sample && sample.memoryTotal > 0 ? sample.memory : null
        const disk = sample && sample.diskTotal > 0 ? sample.disk : null
        const gpu = sample && sample.gpu !== null ? sample.gpu : null
        const cpuValue = sample ? sample.cpu : placeholder
        const cpuBar = sample ? shown.cpu : placeholder
        const gpuValue = sample ? gpu : placeholder
        const gpuBar = sample ? (gpu === null ? null : shown.gpu) : placeholder
        const memoryValue = sample ? memory : placeholder
        const memoryBar = sample ? (memory === null ? null : shown.memory) : placeholder
        const diskValue = sample ? disk : placeholder
        const diskBar = sample ? (disk === null ? null : shown.disk) : placeholder
        const cpuDetail = sample
            ? `CPU ${percentText(sample.cpu)} · ${sample.cores} cores`
            : "CPU waiting for sample"
        const gpuDetail = sample
            ? (sample.gpu === null ? "GPU unavailable" : `GPU ${percentText(sample.gpu)}`)
            : "GPU waiting for sample"
        const memoryDetail = sample && memory !== null
            ? `Memory ${percentText(memory)} · ${bytes(sample.memoryUsed)} of ${bytes(sample.memoryTotal)} used`
            : "Memory unavailable"
        const diskDetail = sample && disk !== null
            ? `Disk ${percentText(disk)} · ${bytes(sample.diskUsed)} of ${bytes(sample.diskTotal)} used`
            : "Disk unavailable"
        return ui.row({ w: "full", gap: 12, align: "start" }, [
            metricCell("cpu", cpuValue, cpuBar, cpuDetail, key),
            metricCell("gpu", gpuValue, gpuBar, gpuDetail, key),
            metricCell("memory", memoryValue, memoryBar, memoryDetail, key),
            metricCell("disk", diskValue, diskBar, diskDetail, key),
        ])
    }

    function machineRow(machine) {
        const state = live[machine.key]
        const sample = state?.sample ?? null
        const error = state?.error ?? ""
        const connecting = state?.pending && !sample
        const headerChildren = [
            ui.icon(machine.isLocal ? "monitor" : "server", { size: 14, color: "icon-weak" }),
            ui.text(machine.label, { ...LINE_MED, color: "text-chrome", grow: 1, shrink: true, minW: 0, truncate: true }),
        ]
        if (connecting) headerChildren.push(ui.text("connecting", FAINT))
        const sensors = []
        if (sample && sample.power !== null) {
            sensors.push(ui.row({ gap: 3, align: "center" }, [
                ui.icon("stats-rune:power", { size: 12, color: "icon-weak" }),
                ui.text(`${Math.round(sample.power)}W`, { ...FAINT, noWrap: true }),
            ]))
        }
        if (sample && sample.temperature !== null) {
            sensors.push(ui.row({ gap: 3, align: "center" }, [
                ui.icon("stats-rune:temperature", { size: 12, color: "icon-weak" }),
                ui.text(`${Math.round(sample.temperature)}°`, { ...FAINT, noWrap: true }),
            ]))
        }
        if (sensors.length > 0) headerChildren.push(ui.row({ gap: 10, align: "center" }, sensors))
        const children = [
            ui.row({ w: "full", align: "center", gap: 8, h: 20 }, headerChildren),
            metricCells(sample, machine.key),
        ]
        if (error) children.push(ui.text(error, { ...LABEL, color: "status-warning", wrap: true }))
        return ui.col({ key: `machine-${machine.key}`, w: "full", gap: 8 }, children)
    }

    function overviewCard() {
        const blocks = []
        for (const machine of machines) {
            if (blocks.length > 0) blocks.push(ui.box({ ...DIVIDER, key: `divider-${machine.key}` }))
            blocks.push(machineRow(machine))
        }
        return panel([ui.col({ w: "full", px: 16, gap: 12 }, blocks)])
    }

    function machineColor(index) {
        return MACHINE_COLORS[index % MACHINE_COLORS.length]
    }

    function seriesFor(samples, field, from, to) {
        const mode = field === "cpu" || field === "gpu" ? "max" : "avg"
        return bucketSeries(samples, field, from, to, CHART_BUCKETS, mode)
    }

    function chartCard(machine, metric, values, color, note) {
        const raw = values ?? []
        const smooth = histStyle === "smooth"
        const seriesValues = smooth ? smoothSeries(raw) : raw
        const chartNode = ui.chart({
            key: `chart-${machine.key}-${metric.field}`,
            kind: "sparkline",
            w: "full",
            height: 36,
            range: [0, 100],
            series: [{ values: seriesValues, color }],
        })
        return ui.frame({
            key: `chart-card-${machine.key}-${metric.field}`,
            w: "full",
            py: 8,
            px: 10,
            gap: 16,
            radius: 6,
            fill: "bg-base",
            border: "border-base",
            borderWidth: 0.5,
            ...(note ? { help: note } : {}),
        }, [
            ui.row({ w: "full", align: "center", gap: 5 }, [
                ui.icon(`stats-rune:${metric.icon}`, { size: 11 }),
                ui.text(metric.label, { ...LABEL, color: "text-muted" }),
            ]),
            chartNode,
        ])
    }

    const CHART_METRICS = [
        { field: "cpu", label: "CPU", icon: "cpu" },
        { field: "gpu", label: "GPU", icon: "gpu" },
        { field: "memory", label: "Memory", icon: "memory" },
        { field: "disk", label: "Disk", icon: "disk" },
    ]

    function machineHistory(machine, index, now, width, view) {
        const state = history[machine.key]
        const samples = state?.samples ?? []
        const error = state?.error ?? ""
        const color = machineColor(index)
        const open = isExpanded(machine.key)
        const header = ui.row({
            key: `history-toggle-${machine.key}`,
            w: "full",
            h: 26,
            px: 4,
            gap: 6,
            align: "center",
            radius: 5,
            hover: "surface-hover",
            press: "surface-press",
            role: "button",
            focusable: true,
            label: `${open ? "Hide" : "Show"} history graphs for ${machine.label}`,
            onPress: view.Handler(() => toggleMachine(machine.key)),
        }, [
            ui.box({ w: 6, h: 6, radius: 3, fill: color }),
            ui.icon(machine.isLocal ? "monitor" : "server", { size: 13, color: "icon-weak" }),
            ui.text(machine.label, { ...LINE_MED, color: "text-chrome", grow: 1, shrink: true, minW: 0, truncate: true }),
            ui.icon(open ? "chevron-down" : "chevron-right", { size: 12, color: "icon-weak" }),
        ])
        if (!open) {
            return ui.col({ key: `history-${machine.key}`, w: "full", gap: 8 }, [header])
        }
        const chartRange = state?.minutes > 0 ? state.minutes : rangeMinutes
        const from = now - chartRange * 60_000
        const to = now
        const latest = live[machine.key]?.sample ?? state?.latest
        const cards = CHART_METRICS.map((metric) => {
            if (metric.field === "gpu" && latest && latest.gpu === null) {
                return chartCard(machine, metric, null, color, "No GPU counter")
            }
            const values = seriesFor(samples, metric.field, from, to)
            return chartCard(machine, metric, values, color, error || (values ? undefined : "No samples in range"))
        })
        const columns = width >= 420 ? 4 : width >= 280 ? 2 : 1
        const charts = ui.row({ w: "full", cols: columns, wrap: true, gap: 8 }, cards)
        return ui.col({ key: `history-${machine.key}`, w: "full", gap: 6 }, [header, charts])
    }

    function historySection(view, now, width) {
        const rangeControl = ui.select({
            key: "stats-range",
            value: String(rangeMinutes),
            options: RANGES.map((range) => ({ value: String(range.minutes), label: range.label })),
            label: "Time window",
            help: "Time window shown in the graphs",
            shrink: true,
            minW: 0,
            onChange: view.Handler((event) => {
                if (typeof event.value === "string") selectRange(event.value)
            }),
        })
        const allCollapsed = machines.length > 0 && machines.every((machine) => !isExpanded(machine.key))
        const toggleLabel = allCollapsed ? "Expand all" : "Collapse all"
        const toggleAll = ui.row({
            key: "stats-toggle-all",
            role: "button",
            focusable: true,
            h: 24,
            px: 6,
            align: "center",
            justify: "center",
            radius: 5,
            hover: "surface-hover",
            press: "surface-press",
            label: toggleLabel,
            onPress: view.Handler(() => toggleAllHistory()),
        }, [ui.text(toggleLabel, { ...LABEL, color: "text-muted", noWrap: true })])
        const histStyleControl = ui.select({
            key: "stats-hist-style",
            value: histStyle,
            options: [
                { value: "classic", label: "Raw" },
                { value: "smooth", label: "Curved" },
            ],
            label: "History chart style",
            help: "History chart style",
            shrink: true,
            minW: 0,
            onChange: view.Handler((event) => {
                if (typeof event.value === "string") selectHistStyle(event.value)
            }),
        })
        const header = ui.row({ w: "full", align: "center", justify: "between", gap: 8, wrap: true }, [
            ui.text("History", { ...MUTED, shrink: true, minW: 0 }),
            ui.row({ gap: 8, align: "center" }, [histStyleControl, rangeControl, toggleAll]),
        ])
        const children = [header]
        machines.forEach((machine, index) => {
            if (index > 0) children.push(ui.box({ ...DIVIDER, key: `history-divider-${machine.key}`, my: 2 }))
            children.push(machineHistory(machine, index, now, width, view))
        })
        return ui.col({ w: "full", gap: 10 }, children)
    }

    ctx.AddPanel({
        id: "stats",
        title: "Stats",
        description: "CPU, GPU, memory and disk across connected servers",
        icon: "window-analytics",
        width: 480,
        wide: true,
        mobile: { title: "Stats", order: 45, kind: "menu", icon: "window-analytics" },
        onFocus: () => {
            task.spawn(() => refresh(true).catch(() => {}))
        },
        render: (view, props) => {
            const width = typeof props.width === "number" && props.width > 0 ? props.width : 480
            const now = System.Now()
            const themeId = Theme.Current().id
            const locale = localeId()
            const version = [
                changed.Version(),
                rangeMinutes,
                histStyle,
                width,
                themeId,
                locale,
                Math.floor(now / 1000),
                hubErrorText,
                machineSignature(machines),
                machines.map((machine) => (isExpanded(machine.key) ? 1 : 0)).join(""),
                machines.map((machine) => [
                    machine.key,
                    live[machine.key]?.sample?.time ?? 0,
                    live[machine.key]?.error ?? "",
                    live[machine.key]?.pending ? 1 : 0,
                    history[machine.key]?.at ?? 0,
                    history[machine.key]?.minutes ?? 0,
                    history[machine.key]?.error ?? "",
                ].join(":")).join("|"),
            ].join(":")
            return view.Memo("stats", version, () => {
                if (machines.length === 0) {
                    if (hubErrorText) {
                        return ui.row({ w: "full", minH: 120, center: true }, [
                            ui.text(hubErrorText, { ...LABEL, color: "status-warning" }),
                        ])
                    }
                    return ui.row({ w: "full", minH: 120, center: true }, [ui.loader({})])
                }
                const latestAt = machines.reduce((max, machine) => Math.max(max, live[machine.key]?.at ?? 0), 0)
                const header = ui.row({ w: "full", gap: 10, align: "center" }, [
                    ui.text("System", {
                        size: 15,
                        weight: "semibold",
                        color: "text-chrome",
                        tracking: -0.04,
                        grow: 1,
                        shrink: true,
                        minW: 0,
                    }),
                    ui.text(latestAt ? `updated ${agoSince(now, latestAt)}` : "", FAINT),
                    ui.row({
                        key: "stats-refresh",
                        role: "button",
                        h: 24,
                        w: 24,
                        center: true,
                        radius: 4,
                        hover: "surface-hover",
                        hoverTransition: 0.18,
                        label: "Refresh",
                        onPress: view.Handler(() => {
                            task.spawn(() => refresh(true).catch(() => {}))
                        }),
                    }, [
                        ui.icon("refresh", { size: 13, color: "icon-weak" }),
                    ]),
                ])
                return ui.col({ w: "full", h: "full", scrollY: true, pad: 16, gap: 16 }, [
                    header,
                    overviewCard(),
                    historySection(view, now, width),
                ])
            })
        },
    })

    ctx.AddCommand({
        id: "open",
        title: "Stats: Open panel",
        description: "CPU, GPU, memory and disk across connected servers",
        keywords: "system cpu gpu memory disk server stats",
        section: "session",
        slash: { name: "stats" },
        requiresSession: true,
        run: openPanel,
    })

    ctx.AddSlot({
        id: "chip",
        at: "session.header",
        render: (view, props) => {
            const session = Sessions.Routed()
            if (!props.active || props.sessionId !== session?.id) return null
            const serverKey = session?.serverId ?? Servers.Current() ?? "local"
            const key = hubMode() ? machineIdForServer(serverKey) : serverKey
            const state = key ? live[key] : null
            const sample = state?.sample ?? null
            const version = [
                key,
                props.compact ? 1 : 0,
                changed.Version(),
                Theme.Current().id,
                sample?.time ?? 0,
                state?.error ?? "",
            ].join(":")
            return view.Memo("chip", version, () => {
                const loading = !sample && !state?.error
                const placeholder = loading ? 20 : null
                const cpuValue = sample ? sample.cpu : placeholder
                const memory = sample && sample.memoryTotal > 0 ? sample.memory : null
                const memoryValue = sample ? memory : placeholder
                const cpu = sample ? percentText(sample.cpu) : loading ? "20%" : "—"
                const memoryText = sample ? (memory === null ? "—" : percentText(memory)) : loading ? "20%" : "—"
                const label = sample
                    ? `CPU ${cpu} · Memory ${memoryText} · Open Stats`
                    : state?.error ? "Stats unavailable · Open Stats" : "Open Stats"
                const children = props.compact
                    ? [ui.icon("stats-rune:cpu", { size: 14 })]
                    : [
                        ui.icon("stats-rune:cpu", { size: 14 }),
                        metricValue(cpuValue, "text-base", 12, "regular", "chip-cpu"),
                        ui.box({ key: "chip-divider", w: 1, h: 10, fill: "border-weak" }),
                        ui.icon("stats-rune:memory", { size: 14 }),
                        metricValue(memoryValue, "text-base", 12, "regular", "chip-memory"),
                    ]
                return ui.row(
                    {
                        h: 26,
                        px: 6,
                        gap: 6,
                        align: "center",
                        radius: 5,
                        hover: "surface-hover",
                        press: "surface-press",
                    },
                    {
                        key: "stats-chip",
                        role: "button",
                        focusable: true,
                        label,
                        help: label,
                        onPress: openPanel,
                    },
                    children,
                )
            })
        },
    })

    Servers.Changed.Connect(() => {
        task.spawn(async () => {
            await refreshInfo(true).catch(() => {})
            await refresh(true).catch(() => {})
        })
    })
    Sessions.RoutedChanged.Connect(() => {
        changed.Fire()
        task.spawn(() => refresh(false).catch(() => {}))
    })
    App.VisibilityChanged.Connect((shown) => {
        visible = shown
        if (shown) task.spawn(() => refresh(true).catch(() => {}))
    })
    Server.Connected.Connect((connected) => {
        if (connected) task.spawn(() => refresh(true).catch(() => {}))
    })
    Theme.Changed.Connect(() => changed.Fire())

    const ticker = task.spawn(async () => {
        while (true) {
            await task.wait(2)
            if (!visible || disposed) continue
            const infoAge = System.Now() - infoAt
            if (!infoPending && (hubMode() ? infoAge > 30000 : infoAge > 15000)) {
                await refreshInfo(true).catch(() => {})
            }
            await refresh(false).catch(() => {})
        }
    })
    ctx.Disposing.Connect(() => {
        disposed = true
        task.cancel(ticker)
    })

    task.spawn(async () => {
        await refreshInfo(true).catch(() => {})
        await refresh(true).catch(() => {})
    })
})
