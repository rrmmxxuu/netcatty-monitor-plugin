import { diskIoRates, parseDiskIo, withPartitionIo, type DiskIoSnapshot } from './disks';
import { parseGpuStats, parseThermalSensors } from './gpu';
import type {
  ContainerRow,
  MonitorDiskRow,
  MonitorNetInterface,
  MonitorOsFamily,
  MonitorPsiMetrics,
  MonitorStats,
  PortRow,
  ProcessRow,
  SocketSummary,
  SystemAuditSnapshot,
  SystemdServiceRow,
} from './types';

interface RawNetInterfaceSample {
  name: string;
  rxBytes: number;
  txBytes: number;
  rxPackets?: number;
  txPackets?: number;
  rxErrors?: number;
  rxDrops?: number;
  txErrors?: number;
  txDrops?: number;
}

export interface TelemetryDeltaState {
  prevCpu?: {
    total: number;
    idle: number;
    iowait: number;
    steal: number;
    user: number;
    system: number;
    ctxt?: number;
    intr?: number;
    perCore: Array<{ total: number; idle: number }>;
    timestamp: number;
  };
  prevNet?: {
    interfaces: RawNetInterfaceSample[];
    tcpRetransmits?: number | null;
    timestamp: number;
  };
  prevDiskIo?: DiskIoSnapshot | null;
  prevPartitionIo?: DiskIoSnapshot | null;
  prevMacIo?: { timestamp: number; totalMb: number; totalXfrs: number } | null;
}

export interface PrimaryStatsParseResult {
  ok: true;
  stats: MonitorStats;
  needsSeparateLinuxDisks: boolean;
  nextDelta: TelemetryDeltaState;
}

export interface PrimaryStatsParseError {
  ok: false;
  unsupported?: boolean;
  error: string;
}

export function parseDisksPayload(disksStr: string): MonitorDiskRow[] {
  const disks: MonitorDiskRow[] = [];
  const trimmed = disksStr.trim();
  if (!trimmed) return disks;
  for (const entry of trimmed.split(',')) {
    const diskParts = entry.split(':');
    if (diskParts.length < 4) continue;
    let mountPoint = diskParts[0];
    let offset = 1;
    if (/^[A-Za-z]$/.test(mountPoint) && diskParts.length >= 5 && diskParts[1] === '') {
      mountPoint = `${mountPoint}:`;
      offset = 2;
    }
    const used = Number.parseFloat(diskParts[offset]);
    const total = Number.parseFloat(diskParts[offset + 1]);
    let percent = Number.parseInt(diskParts[offset + 2], 10);
    if (Number.isNaN(percent) && Number.isFinite(used) && Number.isFinite(total) && total > 0) {
      percent = Math.round((used / total) * 100);
    }
    if (!Number.isNaN(used) && !Number.isNaN(total) && !Number.isNaN(percent) && total > 0) {
      const diskMetadata = diskParts.slice(offset + 3).join(':').trim();
      let capacityKey = diskMetadata;
      let filesystemType: string | undefined;
      if (diskMetadata.startsWith('fs=')) {
        const separator = diskMetadata.indexOf(':');
        if (separator > 3) {
          filesystemType = diskMetadata.slice(3, separator).trim();
          capacityKey = diskMetadata.slice(separator + 1).trim();
        }
      }
      disks.push({
        mountPoint,
        used,
        total,
        percent: Math.max(0, Math.min(100, percent)),
        ...(capacityKey ? { capacityKey } : {}),
        ...(filesystemType ? { filesystemType } : {}),
      });
    }
  }
  return disks;
}

export function parseInodesPayload(inodesStr: string): Map<string, { inodeUsed: number; inodeTotal: number; inodePercent: number }> {
  const map = new Map<string, { inodeUsed: number; inodeTotal: number; inodePercent: number }>();
  const trimmed = inodesStr.trim();
  if (!trimmed) return map;
  for (const entry of trimmed.split(',')) {
    const parts = entry.split(':');
    if (parts.length < 4) continue;
    const mount = parts[0];
    const used = Number.parseInt(parts[1], 10);
    const total = Number.parseInt(parts[2], 10);
    const pct = Number.parseInt(parts[3], 10);
    if (mount && Number.isFinite(used) && Number.isFinite(total) && total > 0 && Number.isFinite(pct)) {
      map.set(mount, { inodeUsed: used, inodeTotal: total, inodePercent: Math.max(0, Math.min(100, pct)) });
    }
  }
  return map;
}

function parsePsiPayload(raw: string): MonitorPsiMetrics | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const cols = trimmed.split(',');
  if (cols.length < 8) return null;
  const parseNum = (s: string) => {
    const v = Number(s);
    return s !== '' && Number.isFinite(v) && v >= 0 ? v : null;
  };
  const psi: MonitorPsiMetrics = {
    cpuSome10: parseNum(cols[0]),
    cpuSome60: parseNum(cols[1]),
    memSome10: parseNum(cols[2]),
    memSome60: parseNum(cols[3]),
    memFull10: parseNum(cols[4]),
    ioSome10: parseNum(cols[5]),
    ioSome60: parseNum(cols[6]),
    ioFull10: parseNum(cols[7]),
  };
  if (Object.values(psi).every((v) => v === null)) return null;
  return psi;
}

function parseMacIo(raw: string): { timestamp: number; totalMb: number; totalXfrs: number } | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const [tsStr, rest] = trimmed.split(';');
  if (!tsStr || !rest) return null;
  const [mbStr, xfrsStr] = rest.split(':');
  const timestamp = Number(tsStr);
  const totalMb = Number(mbStr);
  const totalXfrs = Number(xfrsStr);
  if (!Number.isFinite(timestamp) || timestamp <= 0 || !Number.isFinite(totalMb) || !Number.isFinite(totalXfrs)) {
    return null;
  }
  return { timestamp, totalMb, totalXfrs };
}

export function parsePrimaryStatsOutput(
  rawStdout: string,
  prevDelta: TelemetryDeltaState = {},
  options: { now?: number; latencyMs?: number | null; responseLatencyMs?: number | null; linuxDiskStdout?: string } = {},
): PrimaryStatsParseResult | PrimaryStatsParseError {
  const now = options.now ?? Date.now();
  let combined = String(rawStdout || '').trim().replace(/^NC_LATENCY_MARK\|?/, '');
  if (options.linuxDiskStdout) {
    const diskTrim = String(options.linuxDiskStdout).trim();
    if (diskTrim) combined = `${combined}|${diskTrim}`;
  }
  if (!combined) {
    return { ok: false, error: 'Empty telemetry response' };
  }
  if (combined.startsWith('UNSUPPORTED_OS:')) {
    return {
      ok: false,
      unsupported: true,
      error: `Server stats not supported on this OS (${combined.slice(15).trim() || 'Unknown'})`,
    };
  }

  const parts = combined.split('|');
  let osFamily: MonitorOsFamily = 'unknown';
  let cpuDirect: number | null = null;
  let cpuBreakUser: number | null = null;
  let cpuBreakSys: number | null = null;
  let cpuBreakIdle: number | null = null;
  let cpuRawTotal: number | null = null;
  let cpuRawIdle: number | null = null;
  let cpuRawIowait = 0;
  let cpuRawSteal = 0;
  let cpuRawUser: number | null = null;
  let cpuRawSystem: number | null = null;
  let cpuRawCtxt: number | null = null;
  let cpuRawIntr: number | null = null;
  let procsRunning: number | null = null;
  let procsBlocked: number | null = null;
  let cpuPerCoreRaw: Array<{ total: number; idle: number }> = [];
  let cpuCores: number | null = null;
  let memTotal: number | null = null;
  let memFree: number | null = null;
  let memBuffers: number | null = null;
  let memCached: number | null = null;
  let memUsed: number | null = null;
  let memActive: number | null = null;
  let memSlab: number | null = null;
  let swapTotal: number | null = null;
  let swapUsed: number | null = null;
  let psi: MonitorPsiMetrics | null = null;
  let disks: MonitorDiskRow[] = [];
  let inodesMap = new Map<string, { inodeUsed: number; inodeTotal: number; inodePercent: number }>();
  let diskIo: DiskIoSnapshot | null = null;
  let partitionIo: DiskIoSnapshot | null = null;
  let macIo: { timestamp: number; totalMb: number; totalXfrs: number } | null = null;
  let diskMounts = '';
  const networkInterfaces: RawNetInterfaceSample[] = [];
  let tcpRetransmitsRaw: number | null = null;
  let fdUsed: number | null = null;
  let fdMax: number | null = null;
  let activeUsers: number | null = null;
  let rebootRequired = false;
  let hostname = '';
  let osName = '';
  let kernelRelease = '';
  let uptimeSeconds: number | null = null;
  let loadAverage: number[] = [];
  let gpu: number | null = null;
  let gpuName: string | null = null;
  let gpuMemUsed: number | null = null;
  let gpuMemTotal: number | null = null;
  let gpus: MonitorStats['gpus'] = [];
  let thermals: MonitorStats['thermals'] = [];
  let sawCpuRaw = false;

  for (const part of parts) {
    if (part.startsWith('OSFAM:')) {
      const fam = part.slice(6).trim().toLowerCase();
      if (fam === 'linux' || fam === 'macos' || fam === 'freebsd' || fam === 'openbsd' || fam === 'netbsd' || fam === 'windows') {
        osFamily = fam;
      }
    } else if (part.startsWith('CPU:')) {
      const raw = part.slice(4).trim();
      if (raw !== '') {
        const val = Number.parseFloat(raw);
        if (Number.isFinite(val)) cpuDirect = Number(Math.min(100, Math.max(0, val)).toFixed(1));
      }
    } else if (part.startsWith('CPUBREAK:')) {
      const cols = part.slice(9).trim().split(/\s+/);
      if (cols.length >= 3) {
        const u = Number.parseFloat(cols[0]);
        const s = Number.parseFloat(cols[1]);
        const id = Number.parseFloat(cols[2]);
        if (Number.isFinite(u) && Number.isFinite(s) && Number.isFinite(id)) {
          cpuBreakUser = Number(Math.max(0, Math.min(100, u)).toFixed(1));
          cpuBreakSys = Number(Math.max(0, Math.min(100, s)).toFixed(1));
          cpuBreakIdle = Number(Math.max(0, Math.min(100, id)).toFixed(1));
        }
      }
    } else if (part.startsWith('PARTITIONIO:')) {
      partitionIo = parseDiskIo(part.slice(12));
    } else if (part.startsWith('DISKMOUNTS:')) {
      diskMounts = part.slice(11);
    } else if (part.startsWith('DISKIO:')) {
      diskIo = parseDiskIo(part.slice(7));
    } else if (part.startsWith('MACIO:')) {
      macIo = parseMacIo(part.slice(6));
    } else if (part.startsWith('CPURAW:')) {
      sawCpuRaw = true;
      const rawParts = part.slice(7).trim().split(/\s+/);
      if (rawParts.length >= 2) {
        const t = Number.parseInt(rawParts[0], 10);
        const i = Number.parseInt(rawParts[1], 10);
        if (Number.isFinite(t) && Number.isFinite(i)) {
          cpuRawTotal = t;
          cpuRawIdle = i;
          if (rawParts.length >= 3) cpuRawIowait = Number.parseInt(rawParts[2], 10) || 0;
          if (rawParts.length >= 4) cpuRawSteal = Number.parseInt(rawParts[3], 10) || 0;
          if (rawParts.length >= 6) {
            const u = Number.parseInt(rawParts[4], 10);
            const s = Number.parseInt(rawParts[5], 10);
            if (Number.isFinite(u) && Number.isFinite(s)) {
              cpuRawUser = u;
              cpuRawSystem = s;
            }
          }
        }
      }
    } else if (part.startsWith('CPUEXTRA:')) {
      const extra = part.slice(9).trim().split(/\s+/);
      if (extra.length >= 4) {
        const cx = Number.parseInt(extra[0], 10);
        const ir = Number.parseInt(extra[1], 10);
        const pr = Number.parseInt(extra[2], 10);
        const pb = Number.parseInt(extra[3], 10);
        if (Number.isFinite(cx)) cpuRawCtxt = cx;
        if (Number.isFinite(ir)) cpuRawIntr = ir;
        if (Number.isFinite(pr)) procsRunning = pr;
        if (Number.isFinite(pb)) procsBlocked = pb;
      }
    } else if (part.startsWith('CORES:')) {
      const val = Number.parseInt(part.slice(6).trim(), 10);
      if (Number.isFinite(val) && val > 0) cpuCores = val;
    } else if (part.startsWith('PERCORERAW:')) {
      const coreStr = part.slice(11).trim();
      if (coreStr) {
        cpuPerCoreRaw = coreStr
          .split(',')
          .map((v) => {
            const coreParts = v.trim().split(':');
            if (coreParts.length >= 2) {
              const total = Number.parseInt(coreParts[0], 10);
              const idle = Number.parseInt(coreParts[1], 10);
              if (Number.isFinite(total) && Number.isFinite(idle)) return { total, idle };
            }
            return null;
          })
          .filter((v): v is { total: number; idle: number } => v !== null);
      }
    } else if (part.startsWith('MEMINFO:')) {
      const memParts = part.slice(8).trim().split(/\s+/);
      if (memParts.length >= 4) {
        const total = Number.parseInt(memParts[0], 10);
        const free = Number.parseInt(memParts[1], 10);
        const buffers = Number.parseInt(memParts[2], 10);
        const cached = Number.parseInt(memParts[3], 10);
        if (Number.isFinite(total)) memTotal = total;
        if (Number.isFinite(free)) memFree = free;
        if (Number.isFinite(buffers)) memBuffers = buffers;
        if (Number.isFinite(cached)) memCached = cached;

        const memAvail = memParts.length >= 9 ? Number.parseInt(memParts[8], 10) : -1;
        if (memTotal !== null && Number.isFinite(memAvail) && memAvail >= 0) {
          memUsed = Math.max(0, memTotal - memAvail);
        } else if (memTotal !== null && memFree !== null && memBuffers !== null && memCached !== null) {
          memUsed = Math.max(0, memTotal - memFree - memBuffers - memCached);
        }
        if (memParts.length >= 6) {
          const st = Number.parseInt(memParts[4], 10);
          const sf = Number.parseInt(memParts[5], 10);
          if (Number.isFinite(st)) swapTotal = st;
          if (Number.isFinite(sf) && swapTotal !== null) {
            swapUsed = Math.max(0, swapTotal - sf);
          }
        }
        if (memParts.length >= 8) {
          const ac = Number.parseInt(memParts[6], 10);
          const sl = Number.parseInt(memParts[7], 10);
          if (Number.isFinite(ac)) memActive = ac;
          if (Number.isFinite(sl)) memSlab = sl;
        }
      }
    } else if (part.startsWith('PSI:')) {
      psi = parsePsiPayload(part.slice(4));
    } else if (part.startsWith('DISKS:')) {
      disks = parseDisksPayload(part.slice(6));
    } else if (part.startsWith('INODES:')) {
      inodesMap = parseInodesPayload(part.slice(7));
    } else if (part.startsWith('NET:')) {
      const netStr = part.slice(4).trim();
      if (netStr) {
        for (const entry of netStr.split(',')) {
          const netParts = entry.split(':');
          if (netParts.length >= 3) {
            const name = netParts[0];
            const rxBytes = Number.parseInt(netParts[1], 10);
            const txBytes = Number.parseInt(netParts[2], 10);
            if (Number.isFinite(rxBytes) && Number.isFinite(txBytes)) {
              const sample: RawNetInterfaceSample = { name, rxBytes, txBytes };
              if (netParts.length >= 9) {
                sample.rxPackets = Number.parseInt(netParts[3], 10) || 0;
                sample.txPackets = Number.parseInt(netParts[4], 10) || 0;
                sample.rxErrors = Number.parseInt(netParts[5], 10) || 0;
                sample.rxDrops = Number.parseInt(netParts[6], 10) || 0;
                sample.txErrors = Number.parseInt(netParts[7], 10) || 0;
                sample.txDrops = Number.parseInt(netParts[8], 10) || 0;
              }
              networkInterfaces.push(sample);
            }
          }
        }
      }
    } else if (part.startsWith('TCPRETRANS:')) {
      const val = Number.parseInt(part.slice(11).trim(), 10);
      if (Number.isFinite(val) && val >= 0) tcpRetransmitsRaw = val;
    } else if (part.startsWith('FD:')) {
      const [u, m] = part.slice(3).trim().split(':');
      const used = Number.parseInt(u, 10);
      const max = Number.parseInt(m, 10);
      if (Number.isFinite(used) && Number.isFinite(max) && max > 0) {
        fdUsed = used;
        fdMax = max;
      }
    } else if (part.startsWith('USERS:')) {
      const val = Number.parseInt(part.slice(6).trim(), 10);
      if (Number.isFinite(val) && val >= 0) activeUsers = val;
    } else if (part.startsWith('REBOOT:')) {
      rebootRequired = part.slice(7).trim() === '1';
    } else if (part.startsWith('GPU:')) {
      ({ gpu, gpuName, gpuMemUsed, gpuMemTotal, gpus } = parseGpuStats(part));
    } else if (part.startsWith('THERMALS:')) {
      thermals = parseThermalSensors(part.slice(9));
    } else if (part.startsWith('HOST:')) {
      hostname = part.slice(5).trim();
    } else if (part.startsWith('OS:')) {
      osName = part.slice(3).trim();
    } else if (part.startsWith('KERNEL:')) {
      kernelRelease = part.slice(7).trim();
    } else if (part.startsWith('UPTIME:')) {
      const u = Number(part.slice(7).trim());
      if (part.slice(7).trim() !== '' && Number.isFinite(u) && u >= 0) uptimeSeconds = u;
    } else if (part.startsWith('LOAD:')) {
      const loadText = part.slice(5).trim();
      if (loadText) {
        loadAverage = loadText
          .split(/\s+/)
          .map((v) => Number(v))
          .filter((v) => Number.isFinite(v) && v >= 0)
          .slice(0, 3);
      }
    }
  }

  if (osFamily === 'unknown' && sawCpuRaw) osFamily = 'linux';

  let diskRates = diskIoRates(diskIo, prevDelta.prevDiskIo);
  if (
    diskRates.diskReadSpeed == null &&
    macIo &&
    prevDelta.prevMacIo &&
    macIo.timestamp > prevDelta.prevMacIo.timestamp &&
    macIo.totalMb >= prevDelta.prevMacIo.totalMb
  ) {
    const dt = macIo.timestamp - prevDelta.prevMacIo.timestamp;
    const deltaBytes = (macIo.totalMb - prevDelta.prevMacIo.totalMb) * 1048576;
    const deltaXfrs = Math.max(0, macIo.totalXfrs - prevDelta.prevMacIo.totalXfrs);
    diskRates = {
      ...diskRates,
      diskReadSpeed: deltaBytes / dt,
      diskWriteSpeed: 0,
      diskReadIops: Number((deltaXfrs / dt).toFixed(1)),
      diskWriteIops: 0,
    };
  }

  disks = withPartitionIo(disks, diskMounts, partitionIo, prevDelta.prevPartitionIo).map((disk) => {
    const inode = inodesMap.get(disk.mountPoint);
    return inode ? { ...disk, ...inode } : disk;
  });

  // Network rates (bytes/s, pps, errors/drops delta + drops/sec, TCP retransmits/s)
  const prevNet = prevDelta.prevNet;
  const timeDelta = prevNet && prevNet.timestamp > 0 ? (now - prevNet.timestamp) / 1000 : 0;
  let netRxSpeed = 0;
  let netTxSpeed = 0;
  let netRxPps = 0;
  let netTxPps = 0;
  let netErrorsDelta = 0;
  let netDropsDelta = 0;
  const netInterfaces: MonitorNetInterface[] = [];
  const networkReady = Boolean(prevNet && prevNet.timestamp > 0 && prevNet.interfaces.length > 0 && timeDelta > 0);
  for (const iface of networkInterfaces) {
    const prevIface = networkReady ? prevNet!.interfaces.find((p) => p.name === iface.name) : undefined;
    const rxDelta = prevIface ? iface.rxBytes - prevIface.rxBytes : 0;
    const txDelta = prevIface ? iface.txBytes - prevIface.txBytes : 0;
    const rxSpeed = prevIface && rxDelta > 0 ? Math.round(rxDelta / timeDelta) : 0;
    const txSpeed = prevIface && txDelta > 0 ? Math.round(txDelta / timeDelta) : 0;
    netRxSpeed += rxSpeed;
    netTxSpeed += txSpeed;

    let rxPps = 0;
    let txPps = 0;
    if (prevIface && iface.rxPackets != null && prevIface.rxPackets != null && iface.rxPackets >= prevIface.rxPackets) {
      rxPps = Math.round((iface.rxPackets - prevIface.rxPackets) / timeDelta);
      netRxPps += rxPps;
    }
    if (prevIface && iface.txPackets != null && prevIface.txPackets != null && iface.txPackets >= prevIface.txPackets) {
      txPps = Math.round((iface.txPackets - prevIface.txPackets) / timeDelta);
      netTxPps += txPps;
    }
    if (prevIface && iface.rxErrors != null && prevIface.rxErrors != null && iface.rxErrors > prevIface.rxErrors) {
      netErrorsDelta += iface.rxErrors - prevIface.rxErrors;
    }
    if (prevIface && iface.txErrors != null && prevIface.txErrors != null && iface.txErrors > prevIface.txErrors) {
      netErrorsDelta += iface.txErrors - prevIface.txErrors;
    }
    if (prevIface && iface.rxDrops != null && prevIface.rxDrops != null && iface.rxDrops > prevIface.rxDrops) {
      netDropsDelta += iface.rxDrops - prevIface.rxDrops;
    }
    if (prevIface && iface.txDrops != null && prevIface.txDrops != null && iface.txDrops > prevIface.txDrops) {
      netDropsDelta += iface.txDrops - prevIface.txDrops;
    }
    netInterfaces.push({
      ...iface,
      rxSpeed,
      txSpeed,
      rxPps,
      txPps,
    });
  }
  const netDropsPerSec = networkReady && timeDelta > 0 ? Number((netDropsDelta / timeDelta).toFixed(2)) : 0;

  let tcpRetransmitsPerSec: number | null = null;
  if (
    networkReady &&
    tcpRetransmitsRaw != null &&
    prevNet?.tcpRetransmits != null &&
    tcpRetransmitsRaw >= prevNet.tcpRetransmits
  ) {
    tcpRetransmitsPerSec = Number(((tcpRetransmitsRaw - prevNet.tcpRetransmits) / timeDelta).toFixed(2));
  }

  // CPU delta + breakdown (1-decimal precision)
  const prevCpu = prevDelta.prevCpu;
  let cpu: number | null = null;
  let cpuUser: number | null = cpuBreakUser;
  let cpuSystem: number | null = cpuBreakSys;
  let cpuIdle: number | null = cpuBreakIdle;
  let cpuIowait: number | null = null;
  let cpuSteal: number | null = null;
  let contextSwitchesPerSec: number | null = null;
  let interruptsPerSec: number | null = null;
  let cpuPerCore: number[] = [];

  if (cpuRawTotal !== null && cpuRawIdle !== null && prevCpu && prevCpu.total > 0) {
    const totalDelta = cpuRawTotal - prevCpu.total;
    const idleDelta = cpuRawIdle - prevCpu.idle;
    if (totalDelta > 0) {
      cpu = Number(Math.max(0, Math.min(100, 100 - (idleDelta / totalDelta) * 100)).toFixed(1));
      cpuIdle = Number(Math.max(0, Math.min(100, (idleDelta / totalDelta) * 100)).toFixed(1));
      const iowaitDelta = cpuRawIowait - prevCpu.iowait;
      const stealDelta = cpuRawSteal - prevCpu.steal;
      if (iowaitDelta >= 0) cpuIowait = Number(Math.max(0, Math.min(100, (iowaitDelta / totalDelta) * 100)).toFixed(1));
      if (stealDelta >= 0) cpuSteal = Number(Math.max(0, Math.min(100, (stealDelta / totalDelta) * 100)).toFixed(1));
      if (cpuRawUser !== null && cpuRawSystem !== null && prevCpu.user >= 0 && prevCpu.system >= 0) {
        const userDelta = cpuRawUser - prevCpu.user;
        const sysDelta = cpuRawSystem - prevCpu.system;
        if (userDelta >= 0) cpuUser = Number(Math.max(0, Math.min(100, (userDelta / totalDelta) * 100)).toFixed(1));
        if (sysDelta >= 0) cpuSystem = Number(Math.max(0, Math.min(100, (sysDelta / totalDelta) * 100)).toFixed(1));
      }
    }
    const cpuSec = (now - prevCpu.timestamp) / 1000;
    if (cpuSec > 0) {
      if (cpuRawCtxt != null && prevCpu.ctxt != null && cpuRawCtxt >= prevCpu.ctxt) {
        contextSwitchesPerSec = Math.round((cpuRawCtxt - prevCpu.ctxt) / cpuSec);
      }
      if (cpuRawIntr != null && prevCpu.intr != null && cpuRawIntr >= prevCpu.intr) {
        interruptsPerSec = Math.round((cpuRawIntr - prevCpu.intr) / cpuSec);
      }
    }
  }
  if (cpu === null && cpuDirect !== null) {
    cpu = cpuDirect;
  }

  // Only populate per-core utilization once a valid prior sample exists (never fake 0%s on first load).
  if (cpuPerCoreRaw.length > 0 && prevCpu && prevCpu.perCore.length > 0) {
    cpuPerCore = cpuPerCoreRaw.map((core, index) => {
      const prevCore = prevCpu.perCore[index];
      if (prevCore) {
        const totalDelta = core.total - prevCore.total;
        const idleDelta = core.idle - prevCore.idle;
        if (totalDelta > 0) {
          return Math.max(0, Math.min(100, Math.round(100 - (idleDelta / totalDelta) * 100)));
        }
      }
      return 0;
    });
  }

  if (cpu === null && memTotal === null && cpuCores === null) {
    return { ok: false, error: 'Unable to parse server stats (unsupported OS or shell)' };
  }

  const rootDisk = disks.find((d) => d.mountPoint === '/') ?? disks[0];
  const nextDelta: TelemetryDeltaState = {
    prevCpu:
      cpuRawTotal !== null && cpuRawIdle !== null
        ? {
            total: cpuRawTotal,
            idle: cpuRawIdle,
            iowait: cpuRawIowait,
            steal: cpuRawSteal,
            user: cpuRawUser ?? -1,
            system: cpuRawSystem ?? -1,
            ctxt: cpuRawCtxt ?? undefined,
            intr: cpuRawIntr ?? undefined,
            perCore: cpuPerCoreRaw,
            timestamp: now,
          }
        : prevDelta.prevCpu,
    prevNet: {
      interfaces: networkInterfaces,
      tcpRetransmits: tcpRetransmitsRaw,
      timestamp: now,
    },
    prevDiskIo: diskIo,
    prevPartitionIo: partitionIo,
    prevMacIo: macIo ?? prevDelta.prevMacIo,
  };

  return {
    ok: true,
    needsSeparateLinuxDisks: sawCpuRaw && disks.length === 0,
    nextDelta,
    stats: {
      osFamily,
      cpu,
      cpuUser,
      cpuSystem,
      cpuIdle,
      cpuIowait,
      cpuSteal,
      cpuCores,
      cpuPerCore,
      contextSwitchesPerSec,
      interruptsPerSec,
      procsRunning,
      procsBlocked,
      gpu,
      gpuName,
      gpuMemUsed,
      gpuMemTotal,
      gpus,
      thermals,
      psi,
      memTotal,
      memUsed,
      memFree,
      memActive,
      memSlab,
      memBuffers,
      memCached,
      swapTotal,
      swapUsed,
      diskPercent: rootDisk ? rootDisk.percent : null,
      diskUsed: rootDisk ? rootDisk.used : null,
      diskTotal: rootDisk ? rootDisk.total : null,
      disks,
      ...diskRates,
      networkReady,
      netRxSpeed,
      netTxSpeed,
      netRxPps,
      netTxPps,
      netErrorsDelta,
      netDropsDelta,
      netDropsPerSec,
      tcpRetransmitsPerSec,
      fdUsed,
      fdMax,
      activeUsers,
      rebootRequired,
      latencyMs: options.latencyMs ?? null,
      responseLatencyMs: options.responseLatencyMs ?? null,
      netInterfaces,
      hostname,
      osName,
      kernelRelease,
      uptimeSeconds,
      loadAverage,
    },
  };
}

function parseBusyBoxRssKb(raw: string): number {
  const m = raw.trim().match(/^([0-9.]+)([kKmMgG]?)$/);
  if (!m) return 0;
  const val = Number.parseFloat(m[1]);
  if (!Number.isFinite(val)) return 0;
  const unit = m[2].toLowerCase();
  if (unit === 'g') return Math.round(val * 1024 * 1024);
  if (unit === 'm') return Math.round(val * 1024);
  return Math.round(val);
}

export function parseProcessesOutput(stdout: string): ProcessRow[] {
  const rows: ProcessRow[] = [];
  let mode: 'standard' | 'busybox' | 'windows' = 'standard';

  for (const rawLine of String(stdout || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line === '__NC_PS_BUSYBOX__') {
      mode = 'busybox';
      continue;
    }
    if (line === '__NC_PS_WIN__') {
      mode = 'windows';
      continue;
    }

    if (mode === 'windows') {
      const cols = rawLine.split('\t');
      if (cols.length < 8) continue;
      const pid = Number.parseInt(cols[0].trim(), 10);
      const cpuPercent = Number.parseFloat(cols[2].trim());
      const memPercent = Number.parseFloat(cols[3].trim());
      const rssKb = Number.parseInt(cols[4].trim(), 10);
      if (!Number.isSafeInteger(pid)) continue;
      rows.push({
        pid,
        user: cols[1].trim() || '-',
        cpuPercent: Number.isFinite(cpuPercent) ? cpuPercent : 0,
        memPercent: Number.isFinite(memPercent) ? memPercent : 0,
        rssKb: Number.isFinite(rssKb) ? rssKb : 0,
        state: cols[5].trim() || 'R',
        elapsed: cols[6].trim() || '-',
        command: cols.slice(7).join('\t').trim(),
      });
      continue;
    }

    if (mode === 'busybox') {
      const bb = line.match(/^(\d+)\s+(\S+)\s+(\S+)\s+(\S+)\s+(.+)$/);
      if (!bb) continue;
      const pid = Number.parseInt(bb[1], 10);
      if (!Number.isSafeInteger(pid)) continue;
      rows.push({
        pid,
        user: bb[2],
        cpuPercent: 0,
        memPercent: 0,
        rssKb: parseBusyBoxRssKb(bb[3]),
        state: bb[4],
        elapsed: '--',
        command: bb[5].trim(),
      });
      continue;
    }

    const match = line.match(/^(\d+)\s+(\S+)\s+([0-9.]+)\s+([0-9.]+)\s+(\d+)\s+(\S+)\s+(\S+)\s+(.+)$/);
    if (!match) continue;
    const pid = Number.parseInt(match[1], 10);
    const cpuPercent = Number.parseFloat(match[3]);
    const memPercent = Number.parseFloat(match[4]);
    const rssKb = Number.parseInt(match[5], 10);
    if (!Number.isSafeInteger(pid) || !Number.isFinite(cpuPercent) || !Number.isFinite(memPercent)) continue;
    rows.push({
      pid,
      user: match[2],
      cpuPercent,
      memPercent,
      rssKb: Number.isFinite(rssKb) ? rssKb : 0,
      state: match[6],
      elapsed: match[7],
      command: match[8].trim(),
    });
  }
  return rows;
}

export function parseServicesAndContainersOutput(stdout: string): {
  services: SystemdServiceRow[];
  containers: ContainerRow[];
} {
  const services: SystemdServiceRow[] = [];
  const containers: ContainerRow[] = [];
  const containerStats = new Map<
    string,
    { cpuPercent: string; memUsage: string; memPercent: string; netIo: string; blockIo: string }
  >();
  let section:
    | 'none'
    | 'systemd'
    | 'launchd'
    | 'openrc'
    | 'bsdsvc'
    | 'winsvc'
    | 'docker'
    | 'dockerStats'
    | 'podman'
    | 'podmanStats' = 'none';

  for (const rawLine of String(stdout || '').split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (trimmed === '__NC_SYSTEMD__') { section = 'systemd'; continue; }
    if (trimmed === '__NC_LAUNCHD__') { section = 'launchd'; continue; }
    if (trimmed === '__NC_OPENRC__') { section = 'openrc'; continue; }
    if (trimmed === '__NC_BSDSVC__') { section = 'bsdsvc'; continue; }
    if (trimmed === '__NC_WINSVC__') { section = 'winsvc'; continue; }
    if (trimmed === '__NC_DOCKER__') { section = 'docker'; continue; }
    if (trimmed === '__NC_DOCKER_STATS__') { section = 'dockerStats'; continue; }
    if (trimmed === '__NC_PODMAN__') { section = 'podman'; continue; }
    if (trimmed === '__NC_PODMAN_STATS__') { section = 'podmanStats'; continue; }
    if (!trimmed) continue;

    if (section === 'systemd') {
      const m = trimmed.match(/^(\S+\.service)\s+(\S+)\s+(\S+)\s+(\S+)\s*(.*)$/);
      if (m) {
        services.push({
          unit: m[1],
          loadState: m[2],
          activeState: m[3],
          subState: m[4],
          description: m[5].trim(),
          manager: 'systemd',
        });
      }
    } else if (section === 'launchd') {
      const m = trimmed.match(/^(-|\d+)\s+(-?\d+)\s+(.+)$/);
      if (m) {
        const running = m[1] !== '-';
        const exitCode = Number.parseInt(m[2], 10);
        services.push({
          unit: m[3].trim(),
          loadState: 'loaded',
          activeState: running ? 'active' : exitCode !== 0 ? 'failed' : 'inactive',
          subState: running ? `pid ${m[1]}` : `exit ${m[2]}`,
          description: 'launchd job',
          manager: 'launchd',
        });
      }
    } else if (section === 'openrc') {
      const m = trimmed.match(/^([a-zA-Z0-9._-]+)\s+\[\s*([^\]]+?)\s*\]/);
      if (m) {
        const st = m[2].trim().toLowerCase();
        services.push({
          unit: m[1],
          loadState: 'loaded',
          activeState: st === 'started' ? 'active' : st === 'crashed' ? 'failed' : 'inactive',
          subState: st,
          description: 'OpenRC service',
          manager: 'openrc',
        });
      }
    } else if (section === 'bsdsvc') {
      if (trimmed.startsWith('/')) {
        const unit = trimmed.split('/').pop() || trimmed;
        services.push({
          unit,
          loadState: 'enabled',
          activeState: 'active',
          subState: 'rc.d',
          description: trimmed,
          manager: 'bsd',
        });
      }
    } else if (section === 'winsvc') {
      const cols = rawLine.split('\t');
      if (cols.length >= 4) {
        const rawStatus = cols[2].trim().toLowerCase();
        services.push({
          unit: cols[0].trim(),
          loadState: cols[1].trim(),
          activeState: rawStatus === 'running' ? 'active' : rawStatus === 'stopped' ? 'inactive' : rawStatus,
          subState: cols[2].trim(),
          description: cols.slice(3).join('\t').trim(),
          manager: 'windows',
        });
      }
    } else if (section === 'docker' || section === 'podman') {
      const cols = rawLine.split('\t');
      if (cols.length >= 5) {
        const id = cols[0].trim();
        if (!id) continue;
        containers.push({
          runtime: section,
          id: id.slice(0, 12),
          name: cols[1].trim(),
          image: cols[2].trim(),
          state: cols[3].trim(),
          status: cols[4].trim(),
          ports: (cols[5] ?? '').trim(),
        });
      }
    } else if (section === 'dockerStats' || section === 'podmanStats') {
      const cols = rawLine.split('\t');
      if (cols.length >= 6) {
        const runtime = section === 'dockerStats' ? 'docker' : 'podman';
        const shortId = cols[0].trim().slice(0, 12);
        if (shortId) {
          containerStats.set(`${runtime}:${shortId}`, {
            cpuPercent: cols[1].trim(),
            memUsage: cols[2].trim(),
            memPercent: cols[3].trim(),
            netIo: cols[4].trim(),
            blockIo: cols[5].trim(),
          });
        }
      }
    }
  }

  for (const c of containers) {
    const st = containerStats.get(`${c.runtime}:${c.id}`);
    if (st) {
      c.cpuPercent = st.cpuPercent;
      c.memUsage = st.memUsage;
      c.memPercent = st.memPercent;
      c.netIo = st.netIo;
      c.blockIo = st.blockIo;
    }
  }

  return { services, containers };
}

function parseAddressPort(endpoint: string): { address: string; port: number | null } {
  const clean = endpoint.trim();
  const colonIdx = clean.lastIndexOf(':');
  if (colonIdx >= 0) {
    const address = clean.slice(0, colonIdx).replace(/^\[|\]$/g, '');
    const portStr = clean.slice(colonIdx + 1);
    const port = /^\d+$/.test(portStr) ? Number.parseInt(portStr, 10) : null;
    return { address, port };
  }
  // BSD/macOS netstat dot-port syntax (e.g. 127.0.0.1.8080, *.22, ::1.5432)
  const dotIdx = clean.lastIndexOf('.');
  if (dotIdx >= 0) {
    const portStr = clean.slice(dotIdx + 1);
    if (/^\d+$/.test(portStr) || portStr === '*') {
      return {
        address: clean.slice(0, dotIdx),
        port: /^\d+$/.test(portStr) ? Number.parseInt(portStr, 10) : null,
      };
    }
  }
  return { address: clean, port: null };
}

function normalizeWindowsNetstat(lines: string[]): string[] {
  const names = new Map<string, string>();
  const counts = new Map<string, number>();
  const tcpRows: string[] = [];
  const udpRows: string[] = [];
  let readingNetstat = false;

  for (const line of lines) {
    if (line.trim() === '__NC_NETSTAT_WIN__') {
      readingNetstat = true;
      continue;
    }
    if (!readingNetstat) {
      const name = line.match(/^(\d+)\t([^\t]+)$/);
      if (name) names.set(name[1], name[2]);
      continue;
    }

    const match = line.trim().match(/^(TCP|UDP)\s+(\S+)\s+\S+\s+(?:(\S+)\s+)?(\d+)$/i);
    if (!match) continue;
    const [, transport, local, rawState, pid] = match;
    const protocol = transport.toLowerCase();
    const tcp = protocol === 'tcp';
    if (tcp !== Boolean(rawState)) continue;
    const tcpState = rawState?.toUpperCase();
    const state = tcpState === 'LISTENING' ? 'LISTEN' : (tcpState ?? 'UNCONN');
    if (tcp) counts.set(state, (counts.get(state) ?? 0) + 1);

    const rows = tcp ? tcpRows : udpRows;
    if ((tcp && state !== 'LISTEN') || rows.length >= (tcp ? 150 : 80)) continue;
    const { address, port } = parseAddressPort(local);
    if (port != null) rows.push([protocol, state, address, port, '*', names.get(pid) ?? '', pid].join('\t'));
  }

  return [
    '__NC_PORTS_WIN__',
    ...tcpRows,
    ...udpRows,
    '__NC_SOCKSUMMARY__',
    ...Array.from(counts, ([state, count]) => `${state}:${count}`),
  ];
}

export function parsePortsOutput(stdout: string): {
  ports: PortRow[];
  summary: SocketSummary;
} {
  const ports: PortRow[] = [];
  const summary: SocketSummary = {
    total: 0,
    established: 0,
    listen: 0,
    synRecv: 0,
    timeWait: 0,
    closeWait: 0,
    other: 0,
    available: false,
  };
  let section: 'ports' | 'portsWin' | 'summary' = 'ports';

  const lines = String(stdout || '').trimStart().split(/\r?\n/);
  const rows = lines[0]?.trim() === '__NC_PORT_PROCESSES__' ? normalizeWindowsNetstat(lines) : lines;
  for (const rawLine of rows) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line === '__NC_PORTS__') { section = 'ports'; continue; }
    if (line === '__NC_PORTS_WIN__') { section = 'portsWin'; continue; }
    if (line === '__NC_SOCKSUMMARY__') { section = 'summary'; continue; }

    if (section === 'summary') {
      const [stateKey, countRaw] = line.split(':');
      const count = Number.parseInt(countRaw, 10);
      if (!Number.isFinite(count) || count <= 0) continue;
      summary.available = true;
      summary.total += count;
      const upper = stateKey.toUpperCase();
      if (upper === 'ESTAB' || upper === 'ESTABLISHED') summary.established += count;
      else if (upper === 'LISTEN') summary.listen += count;
      else if (upper === 'SYN-RECV' || upper === 'SYN_RECV' || upper === 'SYNRECEIVED' || upper === 'SYN_RECEIVED') summary.synRecv += count;
      else if (upper === 'TIME-WAIT' || upper === 'TIME_WAIT' || upper === 'TIMEWAIT') summary.timeWait += count;
      else if (upper === 'CLOSE-WAIT' || upper === 'CLOSE_WAIT' || upper === 'CLOSEWAIT') summary.closeWait += count;
      else summary.other += count;
      continue;
    }

    if (section === 'portsWin') {
      const cols = rawLine.split('\t');
      if (cols.length >= 7) {
        const portNum = Number.parseInt(cols[3].trim(), 10);
        const pidNum = Number.parseInt(cols[6].trim(), 10);
        ports.push({
          protocol: cols[0].trim().toLowerCase(),
          state: cols[1].trim().toUpperCase(),
          localAddress: cols[2].trim(),
          port: Number.isFinite(portNum) ? portNum : null,
          peerAddress: cols[4].trim(),
          process: cols[5].trim(),
          pid: Number.isFinite(pidNum) ? pidNum : null,
        });
      }
      continue;
    }

    // Modern & legacy ss output
    const ssMatch = line.match(/^(tcp|udp|tcp6|udp6)\s+(\S+)\s+\d+\s+\d+\s+(\S+)\s+(\S+)(?:\s+(.*))?$/i);
    if (ssMatch) {
      const { address, port } = parseAddressPort(ssMatch[3]);
      const extra = ssMatch[5] ?? '';
      const procMatch = extra.match(/"([^"]+)",pid=(\d+)/);
      ports.push({
        protocol: ssMatch[1].toLowerCase(),
        state: ssMatch[2].toUpperCase(),
        localAddress: address,
        port,
        peerAddress: ssMatch[4],
        process: procMatch ? procMatch[1] : '',
        pid: procMatch ? Number.parseInt(procMatch[2], 10) : null,
      });
      continue;
    }

    // Linux netstat -tulnp (handles BOTH TCP with state column AND UDP where state is omitted and pid/proc is in col 6)
    // Also supports BSD/macOS netstat -an (tcp4/tcp6/udp4/udp6 with dot-port)
    const nsMatch = line.match(/^(tcp46|tcp4|tcp6|tcp|udp46|udp4|udp6|udp)\s+\d+\s+\d+\s+(\S+)\s+(\S+)(?:\s+(.*))?$/i);
    if (nsMatch) {
      const proto = nsMatch[1].toLowerCase().replace('46', '6').replace('4', '');
      const { address, port } = parseAddressPort(nsMatch[2]);
      const restTokens = (nsMatch[4] ?? '').trim().split(/\s+/).filter(Boolean);
      let state = proto.startsWith('udp') ? 'UNCONN' : 'LISTEN';
      let pid: number | null = null;
      let proc = '';
      for (const tok of restTokens) {
        const pidProc = tok.match(/^(\d+)\/(.+)$/);
        if (pidProc) {
          pid = Number.parseInt(pidProc[1], 10);
          proc = pidProc[2];
        } else if (tok !== '-' && /^[A-Z_]+$/i.test(tok)) {
          state = tok.toUpperCase();
        }
      }
      if (state === 'LISTEN' || state === 'UNCONN' || proto.startsWith('udp')) {
        ports.push({
          protocol: proto,
          state,
          localAddress: address,
          port,
          peerAddress: nsMatch[3],
          process: proc,
          pid,
        });
      }
      continue;
    }

    // lsof TCP (LISTEN) and UDP endpoints
    const lsofTcp = line.match(/^(\S+)\s+(\d+)\s+\S+\s+\S+\s+(IPv[46])\s+\S+\s+\S+\s+(TCP)\s+(\S+)\s+\(LISTEN\)$/);
    if (lsofTcp) {
      const { address, port } = parseAddressPort(lsofTcp[5]);
      ports.push({
        protocol: lsofTcp[3] === 'IPv6' ? 'tcp6' : 'tcp',
        state: 'LISTEN',
        localAddress: address,
        port,
        peerAddress: '*',
        process: lsofTcp[1],
        pid: Number.parseInt(lsofTcp[2], 10),
      });
      continue;
    }
    const lsofUdp = line.match(/^(\S+)\s+(\d+)\s+\S+\s+\S+\s+(IPv[46])\s+\S+\s+\S+\s+(UDP)\s+(\S+)$/);
    if (lsofUdp) {
      const endpoint = lsofUdp[5].split('->')[0];
      const { address, port } = parseAddressPort(endpoint);
      if (port != null) {
        ports.push({
          protocol: lsofUdp[3] === 'IPv6' ? 'udp6' : 'udp',
          state: 'UNCONN',
          localAddress: address,
          port,
          peerAddress: '*',
          process: lsofUdp[1],
          pid: Number.parseInt(lsofUdp[2], 10),
        });
      }
    }
  }

  return { ports, summary };
}

export function parseSystemAuditOutput(stdout: string): SystemAuditSnapshot {
  const result: SystemAuditSnapshot = {
    fdUsed: null,
    fdMax: null,
    loggedInUsers: [],
    recentLogins: [],
    failedAuthCount: null,
    rebootRequired: false,
    upgradablePackages: null,
    packageManager: null,
    scheduledTasks: [],
    storageHealth: [],
    interfaces: [],
  };
  let section:
    | 'none'
    | 'fd'
    | 'reboot'
    | 'who'
    | 'last'
    | 'failed'
    | 'updates'
    | 'timers'
    | 'cron'
    | 'smart'
    | 'ifaces' = 'none';

  for (const rawLine of String(stdout || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line === '__NC_FD__') { section = 'fd'; continue; }
    if (line === '__NC_REBOOT__') { section = 'reboot'; continue; }
    if (line === '__NC_WHO__') { section = 'who'; continue; }
    if (line === '__NC_LAST__') { section = 'last'; continue; }
    if (line === '__NC_FAILEDAUTH__') { section = 'failed'; continue; }
    if (line === '__NC_UPDATES__') { section = 'updates'; continue; }
    if (line === '__NC_TIMERS__') { section = 'timers'; continue; }
    if (line === '__NC_CRON__') { section = 'cron'; continue; }
    if (line === '__NC_SMART__') { section = 'smart'; continue; }
    if (line === '__NC_IFACES__') { section = 'ifaces'; continue; }
    if (!line) continue;

    if (section === 'fd') {
      const [u, m] = line.split(':');
      const used = Number.parseInt(u, 10);
      const max = Number.parseInt(m, 10);
      if (Number.isFinite(used) && Number.isFinite(max) && max > 0) {
        result.fdUsed = used;
        result.fdMax = max;
      }
    } else if (section === 'reboot') {
      result.rebootRequired = line === '1';
    } else if (section === 'who') {
      const m = line.match(/^(\S+)\s+(\S+)\s+(\S+\s+\S+(?:\s+\S+)?)(?:\s+\(([^)]+)\))?/);
      if (m) {
        result.loggedInUsers.push({
          user: m[1],
          tty: m[2],
          since: m[3],
          from: m[4] ?? 'local',
        });
      }
    } else if (section === 'last') {
      if (!/^wtmp begins/i.test(line) && !/^reboot\s+/i.test(line)) {
        result.recentLogins.push(line);
      }
    } else if (section === 'failed') {
      const n = Number.parseInt(line, 10);
      if (Number.isFinite(n) && n >= 0) result.failedAuthCount = n;
    } else if (section === 'updates') {
      const [mgr, cnt] = line.split(':');
      const n = Number.parseInt(cnt, 10);
      if (mgr && Number.isFinite(n) && n >= 0) {
        result.packageManager = mgr.trim();
        result.upgradablePackages = n;
      }
    } else if (section === 'timers') {
      const m = line.match(/^(.+?)\s{2,}(\S+\.timer)\s+(\S+)$/);
      if (m) {
        result.scheduledTasks!.push({
          name: m[2],
          schedule: m[3],
          nextRun: m[1].trim(),
          source: 'systemd',
        });
      }
    } else if (section === 'cron') {
      const parts = line.split(/\s+/);
      if (parts.length >= 6) {
        result.scheduledTasks!.push({
          name: parts.slice(5).join(' '),
          schedule: parts.slice(0, 5).join(' '),
          source: 'cron',
        });
      } else if (line.startsWith('@') && parts.length >= 2) {
        result.scheduledTasks!.push({
          name: parts.slice(1).join(' '),
          schedule: parts[0],
          source: 'cron',
        });
      }
    } else if (section === 'smart') {
      const cols = rawLine.split('\t');
      if (cols.length >= 2) {
        result.storageHealth!.push({ device: cols[0].trim(), status: cols[1].trim() });
      }
    } else if (section === 'ifaces') {
      const tabCols = rawLine.split('\t');
      if (tabCols.length >= 3) {
        result.interfaces!.push({
          name: tabCols[0].trim(),
          state: tabCols[1].trim(),
          addresses: tabCols[2].trim(),
        });
      } else {
        const sp = line.match(/^(\S+)\s+(\S+)\s*(.*)$/);
        if (sp) {
          result.interfaces!.push({
            name: sp[1],
            state: sp[2],
            addresses: sp[3].trim() || '--',
          });
        }
      }
    }
  }
  return result;
}
