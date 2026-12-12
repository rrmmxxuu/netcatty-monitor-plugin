import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { promisify } from 'node:util';
import { gunzipSync, gzipSync } from 'node:zlib';
import {
  buildDnsLookupCommand,
  buildInterfacesCommand,
  buildPingCommand,
  buildPortsCommand,
  buildProcessesCommand,
  buildProcessSignalCommand,
  buildServicesAndContainersCommand,
  buildSystemAuditCommand,
  buildSystemLogsCommand,
  buildWindowsGenericGpuCommand,
  buildWindowsStatsCommand,
} from '../src/domain/collectors.js';
import { parseGpuStats } from '../src/domain/gpu.js';
import { buildHealthCheckCommand } from '../src/domain/healthChecks.js';
import { parseSystemAuditOutput } from '../src/domain/parsers.js';
import { buildPowerShellCommand, WINDOWS_GPU_DENIED, WINDOWS_MAX_COMMAND_CHARS } from '../src/domain/windowsCommands.js';
import { WINDOWS_GPU_GZIP_BASE64 } from '../src/domain/windows/gpu.generated.js';
import { WINDOWS_STATS_GZIP_BASE64 } from '../src/domain/windows/stats.generated.js';

const commandPrefix = 'powershell.exe -NoLogo -NoProfile -NonInteractive -EncodedCommand ';
const restrictedCommands = /\b(?:Get-CimInstance|Get-WmiObject|Get-Counter|Get-Net[\w-]+|PerformanceCounter)\b/i;

function decodePowerShellCommand(command: string): string {
  assert.ok(command.startsWith(commandPrefix));
  const encoded = command.slice(commandPrefix.length);
  assert.match(encoded, /^[a-z0-9+/]+=*$/i);
  return Buffer.from(encoded, 'base64').toString('utf16le');
}

test('buildPowerShellCommand round-trips UTF-16LE through the shell-safe command', () => {
  const script = 'Write-Output "CPU: 網卡 🚀"; $a = \'value\'\r\n';
  assert.equal(decodePowerShellCommand(buildPowerShellCommand(script)), script);
});

test('buildPowerShellCommand enforces the cmd.exe limit on the full command', () => {
  const base64Groups = Math.floor((WINDOWS_MAX_COMMAND_CHARS - commandPrefix.length) / 4);
  const maxScriptUnits = Math.floor(base64Groups * 3 / 2);
  assert.ok(buildPowerShellCommand('x'.repeat(maxScriptUnits)).length <= 8191);
  assert.throws(() => buildPowerShellCommand('x'.repeat(maxScriptUnits + 1)), /8191-character cmd\.exe limit/);
});

test('the generated Windows sampler matches its source and fits in a cmd.exe command', async () => {
  const generator = new URL('../scripts/generate-windows-stats.mjs', import.meta.url);
  const { generateWindowsStatsModule } = await import(generator.href) as { generateWindowsStatsModule(): string };
  const current = readFileSync(new URL('../src/domain/windows/stats.generated.ts', import.meta.url), 'utf8');
  assert.equal(generateWindowsStatsModule(), current, 'Run npm run generate:windows-stats after changing the sampler');

  const command = buildWindowsStatsCommand();
  assert.ok(command.length <= 8191, `Stats command is ${command.length} characters`);
  const decoder = decodePowerShellCommand(command);
  const payload = /FromBase64String\('([^']+)'\)/.exec(decoder)?.[1];
  assert.equal(payload, WINDOWS_STATS_GZIP_BASE64);
  assert.match(decoder, /Compression\.GZipStream/);
  const script = gunzipSync(Buffer.from(WINDOWS_STATS_GZIP_BASE64, 'base64')).toString('utf8');
  assert.match(script, /OSFAM:windows\|CPURAW:/);
  assert.doesNotMatch(script, /PROCS:|__NC_END__/);
  assert.doesNotMatch(script, restrictedCommands);
});

test('the generated Windows GPU probe matches its source and keeps the cmd.exe command bounded', async () => {
  const generator = new URL('../scripts/generate-windows-stats.mjs', import.meta.url);
  const { generateWindowsGpuModule } = await import(generator.href) as { generateWindowsGpuModule(): string };
  const current = readFileSync(new URL('../src/domain/windows/gpu.generated.ts', import.meta.url), 'utf8');
  assert.equal(generateWindowsGpuModule(), current, 'Run npm run generate:windows-stats after changing the GPU probe');

  const command = buildWindowsGenericGpuCommand();
  const covered = buildWindowsGenericGpuCommand(['NVIDIA GeForce RTX 4080']);
  assert.ok(covered.length <= WINDOWS_MAX_COMMAND_CHARS);
  assert.match(decodePowerShellCommand(covered), /^\$covered='NVIDIA GeForce RTX 4080';/);
  assert.equal(buildWindowsGenericGpuCommand(["' ; Write-Output 'bad"]), command);
  assert.equal(buildWindowsGenericGpuCommand(['NVIDIA '.repeat(1000)]), command);
  assert.equal(/FromBase64String\('([^']+)'\)/.exec(decodePowerShellCommand(command))?.[1], WINDOWS_GPU_GZIP_BASE64);
});

test('the Windows GPU script builds its payload from D3DKMT and Get-Counter fixtures', async (t) => {
  const shell = process.platform === 'win32' ? 'powershell.exe' : 'pwsh';
  const exec = promisify(execFile);
  try {
    await exec(shell, ['-NoProfile', '-NonInteractive', '-Command', 'exit 0']);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return t.skip('PowerShell is required to run the GPU probe fixture');
  }

  const rtx = 'luid_0x00000000_0x035bd7cb';
  const intel = 'luid_0x00000000_0x00014dcb';
  const virtual = 'luid_0x00000000_0x00001a1c';
  const miB = 1_048_576;
  const adapters = [
    { Luid: rtx, Name: 'NVIDIA GeForce RTX 4080', NameStatus: 0, DedicatedBytes: 16384 * miB, SharedBytes: 32768 * miB },
    { Luid: virtual, Name: '', NameStatus: -1073741772 },
    { Luid: intel, Name: 'Intel(R) UHD Graphics 770', NameStatus: 0, DedicatedBytes: 0, SharedBytes: 32768 * miB },
  ];
  const engineSample = (luid: string, pid: number, cooked: number) => {
    const instance = `pid_${pid}_${luid}_phys_0_eng_0_engtype_3D`;
    return { InstanceName: instance, Path: `\\\\workstation\\gpu engine(${instance})\\utilization percentage`, CookedValue: cooked, Status: 0 };
  };
  const memorySample = (luid: string, kind: string, used: number) => {
    const instance = `${luid}_phys_0`;
    return { InstanceName: instance, Path: `\\\\workstation\\gpu adapter memory(${instance})\\${kind} usage`, CookedValue: used * miB, Status: 0 };
  };
  const samples = [
    engineSample(rtx, 1234, 57.5),
    engineSample(rtx, 2345, 43.5),
    engineSample(intel, 1234, 24),
    engineSample(virtual, 1234, 50),
    memorySample(rtx, 'dedicated', 4096),
    memorySample(rtx, 'shared', 128),
    memorySample(intel, 'dedicated', 0),
    memorySample(intel, 'shared', 256),
  ];
  const script = gunzipSync(Buffer.from(WINDOWS_GPU_GZIP_BASE64, 'base64')).toString('utf8');
  const nativeRead = '$adapters = @([NC.GpuAdapters]::Read())';
  assert.ok(script.includes(nativeRead));
  const run = async (counterBody: string, coverage: string[] = []) => {
    const stub = `$adapters = ConvertFrom-Json '${JSON.stringify(adapters)}'
function Get-Counter {
  [CmdletBinding()] param([string[]]$Counter)
  if ($Counter.Count -ne 3) { throw 'Expected one call for three counter paths' }
  ${counterBody}
}`;
    const wrapper = decodePowerShellCommand(buildWindowsGenericGpuCommand(coverage));
    const fixtureBase64 = Buffer.from(wrapper.replace(
      WINDOWS_GPU_GZIP_BASE64,
      gzipSync(script.replace(nativeRead, stub)).toString('base64'),
    ), 'utf16le').toString('base64');
    const { stdout, stderr } = await exec(shell, ['-NoProfile', '-NonInteractive', '-EncodedCommand', fixtureBase64]);
    // PowerShell may emit CLIXML progress records on stderr (e.g. module first-use); only error records count.
    assert.doesNotMatch(stderr, /S="Error"|Exception/);
    return stdout.trim();
  };
  const payload = await run(`[pscustomobject]@{CounterSamples = (ConvertFrom-Json '${JSON.stringify(samples)}')}`, [adapters[0].Name!]);
  assert.equal(payload, [
    'GPU:62 4352 49152 NVIDIA GeForce RTX 4080',
    '0\tNVIDIA GeForce RTX 4080\t100\t4096\t16384\tN/A\tN/A',
    '1\tIntel(R) UHD Graphics 770\t24\t256\t32768\tN/A\tN/A',
  ].join(' ;; '));
  assert.deepEqual(parseGpuStats(payload).gpus[1], {
    index: 1, name: adapters[2].Name, vendor: 'intel', utilization: 24, memoryUsed: 256, memoryTotal: 32768,
    temperatureC: null, powerWatts: null,
  });
  assert.equal(await run("Write-Error -Message 'Denied' -Category PermissionDenied"), WINDOWS_GPU_DENIED);

  // Two adapter names do not currently fit alongside the payload. Reuse the same test
  // fixture with NVIDIA covering the first adapter and the second registry query failing.
  adapters[2].NameStatus = -1073741772;
  assert.equal(await run("throw 'Fully covered adapters must skip Get-Counter'", [adapters[0].Name!]), 'GPU:');
});

test('Windows operations use the encoded collector and avoid privileged inventory cmdlets', () => {
  const checks = [
    { kind: 'http', target: 'https://example.com/health', expected: /Invoke-WebRequest/ },
    { kind: 'tcp', target: 'example.com', port: 443, expected: /TcpClient/ },
    { kind: 'process', target: 'sshd', expected: /Get-Process/ },
  ] as const;
  const cmds: Array<[string, RegExp]> = [
    [buildProcessesCommand(100, 'windows'), /Sort-Object CpuPercent -Descending \| Select-Object -First 100/],
    [buildServicesAndContainersCommand('windows'), /Get-Service/],
    [buildPortsCommand('windows'), /netstat\.exe -ano/],
    [buildSystemAuditCommand('windows'), /GetAllNetworkInterfaces/],
    [buildInterfacesCommand('windows'), /GetAllNetworkInterfaces/],
    [buildDnsLookupCommand('example.com', 'windows'), /Resolve-DnsName -Name 'example\.com'/],
    [buildSystemLogsCommand('windows', 80, 'err'), /Get-WinEvent .*;Level=1,2/],
    [buildProcessSignalCommand(4242, 'SIGKILL', 'windows'), /Stop-Process -Id 4242 -Force/],
  ];
  for (const { expected, ...check } of checks) {
    cmds.push([buildHealthCheckCommand({ ...check, id: 'c', hostId: 'h', name: 'Check', enabled: true }, 'windows'), expected]);
  }
  for (const [cmd, expected] of cmds) {
    const script = decodePowerShellCommand(cmd);
    assert.match(script, expected);
    assert.match(script, /\[Console\]::OutputEncoding=\[Text\.Encoding\]::UTF8/);
    assert.match(script, /\$ProgressPreference='SilentlyContinue'/);
    assert.doesNotMatch(script, restrictedCommands);
  }
  assert.throws(() => buildDnsLookupCommand("example.com'; Get-Process", 'windows'));
  assert.throws(() => buildProcessSignalCommand(4242.1, 'SIGTERM', 'windows'));
  assert.throws(() => buildProcessSignalCommand(2 ** 31, 'SIGTERM', 'windows'));
});

test('Windows process command samples twice and sorts by CPU percent before limiting rows', () => {
  const command = buildProcessesCommand(300, 'windows');
  assert.ok(command.length <= WINDOWS_MAX_COMMAND_CHARS);
  const script = decodePowerShellCommand(command);
  assert.equal((script.match(/\bGet-Process\b/g) ?? []).length, 2);
  assert.match(script, /Get-Process[\s\S]*Start-Sleep -Milliseconds 500[\s\S]*Get-Process/);
  assert.match(script, /\$cores = \[Environment\]::ProcessorCount/);
  assert.match(script, /\$deltaSeconds \/ \$wallSeconds \/ \$cores \* 100/);
  assert.match(script, /Sort-Object CpuPercent -Descending \| Select-Object -First 300/);
  assert.match(script, /CpuPercent\.ToString\('F1', \$culture\)/);
});

test('Windows ping captures native text before switching to UTF-8 and preserves the exit code', () => {
  const script = decodePowerShellCommand(buildPingCommand(' 1.1.1.1 ', 'windows'));
  assert.match(script, /^\$lines = ping\.exe -n 4 '1\.1\.1\.1'\n/);
  assert.match(script, /\[Console\]::OutputEncoding=\[Text\.Encoding\]::UTF8\nWrite-Output \$lines\nexit \$LASTEXITCODE$/);
  assert.ok(buildPingCommand('a'.repeat(253), 'windows').length <= WINDOWS_MAX_COMMAND_CHARS);
  assert.throws(() => buildPingCommand("example.com'; Get-Process", 'windows'));
  assert.throws(() => buildPingCommand('-t', 'windows'));
});

test('Windows audit normalizes quser rows with a current or disconnected session', () => {
  const script = decodePowerShellCommand(buildSystemAuditCommand('windows'));
  assert.match(script, /quser\.exe 2>\$null \| Select-Object -Skip 1/);
  assert.match(script, /\$session = if \(\$Matches\.session\) \{ \$Matches\.session \} else \{ '-' \}/);
  assert.match(script, /'\{0\} \{1\} \{2\}' -f \$Matches\.user,\$session,\$Matches\.since/);

  // Run the decoded collector's regex against native rows without a Windows host.
  const pattern = /if \(\$_ -match '([^']+)'\)/.exec(script)?.[1];
  assert.ok(pattern);
  const rowPattern = new RegExp(pattern, 'u');
  const normalizedRows = [
    '>alice             console             1  Active      none   2026/12/12 12:55',
    ' other                                    2  Disc        1:02   2026/12/11 9:03',
    ' user                  rdp-tcp#4           3  Active         .   12/11/2026 9:03 PM',
  ].map((row) => {
    const groups = rowPattern.exec(row)?.groups;
    assert.ok(groups, row);
    return `${groups.user} ${groups.session ?? '-'} ${groups.since}`;
  });
  const audit = parseSystemAuditOutput(['__NC_WHO__', ...normalizedRows, '__NC_LAST__'].join('\r\n'));
  assert.deepEqual(audit.loggedInUsers, [
    { user: 'alice', tty: 'console', from: 'local', since: '2026/12/12 12:55' },
    { user: 'other', tty: '-', from: 'local', since: '2026/12/11 9:03' },
    { user: 'user', tty: 'rdp-tcp#4', from: 'local', since: '12/11/2026 9:03 PM' },
  ]);
});

test('Windows collectors emit explicit stdout markers for access errors and allow no matching log events', () => {
  const services = decodePowerShellCommand(buildServicesAndContainersCommand('windows'));
  assert.match(services, /Get-Service -ErrorAction Stop/);
  assert.match(services, /catch \[System\.InvalidOperationException\][\s\S]*Write-Output '__NC_WINSVC_DENIED__'/);

  const logs = decodePowerShellCommand(buildSystemLogsCommand('windows'));
  assert.match(logs, /Get-WinEvent .* -ErrorAction Stop/);
  assert.match(logs, /\[System\.UnauthorizedAccessException\][\s\S]*Write-Output '__NC_WINLOG_DENIED__'/);
  // A filtered query reports an unreadable log as "no matching events": it must re-probe unfiltered for access denial.
  assert.match(logs, /'NoMatchingEventsFound,\*'\) \{[\s\S]*Get-WinEvent -LogName System -MaxEvents 1 -ErrorAction Stop[\s\S]*UnauthorizedAccessException[\s\S]*__NC_WINLOG_DENIED__[\s\S]*exit 0/);
});
