import { spawn, type ChildProcess } from "node:child_process"
import { existsSync } from "node:fs"

export type PowerReading = {
  power: number | null
  temperature: number | null
}

const EMPTY: PowerReading = { power: null, temperature: null }
const CANDIDATES = ["/opt/homebrew/bin/macmon", "/usr/local/bin/macmon"]

function finiteNonNegative(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null
}

export function parseMacmon(line: string): PowerReading | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(line)
  } catch {
    return null
  }
  if (!parsed || typeof parsed !== "object") return null
  const record = parsed as Record<string, unknown>
  const power = finiteNonNegative(record.sys_power)
  const temps = record.temp && typeof record.temp === "object" ? record.temp as Record<string, unknown> : null
  const temperature = finiteNonNegative(temps?.cpu_temp_avg)
  if (power === null && temperature === null) return null
  return { power, temperature }
}

let child: ChildProcess | null = null
let latest: PowerReading | null = null
let unavailable = false
let stopping = false
let restartTimer: ReturnType<typeof setTimeout> | undefined
let buffer = ""

function macmonPath() {
  const explicit = process.env.OPENCODE_STATS_MACMON
  if (explicit) return explicit
  for (const candidate of CANDIDATES) {
    if (existsSync(candidate)) return candidate
  }
  return "macmon"
}

function start() {
  if (child || unavailable || process.platform !== "darwin") return
  stopping = false
  let spawned: ChildProcess
  try {
    spawned = spawn(macmonPath(), ["pipe", "-i", "2000"], { stdio: ["ignore", "pipe", "ignore"] })
  } catch {
    unavailable = true
    return
  }
  child = spawned
  buffer = ""
  spawned.stdout?.setEncoding("utf8")
  spawned.stdout?.on("data", (chunk: string) => {
    buffer += chunk
    const lines = buffer.split("\n")
    buffer = lines.pop() ?? ""
    for (const line of lines) {
      const reading = parseMacmon(line)
      if (reading) latest = reading
    }
  })
  spawned.on("error", () => {
    if (child === spawned) child = null
    unavailable = true
  })
  spawned.on("exit", () => {
    if (child === spawned) child = null
    latest = null
    if (!stopping && !unavailable) {
      restartTimer = setTimeout(() => {
        restartTimer = undefined
        start()
      }, 30_000)
      restartTimer.unref?.()
    }
  })
}

export function powerReading(): PowerReading {
  if (!child && !unavailable) start()
  return latest ?? EMPTY
}

export function stopPowerMonitor() {
  stopping = true
  if (restartTimer) {
    clearTimeout(restartTimer)
    restartTimer = undefined
  }
  if (child) {
    child.kill()
    child = null
  }
  latest = null
}
