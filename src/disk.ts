import { statfs } from "node:fs/promises"

export type Disk = {
  path: string
  total: number
  used: number
  available: number
}

function candidates() {
  if (process.platform === "darwin") return ["/System/Volumes/Data", "/"]
  if (process.platform === "win32") return [process.cwd()]
  return ["/"]
}

export async function diskUsage(): Promise<Disk | null> {
  for (const path of candidates()) {
    try {
      const stats = await statfs(path)
      const total = stats.blocks * stats.bsize
      if (!(total > 0)) continue
      return {
        path,
        total,
        used: (stats.blocks - stats.bfree) * stats.bsize,
        available: stats.bavail * stats.bsize,
      }
    } catch {
      // Try the next mount.
    }
  }
  return null
}
