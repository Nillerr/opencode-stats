# opencode-stats

CPU, GPU, memory and disk for this computer and every connected machine in one panel.

![Stats panel showing two machines with live bars and history charts](docs/screenshot.png)

The package ships three parts:

- A server plugin (`opencode-stats`) samples whole-host resources every 2 seconds. It keeps the latest samples in memory, minute averages in plugin storage for 7 days, and exposes the `opencode-stats` RPC with `info`, `resources` and `snapshot` methods.
- A hub (`hub/`) written in Rust receives samples from every machine, keeps the latest value per machine, a raw ring buffer for recent history and minute averages in SQLite for 7 days, then serves `/live` and `/history?minutes=N`.
- A Rune plugin (`stats-rune`) reads the hub URL and local machine id from the local server's `info` RPC, polls `/live` every 2 seconds and `/history` every 10 seconds, and draws the header chip, the Stats panel with one row per machine and four history charts per machine across `5m`, `15m`, `1h`, `24h` and `7d`.

With no hub configured, the Rune plugin falls back to calling each connected server's `resources` and `snapshot` RPCs directly.

## Install

Add the package to `plugins` in `opencode.jsonc` on every machine that runs OpenCode, pointing at the hub:

```jsonc
"plugins": [
  {
    "package": "github:Nillerr/opencode-stats#semver:^0.1.31",
    "options": { "hub": "https://hub.example.com:49375" }
  }
]
```

The server plugin accepts `name` to override the machine label shown in the panel and `id` to override the hostname used as the machine key.

### Run the hub

Build and run the Rust hub on one always-on machine:

```sh
cargo build --release --manifest-path hub/Cargo.toml
./hub/target/release/opencode-stats-hub
```

It listens on `127.0.0.1:8381` and stores SQLite data in `~/.local/share/opencode-stats-hub/hub.sqlite`. Expose it privately, for example through Tailscale Serve:

```sh
tailscale serve --bg --https=49375 http://127.0.0.1:8381
```

Environment variables: `OPENCODE_STATS_HUB_PORT`, `OPENCODE_STATS_HUB_HOST`, `OPENCODE_STATS_HUB_DB`. Set `OPENCODE_STATS_HUB_HOST` to bind another interface, such as a private overlay network address.

Restart OpenCode Desktop and every `opencode serve` server, then approve the Stats plugin in Desktop when prompted. The Rune plugin requests the `network` and `server-rpc` capabilities.

## Use

- Click the CPU/memory chip in a session header.
- Run `/stats` or "Stats: Open panel".
- The Stats panel shows a row for each machine pushing samples to the hub, labeled by its hostname, with current power and CPU temperature at the right end of the row. A machine that stopped pushing shows its last sample with a "Last seen" note.
- Live percentages animate changed digits where the host supports it, and the smooth live bars tween between samples unless reduced motion is on. The History header dropdowns switch the charts between Raw (raw samples) and Curved (resampled curves) and the time window. Both chart styles omit axis labels and grid lines.
- History shows CPU, GPU, Memory and Disk side by side for each machine. Each machine has its own accordion, open by default, with a Collapse all / Expand all toggle at the right end of the History header. Graphs keep their fixed size and stay visible while empty or collecting.
- The range selector picks the chart window (`5m`, `15m`, `1h`, `24h`, `7d`). Switching ranges keeps the current charts visible until the new snapshot arrives. CPU and GPU plot the peak of each bucket; memory and disk plot the average.

## Hub API

- `POST /sample` with `{ machine: { id, label, platform, version, cores }, sample }`.
- `GET /live` returns each machine's metadata and latest sample.
- `GET /history?minutes=15` returns each machine's chart points for the window.
- `GET /health` returns `{ ok: true, machines }`.

The hub has no authentication of its own and binds to loopback; keep it behind a private tunnel or authenticated proxy.

## Readings

| Metric | macOS | Linux | Windows |
| --- | --- | --- | --- |
| CPU | `os.cpus()` deltas | `os.cpus()` deltas | `os.cpus()` deltas |
| GPU | `ioreg` IOAccelerator utilization | `nvidia-smi`, then DRM `gpu_busy_percent` | — |
| Memory | `vm_stat` and `hw.memsize` | `/proc/meminfo` | CIM memory counters |
| Disk | `/System/Volumes/Data` | `/` | working drive |
| Power | `macmon` system power | — | — |
| Temperature | `macmon` CPU temperature | — | — |

GPU shows `—` where no supported counter exists. Power and temperature stay hidden until a reading arrives. `macmon` is optional; install it with `brew install macmon` to show power and temperature on Apple Silicon.

## Develop

```sh
bun install
bun test
bunx tsc --noEmit
cargo test --manifest-path hub/Cargo.toml
```

The Rune plugin lives in `rune/opencode-stats`. `src/history.ts` adapts the minute-bucketed storage from [`dbpolito/opencode-server-stats`](https://github.com/dbpolito/opencode-server-stats); see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
