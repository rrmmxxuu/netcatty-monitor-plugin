<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/plugin-icon-dark.svg">
    <source media="(prefers-color-scheme: light)" srcset="assets/plugin-icon-light.svg">
    <img src="assets/plugin-icon-light.svg" alt="Netcatty Monitor" width="84" height="84">
  </picture>
</p>

<h1 align="center">Netcatty Monitor</h1>

<p align="center">
  <strong>Agentless SSH server fleet observability &amp; operations workbench built natively for Netcatty's Host-Rendered Plugin Platform.</strong>
</p>

<p align="center">
  <a href="https://github.com/binaricat/netcatty-monitor-plugin/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/binaricat/netcatty-monitor-plugin/ci.yml?branch=main&style=flat-square&label=CI&color=10b981" alt="CI Status"></a>
  <img src="https://img.shields.io/badge/version-v0.2.10-0ea5e9?style=flat-square" alt="Version v0.2.10">
  <img src="https://img.shields.io/badge/Netcatty%20Plugin-Host--Rendered-334155?style=flat-square" alt="Netcatty Host-Rendered Plugin">
  <img src="https://img.shields.io/badge/sandbox-browserOnly-10b981?style=flat-square" alt="Sandbox browserOnly">
  <img src="https://img.shields.io/badge/i18n-EN%20%7C%20%E7%AE%80%E4%BD%93%E4%B8%AD%E6%96%87-475569?style=flat-square" alt="EN | 简体中文">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-GPL--3.0--or--later-64748b?style=flat-square" alt="License GPL-3.0-or-later"></a>
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/monitor-fleet-dark.webp">
    <source media="(prefers-color-scheme: light)" srcset="docs/screenshots/monitor-compare-light.webp">
    <img src="docs/screenshots/monitor-fleet-dark.webp" alt="Netcatty Monitor Workbench" width="100%">
  </picture>
</p>

<p align="center">
  Zero Remote Agents · 4 Fleet Views (Cards · Table · Wallboard · Compare) · Linux CPU Breakdown &amp; PSI · Storage Inodes &amp; IOPS · Network Drops &amp; TCP Retransmits · GPU &amp; Thermals · Processes · systemd / Docker / Podman Controls &amp; Log Tails · Listening Ports &amp; Security Audit · Hysteresis Alerts &amp; Live Vault Sidebar Badge · RDP / VNC Reachability Probes
</p>

---

## Install in Netcatty

1. Open **Netcatty → Settings → Plugins → Install from GitHub** and enter:
   ```text
   binaricat/netcatty-monitor-plugin
   ```
2. Or download `netcatty-monitor-0.2.10.ncpkg` from the [latest GitHub Release](https://github.com/binaricat/netcatty-monitor-plugin/releases/latest) and import it via **Settings → Plugins → Manage → Import**.

---

## Highlights (`v0.2.0`)

- **100% Agentless & Browser-Sandbox Isolated (`main.browser`)** — Runs entirely inside Netcatty's ordinary offline browser plugin sandbox using host-rendered React UI (`@netcatty/plugin-sdk/host-react`), zero iframes, zero inline `<svg>`/`<canvas>`, and zero remote agents to deploy. Reuses Netcatty Vault's pooled SSH connections and durable host bindings without ever exposing host credentials.
- **4 Fleet View Modes**:
  - **Cards**: Calm Netcatty-native host cards with live CPU/Memory sparklines, disk & IOPS bars, network throughput, GPU/Reboot indicators, health scores, and one-click jump to **Terminal**, **SFTP**, or **Remote Desktop** (RDP/VNC).
  - **Table**: Virtualized fleet inventory via `PluginDataGrid` with customizable columns (including IOPS, Packet Drops, GPU, Load, Uptime, Latency, and Tags).
  - **Wallboard (NOC)**: High-density compact status tiles built for scanning large fleets at a glance.
  - **Compare Mode**: Overlay **2–6 hosts** simultaneously across 5 synchronized `PluginMetricChart` panels (CPU, Memory, Network, Disk I/O, Latency) plus a sortable side-by-side KPI grid.
- **Deep Multi-OS Telemetry**:
  - **Linux**: 1-decimal CPU breakdown (`user` / `system` / `iowait` / `steal` / `idle`), context switches/s, interrupts/s, runnable/blocked threads, color-coded Per-Core Heatmap; `MemAvailable` + Active/Slab memory + **Linux PSI** (`/proc/pressure/{cpu,memory,io}`); storage **Inodes** (`df -iP`), LVM/RAID/NVMe/VirtIO Read/Write **IOPS**, `%util`, Queue Depth, and system-mount grouping with >80% auto-expand alerts; network packet rates (`pps`), RX/TX errors & drops/s, **TCP Retransmits/s**; NVIDIA/AMD GPU stats & thermal sensors; Open FDs, active users, and multi-distro pending reboot detection.
  - **macOS, FreeBSD / OpenBSD / NetBSD & Windows-OpenSSH** use native telemetry (`top`/`iostat`/`lsof`/`launchctl` on macOS, `swapinfo`/`service` on BSD, Win32 APIs on Windows), plus **RDP / VNC TCP + banner reachability probes** via `vault.probeHost`.
- **Operational Workbench Tabs** (active-tab-only polling):
  - **Overview**: Symmetrical 2×2 multi-series charts, Session Uptime % & transfer counters, customizable widget visibility (`PluginPopover`, persisted per user), `1m / 5m / 15m / 30m / 1h` time windows, and one-click **JSON** & **Markdown** diagnostics export.
  - **Processes**: Top-5 CPU & Memory strip, state filter (`All` / `Running` / `Sleeping` / `Zombie`), Pause/Resume toggle, stable PID selection, and `ui.confirm`-gated `SIGHUP` / `SIGTERM` / `SIGKILL`.
  - **Services & Containers**: `systemd` / `launchd` / OpenRC / BSD / Windows services + Docker/Podman containers with live `docker/podman stats` (CPU/Mem/Net/Block I/O), confirm-gated lifecycle actions, and host-rendered **`PluginCodeEditor`** logs with tail/priority/keyword filtering & System Logs (`journald` / `dmesg` / `syslog` / macOS `log`).
  - **Network & Ports + Diagnostics & Audit**: Sortable TCP/UDP ports (`ss` / `netstat` / `lsof` / Windows), socket states, on-demand `ping` / DNS / Interfaces toolkit, 1-click Full Host Diagnostic Report, plus Open FDs, pending package updates (`apt`/`dnf`/`apk`/`pacman`/`brew`), timers/cron, SMART health, and recent logins.
  - **Custom Health Checks & Session SLA**: Per-host HTTP(S), TCP port, and Process/Service endpoint checks persisted in plugin storage alongside live Session Uptime %.
  - **Alerts, Silences & Panel Overrides**: Persisted alert timeline & acks, warning/critical thresholds (including Swap, IOwait, Inodes, `drops/sec`, Failed Services, Container Down) with hysteresis, `15m / 1h / 24h` Mute/Silence rules, per-panel threshold overrides, and live Netcatty Vault sidebar badge (`views.setBadge`).
- **Full Bilingual UI (English & 简体中文)** — Adapts automatically to Netcatty's locale and Midnight Dark / Snow Light themes.

### Windows OpenSSH support

Windows 10 version 1809 and later, Windows 11, and Windows Server 2019, 2022, and 2025 are supported with Microsoft OpenSSH. The SSH `DefaultShell` can be `cmd.exe`, Windows PowerShell, or `pwsh`. The collector runs with a standard user account and requires PowerShell Full Language Mode.

Windows 7, Windows 8.1, Windows Server 2016 and earlier, third-party SSH servers, WSL or Git Bash as the default shell, and configurations that restrict PowerShell through Constrained Language Mode, AppLocker, or JEA are outside the support scope. Windows polling has a 10-second minimum. Disk I/O, PSI, and load averages are unavailable on Windows.

On Windows, NVIDIA GPU utilization, VRAM, temperature, and power are available to any account with `nvidia-smi`. For other adapters, including NVIDIA cards without `nvidia-smi`, administrator accounts can collect 3D utilization and GPU memory through performance counters. These counters provide no GPU temperature or power. Verified on Intel UHD/HD and AMD Radeon integrated GPUs; discrete AMD cards are untested.

---

## Screenshots

| Fleet Overview (Midnight Dark) | Host Deep Telemetry (Midnight Dark) |
| --- | --- |
| ![Fleet Overview Dark](docs/screenshots/monitor-fleet-dark.webp) | ![Host Telemetry Dark](docs/screenshots/monitor-telemetry-dark.webp) |

| Services & Containers Workbench (Midnight Dark) | Multi-Host Compare View (Snow Light) |
| --- | --- |
| ![Services & Containers Dark](docs/screenshots/monitor-ops-dark.webp) | ![Multi-Host Compare Light](docs/screenshots/monitor-compare-light.webp) |

---

## Build, Test & Package

Node `>=22` and npm are required. Vendored `@netcatty/plugin-{contract,sdk,cli}` snapshots and pinned stylesheet policy live in `vendor/`.

```sh
shasum -a 256 -c vendor/SHA256SUMS
npm ci --ignore-scripts
npm run lint
npm test
npm run pack
npm run validate
```

The packaged plugin is written to `dist/netcatty-monitor-0.2.10.ncpkg` alongside `dist/SHA256SUMS`.
After editing `src/domain/windows/stats.ps1`, run `npm run generate:windows-stats` to update the bundled sampler.

---

## Security & Licenses

- Runs strictly as a **browser-only** Netcatty plugin (`main.browser: "browser.js"`). All SSH host executions (`vault.hostExec`), TCP reachability probes (`vault.probeHost`), host metadata resolution (`vault.metadata`), native confirmation/save dialogs (`ui.interact`), and clipboard writes are mediated and user-approved by the Netcatty host without exposing SSH keys or passwords.
- Service/container names and PIDs are strictly allowlist-validated before command construction, and all mutating process/service/container actions require explicit user confirmation.
- Plugin source code and vendored Netcatty SDK/contract/CLI snapshots are licensed under **GPL-3.0-or-later**. See [LICENSE](LICENSE), [NOTICE](NOTICE), and [SECURITY.md](SECURITY.md).
