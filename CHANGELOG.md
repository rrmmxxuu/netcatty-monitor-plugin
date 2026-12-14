# Changelog

## 0.2.10

- The host detail view refreshes GPU utilization and VRAM at the poll interval (at least every 5 s) instead of every
  15 s. Other hosts keep the 15 s cadence. On Windows this applies to `nvidia-smi`; Windows hosts poll at most every
  10 s, and performance-counter GPUs stay at 30 s.

## 0.2.9

- On Windows, any account can collect NVIDIA GPU utilization, VRAM, temperature, and power when `nvidia-smi` is
  available. Administrator accounts can collect 3D utilization and GPU memory for other adapters through performance
  counters. The counters provide no temperature or power. Verified on Intel UHD/HD and AMD Radeon integrated GPUs; discrete AMD cards are untested.
- The Linux AMD fallback collects utilization, VRAM, temperature, and power from every supported AMD card.
- GPU cards show utilization and VRAM history above per-core CPU usage. Thermal sensors have their own panel below.

## 0.2.8

- Windows hosts whose Netcatty OS tag is still the default "linux" now fall back to the Windows sampler when the
  POSIX probe returns nothing (a PowerShell/pwsh DefaultShell reports its parse error only on stderr), instead of
  failing with "Empty telemetry response".

## 0.2.7

- Windows OpenSSH hosts: stats, processes, services, ports, audit, logs, network tools and health checks now work
  whatever the host's DefaultShell is (cmd, Windows PowerShell or pwsh): every Windows command runs through
  `powershell.exe -EncodedCommand`, and the stats sampler is gzip-packed to stay under cmd's 8191-character limit.
- Windows collectors no longer use CIM/WMI or performance counters, so standard (non-admin) accounts get CPU,
  memory, disk, network, processes and ports; services and system logs show a clear "requires administrator" message.
- Windows process list reports real CPU % (two snapshots ~500 ms apart) instead of cumulative CPU seconds.
- Windows ping output is UTF-8 on CJK hosts; logged-in user logon times are parsed correctly.
- Windows hosts poll at most every 10 s; hosts tagged as Windows skip the POSIX probe.

## 0.2.6

### SDK & Runtime Maintenance
- **Refreshed vendored Netcatty plugin SDK/contract/CLI snapshots (`0.1.0-internal.1`) to Netcatty `#4616`** (`960cc05219ae5480ee7b9054042156f36468f760`):
  - `hostDom` now omits unchanged CSS after sequence 1 on `host-ui.update` when the host advertises `supportsOptionalCss` (legacy hosts still receive CSS on every update), reducing view update payload sizes.
  - `hostDom` now advances its update sequence number only after `postMessage` succeeds.

## 0.2.5

### UI Fixes
- **Eliminated the gap and double divider between the sidebar and main workspace**:
  - Removed the duplicate `border-right` on `.nm-sidebar` and collapsed the horizontal `[data-split-handle]` layout track to `1px` while preserving a 7px drag hit area via `::after`.
- **Aligned left sidebar header and right topbar heights**:
  - Unified both headers on a shared `48px` height (`--plugin-header-h: 48px`) so the horizontal header divider stays flush across the sidebar and main canvas.

## 0.2.4

### Bug Fixes
- **Fixed host detail top header and tab bar disappearing when switching tabs**:
  - Updated vendored `@netcatty/plugin-sdk`, `@netcatty/plugin-contract`, and `@netcatty/plugin-cli` snapshots to the mirror + LIS diffing `hostDom` runtime from Netcatty `#4590`.
  - Previously, switching lazy `<Suspense>` tabs in `HostWorkbench` (such as Health Checks, Processes, Services, Ports, or Alerts) could cause the legacy `@remote-dom/core` `RemoteMutationObserver` to compute wrong sibling removal indices and drop `<header class="nm-topbar">` and `<nav class="nm-tabs">`.

## 0.2.3

### Bug Fixes
- **Fixed plugin crash and isolation when adding a Vault host** (#1, #2):
  - Confirming a host selection from the top-right Add Host action or the in-plugin Vault host picker could fail with the host wire error `Plugin wire values must be JSON values` (`jsonBoundary`), return the user to the Vault page, and isolate the plugin after retries.
  - `mapVaultMetadata` previously wrote optional Vault host fields (`hostname`, `port`, `username`, `group`, `notes`, `os`) even when they were `undefined`. Because the host's `assertPluginJsonValue` rejects `undefined` properties instead of dropping them like `JSON.stringify`, the storage write failed and triggered plugin isolation.
  - Optional unset metadata keys are now omitted in `mapVaultMetadata`, and plugin storage writes are normalized through `toWireJson` so `undefined` and non-JSON values never reach the host.

## 0.2.0

### Wave 1 — Correctness, Security, Cross-OS & UX Fixes
- **Shell Collectors & Cross-OS Accuracy**:
  - Fixed POSIX shell syntax bugs in `buildProcessesCommand()` and `buildPortsCommand()` and added an automated `/bin/sh -n` syntax gate covering every POSIX command builder.
  - Added Alpine/BusyBox `ps` and `df -i` fallbacks, Windows PowerShell branches for Processes, Services, Ports, and System Audit, and prevented Windows `$null` WMI CPU readings from being faked as `0%`.
  - Switched Linux memory calculation to `/proc/meminfo` `MemAvailable` (with pre-3.14 fallback), preserved 1-decimal Linux CPU precision, and eliminated fake first-sample `0%` per-core bars (`cpuPerCore: []` until delta exists).
  - Extended Linux Disk I/O to cover LVM (`dm-*`), RAID (`md*`), NVMe, and VirtIO devices without requiring `$d/device`, tolerated hot-plugged device count changes in `diskIoRates()`, handled spaces in mount points, captured `primaryNow` before secondary disk commands, and throttled Linux disk/inode execs to every 15s.
  - Upgraded macOS telemetry (`top -l 2 -n 0 -s 0` CPU breakdown, `iostat -I -d -K` disk I/O, `kern.num_files`/`kern.maxfiles`, virtual interface filtering, APFS system volume deduplication, `lsof` TCP/UDP port inspection) and FreeBSD/OpenBSD/NetBSD telemetry (true `osFamily`, FreeBSD `swapinfo -k`, OpenBSD/NetBSD real free memory and integer `kern.boottime`).
  - Checked `journalctl` exit status in System Audit so non-root permission errors report `--` instead of fake `0` failed logins; added multi-distro reboot detection (`needs-restarting -r`, `/var/run/reboot-required`, `/run/reboot-required`).
  - Hardened service/container/network target allowlists to reject leading `-` option injection, added `--` separators, and used `SYSTEMCTL_PAGER= systemctl --no-ask-password` to prevent non-root polkit TTY hangs.
- **Engine, Probing & Alert Persistence**:
  - Surfaced non-zero `exitCode`/stderr errors cleanly in active-tab operational probes instead of silently swallowing failures.
  - Omitted `port` by default on `vault.probeHost()` so the host uses its authoritative Vault port; fixed RDP/VNC table action bar detection before first probe completes.
  - Normalized `netDrops` alerts to `drops/sec`, enforced `critical >= warning` in `normalizeAlertThresholds()`, respected hysteresis in `setThresholds()`, resolved alerts for removed hosts/panel switches, scoped single-host `Ack All` & `Clear Resolved`, wired `failedServices` and `containerDown` alerts, and added editable Swap warning/critical rules.
  - Persisted alerts, acknowledgements, alert mutes, custom health checks, and `activePanelId` in `context.storage`; fixed alert badge counts and warning/critical tones across sidebar and host tabs.
- **UI & Ops Safety**:
  - Replaced unstable integer `selectedIdx` with stable keys (`selectedPid`, `selectedUnit`, `selectedContainerKey`, `selectedHostId`) across Processes, Services/Containers, and Fleet Table.
  - Unified native `ui.confirm` gating for Process Signals, Service/Container actions, and Panel Deletion, with complete cleanup of orphaned catalog/pin/compare/alert/binding entries.
  - Wired working `sort` + `onSortChange` on Compare, Services, Containers, Ports, and numeric sorting in Fleet Table; added dedicated Disk I/O and Latency charts in Compare View (5 charts total); added Remove Host controls to Card and Wallboard views; added a 2-second ticker for live Stale detection and relative timestamps; added toast/pill feedback on Copy and JSON/MD exports; guarded Process tab auto-refresh with an in-flight ref and Pause/Resume toggle; escaped `|` in Markdown tables.

### Wave 2 — Agentless Competitive Upgrades
- **Host `PluginCodeEditor` Log Viewer & System Logs**: Upgraded `ServicesTab` logs to read-only Monaco `PluginCodeEditor` with line numbers, word wrap, tail size selector (`50 / 120 / 500`), priority filter (`all / warn / err`), live keyword filter, refresh, `Copy Logs`, and dedicated System Logs (`journald`, `dmesg`, `syslog`, macOS `log show`).
- **Container Live Resource Stats & Cross-OS Services**: Added `docker stats --no-stream` / `podman stats --no-stream` CPU %, Mem Usage/%, Net I/O, and Block I/O columns plus macOS `launchctl`, Alpine OpenRC `rc-status`, FreeBSD `service -e`, and Windows `Get-Service` discovery.
- **Custom Endpoint Health Checks & Session SLA**: Added per-host configurable HTTP(S), TCP port, and Process/Service checks (strictly shell-validated and persisted in `context.storage`), plus live Session Uptime % and cumulative session RX/TX transfer stats.
- **Expanded System & Security Audit**: Added on-demand upgradable package counts (`apt`, `dnf`, `apk`, `pacman`, `brew`), scheduled tasks (`systemctl list-timers` + `crontab -l`), optional non-sudo SMART storage health, and network interface IP summaries.
- **Network Diagnostics Toolkit & Per-Panel Alert Overrides**: Added strictly validated on-demand `ping`, DNS lookup, and interface address inspection in `PortsTab` with 1-click Full Host Diagnostic Markdown export, plus optional per-panel alert threshold overrides and `15m / 1h / 24h` Alert Mute/Silence rules.

## 0.1.0

- Initial standalone release of **Netcatty Monitor** (`com.binaricat.netcatty-monitor`) for Netcatty's Host-Rendered Plugin Platform (`main.browser`).
- **Fleet Overview**: 4 view modes (`Cards`, `Table`, `Wallboard / NOC`, `Compare` 2–6 hosts), unified 6-icon KPI strip, `1m/5m/15m/30m/1h` windows, pinned hosts, customizable table columns, one-click Terminal / SFTP / Remote Desktop actions, and JSON / Markdown diagnostics export.
- **Deep Telemetry**: Linux CPU breakdown (`user`/`sys`/`iowait`/`steal`), `ctxt/s`/`intr/s`/`run`/`blk`, Active/Slab memory + Linux PSI, storage inodes + Read/Write IOPS + `%util` + Queue Depth, network `pps`/errors/drops + TCP retransmits/s, NVIDIA/AMD GPU + thermals, Open FDs, active users, pending reboot; plus macOS, FreeBSD/OpenBSD/NetBSD, Windows-OpenSSH, and RDP/VNC reachability probes (`vault.probeHost`).
- **Operational Tabs**: Live Processes (Top-5 strip, state filters, confirm-gated `SIGHUP`/`SIGTERM`/`SIGKILL`), `systemd` + Docker/Podman Services & Containers (confirm-gated `start`/`stop`/`restart`/`reload` + live log tail), Network & Ports + System Security Audit, and Hysteresis Alert Engine (`consecutivePolls=2`) with live Vault sidebar badge (`views.setBadge`).
- **Design & Assets**: Flat zero-gradient dual-theme Netcatty Cat-Mascot Monitor brand icons (`assets/plugin-icon-{light,dark}.{svg,png}`), 6 crisp Lucide-style KPI icons (`assets/ui/*.svg`), and Netcatty-native calm 0px-card stylesheet.
