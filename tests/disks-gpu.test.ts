import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import {
  buildMonitorDiskListLayout,
  DISK_IO_ASSIGNMENT,
  diskIoRates,
  isMonitorSystemDisk,
  parseDiskIo,
  sortMonitorDisks,
  withPartitionIo,
} from '../src/domain/disks.js';
import { buildGpuProbeCommand, buildWindowsGpuCommand, DROPBEAR_MAX_COMMAND_BYTES } from '../src/domain/collectors.js';
import { buildWindowsGpuPayload, emptyGpuStats, mergeWindowsGpuStats, parseGpuStats, parseThermalSensors } from '../src/domain/gpu.js';
import {
  formatCompactCount,
  formatDiskGiB,
  formatFullHostDiagnosticMarkdown,
  formatIops,
  formatMarkdownDiagnostics,
  formatMemoryMiB,
  formatMonitorRate,
  formatUptime,
} from '../src/domain/formatting.js';

test('disk grouping and system-disk auto-expand alert preserves Netcatty parity', () => {
  assert.equal(isMonitorSystemDisk('/'), false);
  assert.equal(isMonitorSystemDisk('/boot'), true);
  assert.equal(isMonitorSystemDisk('/var/lib/docker'), true);
  assert.equal(isMonitorSystemDisk('/data'), false);

  const sorted = sortMonitorDisks([
    { mountPoint: '/data' },
    { mountPoint: '/var' },
    { mountPoint: '/' },
    { mountPoint: '/boot' },
  ]);
  assert.deepEqual(
    sorted.map((d) => d.mountPoint),
    ['/', '/boot', '/var', '/data'],
  );

  const collapsed = buildMonitorDiskListLayout({
    disks: [
      { mountPoint: '/', percent: 50, used: 50, total: 100 },
      { mountPoint: '/boot', percent: 40, used: 0.4, total: 1 },
      { mountPoint: '/data', percent: 60, used: 600, total: 1000 },
    ],
  });
  assert.equal(collapsed.expanded, false);
  assert.equal(collapsed.forcedExpanded, false);
  assert.equal(collapsed.rows.length, 3);

  const alerted = buildMonitorDiskListLayout({
    disks: [
      { mountPoint: '/', percent: 50, used: 50, total: 100 },
      { mountPoint: '/var', percent: 88, used: 44, total: 50 },
    ],
  });
  assert.equal(alerted.forcedExpanded, true);
  assert.equal(alerted.expanded, true);
  assert.equal(alerted.rows.some((r) => r.kind === 'disk' && r.disk.mountPoint === '/var' && r.alert), true);
});

test('disk I/O covers NVMe/VirtIO without $d/device, skips stacked slaves to avoid 2x double-count, and tolerates hot-plugged device count changes', () => {
  assert.doesNotMatch(DISK_IO_ASSIGNMENT, /\$d\/device/);
  assert.match(DISK_IO_ASSIGNMENT, /\$d\/slaves/);
  const prev = parseDiskIo('10.0;dm-0:1000:2000,md0:500:500');
  // Hot-plugged nvme1n1 appears in current snapshot
  const curr = parseDiskIo('12.0;dm-0:1100:2200,md0:520:540,nvme1n1:10:20');
  const rates = diskIoRates(curr, prev);
  assert.equal(rates.diskReadSpeed, ((100 + 20) * 512) / 2);
  assert.equal(rates.diskWriteSpeed, ((200 + 40) * 512) / 2);

  const pPrev = parseDiskIo('10.0;8-1:500:500');
  const pCurr = parseDiskIo('12.0;8-1:520:540');
  const disks = withPartitionIo([{ mountPoint: '/mnt/my drive', percent: 30, used: 30, total: 100 }], '/mnt/my\\040drive:8-1,', pCurr, pPrev);
  assert.equal(disks[0].diskReadSpeed, (20 * 512) / 2);
  assert.equal(disks[0].diskWriteSpeed, (40 * 512) / 2);
});

test('GPU & thermal sensor parsing supports multi-GPU + temp + power + commas in product name', () => {
  const output =
    'GPU:55 12288 49152 NVIDIA RTX 4090, Founders ;; 0\tNVIDIA RTX 4090, Founders\t70\t8192\t24576\t64\t285.5 ;; 1\tNVIDIA RTX 4090, Founders\t40\t4096\t24576\t58\t190.2';
  const parsed = parseGpuStats(output);
  assert.equal(parsed.gpu, 55);
  assert.equal(parsed.gpuMemUsed, 12288);
  assert.equal(parsed.gpuMemTotal, 49152);
  assert.equal(parsed.gpus.length, 2);
  assert.equal(parsed.gpus[0].name, 'NVIDIA RTX 4090, Founders');
  assert.equal(parsed.gpus[0].vendor, 'nvidia');
  assert.equal(parsed.gpus[0].temperatureC, 64);
  assert.equal(parsed.gpus[0].powerWatts, 285.5);

  const thermals = parseThermalSensors('x86_pkg_temp:61200,nvme:41000,nvme:44000');
  assert.equal(thermals.length, 3);
  assert.equal(thermals[0].temperatureC, 61.2);
  assert.equal(thermals[2].label, 'nvme #2');
});

const amdPayload = [
  'GPU:60 3072 24576 AMD Radeon RX 7800 XT',
  '0\tAMD Radeon RX 7800 XT\t80\t2048\t16384\t63\t158.7',
  '2\tAMD GPU 2\t40\t1024\t8192\t51\t71.2',
].join(' ;; ');

test('parseGpuStats reads both AMD cards from the fallback payload', () => {
  assert.deepEqual(parseGpuStats(amdPayload), {
    gpu: 60,
    gpuName: 'AMD Radeon RX 7800 XT',
    gpuMemUsed: 3072,
    gpuMemTotal: 24576,
    gpus: [
      { index: 0, vendor: 'amd', name: 'AMD Radeon RX 7800 XT', utilization: 80, memoryUsed: 2048, memoryTotal: 16384, temperatureC: 63, powerWatts: 158.7 },
      { index: 2, vendor: 'amd', name: 'AMD GPU 2', utilization: 40, memoryUsed: 1024, memoryTotal: 8192, temperatureC: 51, powerWatts: 71.2 },
    ],
  });
});

test('the Linux AMD probe reads fake sysfs cards, skips connectors, and prefers average power', { skip: process.platform !== 'linux' }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'netcatty-amd-gpu-'));
  try {
    for (const [path, value] of Object.entries({
      'card0/device/gpu_busy_percent': 80,
      'card0/device/mem_info_vram_used': 2048 * 1_048_576,
      'card0/device/mem_info_vram_total': 16384 * 1_048_576,
      'card0/device/product_name': 'AMD Radeon RX 7800 XT',
      'card0/device/hwmon/hwmon1/temp1_input': 63000,
      'card0/device/hwmon/hwmon1/power1_input': 333333333,
      'card0/device/hwmon/hwmon2/power1_average': 158690000,
      'card0-DP-1/device/gpu_busy_percent': 100,
      'card2/device/gpu_busy_percent': 40,
      'card2/device/mem_info_vram_used': 1024 * 1_048_576,
      'card2/device/mem_info_vram_total': 8192 * 1_048_576,
      'card2/device/hwmon/hwmon3/temp1_input': 51000,
      'card2/device/hwmon/hwmon3/power1_input': 71200000,
    })) {
      const file = join(root, path);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, `${value}\n`);
    }
    const command = buildGpuProbeCommand();
    assert.ok(Buffer.byteLength(command) < DROPBEAR_MAX_COMMAND_BYTES);
    const fakeSysfs = command.replace('/sys/class/drm/', `"${root}"/`);
    const { stdout } = await promisify(execFile)('/bin/sh', ['-c', `timeout() { return 127; }\n${fakeSysfs}`], { encoding: 'utf8' });
    assert.equal(stdout.trim(), amdPayload);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('Windows GPU uses the bare NVIDIA query and converts both measured outputs to GPU payloads', () => {
  assert.equal(
    buildWindowsGpuCommand(),
    'nvidia-smi --query-gpu=index,name,utilization.gpu,memory.used,memory.total,temperature.gpu,power.draw --format=csv,noheader,nounits',
  );
  const samples = [
    {
      csv: '0, NVIDIA GeForce RTX 5090 D v2, 1, 2191, 24455, 33, 13.57',
      card: { name: 'NVIDIA GeForce RTX 5090 D v2', utilization: 1, memoryUsed: 2191, memoryTotal: 24455, temperatureC: 33, powerWatts: 13.6 },
    },
    {
      csv: '0, NVIDIA GeForce RTX 4080, 40, 14693, 16376, 35.79, 106.53',
      card: { name: 'NVIDIA GeForce RTX 4080', utilization: 40, memoryUsed: 14693, memoryTotal: 16376, temperatureC: 36, powerWatts: 106.5 },
    },
  ];
  for (const { csv, card } of samples) {
    const payload = buildWindowsGpuPayload(csv);
    const summary = [card.utilization, card.memoryUsed, card.memoryTotal, card.name].join(' ');
    const record = [0, card.name, card.utilization, card.memoryUsed, card.memoryTotal, card.temperatureC, card.powerWatts].join('\t');
    assert.equal(payload, `GPU:${summary} ;; ${record}`);
    assert.deepEqual(parseGpuStats(payload), {
      gpu: card.utilization,
      gpuName: card.name,
      gpuMemUsed: card.memoryUsed,
      gpuMemTotal: card.memoryTotal,
      gpus: [{ index: 0, vendor: 'nvidia', ...card }],
    });
  }
});

test('Windows GPU averages utilization and sums memory across cards with comma-containing names', () => {
  const payload = buildWindowsGpuPayload([
    '0, "NVIDIA RTX 4090, Founders Edition", 70, 8192, 24576, 64, 285.25',
    '1, NVIDIA RTX 4080, 39, 4096, 16376, 58, 190.20',
    '',
  ].join('\r\n'));
  const parsed = parseGpuStats(payload);
  assert.equal(parsed.gpu, 54);
  assert.equal(parsed.gpuMemUsed, 12288);
  assert.equal(parsed.gpuMemTotal, 40952);
  assert.equal(parsed.gpuName, 'NVIDIA RTX 4090, Founders Edition');
  assert.equal(parsed.gpus[0].powerWatts, 285.2);
  assert.deepEqual(parsed.gpus.map(({ index, name, utilization }) => ({ index, name, utilization })), [
    { index: 0, name: 'NVIDIA RTX 4090, Founders Edition', utilization: 70 },
    { index: 1, name: 'NVIDIA RTX 4080', utilization: 39 },
  ]);
});

test('Windows GPU handles unavailable values with Linux payload semantics', () => {
  const partialCard = '1, NVIDIA L4, [N/A], [Not Supported], 24576, [N/A], [Not Supported]';
  const payload = buildWindowsGpuPayload(`0, NVIDIA A100, 40, 4096, 40960, 36, 50.0\n${partialCard}`);
  const parsed = parseGpuStats(payload);
  assert.equal(parsed.gpu, 40);
  assert.equal(parsed.gpuMemUsed, null);
  assert.equal(parsed.gpuMemTotal, 65536);
  assert.deepEqual(parsed.gpus[1], {
    index: 1, name: 'NVIDIA L4', vendor: 'nvidia', utilization: null, memoryUsed: null, memoryTotal: 24576,
    temperatureC: null, powerWatts: null,
  });
  assert.deepEqual(parseGpuStats(buildWindowsGpuPayload(partialCard)), emptyGpuStats());
});

test('Windows GPU merge keeps NVIDIA readings and matches duplicate names one adapter at a time', () => {
  const nvidia = parseGpuStats(buildWindowsGpuPayload('3, NVIDIA GeForce RTX 4080, 40, 4096, 16384, 58, 62.5'));
  const generic = parseGpuStats([
    'GPU:36 5120 N/A Intel(R) UHD Graphics 770',
    '0\tIntel(R) UHD Graphics 770\t20\t512\tN/A\tN/A\tN/A',
    '1\tNVIDIA GeForce RTX 4080\t28\t4096\t16384\tN/A\tN/A',
    '2\tNVIDIA GeForce RTX 4080\t60\t512\t16384\tN/A\tN/A',
  ].join(' ;; '));
  const merged = mergeWindowsGpuStats(nvidia, generic);
  assert.equal(merged.gpu, 40);
  assert.equal(merged.gpuName, 'NVIDIA GeForce RTX 4080');
  assert.equal(merged.gpuMemUsed, 5120);
  assert.equal(merged.gpuMemTotal, null);
  assert.deepEqual(merged.gpus, [
    { ...nvidia.gpus[0], index: 0 },
    { ...generic.gpus[0], index: 1 },
    generic.gpus[2],
  ]);
});

test('formatting helpers escape Markdown pipes and build full diagnostic reports', () => {
  assert.equal(formatMonitorRate(1500), '1.5 KB/s');
  assert.equal(formatMonitorRate(2_500_000), '2.5 MB/s');
  assert.equal(formatMonitorRate(3_200_000_000), '3.2 GB/s');
  assert.equal(formatMonitorRate(null), '--');
  assert.equal(formatMemoryMiB(16384), '16.0 GiB');
  assert.equal(formatDiskGiB(1536), '1.50 TiB');
  assert.equal(formatUptime(90061, 'en'), '1d 1h');
  assert.equal(formatUptime(90061, 'zh-CN'), '1天 1小时');
  assert.equal(formatCompactCount(42_500), '42.5k');
  assert.equal(formatIops(1850, 420), '1.9k/420 IOPS');

  const md = formatMarkdownDiagnostics({
    title: 'Prod Fleet',
    generatedAt: '2026-11-28T00:00:00Z',
    hosts: [
      {
        label: 'web|01',
        hostname: '10.0.0.1',
        status: 'live',
        cpu: 42,
        memPercent: 60,
        diskPercent: 55,
        load: '0.80 / 0.70 / 0.60',
        latency: '18 ms',
        os: 'Ubuntu | 24.04',
      },
    ],
    activeAlerts: [],
  });
  assert.match(md, /# Netcatty Monitor Diagnostics — Prod Fleet/);
  assert.match(md, /\| web\\\|01 \(10\.0\.0\.1\) \| live \| 42\.0% \| 60\.0% \| 55% \|/);
  assert.match(md, /Ubuntu \\\| 24\.04/);

  const full = formatFullHostDiagnosticMarkdown({
    label: 'web-01',
    hostname: '10.0.0.1',
    generatedAt: '2026-11-28T00:00:00Z',
    sessionUptimePct: 99.5,
    ports: [{ protocol: 'tcp', localAddress: '0.0.0.0', port: 443, process: 'nginx' }],
    diagnostics: [{ kind: 'ping', target: '1.1.1.1', ok: true, output: '4 packets transmitted, 4 received' }],
  });
  assert.match(full, /Session Availability: 99\.5%/);
  assert.match(full, /PING \(1\.1\.1\.1\) — OK/);
});

test('7-field disk I/O computes IOPS, %util, queue depth, and inode alert auto-expands system disks', () => {
  const prev = parseDiskIo('10.0;nvme0n1:1000:2000:500:300:1000:1');
  const curr = parseDiskIo('12.0;nvme0n1:1200:2400:900:500:2200:3');
  const rates = diskIoRates(curr, prev);
  assert.equal(rates.diskReadSpeed, (200 * 512) / 2);
  assert.equal(rates.diskWriteSpeed, (400 * 512) / 2);
  assert.equal(rates.diskReadIops, 200);
  assert.equal(rates.diskWriteIops, 100);
  assert.equal(rates.diskUtilPercent, 60);
  assert.equal(rates.diskQueueDepth, 3);

  const inodeAlert = buildMonitorDiskListLayout({
    disks: [
      { mountPoint: '/', percent: 40, used: 40, total: 100, inodePercent: 20 },
      { mountPoint: '/var', percent: 30, used: 15, total: 50, inodePercent: 92 },
    ],
  });
  assert.equal(inodeAlert.forcedExpanded, true);
  assert.equal(inodeAlert.rows.some((r) => r.kind === 'disk' && r.disk.mountPoint === '/var' && r.alert), true);
});
