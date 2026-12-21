import { execFile } from "node:child_process"
import { readdir, readFile } from "node:fs/promises"
import { promisify } from "node:util"

const exec = promisify(execFile)

function clamp(value: number) {
  return Math.min(100, Math.max(0, value))
}

export function parseMacGpu(text: string): number | null {
  const device = [...text.matchAll(/"Device Utilization %"\s*=\s*(\d+)/g)].map((match) => Number(match[1]))
  const values = device.length > 0
    ? device
    : [...text.matchAll(/"Renderer Utilization %"\s*=\s*(\d+)/g)].map((match) => Number(match[1]))
  if (values.length === 0) return null
  return clamp(Math.max(...values))
}

export function parseNvidiaSmi(text: string): number | null {
  const values = text
    .split(/\r?\n/)
    .map((line) => Number(line.trim()))
    .filter((value) => Number.isFinite(value))
  if (values.length === 0) return null
  return clamp(Math.max(...values))
}

async function linuxGpu(): Promise<number | null> {
  try {
    const { stdout } = await exec(
      "nvidia-smi",
      ["--query-gpu=utilization.gpu", "--format=csv,noheader,nounits"],
      { timeout: 1500 },
    )
    const value = parseNvidiaSmi(stdout)
    if (value !== null) return value
  } catch {
    // Try the DRM sysfs counters next.
  }
  try {
    const entries = await readdir("/sys/class/drm")
    let best: number | null = null
    for (const entry of entries) {
      if (!/^card\d+$/.test(entry)) continue
      try {
        const text = await readFile(`/sys/class/drm/${entry}/device/gpu_busy_percent`, "utf8")
        const value = Number(text.trim())
        if (!Number.isFinite(value)) continue
        best = best === null ? value : Math.max(best, value)
      } catch {
        // The card may not expose a busy counter.
      }
    }
    return best === null ? null : clamp(best)
  } catch {
    return null
  }
}

export async function gpuUsage(): Promise<number | null> {
  try {
    if (process.platform === "darwin") {
      const { stdout } = await exec(
        "/usr/sbin/ioreg",
        ["-r", "-d", "1", "-c", "IOAccelerator", "-w", "0"],
        { timeout: 2000, maxBuffer: 1024 * 1024 },
      )
      return parseMacGpu(stdout)
    }
    if (process.platform === "linux") return await linuxGpu()
    return null
  } catch {
    return null
  }
}
