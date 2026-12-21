import { cpus } from "node:os"
import type { Sample } from "./rpc"

type Times = { busy: number; total: number }

export type Measurement = {
  gpu: number | null
  memoryUsed: number
  memoryTotal: number
  diskUsed: number
  diskTotal: number
  cores: number
  power: number | null
  temperature: number | null
}

export function machineTimes(): Times {
  return cpus().reduce(
    (sum, cpu) => {
      const total = Object.values(cpu.times).reduce((a, b) => a + b, 0)
      return { total: sum.total + total, busy: sum.busy + total - cpu.times.idle }
    },
    { total: 0, busy: 0 },
  )
}

export function cpuPercent(previous: Times, current: Times) {
  const elapsed = current.total - previous.total
  return elapsed > 0 ? Math.max(0, Math.min(100, ((current.busy - previous.busy) / elapsed) * 100)) : 0
}

export function createSampler(capacity = 1800) {
  const samples: Sample[] = []
  let previous = { time: performance.now(), machine: machineTimes() }
  return {
    samples,
    sample(measured: Measurement): Sample {
      const now = { time: performance.now(), machine: machineTimes() }
      const cpu = cpuPercent(previous.machine, now.machine)
      previous = now
      const memory = measured.memoryTotal > 0 ? Math.min(100, Math.max(0, (measured.memoryUsed / measured.memoryTotal) * 100)) : 0
      const disk = measured.diskTotal > 0 ? Math.min(100, Math.max(0, (measured.diskUsed / measured.diskTotal) * 100)) : 0
      const sample: Sample = {
        time: Date.now(),
        cpu,
        gpu: measured.gpu === null ? null : Math.min(100, Math.max(0, measured.gpu)),
        memory,
        disk,
        memoryUsed: measured.memoryUsed,
        memoryTotal: measured.memoryTotal,
        diskUsed: measured.diskUsed,
        diskTotal: measured.diskTotal,
        cores: measured.cores,
        power: measured.power,
        temperature: measured.temperature,
      }
      samples.push(sample)
      if (samples.length > capacity) samples.splice(0, samples.length - capacity)
      return sample
    },
  }
}
