# opencode-stats

CPU, GPU, memory and disk for this computer and every connected OpenCode server in one panel.

![Stats panel showing This computer and M4 with live bars and history charts](docs/screenshot.png)

The package ships two halves:

- A server plugin (`opencode-stats`) samples whole-host resources every 2 seconds, keeps the latest samples in memory and minute averages in plugin storage for 7 days. It exposes the `opencode-stats` RPC with `resources` and `snapshot` methods.
- A Rune plugin (`stats-rune`) draws a header chip for the active session's server, a Stats panel with one row per ready server, and history charts for CPU, GPU, memory and disk across `5m`, `15m`, `1h`, `24h` and `7d`.

## Install

Add the package to `plugins` in `opencode.jsonc` on each machine that runs OpenCode, including remote servers:

```jsonc
"plugins": [
  "github:Nillerr/opencode-stats#semver:^0.1.10"
]
```

Or run:

```sh
opencode plugin add "github:Nillerr/opencode-stats#semver:^0.1.10"
```

Restart OpenCode Desktop and every `opencode serve` server, then approve the Stats plugin in Desktop when prompted.

## Use

- Click the CPU/GPU chip in a session header.
- Run `/stats` or "Stats: Open panel".
- The Stats panel shows a row for This computer and each connected server. A server that does not run the server plugin shows an install hint in its row.
- Live percentages animate changed digits where the host supports it, and bar fills tween between samples unless reduced motion is on.
- History shows CPU, GPU, Memory and Disk side by side for each server. Each machine has its own accordion, open by default, with a Collapse all / Expand all toggle beside the range selector.
- The range selector picks the chart window (`5m`, `15m`, `1h`, `24h`, `7d`). Switching ranges keeps the current charts visible until the new snapshot arrives. CPU and GPU plot the peak of each bucket; memory and disk plot the average.

## Readings

| Metric | macOS | Linux | Windows |
| --- | --- | --- | --- |
| CPU | `os.cpus()` deltas | `os.cpus()` deltas | `os.cpus()` deltas |
| GPU | `ioreg` IOAccelerator utilization | `nvidia-smi`, then DRM `gpu_busy_percent` | — |
| Memory | `vm_stat` and `hw.memsize` | `/proc/meminfo` | CIM memory counters |
| Disk | `/System/Volumes/Data` | `/` | working drive |

GPU shows `—` where no supported counter exists.

## Develop

```sh
bun install
bun test
bunx tsc --noEmit
```

The Rune plugin lives in `rune/opencode-stats`. `src/history.ts` adapts the minute-bucketed storage from [`dbpolito/opencode-server-stats`](https://github.com/dbpolito/opencode-server-stats); see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
