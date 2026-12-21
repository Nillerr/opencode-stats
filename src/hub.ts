import { Database } from "bun:sqlite"
import { mkdirSync } from "node:fs"
import { homedir } from "node:os"
import { dirname } from "node:path"

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR
const DEFAULT_RETENTION_DAYS = 7
const DEFAULT_RECENT_CAPACITY = 1800
const DEFAULT_HISTORY_POINTS = 1800
const DEFAULT_PORT = 8381
const MAX_BODY_BYTES = 64 * 1024
const FIELDS = ["cpu", "gpu", "memory", "disk"] as const

export type HubPoint = {
  time: number
  cpu: number
  gpu: number
  memory: number
  disk: number
}

export type HubSample = {
  time: number
  cpu: number
  gpu: number | null
  memory: number
  disk: number
  memoryUsed?: number
  memoryTotal?: number
  diskUsed?: number
  diskTotal?: number
  cores?: number
}

export type HubMachine = {
  id: string
  label: string
  platform: string
  version: string
  cores: number
  updatedAt: number
  latest: HubSample
}

export type HubOptions = {
  dbPath: string
  retentionDays?: number
  recentCapacity?: number
}

function finite(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null
}

function clamp(value: number, min = 0, max = 100) {
  return Math.min(max, Math.max(min, value))
}

function text(value: unknown, fallback = "", limit = 128) {
  if (typeof value !== "string") return fallback
  const trimmed = value.trim()
  if (!trimmed) return fallback
  return trimmed.slice(0, limit)
}

function parseSample(value: unknown): HubSample | null {
  if (!value || typeof value !== "object") return null
  const input = value as Record<string, unknown>
  const time = finite(input.time)
  const cpu = finite(input.cpu)
  if (time === null || cpu === null) return null
  const rawGpu = input.gpu
  const gpu = rawGpu === null || rawGpu === undefined ? null : finite(rawGpu)
  if (rawGpu !== null && rawGpu !== undefined && gpu === null) return null
  const memory = finite(input.memory)
  const disk = finite(input.disk)
  if (memory === null || disk === null) return null
  const sample: HubSample = {
    time,
    cpu: clamp(cpu),
    gpu: gpu === null ? null : clamp(gpu),
    memory: clamp(memory),
    disk: clamp(disk),
  }
  for (const key of ["memoryUsed", "memoryTotal", "diskUsed", "diskTotal", "cores"] as const) {
    const number = finite(input[key])
    if (number !== null) sample[key] = Math.max(0, number)
  }
  return sample
}

function toPoint(sample: HubSample): HubPoint {
  return {
    time: sample.time,
    cpu: sample.cpu,
    gpu: sample.gpu ?? 0,
    memory: sample.memory,
    disk: sample.disk,
  }
}

export function compactPoints(samples: HubPoint[], limit = DEFAULT_HISTORY_POINTS): HubPoint[] {
  if (samples.length <= limit) return samples
  const size = Math.ceil(samples.length / limit)
  const result: HubPoint[] = []
  for (let index = 0; index < samples.length; index += size) {
    const group = samples.slice(index, index + size)
    const average: HubPoint = {
      time: group[0].time,
      cpu: 0,
      gpu: 0,
      memory: 0,
      disk: 0,
    }
    for (const field of FIELDS) {
      average[field] = group.reduce((sum, point) => sum + point[field], 0) / group.length
    }
    result.push(average)
  }
  return result
}

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  })
}

/**
 * Central store for machine samples pushed by the server plugin. It keeps the
 * latest value per machine, a raw ring buffer for recent history and minute
 * averages in SQLite for the long ranges.
 */
export function createHub(options: HubOptions) {
  if (options.dbPath !== ":memory:") mkdirSync(dirname(options.dbPath), { recursive: true })
  const retentionDays = options.retentionDays ?? DEFAULT_RETENTION_DAYS
  const recentCapacity = options.recentCapacity ?? DEFAULT_RECENT_CAPACITY
  const db = new Database(options.dbPath, { create: true })
  db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;")
  db.exec(`
    CREATE TABLE IF NOT EXISTS machines (
      id TEXT PRIMARY KEY,
      label TEXT NOT NULL,
      platform TEXT NOT NULL,
      version TEXT NOT NULL,
      cores INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      latest TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS minutes (
      machine TEXT NOT NULL,
      time INTEGER NOT NULL,
      cpu REAL NOT NULL,
      gpu REAL NOT NULL,
      memory REAL NOT NULL,
      disk REAL NOT NULL,
      count INTEGER NOT NULL,
      PRIMARY KEY (machine, time)
    );
    CREATE INDEX IF NOT EXISTS minutes_time ON minutes(time);
  `)

  const upsertMachine = db.prepare(`
    INSERT INTO machines (id, label, platform, version, cores, updated_at, latest)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      label = excluded.label,
      platform = excluded.platform,
      version = excluded.version,
      cores = excluded.cores,
      updated_at = excluded.updated_at,
      latest = excluded.latest
  `)
  const upsertMinute = db.prepare(`
    INSERT INTO minutes (machine, time, cpu, gpu, memory, disk, count)
    VALUES (?, ?, ?, ?, ?, ?, 1)
    ON CONFLICT(machine, time) DO UPDATE SET
      cpu = (minutes.cpu * minutes.count + excluded.cpu) / (minutes.count + 1),
      gpu = (minutes.gpu * minutes.count + excluded.gpu) / (minutes.count + 1),
      memory = (minutes.memory * minutes.count + excluded.memory) / (minutes.count + 1),
      disk = (minutes.disk * minutes.count + excluded.disk) / (minutes.count + 1),
      count = minutes.count + 1
  `)
  const selectMachines = db.prepare(`
    SELECT id, label, platform, version, cores, updated_at, latest FROM machines ORDER BY id
  `)
  const selectMinutes = db.prepare(`
    SELECT time, cpu, gpu, memory, disk FROM minutes
    WHERE machine = ? AND time >= ? AND time + ? <= ?
    ORDER BY time
  `)
  const deleteOldMinutes = db.prepare("DELETE FROM minutes WHERE time < ?")
  const deleteOldMachines = db.prepare("DELETE FROM machines WHERE updated_at < ?")
  const countMachines = db.prepare("SELECT COUNT(*) AS count FROM machines")

  const recent = new Map<string, HubPoint[]>()

  const prune = (now = Date.now()) => {
    const cutoff = now - retentionDays * DAY
    deleteOldMinutes.run(cutoff)
    deleteOldMachines.run(cutoff)
  }

  prune()
  const pruneTimer = setInterval(() => prune(), HOUR)
  pruneTimer.unref?.()

  function record(payload: unknown): HubMachine | null {
    if (!payload || typeof payload !== "object") return null
    const body = payload as Record<string, unknown>
    const machineInput = body.machine
    if (!machineInput || typeof machineInput !== "object") return null
    const meta = machineInput as Record<string, unknown>
    const id = text(meta.id)
    if (!id) return null
    const sample = parseSample(body.sample)
    if (!sample) return null
    const label = text(meta.label, id)
    const platform = text(meta.platform, "unknown", 32)
    const version = text(meta.version, "unknown", 64)
    const cores = Math.max(0, Math.round(finite(meta.cores) ?? finite(sample.cores) ?? 0))
    const machine: HubMachine = {
      id,
      label,
      platform,
      version,
      cores,
      updatedAt: Date.now(),
      latest: sample,
    }
    upsertMachine.run(
      machine.id,
      machine.label,
      machine.platform,
      machine.version,
      machine.cores,
      machine.updatedAt,
      JSON.stringify(sample),
    )
    const point = toPoint(sample)
    const bucket = Math.floor(point.time / MINUTE) * MINUTE
    upsertMinute.run(machine.id, bucket, point.cpu, point.gpu, point.memory, point.disk)
    let points = recent.get(id)
    if (!points) {
      points = []
      recent.set(id, points)
    }
    points.push(point)
    if (points.length > recentCapacity) points.splice(0, points.length - recentCapacity)
    return machine
  }

  function live() {
    const rows = selectMachines.all() as Array<{
      id: string
      label: string
      platform: string
      version: string
      cores: number
      updated_at: number
      latest: string
    }>
    const machines = rows.flatMap((row) => {
      try {
        const latest = parseSample(JSON.parse(row.latest))
        if (!latest) return []
        return [{
          id: row.id,
          label: row.label,
          platform: row.platform,
          version: row.version,
          cores: row.cores,
          updatedAt: row.updated_at,
          latest,
        }]
      } catch {
        return []
      }
    })
    return { now: Date.now(), machines }
  }

  function history(minutes: number) {
    const now = Date.now()
    const window = Math.min(43_200, retentionDays * 1440, Math.max(1, Math.floor(minutes)))
    const from = now - window * MINUTE
    const rows = selectMachines.all() as Array<{ id: string }>
    const machines = rows.map((row) => {
      const points = recent.get(row.id) ?? []
      const recentStart = points.length > 0 ? points[0].time : now
      const saved = selectMinutes.all(row.id, from, MINUTE, recentStart) as HubPoint[]
      const fresh = points.filter((point) => point.time >= from)
      return {
        id: row.id,
        samples: compactPoints([...saved, ...fresh]),
      }
    })
    return { now, machines }
  }

  async function fetch(request: Request) {
    const url = new URL(request.url)
    try {
      if (request.method === "GET" && url.pathname === "/health") {
        const row = countMachines.get() as { count: number }
        return jsonResponse({ ok: true, machines: row.count })
      }
      if (request.method === "GET" && url.pathname === "/live") {
        return jsonResponse(live())
      }
      if (request.method === "GET" && url.pathname === "/history") {
        const requested = Number(url.searchParams.get("minutes") ?? "15")
        const minutes = Number.isFinite(requested) ? requested : 15
        return jsonResponse(history(minutes))
      }
      if (request.method === "POST" && url.pathname === "/sample") {
        const length = Number(request.headers.get("content-length") ?? "0")
        if (length > MAX_BODY_BYTES) return jsonResponse({ error: "Payload too large" }, 413)
        const body = await request.json().catch(() => null)
        const machine = record(body)
        if (!machine) return jsonResponse({ error: "Invalid sample" }, 400)
        return jsonResponse({ ok: true, machine: machine.id })
      }
      return jsonResponse({ error: "Not found" }, 404)
    } catch (error) {
      return jsonResponse({ error: String(error instanceof Error ? error.message : error) }, 500)
    }
  }

  return {
    fetch,
    record,
    live,
    history,
    prune,
    close() {
      clearInterval(pruneTimer)
      db.close()
    },
  }
}

export function startHub(serverOptions: { port?: number; hostname?: string } = {}) {
  const port = serverOptions.port ?? Number(process.env.OPENCODE_STATS_HUB_PORT ?? DEFAULT_PORT)
  const hostname = serverOptions.hostname ?? process.env.OPENCODE_STATS_HUB_HOST ?? "127.0.0.1"
  const dbPath = process.env.OPENCODE_STATS_HUB_DB ?? `${homedir()}/.local/share/opencode-stats-hub/hub.sqlite`
  const hub = createHub({ dbPath })
  const server = Bun.serve({
    port,
    hostname,
    maxRequestBodySize: MAX_BODY_BYTES,
    fetch: hub.fetch,
  })
  return { hub, server }
}

if (import.meta.main) {
  const { server } = startHub()
  console.log(`opencode-stats hub listening on http://${server.hostname}:${server.port}`)
}
