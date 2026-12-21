import { Rpc } from "@opencode/plugin/rpc"
import { z } from "zod"

export const ChartPoint = z.object({
  time: z.number(),
  cpu: z.number(),
  gpu: z.number(),
  memory: z.number(),
  disk: z.number(),
})

export const Sample = z.object({
  time: z.number(),
  cpu: z.number(),
  gpu: z.number().nullable(),
  memory: z.number(),
  disk: z.number(),
  memoryUsed: z.number(),
  memoryTotal: z.number(),
  diskUsed: z.number(),
  diskTotal: z.number(),
  cores: z.number(),
  power: z.number().nullable(),
  temperature: z.number().nullable(),
})

export const Snapshot = z.object({
  host: z.string(),
  platform: z.string(),
  version: z.string(),
  cores: z.number(),
  uptime: z.number(),
  started: z.number(),
  latest: Sample.nullable(),
  samples: z.array(ChartPoint),
  historyError: z.string().nullable(),
  diskPath: z.string().nullable(),
})

export const Info = z.object({
  id: z.string(),
  label: z.string(),
  hub: z.string().nullable(),
})

export type ChartPoint = z.infer<typeof ChartPoint>
export type Sample = z.infer<typeof Sample>
export type Snapshot = z.infer<typeof Snapshot>
export type Info = z.infer<typeof Info>

export const Stats = Rpc.define({
  id: "opencode-stats",
  methods: {
    info: {
      input: z.object({}),
      output: Info,
    },
    snapshot: {
      input: z.object({ minutes: z.number().int().min(1).max(43200).optional() }),
      output: Snapshot,
    },
    resources: {
      input: z.object({}),
      output: Sample.nullable(),
    },
  },
  events: {},
})
