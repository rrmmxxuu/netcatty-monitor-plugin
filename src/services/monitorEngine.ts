import {
  applyAlertHysteresis,
  DEFAULT_ALERT_THRESHOLDS,
  evaluateHostHealth,
  evaluateServiceAndContainerViolations,
  mergeAlertFeed,
} from '../domain/alerts';
import {
  buildContainerActionCommand,
  buildContainerLogsCommand,
  buildDnsLookupCommand,
  buildGpuProbeCommand,
  buildInterfacesCommand,
  buildLinuxDiskCommand,
  buildPingCommand,
  buildPortsCommand,
  buildPrimaryStatsCommand,
  buildProcessSignalCommand,
  buildProcessesCommand,
  buildServiceActionCommand,
  buildServiceLogsCommand,
  buildServicesAndContainersCommand,
  buildSystemAuditCommand,
  buildSystemLogsCommand,
  buildWindowsGenericGpuCommand,
  buildWindowsGpuCommand,
  buildWindowsStatsCommand,
  type SafeContainerAction,
  type SafeProcessSignal,
  type SafeServiceAction,
} from '../domain/collectors';
import { formatMemoryPercent } from '../domain/formatting';
import { buildWindowsGpuPayload, mergeWindowsGpuStats, parseGpuStats, type ParsedGpuStats } from '../domain/gpu';
import { buildHealthCheckCommand, parseHealthCheckOutput } from '../domain/healthChecks';
import {
  parsePortsOutput,
  parsePrimaryStatsOutput,
  parseProcessesOutput,
  parseServicesAndContainersOutput,
  parseSystemAuditOutput,
  type TelemetryDeltaState,
} from '../domain/parsers';
import type {
  AlertEvent,
  AlertMetric,
  AlertThresholds,
  ContainerRow,
  HealthCheckResult,
  HostHealthCheck,
  HostRuntimeState,
  LogPriorityFilter,
  MonitorHostRef,
  MonitorInterval,
  MonitorOsFamily,
  MonitorPoint,
  NetworkDiagnosticResult,
  PortRow,
  ProcessRow,
  SocketSummary,
  SystemAuditSnapshot,
  SystemdServiceRow,
  SystemLogSource,
} from '../domain/types';
import { WINDOWS_GPU_DENIED, WINDOWS_LOGS_DENIED, WINDOWS_SERVICES_DENIED } from '../domain/windowsCommands';
import type { MonitorHostBridge } from './hostBridge';

const MAX_CONCURRENT_EXECS = 12;
const HISTORY_WINDOW_MS = 60 * 60 * 1000;
const HISTORY_MAX_POINTS = 1200;
const GPU_CADENCE_MS = 15_000;
/** Floor for the GPU probe cadence of the host whose detail view is open. */
const FOCUSED_GPU_MIN_CADENCE_MS = 5_000;
const WINDOWS_GENERIC_GPU_CADENCE_MS = 30_000;
const WINDOWS_GPU_NOT_FOUND = /\bnvidia-smi(?:\.exe)?['"]?\s+is not recognized as (?:the name of a cmdlet|an internal or external command)\b/i;
const LINUX_DISK_CADENCE_MS = 15_000;
const MIN_PROBE_INTERVAL_SEC = 5;
export const WINDOWS_MIN_POLL_INTERVAL_SEC = 10;
const WINDOWS_STATS_TIMEOUT_MS = 20_000;
const IMMEDIATE_ALERT_METRICS = new Set<AlertMetric>(['offline']);
const POLL_ALERT_METRICS = new Set<AlertMetric>([
  'cpu',
  'cpuIowait',
  'memory',
  'swap',
  'disk',
  'inode',
  'loadPerCore',
  'netDrops',
  'latencyMs',
  'offline',
]);
const SERVICE_ALERT_METRICS = new Set<AlertMetric>(['failedServices', 'containerDown']);

export function isProbeProtocol(protocol?: string | null): protocol is 'rdp' | 'vnc' {
  const p = String(protocol || '').toLowerCase();
  return p === 'rdp' || p === 'vnc';
}

function hasWindowsHint(host: MonitorHostRef): boolean {
  return host.os?.toLowerCase().includes('windows') ?? false;
}

export function getHostStatsIntervalSeconds(
  host: MonitorHostRef,
  state: HostRuntimeState | undefined,
  intervalSec: number,
): number {
  if (!isProbeProtocol(host.protocol) && (hasWindowsHint(host) || state?.stats?.osFamily === 'windows')) {
    return Math.max(intervalSec, WINDOWS_MIN_POLL_INTERVAL_SEC);
  }
  return intervalSec;
}

interface HostInternal {
  host: MonitorHostRef;
  state: HostRuntimeState;
  delta: TelemetryDeltaState;
  failures: number;
  sampling: boolean;
  timer: ReturnType<typeof setTimeout> | null;
  lastGpuProbeAt: number | null;
  lastWindowsGenericGpuProbeAt: number | null;
  lastLinuxDiskProbeAt: number;
  cachedLinuxDiskStdout: string | undefined;
  cachedLinuxGpu: ParsedGpuStats | null;
  cachedWindowsNvidiaGpu: ParsedGpuStats | null;
  cachedWindowsGenericGpu: ParsedGpuStats | null;
  windowsGpuUnavailable: boolean;
  windowsGenericGpuDenied: boolean;
  windowsGpuProbing: boolean;
  useWindowsFallback: boolean;
}

export interface MonitorEngineSnapshot {
  running: boolean;
  hosts: Record<string, HostRuntimeState>;
  alerts: AlertEvent[];
  thresholds: AlertThresholds;
}

export class WindowsAdminRequiredError extends Error {
  constructor() {
    super('Requires an administrator account on this Windows host');
    this.name = 'WindowsAdminRequiredError';
  }
}

export class MonitorEngine {
  readonly #bridge: MonitorHostBridge;
  readonly #entries = new Map<string, HostInternal>();
  readonly #listeners = new Set<() => void>();
  #running = false;
  #disposed = false;
  #intervalSec: MonitorInterval = 5;
  #focusedHostId: string | null = null;
  #thresholds: AlertThresholds = { ...DEFAULT_ALERT_THRESHOLDS };
  #alerts: AlertEvent[] = [];
  readonly #alertStreaks = new Map<string, number>();
  #activeExecs = 0;
  readonly #waiters: Array<() => void> = [];
  readonly #now: () => number;

  constructor(bridge: MonitorHostBridge, options: { now?: () => number; thresholds?: AlertThresholds } = {}) {
    this.#bridge = bridge;
    this.#now = options.now ?? Date.now;
    if (options.thresholds) this.#thresholds = { ...options.thresholds };
  }

  subscribe(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  #emit(): void {
    for (const listener of this.#listeners) listener();
  }

  getSnapshot(): MonitorEngineSnapshot {
    const hosts: Record<string, HostRuntimeState> = {};
    for (const [id, entry] of this.#entries) {
      hosts[id] = entry.state;
    }
    return {
      running: this.#running,
      hosts,
      alerts: this.#alerts,
      thresholds: this.#thresholds,
    };
  }

  hydrateAlerts(alerts: readonly AlertEvent[]): void {
    this.#alerts = alerts.map((a) => ({ ...a })).slice(0, 200);
    this.#emit();
  }

  setThresholds(thresholds: AlertThresholds): void {
    this.#thresholds = { ...thresholds };
    const now = this.#now();
    for (const entry of this.#entries.values()) {
      const { violations } = evaluateHostHealth(entry.state, this.#thresholds);
      // Respect hysteresis: preserve already-confirmed alerts and only add new violations that meet consecutivePolls.
      const required = Math.max(1, Math.round(this.#thresholds.consecutivePolls || 1));
      const confirmed = violations.filter((v) => {
        if (IMMEDIATE_ALERT_METRICS.has(v.metric)) return true;
        const alreadyOpen = this.#alerts.some(
          (a) => a.hostId === entry.host.hostId && a.metric === v.metric && !a.resolvedAt,
        );
        if (alreadyOpen) return true;
        const streak = this.#alertStreaks.get(`${entry.host.hostId}:${v.metric}`) ?? 0;
        return streak >= required;
      });
      this.#alerts = mergeAlertFeed(this.#alerts, entry.host.hostId, entry.host.label, confirmed, now, 200, {
        scopedMetrics: POLL_ALERT_METRICS,
      });
    }
    this.#emit();
  }

  acknowledgeAlert(alertId: string): void {
    this.#alerts = this.#alerts.map((a) => (a.id === alertId ? { ...a, acknowledged: true } : a));
    this.#emit();
  }

  acknowledgeAllAlerts(hostId?: string | null): void {
    this.#alerts = this.#alerts.map((a) =>
      !hostId || a.hostId === hostId ? { ...a, acknowledged: true } : a,
    );
    this.#emit();
  }

  clearResolvedAlerts(hostId?: string | null): void {
    this.#alerts = this.#alerts.filter((a) => {
      if (hostId && a.hostId !== hostId) return true;
      return !a.resolvedAt;
    });
    this.#emit();
  }

  removeHostAlerts(hostId: string): void {
    this.#alerts = this.#alerts.filter((a) => a.hostId !== hostId);
    const prefix = `${hostId}:`;
    for (const key of [...this.#alertStreaks.keys()]) {
      if (key.startsWith(prefix)) this.#alertStreaks.delete(key);
    }
    this.#emit();
  }

  setIntervalSeconds(interval: MonitorInterval): void {
    if (this.#intervalSec === interval) return;
    this.#intervalSec = interval;
    if (this.#running) {
      for (const entry of this.#entries.values()) {
        this.#clearTimer(entry);
        if (!entry.sampling && entry.state.status !== 'unsupported') {
          this.#scheduleNext(entry, 50);
        }
      }
    }
  }

  /**
   * Marks the host whose detail view is open (or null when none is). That host's nvidia-smi probe follows
   * the poll interval (floored at 5s); every other host keeps the slower 15s fleet cadence.
   */
  setFocusedHost(hostId: string | null): void {
    this.#focusedHostId = hostId;
  }

  #gpuCadenceMs(entry: HostInternal): number {
    if (entry.host.hostId !== this.#focusedHostId) return GPU_CADENCE_MS;
    return Math.min(GPU_CADENCE_MS, Math.max(this.#intervalSec * 1000, FOCUSED_GPU_MIN_CADENCE_MS));
  }

  reconcileHosts(hosts: readonly MonitorHostRef[], options: { running: boolean; interval: MonitorInterval }): void {
    this.#intervalSec = options.interval;
    const nextIds = new Set(hosts.map((h) => h.hostId));
    const now = this.#now();

    for (const [id, entry] of this.#entries) {
      if (!nextIds.has(id)) {
        this.#clearTimer(entry);
        this.#entries.delete(id);
        // Resolve active alerts & clear hysteresis streaks for hosts no longer monitored in the active panel.
        this.#alerts = this.#alerts.map((a) =>
          a.hostId === id && !a.resolvedAt ? { ...a, resolvedAt: now } : a,
        );
        const prefix = `${id}:`;
        for (const key of [...this.#alertStreaks.keys()]) {
          if (key.startsWith(prefix)) this.#alertStreaks.delete(key);
        }
      }
    }

    for (const host of hosts) {
      const existing = this.#entries.get(host.hostId);
      if (existing) {
        existing.host = host;
        if (existing.windowsGpuUnavailable) {
          existing.windowsGpuUnavailable = false;
          existing.lastGpuProbeAt = null;
        }
        if (existing.windowsGenericGpuDenied) {
          existing.windowsGenericGpuDenied = false;
          existing.lastWindowsGenericGpuProbeAt = null;
        }
      } else {
        const mode: 'ssh' | 'probe' = isProbeProtocol(host.protocol) ? 'probe' : 'ssh';
        this.#entries.set(host.hostId, {
          host,
          state: {
            hostId: host.hostId,
            mode,
            status: options.running ? 'queued' : 'idle',
            error: null,
            updatedAt: 0,
            stats: null,
            probe: null,
            points: [],
            liveSamples: 0,
            totalSamples: 0,
            sessionRxBytes: 0,
            sessionTxBytes: 0,
          },
          delta: {},
          failures: 0,
          sampling: false,
          timer: null,
          lastGpuProbeAt: null,
          lastWindowsGenericGpuProbeAt: null,
          lastLinuxDiskProbeAt: 0,
          cachedLinuxDiskStdout: undefined,
          cachedLinuxGpu: null,
          cachedWindowsNvidiaGpu: null,
          cachedWindowsGenericGpu: null,
          windowsGpuUnavailable: false,
          windowsGenericGpuDenied: false,
          windowsGpuProbing: false,
          useWindowsFallback: false,
        });
      }
    }

    const wasRunning = this.#running;
    this.#running = options.running;

    if (!this.#running) {
      for (const entry of this.#entries.values()) {
        this.#clearTimer(entry);
        if (entry.state.status === 'queued' || entry.state.status === 'connecting') {
          entry.state = { ...entry.state, status: 'idle' };
        }
      }
    } else {
      for (const entry of this.#entries.values()) {
        if (!entry.sampling && !entry.timer && entry.state.status !== 'unsupported') {
          if (!wasRunning || entry.state.status === 'idle' || entry.state.status === 'queued') {
            this.#scheduleNext(entry, 0);
          }
        }
      }
    }
    this.#emit();
  }

  retryHost(hostId: string): void {
    const entry = this.#entries.get(hostId);
    if (!entry || this.#disposed) return;
    this.#clearTimer(entry);
    entry.failures = 0;
    entry.useWindowsFallback = false;
    entry.lastLinuxDiskProbeAt = 0;
    if (entry.windowsGpuUnavailable) {
      entry.windowsGpuUnavailable = false;
      entry.lastGpuProbeAt = null;
    }
    if (entry.windowsGenericGpuDenied) {
      entry.windowsGenericGpuDenied = false;
      entry.lastWindowsGenericGpuProbeAt = null;
    }
    entry.state = { ...entry.state, status: 'queued', error: null };
    this.#emit();
    void this.#collectHost(entry);
  }

  refreshAllNow(): void {
    if (this.#disposed) return;
    for (const entry of this.#entries.values()) {
      this.#clearTimer(entry);
      if (!entry.sampling && entry.state.status !== 'unsupported') {
        void this.#collectHost(entry);
      }
    }
  }

  dispose(): void {
    this.#disposed = true;
    this.#running = false;
    for (const entry of this.#entries.values()) {
      this.#clearTimer(entry);
    }
    this.#entries.clear();
    this.#listeners.clear();
  }

  #getOsFamily(host: MonitorHostRef): MonitorOsFamily {
    const entry = this.#entries.get(host.hostId);
    if (entry?.useWindowsFallback || hasWindowsHint(host)) return 'windows';
    const fam = entry?.state.stats?.osFamily;
    if (fam && fam !== 'unknown') return fam;
    const osHint = String(host.os || '').toLowerCase();
    if (osHint.includes('mac') || osHint.includes('darwin')) return 'macos';
    if (osHint.includes('freebsd')) return 'freebsd';
    return 'linux';
  }

  #clearTimer(entry: HostInternal): void {
    if (entry.timer) {
      clearTimeout(entry.timer);
      entry.timer = null;
    }
  }

  #scheduleNext(entry: HostInternal, delayMs: number): void {
    if (this.#disposed || !this.#running) return;
    this.#clearTimer(entry);
    entry.timer = setTimeout(() => {
      entry.timer = null;
      void this.#collectHost(entry);
    }, delayMs);
    (entry.timer as unknown as { unref?: () => void })?.unref?.();
  }

  async #acquireSlot(): Promise<void> {
    if (this.#activeExecs < MAX_CONCURRENT_EXECS) {
      this.#activeExecs += 1;
      return;
    }
    await new Promise<void>((resolve) => {
      this.#waiters.push(resolve);
    });
  }

  #releaseSlot(): void {
    const next = this.#waiters.shift();
    if (next) {
      next();
      return;
    }
    this.#activeExecs = Math.max(0, this.#activeExecs - 1);
  }

  async #execBounded(host: MonitorHostRef, command: string, timeoutMs = 10_000, maxOutputBytes = 256 * 1024) {
    await this.#acquireSlot();
    try {
      return await this.#bridge.execHostCommand({
        hostBindingToken: host.hostBindingToken || host.hostId,
        command,
        timeoutMs,
        maxOutputBytes,
      });
    } finally {
      this.#releaseSlot();
    }
  }

  #publishWindowsGpu(entry: HostInternal): void {
    const stats = entry.state.stats;
    if (this.#entries.get(entry.host.hostId) !== entry || stats?.osFamily !== 'windows') return;
    const gpu = mergeWindowsGpuStats(entry.cachedWindowsNvidiaGpu, entry.cachedWindowsGenericGpu);
    entry.state = { ...entry.state, stats: { ...stats, ...gpu } };
    this.#emit();
  }

  async #collectWindowsNvidiaGpu(entry: HostInternal): Promise<void> {
    try {
      const { stdout, stderr, exitCode, truncated } = await this.#execBounded(entry.host, buildWindowsGpuCommand(), 4_000, 64 * 1024);
      if (this.#entries.get(entry.host.hostId) !== entry || entry.state.stats?.osFamily !== 'windows') return;
      const failed = exitCode != null && exitCode !== 0;
      if (WINDOWS_GPU_NOT_FOUND.test(`${stdout}\n${stderr}`) || (failed && !stdout.trim())) {
        entry.windowsGpuUnavailable = true;
        entry.cachedWindowsNvidiaGpu = null;
        this.#publishWindowsGpu(entry);
      } else if (!failed && !truncated) {
        const gpu = parseGpuStats(buildWindowsGpuPayload(stdout));
        if (gpu.gpus.length) {
          entry.cachedWindowsNvidiaGpu = gpu;
          this.#publishWindowsGpu(entry);
        }
      }
    } catch {
      // Preserve the last good GPU sample on transient failures.
    }
  }

  async #collectWindowsGenericGpu(entry: HostInternal): Promise<void> {
    try {
      const covered = entry.cachedWindowsNvidiaGpu?.gpus.map(({ name }) => name);
      const command = buildWindowsGenericGpuCommand(covered);
      const { stdout, exitCode, truncated } = await this.#execBounded(entry.host, command, 8_000, 64 * 1024);
      if (this.#entries.get(entry.host.hostId) !== entry || entry.state.stats?.osFamily !== 'windows') return;
      const payload = stdout.trim();
      if (payload === WINDOWS_GPU_DENIED) {
        entry.windowsGenericGpuDenied = true;
        entry.cachedWindowsGenericGpu = null;
        this.#publishWindowsGpu(entry);
      } else if (!truncated && (exitCode == null || exitCode === 0)) {
        const gpu = parseGpuStats(payload);
        if (gpu.gpus.length || payload === 'GPU:') {
          entry.cachedWindowsGenericGpu = gpu;
          this.#publishWindowsGpu(entry);
        }
      }
    } catch {
      // Preserve the last good GPU sample on transient failures.
    }
  }

  async #collectWindowsGpu(entry: HostInternal, primaryNow: number, nvidiaDue: boolean): Promise<void> {
    if (this.#entries.get(entry.host.hostId) !== entry || entry.windowsGpuProbing) return;
    entry.windowsGpuProbing = true;
    try {
      if (nvidiaDue && !entry.windowsGpuUnavailable) {
        entry.lastGpuProbeAt = primaryNow;
        await this.#collectWindowsNvidiaGpu(entry);
      }
      if (this.#entries.get(entry.host.hostId) !== entry || entry.state.stats?.osFamily !== 'windows') return;
      const now = this.#now();
      const last = entry.lastWindowsGenericGpuProbeAt;
      if (!entry.windowsGenericGpuDenied && (last == null || now - last >= WINDOWS_GENERIC_GPU_CADENCE_MS)) {
        entry.lastWindowsGenericGpuProbeAt = now;
        await this.#collectWindowsGenericGpu(entry);
      }
    } finally {
      entry.windowsGpuProbing = false;
    }
  }

  async #collectHost(entry: HostInternal): Promise<void> {
    if (this.#disposed || entry.sampling || !this.#entries.has(entry.host.hostId)) return;
    if (isProbeProtocol(entry.host.protocol)) {
      await this.#collectProbe(entry, entry.host.protocol);
      return;
    }
    entry.sampling = true;
    if (entry.state.status === 'idle' || entry.state.status === 'queued') {
      entry.state = { ...entry.state, status: 'connecting', error: null };
      this.#emit();
    }

    const startedAt = this.#now();
    try {
      const windows = entry.useWindowsFallback || hasWindowsHint(entry.host);
      const cmd = windows ? buildWindowsStatsCommand() : buildPrimaryStatsCommand();
      const primary = await this.#execBounded(entry.host, cmd, windows ? WINDOWS_STATS_TIMEOUT_MS : 10_000);
      if (this.#disposed || !this.#entries.has(entry.host.hostId)) return;

      // Capture primary timestamp BEFORE any secondary disk/GPU probes to prevent rate clock skew.
      let primaryNow = this.#now();
      let parsed = parsePrimaryStatsOutput(primary.stdout, entry.delta, {
        now: primaryNow,
        latencyMs: primary.latencyMs,
        responseLatencyMs: primary.responseLatencyMs,
        linuxDiskStdout: windows ? undefined : entry.cachedLinuxDiskStdout,
      });

      if (!windows && /\bnot recognized\b|CommandNotFoundException/i.test(primary.stdout)) {
        // Shell errors can echo parts of the POSIX command, including telemetry field names.
        parsed = { ok: false, error: 'Unable to parse server stats (unsupported OS or shell)' };
      }

      // Fallback to Windows OpenSSH PowerShell probe if uname failed or reported non-POSIX Windows
      // Netcatty defaults new hosts to os "linux", so an empty POSIX response (PowerShell/pwsh DefaultShell parse
      // error, only on stderr) must trigger the Windows probe regardless of the host's OS hint.
      if (!windows && !parsed.ok && (
        parsed.unsupported || /Unable to parse/i.test(parsed.error) || !primary.stdout.trim()
      )) {
        try {
          const winRes = await this.#execBounded(entry.host, buildWindowsStatsCommand(), WINDOWS_STATS_TIMEOUT_MS, 128 * 1024);
          if (this.#disposed || !this.#entries.has(entry.host.hostId)) return;
          primaryNow = this.#now();
          const winParsed = parsePrimaryStatsOutput(winRes.stdout, entry.delta, {
            now: primaryNow,
            latencyMs: winRes.latencyMs,
            responseLatencyMs: winRes.responseLatencyMs,
          });
          if (winParsed.ok && winParsed.stats.osFamily === 'windows') {
            entry.useWindowsFallback = true;
            parsed = winParsed;
          }
        } catch {
          // Keep original error
        }
      }

      if (!parsed.ok) {
        entry.failures += 1;
        entry.state = {
          ...entry.state,
          status: parsed.unsupported ? 'unsupported' : 'error',
          error: parsed.error,
          updatedAt: this.#now(),
          totalSamples: (entry.state.totalSamples ?? 0) + 1,
        };
      } else {
        // Fetch Linux disks + inodes on first poll and then throttled every 15s (keeps 1s polls single-exec!)
        const shouldRefreshLinuxDisk =
          parsed.stats.osFamily === 'linux' &&
          (parsed.needsSeparateLinuxDisks ||
            !entry.cachedLinuxDiskStdout ||
            primaryNow - entry.lastLinuxDiskProbeAt >= LINUX_DISK_CADENCE_MS);
        if (shouldRefreshLinuxDisk) {
          try {
            const diskRes = await this.#execBounded(entry.host, buildLinuxDiskCommand(), 10_000, 128 * 1024);
            if (diskRes.stdout.trim()) {
              entry.cachedLinuxDiskStdout = diskRes.stdout;
              entry.lastLinuxDiskProbeAt = primaryNow;
              const merged = parsePrimaryStatsOutput(primary.stdout, entry.delta, {
                now: primaryNow,
                latencyMs: primary.latencyMs,
                responseLatencyMs: primary.responseLatencyMs,
                linuxDiskStdout: diskRes.stdout,
              });
              if (merged.ok) parsed = merged;
            }
          } catch {
            // Keep primary stats even if disk probe failed
          }
        }

        // 15s across the fleet, faster for the host whose detail view is open
        const gpuProbeDue = entry.lastGpuProbeAt == null || primaryNow - entry.lastGpuProbeAt >= this.#gpuCadenceMs(entry);
        if (parsed.stats.osFamily === 'linux' && gpuProbeDue) {
          entry.lastGpuProbeAt = primaryNow;
          try {
            const gpuRes = await this.#execBounded(entry.host, buildGpuProbeCommand(), 4_000, 64 * 1024);
            entry.cachedLinuxGpu = parseGpuStats(gpuRes.stdout);
          } catch {
            // Non-fatal
          }
        }

        const gpu = parsed.stats.osFamily === 'windows' && (entry.cachedWindowsNvidiaGpu || entry.cachedWindowsGenericGpu)
          ? mergeWindowsGpuStats(entry.cachedWindowsNvidiaGpu, entry.cachedWindowsGenericGpu)
          : parsed.stats.osFamily === 'linux' ? entry.cachedLinuxGpu : null;
        const stats = gpu ? { ...parsed.stats, ...gpu } : parsed.stats;

        const prevNetTs = entry.delta.prevNet?.timestamp ?? 0;
        const dtSec = prevNetTs > 0 && primaryNow > prevNetTs ? (primaryNow - prevNetTs) / 1000 : 0;
        const addRx = stats.networkReady && dtSec > 0 ? Math.round(stats.netRxSpeed * dtSec) : 0;
        const addTx = stats.networkReady && dtSec > 0 ? Math.round(stats.netTxSpeed * dtSec) : 0;

        entry.delta = parsed.nextDelta;
        entry.failures = 0;

        const memPct = formatMemoryPercent(stats.memUsed, stats.memTotal);
        const swapPct = formatMemoryPercent(stats.swapUsed, stats.swapTotal);
        const totalIops =
          stats.diskReadIops != null || stats.diskWriteIops != null
            ? Number(((stats.diskReadIops ?? 0) + (stats.diskWriteIops ?? 0)).toFixed(1))
            : null;
        const point: MonitorPoint = {
          at: primaryNow,
          cpu: stats.cpu,
          cpuUser: stats.cpuUser ?? null,
          cpuSystem: stats.cpuSystem ?? null,
          cpuIowait: stats.cpuIowait ?? null,
          cpuSteal: stats.cpuSteal ?? null,
          gpus: stats.gpus.length ? stats.gpus.map((card) => ({
            index: card.index,
            name: card.name,
            util: card.utilization,
            vram: formatMemoryPercent(card.memoryUsed, card.memoryTotal),
          })) : null,
          memory: memPct == null ? null : Number(memPct.toFixed(1)),
          swap: swapPct == null ? null : Number(swapPct.toFixed(1)),
          disk: stats.diskPercent,
          rx: stats.networkReady ? stats.netRxSpeed : null,
          tx: stats.networkReady ? stats.netTxSpeed : null,
          diskRead: stats.diskReadSpeed,
          diskWrite: stats.diskWriteSpeed,
          diskIops: totalIops,
          latencyMs: stats.latencyMs ?? stats.responseLatencyMs,
        };
        const cutoff = primaryNow - HISTORY_WINDOW_MS;
        const points = [...entry.state.points.filter((p) => p.at >= cutoff), point].slice(-HISTORY_MAX_POINTS);

        entry.state = {
          hostId: entry.host.hostId,
          status: 'live',
          error: null,
          updatedAt: primaryNow,
          stats,
          points,
          lastCommandDurationMs: Math.max(0, this.#now() - startedAt),
          liveSamples: (entry.state.liveSamples ?? 0) + 1,
          totalSamples: (entry.state.totalSamples ?? 0) + 1,
          sessionRxBytes: (entry.state.sessionRxBytes ?? 0) + addRx,
          sessionTxBytes: (entry.state.sessionTxBytes ?? 0) + addTx,
        };
        if (stats.osFamily === 'windows') {
          void this.#collectWindowsGpu(entry, primaryNow, gpuProbeDue);
        }
      }
    } catch (err) {
      if (this.#disposed || !this.#entries.has(entry.host.hostId)) return;
      const msg = err instanceof Error ? err.message : String(err);
      entry.failures += 1;
      const isAuth = /auth|permission|passphrase|login|unauthenticated/i.test(msg);
      const isUnsupported = /unsupported|single-channel|bastion/i.test(msg);
      entry.state = {
        ...entry.state,
        status: isUnsupported ? 'unsupported' : isAuth ? 'login' : 'error',
        error: msg,
        updatedAt: this.#now(),
        totalSamples: (entry.state.totalSamples ?? 0) + 1,
      };
    } finally {
      entry.sampling = false;
      const { violations } = evaluateHostHealth(entry.state, this.#thresholds);
      const confirmed = applyAlertHysteresis(
        this.#alertStreaks,
        entry.host.hostId,
        violations,
        this.#thresholds.consecutivePolls,
        { immediateMetrics: IMMEDIATE_ALERT_METRICS },
      );
      this.#alerts = mergeAlertFeed(this.#alerts, entry.host.hostId, entry.host.label, confirmed, this.#now(), 200, {
        scopedMetrics: POLL_ALERT_METRICS,
      });
      this.#emit();

      if (!this.#disposed && this.#running && entry.state.status !== 'unsupported') {
        const backoffFactor = entry.failures > 0 ? Math.min(6, 2 ** entry.failures) : 1;
        const baseSec = getHostStatsIntervalSeconds(entry.host, entry.state, this.#intervalSec);
        const delayMs = baseSec * 1000 * backoffFactor;
        this.#scheduleNext(entry, delayMs);
      }
    }
  }

  async #collectProbe(entry: HostInternal, protocol: 'rdp' | 'vnc'): Promise<void> {
    if (this.#disposed || entry.sampling || !this.#entries.has(entry.host.hostId)) return;
    entry.sampling = true;
    if (entry.state.status === 'idle' || entry.state.status === 'queued') {
      entry.state = { ...entry.state, mode: 'probe', status: 'connecting', error: null };
      this.#emit();
    }
    const startedAt = this.#now();
    try {
      await this.#acquireSlot();
      let probe;
      try {
        // Omit port by default so host uses authoritative configured port for the bound Vault host.
        probe = await this.#bridge.probeHost({
          hostBindingToken: entry.host.hostBindingToken || entry.host.hostId,
          protocol,
          timeoutMs: 5_000,
        });
      } finally {
        this.#releaseSlot();
      }
      if (this.#disposed || !this.#entries.has(entry.host.hostId)) return;
      const now = probe.checkedAt || this.#now();
      if (probe.reachable) {
        entry.failures = 0;
      } else {
        entry.failures += 1;
      }
      const point: MonitorPoint = {
        at: now,
        cpu: null,
        memory: null,
        disk: null,
        rx: null,
        tx: null,
        diskRead: null,
        diskWrite: null,
        latencyMs: probe.reachable ? probe.rttMs : null,
      };
      const cutoff = now - HISTORY_WINDOW_MS;
      const points = [...entry.state.points.filter((p) => p.at >= cutoff), point].slice(-HISTORY_MAX_POINTS);
      entry.state = {
        hostId: entry.host.hostId,
        mode: 'probe',
        status: probe.reachable ? 'live' : 'offline',
        error: probe.reachable ? null : (probe.error ?? 'Host unreachable'),
        updatedAt: now,
        stats: null,
        probe,
        points,
        lastCommandDurationMs: Math.max(0, this.#now() - startedAt),
        liveSamples: (entry.state.liveSamples ?? 0) + (probe.reachable ? 1 : 0),
        totalSamples: (entry.state.totalSamples ?? 0) + 1,
      };
    } catch (err) {
      if (this.#disposed || !this.#entries.has(entry.host.hostId)) return;
      const msg = err instanceof Error ? err.message : String(err);
      entry.failures += 1;
      entry.state = {
        ...entry.state,
        mode: 'probe',
        status: /unsupported/i.test(msg) ? 'unsupported' : 'offline',
        error: msg,
        updatedAt: this.#now(),
        totalSamples: (entry.state.totalSamples ?? 0) + 1,
      };
    } finally {
      entry.sampling = false;
      const { violations } = evaluateHostHealth(entry.state, this.#thresholds);
      const confirmed = applyAlertHysteresis(
        this.#alertStreaks,
        entry.host.hostId,
        violations,
        this.#thresholds.consecutivePolls,
        { immediateMetrics: IMMEDIATE_ALERT_METRICS },
      );
      this.#alerts = mergeAlertFeed(this.#alerts, entry.host.hostId, entry.host.label, confirmed, this.#now(), 200, {
        scopedMetrics: POLL_ALERT_METRICS,
      });
      this.#emit();
      if (!this.#disposed && this.#running && entry.state.status !== 'unsupported') {
        const baseSec = Math.max(this.#intervalSec, MIN_PROBE_INTERVAL_SEC);
        const backoffFactor = entry.failures > 0 ? Math.min(6, 2 ** entry.failures) : 1;
        this.#scheduleNext(entry, baseSec * 1000 * backoffFactor);
      }
    }
  }

  #assertExecSucceeded(res: { exitCode: number | null; stdout: string; stderr: string }, label: string): void {
    if (res.exitCode != null && res.exitCode !== 0 && (!res.stdout.trim() || res.exitCode === 2 || res.exitCode >= 126)) {
      throw new Error(res.stderr.trim() || `${label} failed with exit code ${res.exitCode}`);
    }
  }

  // Active-tab-only operational probes (never polled for background fleet hosts)
  async fetchProcesses(host: MonitorHostRef): Promise<ProcessRow[]> {
    const osFamily = this.#getOsFamily(host);
    const res = await this.#execBounded(host, buildProcessesCommand(150, osFamily), 10_000, 512 * 1024);
    this.#assertExecSucceeded(res, 'Process listing');
    return parseProcessesOutput(res.stdout);
  }

  async sendProcessSignal(host: MonitorHostRef, pid: number, signal: SafeProcessSignal): Promise<void> {
    const osFamily = this.#getOsFamily(host);
    const cmd = buildProcessSignalCommand(pid, signal, osFamily);
    const res = await this.#execBounded(host, cmd, 8_000, 16 * 1024);
    if (res.exitCode && res.exitCode !== 0) {
      throw new Error(res.stderr.trim() || `Signal ${signal} failed with exit code ${res.exitCode}`);
    }
  }

  async fetchServicesAndContainers(host: MonitorHostRef): Promise<{
    services: SystemdServiceRow[];
    containers: ContainerRow[];
  }> {
    const osFamily = this.#getOsFamily(host);
    const res = await this.#execBounded(host, buildServicesAndContainersCommand(osFamily), 12_000, 512 * 1024);
    if (osFamily === 'windows' && res.stdout.trim() === WINDOWS_SERVICES_DENIED) {
      throw new WindowsAdminRequiredError();
    }
    this.#assertExecSucceeded(osFamily === 'windows' ? { ...res, stderr: '' } : res, 'Services & containers inspection');
    const parsed = parseServicesAndContainersOutput(res.stdout);
    // Wire failedServices and containerDown alert evaluation on active inspection.
    const violations = evaluateServiceAndContainerViolations(parsed.services, parsed.containers);
    this.#alerts = mergeAlertFeed(this.#alerts, host.hostId, host.label, violations, this.#now(), 200, {
      scopedMetrics: SERVICE_ALERT_METRICS,
    });
    this.#emit();
    return parsed;
  }

  async fetchServiceLogs(
    host: MonitorHostRef,
    unit: string,
    lines = 120,
    priority: LogPriorityFilter = 'all',
  ): Promise<string> {
    const res = await this.#execBounded(host, buildServiceLogsCommand(unit, lines, priority), 10_000, 512 * 1024);
    return res.stdout || res.stderr || '(no log output)';
  }

  async fetchContainerLogs(host: MonitorHostRef, runtime: 'docker' | 'podman', id: string, lines = 120): Promise<string> {
    const res = await this.#execBounded(host, buildContainerLogsCommand(runtime, id, lines), 10_000, 512 * 1024);
    return res.stdout || res.stderr || '(no log output)';
  }

  async fetchSystemLogs(
    host: MonitorHostRef,
    source: SystemLogSource,
    lines = 120,
    priority: LogPriorityFilter = 'warn',
  ): Promise<string> {
    const osFamily = this.#getOsFamily(host);
    const res = await this.#execBounded(host, buildSystemLogsCommand(source, lines, priority, osFamily), 12_000, 512 * 1024);
    if (source === 'windows' || osFamily === 'windows') {
      if (res.stdout.split(/\r?\n/).some((line) => line.trim() === WINDOWS_LOGS_DENIED)) {
        throw new WindowsAdminRequiredError();
      }
      this.#assertExecSucceeded({ ...res, stderr: '' }, 'System log inspection');
      return res.stdout || '(no log output)';
    }
    return res.stdout || res.stderr || '(no log output)';
  }

  async fetchPorts(host: MonitorHostRef): Promise<{ ports: PortRow[]; summary: SocketSummary }> {
    const osFamily = this.#getOsFamily(host);
    const res = await this.#execBounded(host, buildPortsCommand(osFamily), 10_000, 512 * 1024);
    this.#assertExecSucceeded(res, 'Listening ports inspection');
    if (osFamily === 'windows' && res.truncated) {
      throw new Error('Windows listening ports output exceeded the host output limit');
    }
    return parsePortsOutput(res.stdout);
  }

  async fetchSystemAudit(host: MonitorHostRef): Promise<SystemAuditSnapshot> {
    const osFamily = this.#getOsFamily(host);
    const res = await this.#execBounded(host, buildSystemAuditCommand(osFamily), 15_000, 256 * 1024);
    this.#assertExecSucceeded(res, 'System security audit');
    return parseSystemAuditOutput(res.stdout);
  }

  async runNetworkDiagnostic(
    host: MonitorHostRef,
    kind: 'ping' | 'dns' | 'interfaces',
    target?: string,
  ): Promise<NetworkDiagnosticResult> {
    const osFamily = this.#getOsFamily(host);
    const cmd =
      kind === 'ping'
        ? buildPingCommand(target ?? '', osFamily)
        : kind === 'dns'
          ? buildDnsLookupCommand(target ?? '', osFamily)
          : buildInterfacesCommand(osFamily);
    const startedAt = this.#now();
    const res = await this.#execBounded(host, cmd, 15_000, 128 * 1024);
    const at = this.#now();
    const output = res.stdout || (osFamily === 'windows' && kind === 'ping' ? '' : res.stderr);
    return {
      kind,
      ...(target ? { target: target.trim() } : {}),
      output: (output || '(no output)').trim(),
      ok: res.exitCode === 0 || (res.exitCode == null && Boolean(res.stdout.trim())),
      durationMs: Math.max(0, at - startedAt),
      at,
    };
  }

  async runHealthCheck(host: MonitorHostRef, check: HostHealthCheck): Promise<HealthCheckResult> {
    const osFamily = this.#getOsFamily(host);
    const cmd = buildHealthCheckCommand(check, osFamily);
    const startedAt = this.#now();
    try {
      const res = await this.#execBounded(host, cmd, 10_000, 32 * 1024);
      const durationMs = Math.max(0, this.#now() - startedAt);
      return parseHealthCheckOutput(check, res.stdout, durationMs, this.#now());
    } catch (err) {
      return {
        checkId: check.id,
        ok: false,
        statusText: 'ERROR',
        latencyMs: Math.max(0, this.#now() - startedAt),
        checkedAt: this.#now(),
        detail: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async runServiceAction(host: MonitorHostRef, unit: string, action: SafeServiceAction): Promise<string> {
    const cmd = buildServiceActionCommand(unit, action);
    const res = await this.#execBounded(host, cmd, 15_000, 32 * 1024);
    if (res.exitCode && res.exitCode !== 0) {
      throw new Error(res.stderr.trim() || res.stdout.trim() || `systemctl ${action} ${unit} exited with ${res.exitCode}`);
    }
    return res.stdout || `systemctl ${action} ${unit}: OK`;
  }

  async runContainerAction(
    host: MonitorHostRef,
    runtime: 'docker' | 'podman',
    id: string,
    action: SafeContainerAction,
  ): Promise<string> {
    const cmd = buildContainerActionCommand(runtime, id, action);
    const res = await this.#execBounded(host, cmd, 15_000, 32 * 1024);
    if (res.exitCode && res.exitCode !== 0) {
      throw new Error(res.stderr.trim() || res.stdout.trim() || `${runtime} ${action} ${id} exited with ${res.exitCode}`);
    }
    return res.stdout || `${runtime} ${action} ${id}: OK`;
  }
}

export function isHostStateStale(state: HostRuntimeState | undefined, intervalSec: number, now = Date.now()): boolean {
  if (!state || state.status !== 'live' || !state.updatedAt) return false;
  return now - state.updatedAt > Math.max(5_000, intervalSec * 2_500);
}
