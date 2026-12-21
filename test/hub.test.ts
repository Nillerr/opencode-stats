import { describe, expect, test } from "bun:test"
import { createHub } from "../src/hub"

function sample(time: number, cpu = 20) {
  return {
    time,
    cpu,
    gpu: 10,
    memory: 40,
    disk: 70,
    memoryUsed: 8,
    memoryTotal: 16,
    diskUsed: 70,
    diskTotal: 100,
    cores: 10,
  }
}

function machine(id: string, label = id) {
  return { id, label, platform: "darwin", version: "2.6.6", cores: 10 }
}

async function call(hub: ReturnType<typeof createHub>, path: string, init?: RequestInit) {
  const response = await hub.fetch(new Request(`http://hub${path}`, init))
  return { status: response.status, body: await response.json() as any }
}

describe("stats hub", () => {
  test("records samples and serves live values", async () => {
    const hub = createHub({ dbPath: ":memory:" })
    const time = Date.now()
    const recorded = await call(hub, "/sample", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ machine: machine("m1", "mbp-m1"), sample: sample(time, 25) }),
    })
    expect(recorded.status).toBe(200)
    const live = await call(hub, "/live")
    expect(live.body.machines).toHaveLength(1)
    expect(live.body.machines[0].id).toBe("m1")
    expect(live.body.machines[0].label).toBe("mbp-m1")
    expect(live.body.machines[0].latest.cpu).toBe(25)
    expect(live.body.machines[0].latest.gpu).toBe(10)
    hub.close()
  })

  test("averages samples inside each minute and keeps recent raw points", async () => {
    const hub = createHub({ dbPath: ":memory:", recentCapacity: 1 })
    const base = Math.floor(Date.now() / 60_000) * 60_000
    const older = base - 10 * 60_000
    hub.record({ machine: machine("m1"), sample: sample(older + 1000, 10) })
    hub.record({ machine: machine("m1"), sample: sample(older + 2000, 30) })
    hub.record({ machine: machine("m1"), sample: sample(Date.now(), 50) })
    const response = await call(hub, "/history?minutes=15")
    expect(response.status).toBe(200)
    const points = response.body.machines[0].samples
    const saved = points.find((point: any) => point.time === older)
    expect(saved.cpu).toBeCloseTo(20)
    expect(points.at(-1).cpu).toBe(50)
    hub.close()
  })

  test("validates payloads and prunes old minutes", async () => {
    const hub = createHub({ dbPath: ":memory:", retentionDays: 1 })
    const invalid = await call(hub, "/sample", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ machine: machine("m1"), sample: { time: "bad" } }),
    })
    expect(invalid.status).toBe(400)
    const old = Date.now() - 8 * 24 * 60 * 60_000
    hub.record({ machine: machine("m1"), sample: sample(old, 10) })
    hub.prune()
    const response = await call(hub, "/history?minutes=10080")
    expect(response.body.machines[0].samples).toHaveLength(0)
    const health = await call(hub, "/health")
    expect(health.body).toEqual({ ok: true, machines: 1 })
    hub.close()
  })
})
