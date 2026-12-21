import { cpus, hostname } from "node:os"
import { Plugin } from "@opencode/plugin"
import { createSampler } from "./metrics"
import { systemMemory } from "./memory"
import { gpuUsage } from "./gpu"
import { diskUsage } from "./disk"
import { powerReading, stopPowerMonitor } from "./power"
import { History, compact } from "./history"
import { Stats, type ChartPoint } from "./rpc"

let sampler = createSampler()
let owners = 0
let timer: ReturnType<typeof setInterval> | undefined
let history: History
let historyError: string | null = null
let diskPath: string | null = null

function textOption(value: unknown) {
  return typeof value === "string" && value.trim() ? value.trim() : null
}

function hubUrlOption(value: unknown) {
  const raw = textOption(value)
  if (!raw) return null
  try {
    const url = new URL(raw)
    if (url.protocol !== "http:" && url.protocol !== "https:") return null
    return url.toString().replace(/\/+$/, "")
  } catch {
    return null
  }
}

type HubPush = {
  hub: string
  machine: { id: string; label: string; platform: string; version: string; cores: number }
}

let hubPush: HubPush | null = null
let hubPushPending = false
let hubPushFailing = false

async function pushSample(hub: HubPush, sample: unknown) {
  if (hubPushPending) return
  hubPushPending = true
  try {
    const response = await fetch(`${hub.hub}/sample`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ machine: hub.machine, sample }),
      signal: AbortSignal.timeout(4000),
    })
    if (!response.ok) throw new Error(`HTTP ${response.status}`)
    if (hubPushFailing) console.info(`Stats: hub ${hub.hub} reachable again`)
    hubPushFailing = false
  } catch (error) {
    if (!hubPushFailing) console.warn(`Stats: could not push to hub ${hub.hub}: ${String(error)}`)
    hubPushFailing = true
  } finally {
    hubPushPending = false
  }
}

export default Plugin.define({
  id: "opencode-stats",
  async setup(ctx) {
    const options = ctx.options ?? {}
    const hub = hubUrlOption(options.hub ?? process.env.OPENCODE_STATS_HUB)
    const machineId = textOption(options.id) ?? hostname()
    const machineLabel = textOption(options.name) ?? machineId.replace(/\.local$/i, "")
    const nextPush: HubPush | null = hub
      ? {
        hub,
        machine: {
          id: machineId,
          label: machineLabel,
          platform: process.platform,
          version: ctx.app.version,
          cores: cpus().length,
        },
      }
      : null
    if (hubPush?.hub !== nextPush?.hub) hubPushFailing = false
    hubPush = nextPush
    if (owners++ === 0) {
      sampler = createSampler()
      const current = sampler
      history = new History(ctx.storage)
      historyError = null
      diskPath = null
      hubPushPending = false
      try {
        await history.init()
      } catch (error) {
        historyError = String(error)
      }
      let pending = false
      const collect = async () => {
        if (pending) return
        pending = true
        try {
          const [memory, gpu, disk] = await Promise.all([systemMemory(), gpuUsage(), diskUsage()])
          const power = powerReading()
          if (!owners || sampler !== current) return
          diskPath = disk?.path ?? null
          const sample = sampler.sample({
            gpu,
            memoryUsed: memory?.used ?? 0,
            memoryTotal: memory?.total ?? 0,
            diskUsed: disk?.used ?? 0,
            diskTotal: disk?.total ?? 0,
            cores: cpus().length,
            power: power.power,
            temperature: power.temperature,
          })
          if (hubPush) {
            void pushSample(hubPush, sample)
          }
          try {
            await history.record({
              time: sample.time,
              cpu: sample.cpu,
              gpu: sample.gpu ?? 0,
              memory: sample.memory,
              disk: sample.disk,
            })
            historyError = null
          } catch (error) {
            historyError = String(error)
          }
        } finally {
          pending = false
        }
      }
      timer = setInterval(collect, 2000)
      timer.unref()
      void collect()
    }

    await ctx.rpc.register(Stats, {
      info: async () => ({
        id: machineId,
        label: machineLabel,
        hub,
      }),
      resources: async () => sampler.samples.at(-1) ?? null,
      snapshot: async ({ minutes = 60 }) => {
        const now = Date.now()
        const from = now - minutes * 60_000
        const recent = sampler.samples.filter((point) => point.time >= from)
        let saved: ChartPoint[] = []
        try {
          saved = await history.read(from, now)
        } catch (error) {
          historyError = String(error)
        }
        const recentPoints = recent.map((sample) => ({
          time: sample.time,
          cpu: sample.cpu,
          gpu: sample.gpu ?? 0,
          memory: sample.memory,
          disk: sample.disk,
        }))
        return {
          host: hostname(),
          platform: process.platform,
          version: ctx.app.version,
          cores: cpus().length,
          uptime: process.uptime(),
          started: Date.now() - process.uptime() * 1000,
          latest: sampler.samples.at(-1) ?? null,
          samples: compact([
            ...saved.filter((point) => point.time + 60_000 <= (recent[0]?.time ?? now)),
            ...recentPoints,
          ]),
          historyError,
          diskPath,
        }
      },
    })

    return async () => {
      if (--owners !== 0) return
      clearInterval(timer)
      stopPowerMonitor()
      try {
        await history.flush()
      } catch (error) {
        console.error("Stats: could not save history", error)
      }
      sampler.samples.length = 0
      hubPush = null
    }
  },
})
