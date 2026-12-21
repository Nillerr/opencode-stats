import { describe, expect, test } from "bun:test"
import { cpuPercent, createSampler, machineTimes } from "../src/metrics"
import { linuxMemory, macMemory, systemMemory } from "../src/memory"
import { parseMacGpu, parseNvidiaSmi, gpuUsage } from "../src/gpu"
import { diskUsage } from "../src/disk"
import { parseMacmon } from "../src/power"
import { History, compact } from "../src/history"
import { ChartPoint, Sample, Snapshot } from "../src/rpc"

describe("CPU accounting", () => {
  test("uses deltas across all cores", () => {
    expect(cpuPercent({ busy: 100, total: 200 }, { busy: 150, total: 400 })).toBe(25)
    expect(cpuPercent({ busy: 100, total: 200 }, { busy: 100, total: 200 })).toBe(0)
    expect(cpuPercent({ busy: 100, total: 200 }, { busy: 50, total: 300 })).toBe(0)
  })

  test("reads real machine counters", () => {
    const times = machineTimes()
    expect(times.total).toBeGreaterThanOrEqual(times.busy)
    expect(times.busy).toBeGreaterThanOrEqual(0)
  })
})

test("samples host measurements and bounds history", () => {
  const sampler = createSampler(3)
  const measured = {
    gpu: 20,
    memoryUsed: 8 * 1024 ** 3,
    memoryTotal: 16 * 1024 ** 3,
    diskUsed: 92 * 1024 ** 3,
    diskTotal: 100 * 1024 ** 3,
    cores: 10,
    power: 28.4,
    temperature: 64.2,
  }
  Array.from({ length: 5 }, () => sampler.sample(measured))
  expect(sampler.samples).toHaveLength(3)
  sampler.samples.forEach((sample) => {
    expect(Sample.safeParse(sample).success).toBe(true)
    expect(sample.cpu).toBeGreaterThanOrEqual(0)
    expect(sample.cpu).toBeLessThanOrEqual(100)
    expect(sample.memory).toBeCloseTo(50)
    expect(sample.disk).toBeCloseTo(92)
    expect(sample.gpu).toBe(20)
    expect(sample.power).toBe(28.4)
    expect(sample.temperature).toBe(64.2)
  })
})

describe("memory parsers", () => {
  test("parses Linux MemTotal and MemAvailable", () => {
    const text = "MemTotal:       16000000 kB\nMemFree:         1000000 kB\nMemAvailable:    6000000 kB\n"
    expect(linuxMemory(text)).toEqual({ total: 16000000 * 1024, used: 10000000 * 1024 })
    expect(linuxMemory("MemTotal: 0 kB\nMemAvailable: 0 kB")).toBeNull()
  })

  test("parses macOS vm_stat pages", () => {
    const text = [
      "Mach Virtual Memory Statistics: (page size of 16384 bytes)",
      "Pages free: 1000.",
      "Pages active: 1000.",
      "Pages inactive: 1000.",
      "Pages speculative: 0.",
      "Pages wired down: 500.",
      "Pages purgeable: 100.",
      "File-backed pages: 1000.",
      "Anonymous pages: 4000.",
      "Pages occupied by compressor: 300.",
    ].join("\n")
    const total = 10000 * 16384
    const memory = macMemory(text, total)
    expect(memory).toEqual({ total, used: (4000 - 100 + 500 + 300) * 16384 })
    expect(macMemory("not vm_stat", total)).toBeNull()
  })
})

describe("GPU parsers", () => {
  test("reads Device Utilization from ioreg", () => {
    const text = '"PerformanceStatistics" = {"Device Utilization %"=34,"Renderer Utilization %"=30,"Alloc system memory"=1}'
    expect(parseMacGpu(text)).toBe(34)
    expect(parseMacGpu('"Renderer Utilization %"=12')).toBe(12)
    expect(parseMacGpu("no gpu")).toBeNull()
  })

  test("reads nvidia-smi output", () => {
    expect(parseNvidiaSmi("21\n45\n")).toBe(45)
    expect(parseNvidiaSmi("N/A")).toBeNull()
  })
})

test("RPC rejects malformed snapshots", () => {
  expect(Snapshot.safeParse({ host: "localhost", samples: [] }).success).toBe(false)
  expect(Sample.safeParse({ time: 1, cpu: 5, gpu: null, memory: 50, disk: 50, memoryUsed: 1, memoryTotal: 2, diskUsed: 1, diskTotal: 2, cores: 4, power: 12.5, temperature: 60 }).success).toBe(true)
})

describe("power parser", () => {
  test("reads system power and CPU temperature from macmon", () => {
    const line = JSON.stringify({ sys_power: 28.375, temp: { cpu_temp_avg: 64.285, gpu_temp_avg: 58.7 } })
    expect(parseMacmon(line)).toEqual({ power: 28.375, temperature: 64.285 })
  })

  test("keeps available fields and rejects junk", () => {
    expect(parseMacmon(JSON.stringify({ sys_power: 12, temp: { gpu_temp_avg: 50 } }))).toEqual({ power: 12, temperature: null })
    expect(parseMacmon(JSON.stringify({ sys_power: -1, temp: null }))).toBeNull()
    expect(parseMacmon("not json")).toBeNull()
  })
})

function testStorage() {
  const values = new Map<string, unknown>()
  return {
    values,
    async get(key: string) {
      return values.get(key)
    },
    async set(key: string, value: unknown) {
      values.set(key, value)
    },
    async remove(key: string) {
      values.delete(key)
    },
    async scan(input: { prefix: string; after?: string; limit: number }) {
      const keys = [...values.keys()].filter((key) => key.startsWith(input.prefix)).sort()
      const start = input.after ? keys.findIndex((key) => key > input.after!) : 0
      const entries = keys.slice(start < 0 ? keys.length : start, (start < 0 ? keys.length : start) + input.limit)
      return { entries: entries.map((key) => ({ key })) }
    },
  }
}

test("history averages minute samples and compacts long ranges", async () => {
  const storage = testStorage()
  const history = new History(storage)
  await history.init()
  const base = Math.floor(Date.now() / 60_000) * 60_000
  await history.record({ time: base + 1000, cpu: 10, gpu: 20, memory: 30, disk: 40 })
  await history.record({ time: base + 2000, cpu: 30, gpu: 40, memory: 50, disk: 60 })
  await history.flush()
  const saved = await history.read(base - 60_000, base + 120_000)
  expect(saved).toHaveLength(1)
  expect(saved[0].cpu).toBe(20)
  expect(saved[0].gpu).toBe(30)
  expect(saved[0].memory).toBe(40)
  expect(saved[0].disk).toBe(50)

  const points = Array.from({ length: 10 }, (_, index) => ({ time: index, cpu: index, gpu: 0, memory: 0, disk: 0 }))
  const compressed = compact(points, 4)
  expect(compressed).toHaveLength(4)
  expect(compressed[0].cpu).toBe(1)
  expect(compressed[3].cpu).toBe(9)
})

test("real collectors answer on this machine", async () => {
  const memory = await systemMemory()
  expect(memory).not.toBeNull()
  expect(memory!.total).toBeGreaterThan(0)
  expect(memory!.used).toBeGreaterThanOrEqual(0)
  expect(memory!.used).toBeLessThanOrEqual(memory!.total)
  const disk = await diskUsage()
  expect(disk).not.toBeNull()
  expect(disk!.total).toBeGreaterThan(0)
  expect(disk!.used).toBeGreaterThanOrEqual(0)
  const gpu = await gpuUsage()
  expect(gpu === null || (gpu >= 0 && gpu <= 100)).toBe(true)
  if (process.platform === "darwin") expect(gpu).not.toBeNull()
})
