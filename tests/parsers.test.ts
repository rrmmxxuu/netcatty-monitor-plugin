import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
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
  DROPBEAR_MAX_COMMAND_BYTES,
} from '../src/domain/collectors.js';
import {
  buildHealthCheckCommand,
  computeSessionUptimePercent,
  normalizeHealthChecks,
  parseHealthCheckOutput,
  validateHealthCheckInput,
} from '../src/domain/healthChecks.js';
import {
  parsePortsOutput,
  parsePrimaryStatsOutput,
  parseProcessesOutput,
  parseServicesAndContainersOutput,
  parseSystemAuditOutput,
} from '../src/domain/parsers.js';

const HOST_EXEC_MAX_BYTES = 8192;

test('EVERY POSIX shell collector builder passes /bin/sh -n syntax check', { skip: process.platform === 'win32' }, () => {
  const posixCommands: Array<[string, string]> = [
    ['buildPrimaryStatsCommand', buildPrimaryStatsCommand()],
    ['buildLinuxDiskCommand', buildLinuxDiskCommand()],
    ['buildGpuProbeCommand', buildGpuProbeCommand()],
    ['buildProcessesCommand(150)', buildProcessesCommand(150)],
    ['buildServicesAndContainersCommand', buildServicesAndContainersCommand()],
    ['buildPortsCommand', buildPortsCommand()],
    ['buildSystemAuditCommand', buildSystemAuditCommand()],
    ['buildServiceLogsCommand', buildServiceLogsCommand('nginx.service', 120, 'warn')],
    ['buildContainerLogsCommand(docker)', buildContainerLogsCommand('docker', 'a1b2c3d4e5f6', 120)],
    ['buildContainerLogsCommand(podman)', buildContainerLogsCommand('podman', 'web_1', 50)],
    ['buildSystemLogsCommand(journald)', buildSystemLogsCommand('journald', 120, 'err')],
    ['buildSystemLogsCommand(dmesg)', buildSystemLogsCommand('dmesg', 50, 'all')],
    ['buildSystemLogsCommand(syslog)', buildSystemLogsCommand('syslog', 120, 'all')],
    ['buildSystemLogsCommand(macos)', buildSystemLogsCommand('macos', 120, 'warn')],
    ['buildServiceActionCommand', buildServiceActionCommand('nginx.service', 'restart')],
    ['buildContainerActionCommand', buildContainerActionCommand('docker', 'a1b2c3d4e5f6', 'restart')],
    ['buildProcessSignalCommand', buildProcessSignalCommand(4242, 'SIGTERM')],
    ['buildPingCommand', buildPingCommand('1.1.1.1')],
    ['buildDnsLookupCommand', buildDnsLookupCommand('github.com')],
    ['buildInterfacesCommand', buildInterfacesCommand()],
    [
      'buildHealthCheckCommand(http)',
      buildHealthCheckCommand({ id: 'h1', hostId: 'x', name: 'API', kind: 'http', target: 'http://127.0.0.1:8080/health', enabled: true }),
    ],
    [
      'buildHealthCheckCommand(tcp)',
      buildHealthCheckCommand({ id: 'h2', hostId: 'x', name: 'PG', kind: 'tcp', target: '127.0.0.1', port: 5432, enabled: true }),
    ],
    [
      'buildHealthCheckCommand(process)',
      buildHealthCheckCommand({ id: 'h3', hostId: 'x', name: 'NGINX', kind: 'process', target: 'nginx.service', enabled: true }),
    ],
  ];

  for (const [label, cmd] of posixCommands) {
    const res = spawnSync('/bin/sh', ['-n', '-c', cmd], { encoding: 'utf8' });
    assert.equal(res.status, 0, `/bin/sh -n failed for ${label}: ${res.stderr}\nCMD: ${cmd}`);
  }
});

test('collector commands stay well below Dropbear and host-exec 8192-byte limits', () => {
  const primary = buildPrimaryStatsCommand();
  const linuxDisk = buildLinuxDiskCommand();
  const audit = buildSystemAuditCommand();
  const svc = buildServicesAndContainersCommand();
  assert.ok(Buffer.byteLength(primary, 'utf8') < Math.min(DROPBEAR_MAX_COMMAND_BYTES, HOST_EXEC_MAX_BYTES), `primary=${Buffer.byteLength(primary, 'utf8')}`);
  assert.ok(Buffer.byteLength(linuxDisk, 'utf8') < Math.min(DROPBEAR_MAX_COMMAND_BYTES, HOST_EXEC_MAX_BYTES), `disk=${Buffer.byteLength(linuxDisk, 'utf8')}`);
  assert.ok(Buffer.byteLength(buildPortsCommand(), 'utf8') < HOST_EXEC_MAX_BYTES);
  assert.ok(Buffer.byteLength(audit, 'utf8') < HOST_EXEC_MAX_BYTES);
  assert.ok(Buffer.byteLength(svc, 'utf8') < HOST_EXEC_MAX_BYTES);
});

test('command builders reject shell injection and leading-dash option injection', () => {
  assert.throws(() => buildServiceLogsCommand('nginx; rm -rf /'));
  assert.throws(() => buildServiceLogsCommand('-u'));
  assert.throws(() => buildServiceActionCommand('nginx && id', 'restart'));
  assert.throws(() => buildServiceActionCommand('--force', 'restart'));
  assert.throws(() => buildContainerLogsCommand('docker', '$(whoami)'));
  assert.throws(() => buildContainerLogsCommand('docker', '--follow'));
  assert.throws(() => buildContainerActionCommand('docker', 'abc;rm', 'restart'));
  assert.throws(() => buildContainerActionCommand('docker', '-f', 'stop'));
  assert.throws(() => buildPingCommand('-c 999 1.1.1.1'));
  assert.throws(() => buildDnsLookupCommand('example.com;id'));
  assert.throws(() => buildProcessSignalCommand(1, 'SIGKILL'));
  assert.throws(() => buildProcessSignalCommand(-5, 'SIGTERM'));

  assert.equal(buildProcessSignalCommand(4242, 'SIGTERM'), 'kill -s SIGTERM 4242');
  assert.match(buildServiceLogsCommand('nginx.service', 80, 'err'), /journalctl -u 'nginx\.service' -p err -n 80/);
  assert.match(buildServiceActionCommand('nginx.service', 'reload'), /SYSTEMCTL_PAGER= systemctl --no-ask-password reload -- 'nginx\.service'/);
  assert.match(buildContainerLogsCommand('podman', 'web_api-1', 50), /podman logs --tail 50 --timestamps -- 'web_api-1'/);
  assert.equal(buildContainerActionCommand('docker', 'a1b2c3d4e5f6', 'restart'), "docker restart -- 'a1b2c3d4e5f6' 2>&1");
});

test('parsePrimaryStatsOutput computes Linux CPU/per-core/MemAvailable/net/disk-IO deltas accurately', () => {
  // 9th field in MEMINFO = MemAvailable (6144 MiB) -> memUsed = 16384 - 6144 = 10240 MiB (accounts for tmpfs/Shmem)
  const sample1 =
    'OSFAM:linux|CPURAW:1000 500 20 10|CORES:2|PERCORERAW:500:250,500:250|MEMINFO:16384 2048 512 4096 4096 3072 5000 1024 6144|NET:eth0:100000:50000|DISKIO:100.0;nvme0n1:100:200|PARTITIONIO:100.0;259-1:100:200|DISKMOUNTS:/:259-1,|THERMALS:x86_pkg_temp:54500,acpitz:42000|HOST:prod-web-01|OS:Ubuntu 24.04.1 LTS|KERNEL:6.8.0-45-generic|UPTIME:86400|LOAD:0.84 0.72 0.65';
  const diskStdout = 'DISKS:/:40.000000:100.000000:40:fs=ext4:/dev/nvme0n1p1,/mnt/my data:12.000000:50.000000:24:fs=ext4:/dev/nvme0n1p2';

  const r1 = parsePrimaryStatsOutput(sample1, {}, { now: 100_000, latencyMs: 24, linuxDiskStdout: diskStdout });
  assert.equal(r1.ok, true);
  if (!r1.ok) return;
  assert.equal(r1.stats.osFamily, 'linux');
  assert.equal(r1.stats.cpu, null); // First delta sample
  assert.deepEqual(r1.stats.cpuPerCore, []); // Honest empty array on first sample (no fake 0%s)
  assert.equal(r1.stats.cpuCores, 2);
  assert.equal(r1.stats.memTotal, 16384);
  assert.equal(r1.stats.memUsed, 16384 - 6144); // Uses MemAvailable!
  assert.equal(r1.stats.swapTotal, 4096);
  assert.equal(r1.stats.swapUsed, 1024);
  assert.equal(r1.stats.networkReady, false);
  assert.equal(r1.stats.thermals.length, 2);
  assert.equal(r1.stats.thermals[0].temperatureC, 54.5);
  assert.equal(r1.stats.disks.length, 2);
  assert.equal(r1.stats.disks[1].mountPoint, '/mnt/my data');
  assert.equal(r1.stats.diskPercent, 40);

  // 2 seconds later (fractional CPU precision check: totalDelta=200, idleDelta=49 -> 75.5%)
  const sample2 =
    'OSFAM:linux|CPURAW:1200 549 30 14|CORES:2|PERCORERAW:600:270,600:280|MEMINFO:16384 2048 512 4096 4096 3072 5000 1024 6144|NET:eth0:120000:60000|DISKIO:102.0;nvme0n1:140:280|PARTITIONIO:102.0;259-1:140:280|DISKMOUNTS:/:259-1,|THERMALS:x86_pkg_temp:56000|HOST:prod-web-01|OS:Ubuntu 24.04.1 LTS|KERNEL:6.8.0-45-generic|UPTIME:86402|LOAD:1.10 0.80 0.70';
  const r2 = parsePrimaryStatsOutput(sample2, r1.nextDelta, { now: 102_000, latencyMs: 22, linuxDiskStdout: diskStdout });
  assert.equal(r2.ok, true);
  if (!r2.ok) return;
  assert.equal(r2.stats.cpu, 75.5);
  assert.equal(r2.stats.cpuIowait, 5);
  assert.equal(r2.stats.cpuSteal, 2);
  assert.deepEqual(r2.stats.cpuPerCore, [80, 70]);
  assert.equal(r2.stats.networkReady, true);
  assert.equal(r2.stats.netRxSpeed, 10_000);
  assert.equal(r2.stats.netTxSpeed, 5_000);
  assert.equal(r2.stats.diskReadSpeed, (40 * 512) / 2);
  assert.equal(r2.stats.diskWriteSpeed, (80 * 512) / 2);
  assert.equal(r2.stats.disks[0].diskReadSpeed, (40 * 512) / 2);
});

test('parsePrimaryStatsOutput handles macOS (with CPUBREAK + MACIO), BSDs, and Windows empty CPU honestly', () => {
  const mac1 =
    'OSFAM:macos|CPU:32.4|CPUBREAK:20.1 12.3 67.6|CORES:10|MEMINFO:32768 4096 0 8192 2048 1536|DISKS:/:120.5:500.0:24:apfs:/dev/disk3|MACIO:1000;1000.000:500|NET:en0:5000:2500:50:25:0:0:0:0|FD:12000:245760|HOST:mac-studio|OS:macOS 15.2|KERNEL:24.2.0|UPTIME:12345|LOAD:1.25 1.10 0.95';
  const macRes1 = parsePrimaryStatsOutput(mac1, {}, { now: 10_000, latencyMs: 9 });
  assert.equal(macRes1.ok, true);
  if (!macRes1.ok) return;
  assert.equal(macRes1.stats.osFamily, 'macos');
  assert.equal(macRes1.stats.cpu, 32.4);
  assert.equal(macRes1.stats.cpuUser, 20.1);
  assert.equal(macRes1.stats.cpuSystem, 12.3);
  assert.equal(macRes1.stats.fdUsed, 12000);
  assert.equal(macRes1.stats.swapUsed, 512);

  // Sub-1 MB delta (0.250 MB over 2s) accurately converts MB -> bytes/s (* 1048576)
  const mac2 =
    'OSFAM:macos|CPU:35.0|CPUBREAK:22.0 13.0 65.0|CORES:10|MEMINFO:32768 4096 0 8192 2048 1536|DISKS:/:120.5:500.0:24:apfs:/dev/disk3|MACIO:1002;1000.250:700|NET:en0:15000:7500:150:75:0:0:0:0|HOST:mac-studio|OS:macOS 15.2|KERNEL:24.2.0|UPTIME:12347|LOAD:1.25 1.10 0.95';
  const macRes2 = parsePrimaryStatsOutput(mac2, macRes1.nextDelta, { now: 12_000, latencyMs: 9 });
  assert.equal(macRes2.ok, true);
  if (macRes2.ok) {
    assert.equal(macRes2.stats.diskReadSpeed, (0.25 * 1048576) / 2);
    assert.equal(macRes2.stats.diskReadIops, 100);
  }

  // OpenBSD true osFamily
  const obsd =
    'OSFAM:openbsd|CPU:14.2|CORES:4|MEMINFO:8192 3000 0 0 1024 1024|DISKS:/:10.0:50.0:20:/dev/sd0a|NET:vio0:1000:500|HOST:obsd-gw|OS:OpenBSD 7.6|KERNEL:7.6|UPTIME:90000|LOAD:0.15 0.12 0.10';
  const obsdRes = parsePrimaryStatsOutput(obsd, {}, { now: 10_000 });
  assert.equal(obsdRes.ok, true);
  if (obsdRes.ok) {
    assert.equal(obsdRes.stats.osFamily, 'openbsd');
    assert.equal(obsdRes.stats.memUsed, 5192);
  }

  // Legacy Windows payloads can still have an empty CPU field.
  const winNullCpu =
    'OSFAM:windows|CPU:|CORES:8|MEMINFO:16384 6144 0 0 0 0|DISKS:C::82.4:256.0:32:NTFS|HOST:WIN-SRV01|OS:Windows Server 2022|KERNEL:10.0.20348|UPTIME:43200';
  const winRes = parsePrimaryStatsOutput(winNullCpu, {}, { now: 10_000 });
  assert.equal(winRes.ok, true);
  if (winRes.ok) {
    assert.equal(winRes.stats.osFamily, 'windows');
    assert.equal(winRes.stats.cpu, null);
    assert.equal(winRes.stats.disks[0].mountPoint, 'C:');
  }
});

test('parsePrimaryStatsOutput reads Windows memory in MiB and derives CPU and network rates on the next poll', () => {
  const sample =
    'OSFAM:windows|CPURAW:3366173125000 2535060625000|CORES:20|PERCORERAW:168309843750:99675937500,168308593750:95255000000|MEMINFO:32768 5120 0 4096 2048 1536|DISKS:C:120.5:476.3:25|NET:Ethernet:123456:654321|HOST:DESKTOP|OS:Windows 11 Pro|KERNEL:10.0.26100|UPTIME:86400';
  const first = parsePrimaryStatsOutput(sample, {}, { now: 100_000 });
  assert.ok(first.ok);
  assert.equal(first.stats.osFamily, 'windows');
  assert.equal(first.stats.osName, 'Windows 11 Pro');
  assert.equal(first.stats.kernelRelease, '10.0.26100');
  assert.equal(first.stats.hostname, 'DESKTOP');
  assert.equal(first.stats.uptimeSeconds, 86400);
  assert.equal(first.stats.cpu, null);
  assert.equal(first.stats.cpuCores, 20);
  assert.deepEqual(first.stats.cpuPerCore, []);
  assert.equal(first.stats.memTotal, 32768);
  assert.equal(first.stats.memUsed, 23552);
  assert.equal(first.stats.memCached, 4096);
  assert.equal(first.stats.swapTotal, 2048);
  assert.equal(first.stats.swapUsed, 512);
  assert.equal(first.stats.disks[0]?.total, 476.3);
  assert.equal(first.stats.netInterfaces[0]?.name, 'Ethernet');
  assert.equal(first.stats.networkReady, false);

  const next = sample
    .replace('3366173125000 2535060625000', '3368173125000 2536560625000')
    .replace('168309843750:99675937500,168308593750:95255000000', '168409843750:99700937500,168408593750:95330000000')
    .replace('Ethernet:123456:654321', 'Ethernet:133456:674321');
  const second = parsePrimaryStatsOutput(next, first.nextDelta, { now: 110_000 });
  assert.ok(second.ok);
  assert.equal(second.stats.cpu, 25);
  assert.equal(second.stats.cpuIdle, 75);
  assert.deepEqual(second.stats.cpuPerCore, [75, 25]);
  assert.equal(second.stats.netRxSpeed, 1000);
  assert.equal(second.stats.netTxSpeed, 2000);
});

test('parseProcessesOutput parses standard ps and BusyBox ps', () => {
  const std = `
 1234 root      42.5  3.2 128000 Ssl  02:14:09 /usr/bin/dockerd -H fd://
  882 postgres  12.0 18.4 940120 Ss   3-01:22:10 postgres: writer process
`;
  const rows = parseProcessesOutput(std);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].pid, 1234);
  assert.equal(rows[0].cpuPercent, 42.5);

  const busybox = '__NC_PS_BUSYBOX__\n  42 root 12m S /usr/sbin/crond -f\n  99 app 4096 R /bin/node server.js\n';
  const bbRows = parseProcessesOutput(busybox);
  assert.equal(bbRows.length, 2);
  assert.equal(bbRows[0].pid, 42);
  assert.equal(bbRows[0].rssKb, 12 * 1024);
  assert.equal(bbRows[1].command, '/bin/node server.js');
});

test('parseProcessesOutput preserves sampled Windows CPU percentages', () => {
  const win = [
    '__NC_PS_WIN__',
    '100\t-\t100.0\t4.5\t65536\tR\t-\tbusy',
    '412\t-\t12.4\t4.5\t65536\tR\t-\tC:\\Program Files\\App\\app.exe',
    '413\t-\t0.0\t0.1\t4096\tR\t-\tnew-process',
  ].join('\r\n');
  const winRows = parseProcessesOutput(win);
  assert.deepEqual(winRows.map(({ pid, cpuPercent }) => [pid, cpuPercent]), [[100, 100], [412, 12.4], [413, 0]]);
  assert.equal(winRows[1].command, 'C:\\Program Files\\App\\app.exe');
});

test('parseServicesAndContainersOutput parses systemd, launchd, OpenRC, BSD, Windows + container live stats', () => {
  const out = [
    '__NC_SYSTEMD__',
    'nginx.service loaded active running A high performance web server',
    'redis-server.service loaded failed failed Advanced key-value store',
    '__NC_LAUNCHD__',
    '689\t0\tcom.apple.Finder',
    '-\t-9\tcom.apple.progressd',
    '__NC_OPENRC__',
    'sshd [ started ]',
    '__NC_BSDSVC__',
    '/etc/rc.d/sshd',
    '__NC_DOCKER__',
    'a1b2c3d4e5f67890\tapi-gateway\tnginx:1.27\trunning\tUp 4 days\t0.0.0.0:443->443/tcp',
    '__NC_DOCKER_STATS__',
    'a1b2c3d4e5f67890\t12.40%\t128MiB / 4GiB\t3.12%\t1.2MB / 450kB\t4MB / 2MB',
    '__NC_PODMAN__',
    'ff00112233445566\tworker-1\tghcr.io/app/worker:latest\texited\tExited (1) 2 hours ago\t',
  ].join('\n');
  const { services, containers } = parseServicesAndContainersOutput(out);
  assert.equal(services.length, 6);
  assert.equal(services[1].activeState, 'failed');
  assert.equal(services[2].manager, 'launchd');
  assert.equal(services[2].activeState, 'active');
  assert.equal(services[3].activeState, 'failed');
  assert.equal(services[4].manager, 'openrc');
  assert.equal(services[5].manager, 'bsd');

  assert.equal(containers.length, 2);
  assert.equal(containers[0].cpuPercent, '12.40%');
  assert.equal(containers[0].memUsage, '128MiB / 4GiB');
  assert.equal(containers[0].netIo, '1.2MB / 450kB');
  assert.equal(containers[1].runtime, 'podman');
});

test('parsePortsOutput parses ss, Linux netstat UDP PID, BSD dot-port, lsof TCP+UDP, and honest empty socket summary', () => {
  const out = [
    '__NC_PORTS__',
    'tcp   LISTEN 0 4096 0.0.0.0:22 0.0.0.0:* users:(("sshd",pid=912,fd=3))',
    'udp   0 0 0.0.0.0:53 0.0.0.0:* 411/dnsmasq',
    'tcp4  0 0 127.0.0.1.8080 *.* LISTEN',
    'node 5501 chenqi 21u IPv4 0x123 0t0 TCP 127.0.0.1:5173 (LISTEN)',
    'sharingd 719 chenqi 10u IPv6 0x456 0t0 UDP *:63235',
    '__NC_SOCKSUMMARY__',
    'ESTAB:18',
    'LISTEN:6',
    'TIME-WAIT:4',
  ].join('\n');
  const { ports, summary } = parsePortsOutput(out);
  assert.equal(ports.length, 5);
  assert.equal(ports[1].protocol, 'udp');
  assert.equal(ports[1].pid, 411);
  assert.equal(ports[1].process, 'dnsmasq');
  assert.equal(ports[2].localAddress, '127.0.0.1');
  assert.equal(ports[2].port, 8080);
  assert.equal(ports[4].protocol, 'udp6');
  assert.equal(ports[4].port, 63235);
  assert.equal(summary.available, true);
  assert.equal(summary.total, 28);

  // When __NC_SOCKSUMMARY__ is empty, do NOT fake summary.total = ports.length
  const noSummary = parsePortsOutput('__NC_PORTS__\ntcp LISTEN 0 128 0.0.0.0:22 0.0.0.0:*\n__NC_SOCKSUMMARY__\n');
  assert.equal(noSummary.ports.length, 1);
  assert.equal(noSummary.summary.available, false);
  assert.equal(noSummary.summary.total, 0);
});

test('parsePortsOutput maps Windows netstat -ano listeners, UDP endpoints, and all TCP states', () => {
  const stdout = [
    '__NC_PORT_PROCESSES__',
    '824\tsshd',
    '2480\tアプリ',
    '__NC_NETSTAT_WIN__',
    '',
    'Active Connections',
    '  Proto  Local Address          Foreign Address        State           PID',
    '  TCP    0.0.0.0:22             0.0.0.0:0              LISTENING       824',
    '  TCP    127.0.0.1:22           127.0.0.1:50402        ESTABLISHED     824',
    '  TCP    127.0.0.1:22           127.0.0.1:50403        SYN_RECEIVED    824',
    '  TCP    127.0.0.1:50404        127.0.0.1:22           TIME_WAIT       0',
    '  TCP    127.0.0.1:58340        127.0.0.1:443          CLOSE_WAIT      2480',
    '  TCP    127.0.0.1:58341        127.0.0.1:443          FIN_WAIT_2      2480',
    '  TCP    [::]:443               [::]:0                 LISTENING       2480',
    '  UDP    0.0.0.0:5353           *:*                                    2480',
    '  UDP    [fe80::a%12]:546       *:*                                    3500',
  ].join('\r\n');
  const { ports, summary } = parsePortsOutput(stdout);
  assert.deepEqual(ports, [
    { protocol: 'tcp', state: 'LISTEN', localAddress: '0.0.0.0', port: 22, peerAddress: '*', process: 'sshd', pid: 824 },
    { protocol: 'tcp', state: 'LISTEN', localAddress: '::', port: 443, peerAddress: '*', process: 'アプリ', pid: 2480 },
    { protocol: 'udp', state: 'UNCONN', localAddress: '0.0.0.0', port: 5353, peerAddress: '*', process: 'アプリ', pid: 2480 },
    { protocol: 'udp', state: 'UNCONN', localAddress: 'fe80::a%12', port: 546, peerAddress: '*', process: '', pid: 3500 },
  ]);
  assert.deepEqual(summary, {
    total: 7, established: 1, listen: 2, synRecv: 1, timeWait: 1, closeWait: 1, other: 1, available: true,
  });
});

test('parseSystemAuditOutput handles Wave 2 updates/timers/cron/SMART/ifaces and honest empty failedAuth', () => {
  const audit = parseSystemAuditOutput(
    [
      '__NC_FD__',
      '2048:131072',
      '__NC_REBOOT__',
      '1',
      '__NC_WHO__',
      'root pts/0 2026-11-28 09:00',
      'ops pts/1 2026-11-28 09:15 (10.0.0.10)',
      '__NC_LAST__',
      'ops pts/1 10.0.0.10 Sat Nov 28 09:15 still logged in',
      'wtmp begins Fri Nov 1 00:00:00 2026',
      '__NC_FAILEDAUTH__',
      '',
      '__NC_UPDATES__',
      'apt:7',
      '__NC_TIMERS__',
      'Sun 2026-11-29 00:00:00 UTC  logrotate.timer  logrotate.service',
      '__NC_CRON__',
      '0 3 * * * /usr/local/bin/backup.sh',
      '__NC_SMART__',
      '/dev/nvme0n1\tPASSED',
      '__NC_IFACES__',
      'eth0 UP 10.0.0.12/24',
    ].join('\n'),
  );
  assert.equal(audit.fdUsed, 2048);
  assert.equal(audit.failedAuthCount, null); // Never fake 0 when unreadable
  assert.equal(audit.upgradablePackages, 7);
  assert.equal(audit.packageManager, 'apt');
  assert.equal(audit.scheduledTasks?.length, 2);
  assert.equal(audit.storageHealth?.[0].status, 'PASSED');
  assert.equal(audit.interfaces?.[0].name, 'eth0');
});

test('healthChecks validation, parsing, normalization, and Session Uptime SLA', () => {
  assert.equal(validateHealthCheckInput({ name: 'API', kind: 'http', target: 'https://example.com/health' }).ok, true);
  assert.equal(validateHealthCheckInput({ name: 'Bad', kind: 'http', target: 'http://x/$(id)' }).ok, false);
  assert.equal(validateHealthCheckInput({ name: 'BadTCP', kind: 'tcp', target: '-flag', port: 80 }).ok, false);
  assert.equal(validateHealthCheckInput({ name: 'BadPort', kind: 'tcp', target: '127.0.0.1', port: 99999 }).ok, false);
  assert.equal(validateHealthCheckInput({ name: 'BadProc', kind: 'process', target: 'nginx;id' }).ok, false);

  const httpCheck = { id: 'c1', hostId: 'h1', name: 'API', kind: 'http' as const, target: 'http://127.0.0.1:8080', expectedStatus: 200, enabled: true };
  const parsedHttp = parseHealthCheckOutput(httpCheck, 'HTTP:200 0.042', 50, 1000);
  assert.equal(parsedHttp.ok, true);
  assert.equal(parsedHttp.statusText, 'HTTP 200');
  assert.equal(parsedHttp.latencyMs, 42);

  const tcpCheck = { id: 'c2', hostId: 'h1', name: 'DB', kind: 'tcp' as const, target: '127.0.0.1', port: 5432, enabled: true };
  assert.equal(parseHealthCheckOutput(tcpCheck, 'TCP:OPEN', 12, 1000).ok, true);
  assert.equal(parseHealthCheckOutput(tcpCheck, 'TCP:CLOSED', 12, 1000).ok, false);

  const procCheck = { id: 'c3', hostId: 'h1', name: 'Web', kind: 'process' as const, target: 'nginx', enabled: true };
  assert.equal(parseHealthCheckOutput(procCheck, 'PROC:UP:systemd', 15, 1000).ok, true);
  assert.equal(parseHealthCheckOutput(procCheck, 'PROC:DOWN:0', 15, 1000).ok, false);

  assert.equal(normalizeHealthChecks([httpCheck, { id: 'bad', hostId: 'h1', name: 'x', kind: 'http', target: 'ftp://nope' }]).length, 1);
  assert.equal(computeSessionUptimePercent(19, 20), 95);
  assert.equal(computeSessionUptimePercent(0, 0), null);

  // Round 2 regressions: DNS command drops -- on dig/nslookup; HTTP check forces LC_ALL=C; pgrep avoids sh -c self-match; audit checks journalctl hint & single dnf -C
  const dnsCmd = buildDnsLookupCommand('example.com');
  assert.doesNotMatch(dnsCmd, /dig[^;]+--/);
  assert.doesNotMatch(dnsCmd, /nslookup --/);
  assert.match(buildHealthCheckCommand(httpCheck), /LC_ALL=C curl/);
  const deadProcCmd = buildHealthCheckCommand({
    id: 'c_dead',
    hostId: 'h1',
    name: 'Dead',
    kind: 'process',
    target: 'nonexistent_netcatty_probe_xyz999',
    enabled: true,
  });
  assert.match(deadProcCmd, /\[n\]onexistent_netcatty_probe_xyz999/);
  assert.doesNotMatch(deadProcCmd, /'nonexistent_netcatty_probe_xyz999'/);
  if (process.platform !== 'win32') {
    const deadRes = spawnSync('/bin/sh', ['-c', deadProcCmd], { encoding: 'utf8' });
    assert.equal(deadRes.status, 0);
    assert.match(deadRes.stdout, /PROC:DOWN:0/);
  }

  const auditCmd = buildSystemAuditCommand();
  assert.match(auditCmd, /not seeing messages\|Permission denied\|No journal files/);
  assert.match(auditCmd, /dnf -C check-update -q/);
});
