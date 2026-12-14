import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildGpuProbeCommand,
  buildPingCommand,
  buildPrimaryStatsCommand,
  buildServicesAndContainersCommand,
  buildSystemLogsCommand,
  buildWindowsGenericGpuCommand,
  buildWindowsGpuCommand,
  buildWindowsStatsCommand,
} from '../src/domain/collectors.js';
import { WINDOWS_GPU_DENIED } from '../src/domain/windowsCommands.js';
import { MonitorEngine, WindowsAdminRequiredError } from '../src/services/monitorEngine.js';
import type { HostExecOptions, MonitorHostBridge } from '../src/services/hostBridge.js';

const windowsStats = 'OSFAM:windows|CPURAW:1000 500|CORES:4|MEMINFO:8192 4096 0 0 0 0|DISKS:C::50.0:200.0:25:NTFS|HOST:WIN-01|OS:Windows Server 2022|KERNEL:10.0|UPTIME:1200';
const windowsGpuCsv = '0, NVIDIA GeForce RTX 4080, 40, 14693, 16376, 35.79, 106.53';
const windowsGenericGpuPayload = [
  'GPU:26 4352 49152 Intel(R) UHD Graphics 770',
  '0\tIntel(R) UHD Graphics 770\t24\t256\t32768\tN/A\tN/A',
  '1\tNVIDIA GeForce RTX 4080\t28\t4096\t16384\tN/A\tN/A',
].join(' ;; ');

function createMockBridge(
  handler: (cmd: string) => { stdout: string; stderr?: string; exitCode?: number; latencyMs?: number },
  probeObserver?: (opts: { port?: number; protocol?: string }) => void,
): MonitorHostBridge {
  return {
    supportsHostExec: true,
    supportsHostProbe: true,
    async selectHosts() { return []; },
    async resolveHostBindings() { return []; },
    async revokeHostBinding() { return true; },
    async execHostCommand({ command }) {
      const res = handler(command);
      return {
        stdout: res.stdout,
        stderr: res.stderr ?? '',
        exitCode: res.exitCode ?? 0,
        latencyMs: res.latencyMs ?? 15,
        responseLatencyMs: 20,
      };
    },
    async probeHost({ protocol = 'rdp', port }) {
      probeObserver?.({ protocol, port });
      return {
        reachable: true,
        protocol,
        port: port ?? 3389,
        rttMs: 28,
        bannerVerified: true,
        bannerDetail: 'RDP-TLS',
        checkedAt: Date.now(),
      };
    },
    async openHostSession() { return true; },
    async setViewBadge() {},
    async copyText() { return true; },
    async confirmAction() { return true; },
    async saveJsonSnapshot() { return true; },
    async saveMarkdownReport() { return true; },
    async loadStorage() { return undefined; },
    async saveStorage() {},
  };
}

test('MonitorEngine throttles Linux disk probe, tracks Session SLA, wires failedServices alerts, and surfaces exec errors', async () => {
  let clock = 1_000_000;
  let cpuTick = 0;
  let diskExecCount = 0;
  let gpuExecCount = 0;
  let failPorts = false;
  const bridge = createMockBridge((cmd) => {
    if (cmd.includes('OSFAM:linux')) {
      cpuTick += 1;
      const total = 1000 + cpuTick * 200;
      const idle = 500 + cpuTick * 100;
      return {
        stdout: `OSFAM:linux|CPURAW:${total} ${idle} 4 0|CORES:4|PERCORERAW:250:125,250:125|MEMINFO:8192 2048 256 1024 1024 1024 2048 512 4096|NET:eth0:${cpuTick * 10000}:${cpuTick * 5000}|DISKIO:${100 + cpuTick * 5};sda:100:200|PARTITIONIO:|DISKMOUNTS:|THERMALS:cpu:48000|HOST:node-1|OS:Debian 12|KERNEL:6.1.0|UPTIME:5000|LOAD:0.40 0.35 0.30`,
        latencyMs: 18,
      };
    }
    if (cmd.includes('DISKS:$disks')) {
      diskExecCount += 1;
      return { stdout: 'DISKS:/:40.0:100.0:40:fs=ext4:/dev/sda1' };
    }
    if (cmd === buildGpuProbeCommand()) {
      gpuExecCount += 1;
      return { stdout: 'GPU:62 4096 16384 NVIDIA L4 ;; 0\tNVIDIA L4\t62\t4096\t16384\t54\t70.0' };
    }
    if (cmd.includes('__NC_SYSTEMD__')) {
      return {
        stdout: [
          '__NC_SYSTEMD__',
          'sshd.service loaded active running OpenSSH',
          'broken.service loaded failed failed Broken daemon',
          '__NC_DOCKER__',
          'deadbeef1234\tworker\timg:1\texited\tExited (1) 5m ago\t',
          '__NC_PODMAN__',
        ].join('\n'),
      };
    }
    if (cmd.includes('__NC_PORTS__')) {
      if (failPorts) return { stdout: '', stderr: 'sh: syntax error', exitCode: 2 };
      return { stdout: '__NC_PORTS__\ntcp LISTEN 0 128 0.0.0.0:22 0.0.0.0:* users:(("sshd",pid=100,fd=3))\n__NC_SOCKSUMMARY__\nLISTEN:1' };
    }
    if (cmd.includes('ps -axo pid=')) {
      return { stdout: ' 100 root 5.0 1.2 12000 Ss 10:00 /usr/sbin/sshd -D' };
    }
    if (cmd.includes('ping -c 4')) {
      return { stdout: '4 packets transmitted, 4 received, 0% packet loss' };
    }
    if (cmd.includes('HTTP:')) {
      return { stdout: 'HTTP:200 0.025' };
    }
    return { stdout: '' };
  });

  const engine = new MonitorEngine(bridge, { now: () => clock });
  const host = { hostId: 'hb_node1', hostBindingToken: 'hb_node1', label: 'Node 1', hostname: '10.0.0.10' };

  engine.reconcileHosts([host], { running: true, interval: 60 });
  await new Promise((r) => setTimeout(r, 40));

  const snap1 = engine.getSnapshot();
  assert.equal(snap1.hosts['hb_node1']?.status, 'live');
  assert.equal(snap1.hosts['hb_node1']?.stats?.disks[0]?.mountPoint, '/');
  assert.equal(snap1.hosts['hb_node1']?.stats?.gpu, 62);
  assert.equal(snap1.hosts['hb_node1']?.liveSamples, 1);
  assert.equal(snap1.hosts['hb_node1']?.totalSamples, 1);
  assert.equal(diskExecCount, 1);
  assert.equal(gpuExecCount, 1);

  // Trigger second sample 2 seconds later -> Linux disk command is throttled (cached)
  clock += 2000;
  engine.refreshAllNow();
  await new Promise((r) => setTimeout(r, 40));

  const snap2 = engine.getSnapshot();
  assert.equal(snap2.hosts['hb_node1']?.stats?.cpu, 50);
  assert.equal(snap2.hosts['hb_node1']?.points.length, 2);
  assert.equal(snap2.hosts['hb_node1']?.liveSamples, 2);
  assert.equal(diskExecCount, 1, 'Linux disk probe should be throttled within 15s window');
  assert.equal(snap2.hosts['hb_node1']?.stats?.gpu, 62);
  assert.equal(gpuExecCount, 1);

  clock += 13_000;
  engine.refreshAllNow();
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(gpuExecCount, 2);

  // Active-tab probes + Wave 1/2 features
  const procs = await engine.fetchProcesses(host);
  assert.equal(procs.length, 1);
  assert.equal(procs[0].pid, 100);

  const { services } = await engine.fetchServicesAndContainers(host);
  assert.equal(services.length, 2);
  // Wired failedServices + containerDown alerts!
  const afterSvcSnap = engine.getSnapshot();
  assert.equal(afterSvcSnap.alerts.some((a) => a.metric === 'failedServices' && !a.resolvedAt), true);
  assert.equal(afterSvcSnap.alerts.some((a) => a.metric === 'containerDown' && !a.resolvedAt), true);

  // Scoped Ack All for other host does NOT ack hb_node1 alerts
  engine.acknowledgeAllAlerts('other_host');
  assert.equal(engine.getSnapshot().alerts.every((a) => !a.acknowledged), true);
  engine.acknowledgeAllAlerts('hb_node1');
  assert.equal(engine.getSnapshot().alerts.every((a) => a.acknowledged), true);

  const { ports, summary } = await engine.fetchPorts(host);
  assert.equal(ports.length, 1);
  assert.equal(summary.listen, 1);

  // Non-zero exitCode surfaces error instead of silently returning []
  failPorts = true;
  await assert.rejects(() => engine.fetchPorts(host), /syntax error/);

  // Wave 2 Network Diagnostics + Health Checks
  const ping = await engine.runNetworkDiagnostic(host, 'ping', '1.1.1.1');
  assert.equal(ping.ok, true);
  const hc = await engine.runHealthCheck(host, {
    id: 'c1',
    hostId: host.hostId,
    name: 'Health',
    kind: 'http',
    target: 'http://127.0.0.1:8080/health',
    enabled: true,
  });
  assert.equal(hc.ok, true);

  // Removing host via reconcileHosts resolves active alerts for removed host
  engine.reconcileHosts([], { running: false, interval: 60 });
  assert.equal(engine.getSnapshot().alerts.every((a) => a.resolvedAt != null), true);

  engine.dispose();
});

test('MonitorEngine caps concurrent execs at 12 and handles Windows fallback', async () => {
  let inFlight = 0;
  let peakInFlight = 0;
  const bridge: MonitorHostBridge = {
    supportsHostExec: true,
    supportsHostProbe: true,
    async selectHosts() { return []; },
    async resolveHostBindings() { return []; },
    async revokeHostBinding() { return true; },
    async probeHost({ protocol = 'rdp', port = 3389 }) {
      return { reachable: true, protocol, port, rttMs: 20, bannerVerified: true, checkedAt: Date.now() };
    },
    async execHostCommand({ command }) {
      inFlight += 1;
      peakInFlight = Math.max(peakInFlight, inFlight);
      await new Promise((r) => setTimeout(r, 15));
      inFlight -= 1;
      if (command.includes('powershell')) {
        return {
          stdout: windowsStats,
          stderr: '',
          exitCode: 0,
          latencyMs: 12,
          responseLatencyMs: 16,
        };
      }
      return {
        stdout: 'UNSUPPORTED_OS:MINGW64_NT',
        stderr: '',
        exitCode: 0,
        latencyMs: 12,
        responseLatencyMs: 16,
      };
    },
    async openHostSession() { return true; },
    async setViewBadge() {},
    async copyText() { return true; },
    async confirmAction() { return true; },
    async saveJsonSnapshot() { return true; },
    async saveMarkdownReport() { return true; },
    async loadStorage() { return undefined; },
    async saveStorage() {},
  };

  const engine = new MonitorEngine(bridge);
  const hosts = Array.from({ length: 20 }, (_, i) => ({
    hostId: `hb_win_${i}`,
    hostBindingToken: `hb_win_${i}`,
    label: `win-${i}`,
  }));

  try {
    engine.reconcileHosts(hosts, { running: true, interval: 60 });
    await new Promise((r) => setTimeout(r, 140));
    assert.ok(peakInFlight <= 12, `Expected concurrency <= 12, observed ${peakInFlight}`);
    const snap = engine.getSnapshot();
    const liveCount = Object.values(snap.hosts).filter((h) => h.status === 'live' && h.stats?.osFamily === 'windows').length;
    assert.equal(liveCount, 20);
  } finally {
    engine.dispose();
  }
});

test('MonitorEngine skips the POSIX sampler for Windows hints and clamps only Windows poll delays', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const calls: HostExecOptions[] = [];
  const bridge = createMockBridge((command) => ({
    stdout: command === buildWindowsStatsCommand()
      ? windowsStats
      : command === buildPrimaryStatsCommand()
        ? 'OSFAM:linux|CPURAW:1000 500|CORES:2|MEMINFO:4096 2048 0 0 0 0'
        : 'DISKS:/:25:100:25',
  }));
  const exec = bridge.execHostCommand;
  bridge.execHostCommand = (options) => {
    calls.push(options);
    return exec(options);
  };
  const engine = new MonitorEngine(bridge, { now: () => 10_000 });
  const windows = { hostId: 'windows', label: 'Windows', os: 'Windows Server 2022' };
  const linux = { hostId: 'linux', label: 'Linux', os: 'Linux' };
  const poll = async (ms: number) => {
    t.mock.timers.tick(ms);
    await new Promise<void>((resolve) => setImmediate(resolve));
  };
  const windowsCalls = () => calls.filter((call) => call.hostBindingToken === windows.hostId);
  const linuxSamplerCalls = () => calls.filter((call) => (
    call.hostBindingToken === linux.hostId && call.command === buildPrimaryStatsCommand()
  ));
  try {
    engine.reconcileHosts([windows, linux], { running: true, interval: 1 });
    await poll(0);
    assert.deepEqual(windowsCalls().map(({ command, timeoutMs }) => [command, timeoutMs]), [
      [buildWindowsStatsCommand(), 20_000],
      [buildWindowsGpuCommand(), 4_000],
      [buildWindowsGenericGpuCommand(), 8_000],
    ]);
    assert.equal(engine.getSnapshot().hosts.windows?.status, 'live');
    assert.equal(linuxSamplerCalls().length, 1);
    assert.equal(linuxSamplerCalls()[0].timeoutMs, 10_000);

    await poll(1_000);
    assert.equal(windowsCalls().length, 3);
    assert.equal(linuxSamplerCalls().length, 2);
    await poll(8_999);
    assert.equal(windowsCalls().length, 3);
    await poll(1);
    assert.equal(windowsCalls().length, 4);
    assert.equal(windowsCalls()[3].command, buildWindowsStatsCommand());
  } finally {
    engine.dispose();
  }
});

test('MonitorEngine falls back on cmd and PowerShell command errors in stdout and remembers Windows', async () => {
  const windowsCommand = buildWindowsStatsCommand();
  const errors = new Map([
    ['cmd', "'uname' is not recognized as an internal or external command, operable program or batch file."],
    ['powershell', "CPU: : The term 'CPU:' is not recognized as the name of a cmdlet.\n|CORES:20|MEMINFO:8192 4096 0 0 0 0"],
    ['empty', ''],
    // Netcatty tags new hosts "linux" by default; a pwsh DefaultShell prints its ParserError only on stderr.
    ['linux-tagged-pwsh', ''],
  ]);
  const calls: HostExecOptions[] = [];
  const bridge = createMockBridge(() => ({ stdout: '' }));
  bridge.execHostCommand = async (options) => {
    calls.push(options);
    const windows = options.command === windowsCommand;
    return {
      stdout: windows ? windowsStats : (errors.get(options.hostBindingToken) ?? ''),
      stderr: '#< CLIXML',
      exitCode: windows ? 0 : 1,
      latencyMs: 15,
      responseLatencyMs: 20,
    };
  };
  const engine = new MonitorEngine(bridge);
  const hosts = [...errors.keys()].map((hostId) => ({
    hostId,
    label: hostId,
    os: hostId === 'empty' ? 'Unknown' : hostId === 'linux-tagged-pwsh' ? 'linux' : undefined,
  }));
  try {
    engine.reconcileHosts(hosts, { running: false, interval: 1 });
    for (let i = 0; i < 2; i += 1) {
      engine.refreshAllNow();
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    for (const { hostId } of hosts) {
      assert.equal(engine.getSnapshot().hosts[hostId]?.stats?.osFamily, 'windows');
      assert.deepEqual(calls.filter((call) => call.hostBindingToken === hostId).map(({ command, timeoutMs }) => [command, timeoutMs]), [
        [buildPrimaryStatsCommand(), 10_000],
        [windowsCommand, 20_000],
        [buildWindowsGpuCommand(), 4_000],
        [buildWindowsGenericGpuCommand(), 8_000],
        [windowsCommand, 20_000],
      ]);
    }
  } finally {
    engine.dispose();
  }
});

test('MonitorEngine samples Windows GPU after live stats, keeps the 15s cadence, and retains good data on failure', async () => {
  let now = 100_000;
  let statsReady = false;
  const gpuProbeTimes: number[] = [];
  const gpuCommand = buildWindowsGpuCommand();
  const statsCommand = buildWindowsStatsCommand();
  let releaseFirstGpu = () => {};
  const firstGpu = new Promise<void>((resolve) => { releaseFirstGpu = resolve; });
  const bridge = createMockBridge((cmd) => {
    if (cmd === statsCommand) return { stdout: statsReady ? windowsStats : '' };
    if (cmd === buildWindowsGenericGpuCommand(['NVIDIA GeForce RTX 4080'])) return { stdout: 'GPU:' };
    assert.equal(cmd, gpuCommand);
    gpuProbeTimes.push(now);
    if (gpuProbeTimes.length === 2) return { stdout: 'NVIDIA driver unavailable', exitCode: 1 };
    if (gpuProbeTimes.length === 3) throw new Error('GPU probe timed out');
    return { stdout: gpuProbeTimes.length === 1 ? windowsGpuCsv : windowsGpuCsv.replace(', 40,', ', 72,') };
  });
  const exec = bridge.execHostCommand;
  bridge.execHostCommand = async (options) => {
    const result = await exec(options);
    if (options.command === gpuCommand && gpuProbeTimes.length === 1) await firstGpu;
    return result;
  };
  const engine = new MonitorEngine(bridge, { now: () => now });
  const host = { hostId: 'windows', label: 'Windows', os: 'Windows 11' };
  const state = () => engine.getSnapshot().hosts.windows;
  const settle = () => new Promise<void>((resolve) => setImmediate(resolve));
  const poll = async () => {
    engine.refreshAllNow();
    await settle();
  };

  try {
    engine.reconcileHosts([host], { running: false, interval: 10 });
    await poll();
    assert.equal(state().status, 'error');
    assert.deepEqual(gpuProbeTimes, []);

    statsReady = true;
    await poll();
    assert.equal(state().status, 'live');
    assert.deepEqual(state().stats?.gpus, []);
    assert.deepEqual(gpuProbeTimes, [100_000]);

    now += 14_999;
    await poll();
    assert.equal(state().liveSamples, 2);
    assert.deepEqual(gpuProbeTimes, [100_000]);
    releaseFirstGpu();
    await settle();
    assert.equal(state().stats?.gpus[0]?.name, 'NVIDIA GeForce RTX 4080');
    assert.equal(state().liveSamples, 2);

    now += 1;
    await poll();
    assert.deepEqual(gpuProbeTimes, [100_000, 115_000]);
    assert.equal(state().stats?.gpu, 40);
    assert.equal(state().status, 'live');

    now += 15_000;
    await poll();
    assert.equal(state().stats?.gpu, 40);
    assert.equal(state().status, 'live');

    now += 15_000;
    await poll();
    assert.deepEqual(gpuProbeTimes, [100_000, 115_000, 130_000, 145_000]);
    assert.equal(state().stats?.gpu, 72);
  } finally {
    releaseFirstGpu();
    engine.dispose();
  }
});

test('MonitorEngine stops Windows GPU probing on command-not-found until retry or reconciliation', async () => {
  const notFoundReplies = [
    { stdout: "nvidia-smi : The term 'nvidia-smi' is not recognized as the name of a cmdlet, function, script file, or operable program." },
    { stdout: 'cmd.exe\r\n', stderr: "'nvidia-smi' is not recognized as an internal or external command, operable program or batch file.", exitCode: 1 },
    { stdout: ' \r\n', exitCode: 1 },
  ];
  for (const reply of notFoundReplies) {
    let now = 100_000;
    let gpuProbes = 0;
    const bridge = createMockBridge((cmd) => {
      if (cmd === buildWindowsStatsCommand()) return { stdout: windowsStats };
      if (cmd === buildWindowsGenericGpuCommand() || cmd === buildWindowsGenericGpuCommand(['NVIDIA GeForce RTX 4080'])) {
        return { stdout: 'GPU:' };
      }
      assert.equal(cmd, buildWindowsGpuCommand());
      gpuProbes += 1;
      return gpuProbes < 3 ? reply : { stdout: windowsGpuCsv };
    });
    const engine = new MonitorEngine(bridge, { now: () => now });
    const host = { hostId: 'windows', label: 'Windows', os: 'Windows 11' };
    const options = { running: false, interval: 10 } as const;
    const settle = () => new Promise<void>((resolve) => setImmediate(resolve));
    const poll = async () => {
      engine.refreshAllNow();
      await settle();
    };

    try {
      engine.reconcileHosts([host], options);
      await poll();
      assert.equal(gpuProbes, 1);

      now += 30_000;
      await poll();
      assert.equal(gpuProbes, 1);
      assert.equal(engine.getSnapshot().hosts.windows.status, 'live');

      engine.retryHost(host.hostId);
      await settle();
      assert.equal(gpuProbes, 2);

      engine.reconcileHosts([host], options);
      await poll();
      assert.equal(gpuProbes, 3);
      assert.equal(engine.getSnapshot().hosts.windows.stats?.gpu, 40);
    } finally {
      engine.dispose();
    }
  }
});

test('MonitorEngine merges Windows GPU probes on separate cadences and carries their readings into primary history', async () => {
  let now = 100_000;
  const probes: Array<[string, number]> = [];
  const gpuCommand = buildWindowsGpuCommand();
  const genericCommand = buildWindowsGenericGpuCommand(['NVIDIA GeForce RTX 4080']);
  let releaseGeneric = () => {};
  const holdGeneric = new Promise<void>((resolve) => { releaseGeneric = resolve; });
  const bridge = createMockBridge((command) => {
    if (command === buildWindowsStatsCommand()) return { stdout: windowsStats };
    if (command === gpuCommand) {
      probes.push(['nvidia', now]);
      return { stdout: now < 115_000 ? windowsGpuCsv : windowsGpuCsv.replace(', 40,', ', 68,') };
    }
    assert.equal(command, genericCommand);
    probes.push(['generic', now]);
    return { stdout: now === 100_000 ? windowsGenericGpuPayload : windowsGenericGpuPayload.replace('\t24\t', '\t44\t') };
  });
  const exec = bridge.execHostCommand;
  bridge.execHostCommand = async (options) => {
    const response = await exec(options);
    if (options.command === genericCommand && now === 100_000) await holdGeneric;
    return response;
  };
  const engine = new MonitorEngine(bridge, { now: () => now });
  const state = () => engine.getSnapshot().hosts.windows;
  const settle = () => new Promise<void>((resolve) => setImmediate(resolve));
  const poll = async (at: number) => {
    now = at;
    engine.refreshAllNow();
    await settle();
  };
  try {
    engine.reconcileHosts([{ hostId: 'windows', label: 'Windows', os: 'Windows 11' }], { running: false, interval: 10 });
    await poll(100_000);
    assert.deepEqual(probes, [['nvidia', 100_000], ['generic', 100_000]]);
    assert.equal(state().status, 'live');
    assert.equal(state().points[0]?.gpus, null);
    await poll(110_000);
    assert.equal(state().liveSamples, 2);
    assert.deepEqual(state().points[1]?.gpus?.map(({ util }) => util), [40]);
    releaseGeneric();
    await settle();
    assert.deepEqual(state().stats?.gpus.map(({ index, name, temperatureC }) => [index, name, temperatureC]), [
      [0, 'NVIDIA GeForce RTX 4080', 36],
      [1, 'Intel(R) UHD Graphics 770', null],
    ]);
    assert.equal(state().stats?.gpu, 32);
    assert.equal(state().stats?.gpuName, 'NVIDIA GeForce RTX 4080');
    assert.equal(state().stats?.gpuMemUsed, 14949);
    assert.equal(state().stats?.gpuMemTotal, 49144);

    await poll(114_999);
    assert.deepEqual(state().points.at(-1)?.gpus?.map(({ util, vram }) => [util, vram]), [
      [40, (14693 / 16376) * 100],
      [24, (256 / 32768) * 100],
    ]);
    await poll(115_000);
    assert.deepEqual(probes, [['nvidia', 100_000], ['generic', 100_000], ['nvidia', 115_000]]);
    await poll(129_999);
    assert.deepEqual(state().points.at(-1)?.gpus?.map(({ util }) => util), [68, 24]);
    await poll(130_000);
    assert.deepEqual(probes.slice(3), [['nvidia', 130_000], ['generic', 130_000]]);
    await poll(130_001);
    assert.deepEqual(state().points.at(-1)?.gpus?.map(({ util }) => util), [68, 44]);
  } finally {
    releaseGeneric();
    engine.dispose();
  }
});

test('MonitorEngine disables only the denied Windows counter probe until retry or reconciliation', async () => {
  let now = 100_000;
  let genericCalls = 0;
  let nvidiaCalls = 0;
  const bridge = createMockBridge((command) => {
    if (command === buildWindowsStatsCommand()) return { stdout: windowsStats };
    if (command === buildWindowsGpuCommand()) {
      nvidiaCalls++;
      return { stdout: windowsGpuCsv };
    }
    assert.equal(command, buildWindowsGenericGpuCommand(['NVIDIA GeForce RTX 4080']));
    genericCalls++;
    return { stdout: genericCalls < 3 ? ` ${WINDOWS_GPU_DENIED}\r\n` : windowsGenericGpuPayload };
  });
  const engine = new MonitorEngine(bridge, { now: () => now });
  const host = { hostId: 'windows', label: 'Windows', os: 'Windows 11' };
  const options = { running: false, interval: 10 } as const;
  const settle = () => new Promise<void>((resolve) => setImmediate(resolve));
  const poll = async () => {
    engine.refreshAllNow();
    await settle();
  };
  try {
    engine.reconcileHosts([host], options);
    await poll();
    now += 30_000;
    await poll();
    assert.equal(genericCalls, 1);
    assert.equal(nvidiaCalls, 2);
    assert.equal(engine.getSnapshot().hosts.windows.stats?.gpus.length, 1);
    engine.retryHost(host.hostId);
    await settle();
    assert.equal(genericCalls, 2);
    engine.reconcileHosts([host], options);
    await poll();
    assert.equal(genericCalls, 3);
    assert.equal(engine.getSnapshot().hosts.windows.stats?.gpus.length, 2);
  } finally {
    engine.dispose();
  }
});

test('MonitorEngine keeps collecting generic GPUs when nvidia-smi is unavailable', async () => {
  let now = 100_000;
  let nvidiaCalls = 0;
  let genericCalls = 0;
  const bridge = createMockBridge((command) => {
    if (command === buildWindowsStatsCommand()) return { stdout: windowsStats };
    if (command === buildWindowsGpuCommand()) {
      nvidiaCalls++;
      return { stdout: '', exitCode: 1 };
    }
    assert.equal(command, buildWindowsGenericGpuCommand());
    genericCalls++;
    if (genericCalls === 2) return { stdout: '', exitCode: 1 };
    return { stdout: windowsGenericGpuPayload };
  });
  const engine = new MonitorEngine(bridge, { now: () => now });
  try {
    engine.reconcileHosts([{ hostId: 'windows', label: 'Windows', os: 'Windows 11' }], { running: false, interval: 10 });
    for (const at of [100_000, 115_000, 130_000]) {
      now = at;
      engine.refreshAllNow();
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    assert.equal(nvidiaCalls, 1);
    assert.equal(genericCalls, 2);
    assert.deepEqual(engine.getSnapshot().hosts.windows.stats?.gpus.map(({ index, vendor }) => [index, vendor]), [
      [0, 'intel'],
      [1, 'nvidia'],
    ]);
  } finally {
    engine.dispose();
  }
});

test('MonitorEngine surfaces Windows service and log denial markers only from stdout', async () => {
  const serviceCommand = buildServicesAndContainersCommand('windows');
  const logCommand = buildSystemLogsCommand('windows');
  const host = { hostId: 'windows', label: 'Windows', os: 'Windows 11' };
  const services = { stdout: '__NC_WINSVC_DENIED__\r\n', stderr: '#< CLIXML' };
  const logs = { stdout: '__NC_WINLOG_DENIED__\r\n', stderr: '#< CLIXML' };
  const engine = new MonitorEngine(createMockBridge((cmd) => {
    if (cmd === serviceCommand) return services;
    assert.equal(cmd, logCommand);
    return logs;
  }));
  try {
    await assert.rejects(engine.fetchServicesAndContainers(host), WindowsAdminRequiredError);
    await assert.rejects(engine.fetchSystemLogs(host, 'windows'), WindowsAdminRequiredError);

    services.stdout = '__NC_WINSVC__\r\nSpooler\tAutomatic\tRunning\tPrint Spooler';
    services.stderr += '\r\n__NC_WINSVC_DENIED__';
    const listing = await engine.fetchServicesAndContainers(host);
    assert.equal(listing.services[0]?.unit, 'Spooler');

    logs.stdout = '2026-12-12 12:55:00 [Warning] Provider: Example';
    logs.stderr += '\r\n__NC_WINLOG_DENIED__';
    assert.equal(await engine.fetchSystemLogs(host, 'windows'), logs.stdout);
    logs.stdout = '';
    assert.equal(await engine.fetchSystemLogs(host, 'windows'), '(no log output)');
  } finally {
    engine.dispose();
  }
});

test('MonitorEngine preserves localized Windows ping stdout and native failure status', async () => {
  const target = '1.1.1.1';
  const host = { hostId: 'windows', label: 'Windows', os: 'Windows 11' };
  const ping = { stdout: '请求超时。\r\n', stderr: '#< CLIXML', exitCode: 1 };
  const engine = new MonitorEngine(createMockBridge((cmd) => {
    assert.equal(cmd, buildPingCommand(target, 'windows'));
    return ping;
  }));
  try {
    const result = await engine.runNetworkDiagnostic(host, 'ping', target);
    assert.equal(result.output, '请求超时。');
    assert.equal(result.ok, false);

    ping.stdout = '';
    assert.equal((await engine.runNetworkDiagnostic(host, 'ping', target)).output, '(no output)');
  } finally {
    engine.dispose();
  }
});

test('MonitorEngine probes standalone RDP/VNC hosts without overriding port and records RTT + offline alerts', async () => {
  let probeOk = true;
  let observedPort: number | undefined = 9999;
  const bridge: MonitorHostBridge = {
    supportsHostExec: true,
    supportsHostProbe: true,
    async selectHosts() { return []; },
    async resolveHostBindings() { return []; },
    async revokeHostBinding() { return true; },
    async execHostCommand() {
      throw new Error('SSH exec should not be called for RDP probe hosts');
    },
    async probeHost({ protocol = 'rdp', port }) {
      observedPort = port;
      return probeOk
        ? { reachable: true, protocol, port: port ?? 3389, rttMs: 32, bannerVerified: true, bannerDetail: 'RDP-NLA', checkedAt: Date.now() }
        : { reachable: false, protocol, port: port ?? 3389, rttMs: null, bannerVerified: false, error: 'Connection refused', checkedAt: Date.now() };
    },
    async openHostSession() { return true; },
    async setViewBadge() {},
    async copyText() { return true; },
    async confirmAction() { return true; },
    async saveJsonSnapshot() { return true; },
    async saveMarkdownReport() { return true; },
    async loadStorage() { return undefined; },
    async saveStorage() {},
  };

  const engine = new MonitorEngine(bridge);
  const rdpHost = { hostId: 'hb_rdp_1', hostBindingToken: 'hb_rdp_1', label: 'Win Jump', hostname: '10.0.5.8', port: 3389, protocol: 'rdp' };

  try {
    engine.reconcileHosts([rdpHost], { running: true, interval: 60 });
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(observedPort, undefined, 'probeHost should omit port so host uses authoritative Vault port');
    const snap1 = engine.getSnapshot();
    assert.equal(snap1.hosts['hb_rdp_1']?.mode, 'probe');
    assert.equal(snap1.hosts['hb_rdp_1']?.status, 'live');
    assert.equal(snap1.hosts['hb_rdp_1']?.probe?.rttMs, 32);

    probeOk = false;
    engine.refreshAllNow();
    await new Promise((r) => setTimeout(r, 40));
    const snap2 = engine.getSnapshot();
    assert.equal(snap2.hosts['hb_rdp_1']?.status, 'offline');
    assert.equal(snap2.alerts.some((a) => a.hostId === 'hb_rdp_1' && a.metric === 'offline' && !a.resolvedAt), true);
  } finally {
    engine.dispose();
  }
});

test('MonitorEngine enforces alert hysteresis (including setThresholds) and hardened lifecycle commands', async () => {
  let clock = 2_000_000;
  let latency = 240;
  const executedCommands: string[] = [];
  const bridge = createMockBridge((cmd) => {
    executedCommands.push(cmd);
    if (cmd.includes('OSFAM:linux')) {
      return {
        stdout:
          'OSFAM:linux|CPURAW:1000 500 20 5 300 150|CPUEXTRA:5000 1000 2 0|CORES:4|PERCORERAW:250:125,250:125|MEMINFO:8192 2048 256 1024 1024 1024 2048 512 4096|NET:eth0:10000:5000:100:50:0:0:0:0|TCPRETRANS:12|DISKIO:100;sda:100:200:50:80:400:1|PARTITIONIO:|DISKMOUNTS:|FD:1200:65536|USERS:2|REBOOT:1|THERMALS:|HOST:node-hyst|OS:Ubuntu 24.04|KERNEL:6.8.0|UPTIME:5000|LOAD:0.40 0.35 0.30',
        latencyMs: latency,
      };
    }
    if (cmd.includes('DISKS:$disks')) {
      return { stdout: 'DISKS:/:40.0:100.0:40:fs=ext4:/dev/sda1|INODES:/:12000:100000:12' };
    }
    if (cmd.includes('__NC_FD__')) {
      return {
        stdout: [
          '__NC_FD__',
          '1200:65536',
          '__NC_REBOOT__',
          '1',
          '__NC_WHO__',
          'ops pts/0 2026-11-28 08:00 (10.0.0.5)',
          '__NC_LAST__',
          'ops pts/0 10.0.0.5 Sat Nov 28 08:00 still logged in',
          '__NC_FAILEDAUTH__',
          '4',
        ].join('\n'),
      };
    }
    return { stdout: 'ok' };
  });

  const engine = new MonitorEngine(bridge, { now: () => clock });
  const host = { hostId: 'hb_hyst', hostBindingToken: 'hb_hyst', label: 'Node Hyst', hostname: '10.0.0.99' };

  try {
    // Poll 1: single latency breach suppressed by hysteresis
    engine.reconcileHosts([host], { running: true, interval: 60 });
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(engine.getSnapshot().alerts.filter((a) => !a.resolvedAt).length, 0);

    // Tightening thresholds does NOT bypass hysteresis on a 1-poll streak
    engine.setThresholds({ ...engine.getSnapshot().thresholds, latencyWarningMs: 100 });
    assert.equal(engine.getSnapshot().alerts.filter((a) => !a.resolvedAt).length, 0);

    // Poll 2: consecutive breach fires warning alert
    clock += 5000;
    engine.refreshAllNow();
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(engine.getSnapshot().alerts.some((a) => a.hostId === 'hb_hyst' && a.metric === 'latencyMs' && !a.resolvedAt), true);

    // Poll 3: recovery resolves alert
    latency = 15;
    clock += 5000;
    engine.refreshAllNow();
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(engine.getSnapshot().alerts.filter((a) => !a.resolvedAt).length, 0);

    await engine.runServiceAction(host, 'nginx.service', 'restart');
    assert.ok(executedCommands.some((c) => c.includes("SYSTEMCTL_PAGER= systemctl --no-ask-password restart -- 'nginx.service'")));

    await engine.runContainerAction(host, 'docker', 'a1b2c3d4e5f6', 'restart');
    assert.ok(executedCommands.some((c) => c.includes("docker restart -- 'a1b2c3d4e5f6'")));
  } finally {
    engine.dispose();
  }
});

test('MonitorEngine probes GPU at the poll interval (floored at 5s) only for the focused host', async () => {
  let clock = 2_000_000;
  let cpuTick = 0;
  const gpuExecs: Record<string, number> = {};
  let currentHost = '';
  const base = createMockBridge((cmd) => {
    if (cmd.includes('OSFAM:linux')) {
      cpuTick += 1;
      return {
        stdout: `OSFAM:linux|CPURAW:${1000 + cpuTick * 200} ${500 + cpuTick * 100} 4 0|CORES:4|PERCORERAW:250:125|MEMINFO:8192 2048 256 1024 1024 1024 2048 512 4096|NET:eth0:${cpuTick * 10000}:${cpuTick * 5000}|DISKIO:;|PARTITIONIO:|DISKMOUNTS:|THERMALS:|HOST:n|OS:Debian 12|KERNEL:6.1.0|UPTIME:5000|LOAD:0.1 0.1 0.1`,
      };
    }
    if (cmd.includes('DISKS:$disks')) return { stdout: 'DISKS:/:40.0:100.0:40:fs=ext4:/dev/sda1' };
    if (cmd === buildGpuProbeCommand()) {
      gpuExecs[currentHost] = (gpuExecs[currentHost] ?? 0) + 1;
      return { stdout: 'GPU:50 1024 16384 NVIDIA L4 ;; 0\tNVIDIA L4\t50\t1024\t16384\t50\t60.0' };
    }
    return { stdout: '' };
  });
  // Attribute each exec to its host via the binding token.
  const bridge: MonitorHostBridge = {
    ...base,
    async execHostCommand(opts) {
      currentHost = opts.hostBindingToken;
      return base.execHostCommand(opts);
    },
  };

  const engine = new MonitorEngine(bridge, { now: () => clock });
  const a = { hostId: 'hb_a', hostBindingToken: 'hb_a', label: 'A' };
  const b = { hostId: 'hb_b', hostBindingToken: 'hb_b', label: 'B' };

  const sampleBoth = async () => {
    engine.retryHost(a.hostId);
    engine.retryHost(b.hostId);
    await new Promise((r) => setTimeout(r, 40));
  };

  engine.reconcileHosts([a, b], { running: false, interval: 1 });
  engine.setFocusedHost('hb_a');
  await sampleBoth(); // first sample always probes GPU
  assert.deepEqual(gpuExecs, { hb_a: 1, hb_b: 1 });

  clock += 3_000; // below the 5s floor: neither host re-probes
  await sampleBoth();
  assert.deepEqual(gpuExecs, { hb_a: 1, hb_b: 1 });

  clock += 3_000; // 6s since first probe: focused host re-probes, fleet host waits for 15s
  await sampleBoth();
  assert.deepEqual(gpuExecs, { hb_a: 2, hb_b: 1 });

  engine.setFocusedHost(null); // leaving the detail view restores the 15s cadence
  clock += 6_000;
  await sampleBoth();
  assert.deepEqual(gpuExecs, { hb_a: 2, hb_b: 1 });

  clock += 4_000; // 16s since hb_b's first probe, 10s since hb_a's second
  await sampleBoth();
  assert.deepEqual(gpuExecs, { hb_a: 2, hb_b: 2 });

  engine.dispose();
});
