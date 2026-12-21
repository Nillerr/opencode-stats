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
const TRACK = Object.freeze({ w: "full", h: 4, radius: 2, fill: "surface-3", clip: true })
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
        entries.push({ key: server.key, label: isLocal ? "This computer" : name, isLocal })
    }
    if (!entries.some((entry) => entry.isLocal)) {
        entries.unshift({ key: "local", label: "This computer", isLocal: true })
    }
    if (current && typeof current === "string" && !entries.some((entry) => entry.key === current)) {
        entries.push({ key: current, label: current, isLocal: false })
    }
    const local = entries.filter((entry) => entry.isLocal)
    const remote = entries.filter((entry) => !entry.isLocal)
    return [...local, ...remote]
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

module.exports = plugin.defineWindow((ctx) => {
    const Server = ctx.GetService("Server")
    const Servers = ctx.GetService("Servers")
    const Layout = ctx.GetService("Layout")
    const Sessions = ctx.GetService("Sessions")
    const I18n = ctx.GetService("I18n")
    const System = ctx.GetService("System")
    const Theme = ctx.GetService("Theme")
    const App = ctx.GetService("App")
    const changed = ctx.CreateSignal()

    let rangeMinutes = 15
    let machines = []
    let live = {}
    let history = {}
    let visible = true
    let disposed = false

    ctx.BindHotState(
        () => ({ rangeMinutes }),
        (state) => {
            rangeMinutes = RANGES.some((range) => range.minutes === state?.rangeMinutes) ? state.rangeMinutes : 15
        },
    )

    function ensureLive(key) {
        if (!live[key]) live[key] = { sample: null, at: 0, error: "", pending: false }
        return live[key]
    }

    function ensureHistory(key) {
        if (!history[key]) history[key] = { samples: [], latest: null, at: 0, minutes: 0, error: "", pending: false }
        return history[key]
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
        return buildMachines(listed, current)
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

    async function refreshLive(force) {
        const now = System.Now()
        await Promise.all(machines.map(async (machine) => {
            const state = ensureLive(machine.key)
            if (state.pending) return
            if (!force && state.at && now - state.at < LIVE_INTERVAL_MS - 250) return
            state.pending = true
            try {
                const output = await rpc("resources", {}, { server: machine.key, timeout: 5 })
                state.sample = parseSample(output)
                state.error = ""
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
            state.pending = true
            try {
                const output = await rpc("snapshot", { minutes: rangeMinutes }, { server: machine.key, timeout: 10 })
                const snapshot = parseSnapshot(output)
                state.samples = snapshot.samples
                state.latest = snapshot.latest
                state.minutes = rangeMinutes
                state.error = ""
                state.diskPath = snapshot.diskPath
                if (snapshot.latest) {
                    const liveState = ensureLive(machine.key)
                    if (!liveState.sample || snapshot.latest.time >= liveState.sample.time) {
                        liveState.sample = snapshot.latest
                        liveState.error = ""
                    }
                }
            } catch (error) {
                state.error = friendlyError(error)
            } finally {
                state.at = System.Now()
                state.pending = false
            }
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
        history = {}
        changed.Fire()
        task.spawn(() => refresh(true).catch(() => {}))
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

    function formatTime(ms, minutes) {
        try {
            return I18n.Date(ms, minutes >= 1440 ? "monthDayTime" : "time")
        } catch {
            return ""
        }
    }

    function track(fill, danger) {
        const f = Math.min(Math.max(fill, 0), 1)
        const children = []
        if (f > 0) {
            children.push(ui.box({ h: 4, grow: f, fill: danger ? "status-danger-strong" : "surface-inverse" }))
        }
        if (f < 1) {
            children.push(ui.spacer({ grow: 1 - f }))
        }
        return ui.row(TRACK, children)
    }

    function panel(children, py = 14) {
        return ui.frame(
            { w: "full", py, gap: 16, radius: 8, fill: "bg-base", border: "border-base", borderWidth: 0.5 },
            children,
        )
    }

    function metricCell(icon, value, detail) {
        const pct = value === null ? null : clamp(value)
        const danger = pct !== null && pct >= 90
        return ui.col({ grow: 1, minW: 0, gap: 5, help: detail, label: detail }, [
            ui.row({ gap: 5, align: "center", h: 18 }, [
                ui.icon(`stats-rune:${icon}`, { size: 13 }),
                ui.text(percentText(pct), {
                    ...LINE_MED,
                    tabular: true,
                    noWrap: true,
                    color: pct === null ? "text-muted" : danger ? "status-danger-strong" : "text-chrome",
                }),
            ]),
            track(pct === null ? 0 : pct / 100, danger),
        ])
    }

    function metricCells(sample) {
        const memory = sample && sample.memoryTotal > 0 ? sample.memory : null
        const disk = sample && sample.diskTotal > 0 ? sample.disk : null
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
            metricCell("cpu", sample ? sample.cpu : null, cpuDetail),
            metricCell("gpu", sample ? sample.gpu : null, gpuDetail),
            metricCell("memory", memory, memoryDetail),
            metricCell("disk", disk, diskDetail),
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
        const children = [
            ui.row({ w: "full", align: "center", gap: 8, h: 20 }, headerChildren),
            metricCells(sample),
        ]
        if (error) children.push(ui.text(error, { ...LABEL, color: "status-warning", wrap: true }))
        return ui.col({ key: `machine-${machine.key}`, w: "full", gap: 8 }, children)
    }

    function overviewCard() {
        const blocks = []
        for (const machine of machines) {
            if (blocks.length > 0) blocks.push(ui.box(DIVIDER))
            blocks.push(machineRow(machine))
        }
        return panel([ui.col({ w: "full", px: 16, gap: 12 }, blocks)])
    }

    function chartSeries(field, from, to) {
        const series = []
        machines.forEach((machine, index) => {
            const state = history[machine.key]
            if (!state || state.samples.length === 0) return
            if (field === "gpu") {
                const latest = live[machine.key]?.sample ?? state.latest
                if (latest && latest.gpu === null) return
            }
            const mode = field === "cpu" || field === "gpu" ? "max" : "avg"
            const values = bucketSeries(state.samples, field, from, to, CHART_BUCKETS, mode)
            if (!values) return
            series.push({
                name: machine.label,
                values,
                color: MACHINE_COLORS[index % MACHINE_COLORS.length],
            })
        })
        return series
    }

    function legendRow() {
        if (machines.length <= 1) return null
        return ui.row({ w: "full", gap: 12, wrap: true, align: "center" }, machines.map((machine, index) =>
            ui.row({ key: `legend-${machine.key}`, gap: 5, align: "center" }, [
                ui.box({ w: 6, h: 6, radius: 3, fill: MACHINE_COLORS[index % MACHINE_COLORS.length] }),
                ui.text(machine.label, { ...LABEL, color: "text-muted", noWrap: true }),
            ]),
        ))
    }

    function historySection(view, now, width) {
        const from = now - rangeMinutes * 60_000
        const to = now
        const rangeControl = ui.segmented({
            key: "stats-range",
            items: RANGES.map((range) => ({ id: String(range.minutes), label: range.label })),
            value: String(rangeMinutes),
            showLabels: true,
            onChange: view.Handler((event) => {
                if (typeof event.value === "string") selectRange(event.value)
            }),
        })
        const header = ui.row({ w: "full", align: "center", justify: "between", gap: 8, wrap: true }, [
            ui.text("History", { ...MUTED, shrink: true, minW: 0 }),
            rangeControl,
        ])
        const metrics = [
            { field: "cpu", label: "CPU", icon: "cpu" },
            { field: "gpu", label: "GPU", icon: "gpu" },
            { field: "memory", label: "Memory", icon: "memory" },
            { field: "disk", label: "Disk", icon: "disk" },
        ]
        const cards = metrics.map((metric) => {
            const series = chartSeries(metric.field, from, to)
            const chartNode = series.length > 0
                ? ui.chart({
                    key: `chart-${metric.field}`,
                    kind: "line",
                    w: "full",
                    height: 62,
                    range: [0, 100],
                    series,
                })
                : ui.text("Collecting samples…", { ...LABEL, color: "text-muted", py: 18 })
            return ui.frame({
                key: `chart-card-${metric.field}`,
                w: "full",
                py: 10,
                px: 12,
                gap: 6,
                radius: 8,
                fill: "bg-base",
                border: "border-base",
                borderWidth: 0.5,
            }, [
                ui.row({ w: "full", align: "center", gap: 6 }, [
                    ui.icon(`stats-rune:${metric.icon}`, { size: 12 }),
                    ui.text(metric.label, { ...MUTED }),
                ]),
                chartNode,
            ])
        })
        const columns = width >= 400 ? 2 : 1
        const charts = ui.row({ w: "full", cols: columns, wrap: true, gap: 12 }, cards)
        const caption = ui.row({ w: "full", justify: "between", align: "center" }, [
            ui.text(formatTime(from, rangeMinutes), FAINT),
            ui.text(formatTime(to, rangeMinutes), FAINT),
        ])
        const children = [header]
        const legend = legendRow()
        if (legend) children.push(legend)
        children.push(charts)
        children.push(caption)
        const errors = machines.map((machine) => history[machine.key]?.error).filter(Boolean)
        const noSamples = machines.every((machine) => !(history[machine.key]?.samples?.length))
        if (errors.length > 0 && noSamples) {
            children.push(ui.text(errors[0], { ...LABEL, color: "status-warning", wrap: true }))
        }
        return ui.col({ w: "full", gap: 12 }, children)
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
                width,
                themeId,
                locale,
                Math.floor(now / 1000),
                machineSignature(machines),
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
                    return ui.row({ w: "full", minH: 120, center: true }, [ui.loader({})])
                }
                const refreshing = machines.some((machine) =>
                    live[machine.key]?.pending || history[machine.key]?.pending)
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
                        onPress: refreshing ? undefined : view.Handler(() => {
                            task.spawn(() => refresh(true).catch(() => {}))
                        }),
                    }, [
                        ui.icon("refresh", { size: 13, color: "icon-weak", opacity: refreshing ? 0.45 : 1 }),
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
            const key = session?.serverId ?? Servers.Current() ?? "local"
            const state = live[key]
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
                const cpu = sample ? percentText(sample.cpu) : "—"
                const gpu = sample && sample.gpu !== null ? percentText(sample.gpu) : "—"
                const label = sample
                    ? `CPU ${cpu} · GPU ${gpu} · Open Stats`
                    : state?.error ? "Stats unavailable · Open Stats" : "Open Stats"
                const children = props.compact
                    ? [ui.icon("stats-rune:cpu", { size: 14 })]
                    : [
                        ui.icon("stats-rune:cpu", { size: 14 }),
                        ui.text(cpu, { size: 12, color: "text-base", tabular: true, noWrap: true }),
                        ui.box({ w: 1, h: 10, fill: "border-weak" }),
                        ui.icon("stats-rune:gpu", { size: 14 }),
                        ui.text(gpu, { size: 12, color: "text-base", tabular: true, noWrap: true }),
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
        task.spawn(() => refresh(true).catch(() => {}))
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
            await refresh(false).catch(() => {})
        }
    })
    ctx.Disposing.Connect(() => {
        disposed = true
        task.cancel(ticker)
    })

    task.spawn(() => refresh(true).catch(() => {}))
})
