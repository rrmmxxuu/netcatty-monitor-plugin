import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { gunzipSync } from 'node:zlib';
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
  buildWindowsStatsCommand,
} from '../src/domain/collectors.js';
import { buildHealthCheckCommand } from '../src/domain/healthChecks.js';
import { parseSystemAuditOutput } from '../src/domain/parsers.js';
import { buildPowerShellCommand, WINDOWS_MAX_COMMAND_CHARS } from '../src/domain/windowsCommands.js';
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
