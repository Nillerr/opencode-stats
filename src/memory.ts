import { execFile } from "node:child_process"
import { readFile } from "node:fs/promises"
import { totalmem } from "node:os"
import { promisify } from "node:util"

const exec = promisify(execFile)

export type Memory = {
  total: number
  used: number
}

export function linuxMemory(text: string): Memory | null {
  const values = Object.fromEntries(
    [...text.matchAll(/^(\w+):\s+(\d+) kB/gm)].map((match) => [match[1], Number(match[2]) * 1024]),
  )
  const total = values.MemTotal
  const available = values.MemAvailable
  if (!Number.isFinite(total) || total <= 0 || !Number.isFinite(available)) return null
  return { total, used: Math.max(0, total - available) }
}

export function macMemory(text: string, total: number): Memory | null {
  const pageSize = Number(text.match(/page size of (\d+) bytes/)?.[1])
  if (!Number.isFinite(pageSize) || pageSize <= 0 || !(total > 0)) return null
  const pages = (name: string) => {
    const value = text.match(new RegExp(`^${name}:\\s+(\\d+)\\.`, "m"))
    return value ? Number(value[1]) * pageSize : NaN
  }
  const used =
    pages("Anonymous pages") -
    pages("Pages purgeable") +
    pages("Pages wired down") +
    pages("Pages occupied by compressor")
  if (!Number.isFinite(used)) return null
  return { total, used: Math.min(total, Math.max(0, used)) }
}

export async function systemMemory(): Promise<Memory | null> {
  try {
    if (process.platform === "linux") {
      return linuxMemory(await readFile("/proc/meminfo", "utf8"))
    }
    if (process.platform === "darwin") {
      const { stdout } = await exec("/usr/bin/vm_stat", [], { timeout: 1500 })
      return macMemory(stdout, totalmem())
    }
    if (process.platform === "win32") {
      const { stdout } = await exec(
        "powershell.exe",
        [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          "$m = Get-CimInstance Win32_PerfFormattedData_PerfOS_Memory; [double]$m.AvailableBytes | ConvertTo-Json -Compress",
        ],
        { timeout: 5000 },
      )
      const available = Number(String(stdout).trim())
      const total = totalmem()
      if (!Number.isFinite(available) || !(total > 0)) return null
      return { total, used: Math.max(0, total - available) }
    }
    return null
  } catch {
    return null
  }
}
