import type { HealthCheckKind, HealthCheckResult, HostHealthCheck, MonitorOsFamily } from './types';
import { buildPowerShellCommand, WINDOWS_OUTPUT_SETUP } from './windowsCommands';

// Strict allowlists to prevent shell / PowerShell command injection on user-defined health checks.
const SAFE_HTTP_URL = /^https?:\/\/[a-zA-Z0-9._:@\[\]-]+(?::[0-9]{1,5})?(?:\/[a-zA-Z0-9._~:/?#[\]@!$&()*+,;=%-]*)?$/;
const SAFE_TCP_HOST = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,252}$/;
const SAFE_PROCESS_OR_UNIT = /^[a-zA-Z0-9][a-zA-Z0-9@_.:-]{0,127}$/;

export function validateHealthCheckInput(input: {
  name: string;
  kind: HealthCheckKind;
  target: string;
  port?: number;
  expectedStatus?: number;
}): { ok: true } | { ok: false; error: string } {
  if (!input.name.trim()) {
    return { ok: false, error: 'Check name is required' };
  }
  const target = input.target.trim();
  if (!target) {
    return { ok: false, error: 'Target is required' };
  }
  if (input.kind === 'http') {
    if (target.length > 512 || !SAFE_HTTP_URL.test(target) || /['"`$\\;\r\n\s]/.test(target)) {
      return { ok: false, error: 'Invalid HTTP(S) URL' };
    }
    if (
      input.expectedStatus != null &&
      (!Number.isInteger(input.expectedStatus) || input.expectedStatus < 100 || input.expectedStatus > 599)
    ) {
      return { ok: false, error: 'Expected HTTP status must be 100-599' };
    }
    return { ok: true };
  }
  if (input.kind === 'tcp') {
    if (!SAFE_TCP_HOST.test(target)) {
      return { ok: false, error: 'Invalid host/IP for TCP check' };
    }
    const port = input.port;
    if (!Number.isInteger(port) || (port ?? 0) < 1 || (port ?? 0) > 65535) {
      return { ok: false, error: 'TCP port must be between 1 and 65535' };
    }
    return { ok: true };
  }
  if (!SAFE_PROCESS_OR_UNIT.test(target)) {
    return { ok: false, error: 'Invalid process or service name' };
  }
  return { ok: true };
}

export function buildHealthCheckCommand(check: HostHealthCheck, osFamily: MonitorOsFamily = 'linux'): string {
  const valid = validateHealthCheckInput(check);
  if (!valid.ok) {
    throw new Error(valid.error);
  }
  const target = check.target.trim();

  if (osFamily === 'windows') {
    if (check.kind === 'http') {
      const ps = `$sw=[System.Diagnostics.Stopwatch]::StartNew(); try { $r=Invoke-WebRequest -Uri '${target}' -UseBasicParsing -TimeoutSec 5 -Method Head; $sw.Stop(); Write-Output ("HTTP:" + [int]$r.StatusCode + ":" + [int]$sw.ElapsedMilliseconds) } catch { $sw.Stop(); $c=if($_.Exception.Response){[int]$_.Exception.Response.StatusCode}else{0}; Write-Output ("HTTP:" + $c + ":" + [int]$sw.ElapsedMilliseconds) }`;
      return buildPowerShellCommand(`${WINDOWS_OUTPUT_SETUP}\n${ps}`);
    }
    if (check.kind === 'tcp') {
      const port = Math.trunc(check.port ?? 80);
      const ps = `$sw=[System.Diagnostics.Stopwatch]::StartNew(); $c=New-Object System.Net.Sockets.TcpClient; try { $ar=$c.BeginConnect('${target}',${port},$null,$null); $ok=$ar.AsyncWaitHandle.WaitOne(4000,$false) -and $c.Connected; $sw.Stop(); Write-Output ("TCP:" + ($(if($ok){'OPEN'}else{'CLOSED'})) + ":" + [int]$sw.ElapsedMilliseconds) } catch { $sw.Stop(); Write-Output ("TCP:CLOSED:" + [int]$sw.ElapsedMilliseconds) } finally { $c.Close() }`;
      return buildPowerShellCommand(`${WINDOWS_OUTPUT_SETUP}\n${ps}`);
    }
    const ps = `$p=Get-Process -Name '${target}' -ErrorAction SilentlyContinue; if($p){ Write-Output ("PROC:UP:" + @($p).Count) } else { $s=Get-Service -Name '${target}' -ErrorAction SilentlyContinue; if($s -and $s.Status -eq 'Running'){ Write-Output 'PROC:UP:service' } else { Write-Output 'PROC:DOWN:0' } }`;
    return buildPowerShellCommand(`${WINDOWS_OUTPUT_SETUP}\n${ps}`);
  }

  if (check.kind === 'http') {
    return [
      `if command -v curl >/dev/null 2>&1; then`,
      `res=$(LC_ALL=C curl -sS -o /dev/null --max-time 5 -w '%{http_code} %{time_total}' -- '${target}' 2>/dev/null || echo '000 0');`,
      `echo "HTTP:$res";`,
      `elif command -v wget >/dev/null 2>&1; then`,
      `if wget -q -T 5 --spider -- '${target}' 2>/dev/null; then echo "HTTP:200 0"; else echo "HTTP:000 0"; fi;`,
      `else echo "HTTP:ERR no curl or wget"; fi`,
    ].join(' ');
  }

  if (check.kind === 'tcp') {
    const port = Math.trunc(check.port ?? 80);
    return [
      `if command -v nc >/dev/null 2>&1; then`,
      `if nc -z -w 4 -- '${target}' ${port} >/dev/null 2>&1 || nc -z -w 4 '${target}' ${port} >/dev/null 2>&1; then echo "TCP:OPEN"; else echo "TCP:CLOSED"; fi;`,
      `elif command -v bash >/dev/null 2>&1; then`,
      `if timeout 4 bash -c "exec 3<>/dev/tcp/${target}/${port}" >/dev/null 2>&1; then echo "TCP:OPEN"; else echo "TCP:CLOSED"; fi;`,
      `else echo "TCP:ERR no nc"; fi`,
    ].join(' ');
  }

  // Split target across adjacent single-quoted literals so the full target string never appears
  // contiguously in `/proc/*/cmdline` of `sh -c`, and bracket-escape the first char for `pgrep -f`.
  const splitTarget = target.length > 1 ? `'${target[0]}''${target.slice(1)}'` : `'${target}'`;
  const regexEscaped = target.replace(/[.+*?^$()[\]{}|\\]/g, '\\$&');
  const nonSelfPattern = `[${regexEscaped[0]}]${regexEscaped.slice(1)}`;
  const pgrepFallback =
    target.length > 1
      ? `if [ "\${c:-0}" -le 0 ]; then c=$(pgrep -f -- '${nonSelfPattern}' 2>/dev/null | grep -vx "$$" | wc -l | tr -d ' '); fi;`
      : '';
  return [
    `t=${splitTarget};`,
    `if command -v systemctl >/dev/null 2>&1 && systemctl is-active --quiet -- "$t" 2>/dev/null; then echo "PROC:UP:systemd";`,
    `elif command -v pgrep >/dev/null 2>&1; then`,
    `c=$(pgrep -x -- "$t" 2>/dev/null | wc -l | tr -d ' ');`,
    pgrepFallback,
    `if [ "\${c:-0}" -gt 0 ]; then echo "PROC:UP:$c"; else echo "PROC:DOWN:0"; fi;`,
    `else echo "PROC:ERR no pgrep"; fi`,
  ]
    .filter(Boolean)
    .join(' ');
}

export function parseHealthCheckOutput(
  check: HostHealthCheck,
  stdout: string,
  durationMs: number | null,
  checkedAt = Date.now(),
): HealthCheckResult {
  const line = String(stdout || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => l.startsWith('HTTP:') || l.startsWith('TCP:') || l.startsWith('PROC:'));

  if (!line) {
    return {
      checkId: check.id,
      ok: false,
      statusText: 'NO OUTPUT',
      latencyMs: durationMs,
      checkedAt,
    };
  }

  if (line.startsWith('HTTP:')) {
    const body = line.slice(5).trim();
    if (body.startsWith('ERR')) {
      return { checkId: check.id, ok: false, statusText: body, latencyMs: durationMs, checkedAt };
    }
    const parts = body.split(/[\s:]+/);
    const code = Number.parseInt(parts[0] ?? '0', 10);
    const rawTime = Number.parseFloat(parts[1] ?? '');
    // curl reports seconds (e.g. 0.042), PowerShell reports ms (>1 or int)
    const latencyMs =
      Number.isFinite(rawTime) && rawTime > 0
        ? line.includes(':') && body.includes(':')
          ? Math.round(rawTime)
          : Math.round(rawTime * 1000)
        : durationMs;
    const expected = check.expectedStatus ?? 200;
    const ok = check.expectedStatus != null ? code === expected : code >= 200 && code < 400;
    return {
      checkId: check.id,
      ok,
      statusText: code > 0 ? `HTTP ${code}` : 'UNREACHABLE',
      latencyMs,
      checkedAt,
    };
  }

  if (line.startsWith('TCP:')) {
    const parts = line.slice(4).trim().split(':');
    const state = parts[0] ?? 'CLOSED';
    const ms = parts[1] ? Number.parseInt(parts[1], 10) : null;
    return {
      checkId: check.id,
      ok: state === 'OPEN',
      statusText: state === 'OPEN' ? `TCP :${check.port} OPEN` : state,
      latencyMs: ms != null && Number.isFinite(ms) ? ms : durationMs,
      checkedAt,
    };
  }

  const parts = line.slice(5).trim().split(':');
  const state = parts[0] ?? 'DOWN';
  const detail = parts[1] ?? '';
  return {
    checkId: check.id,
    ok: state === 'UP',
    statusText: state === 'UP' ? (detail === 'systemd' || detail === 'service' ? 'ACTIVE' : `UP (${detail})`) : state,
    latencyMs: durationMs,
    checkedAt,
  };
}

export function normalizeHealthChecks(raw: unknown): HostHealthCheck[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: HostHealthCheck[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const r = item as Record<string, unknown>;
    const id = typeof r.id === 'string' && r.id ? r.id : '';
    const hostId = typeof r.hostId === 'string' && r.hostId ? r.hostId : '';
    const name = typeof r.name === 'string' ? r.name.trim().slice(0, 80) : '';
    const kind = r.kind === 'http' || r.kind === 'tcp' || r.kind === 'process' ? r.kind : null;
    const target = typeof r.target === 'string' ? r.target.trim() : '';
    if (!id || seen.has(id) || !hostId || !name || !kind || !target) continue;
    const port = typeof r.port === 'number' && Number.isInteger(r.port) ? r.port : undefined;
    const expectedStatus =
      typeof r.expectedStatus === 'number' && Number.isInteger(r.expectedStatus) ? r.expectedStatus : undefined;
    const check: HostHealthCheck = {
      id,
      hostId,
      name,
      kind,
      target,
      ...(port != null ? { port } : {}),
      ...(expectedStatus != null ? { expectedStatus } : {}),
      enabled: typeof r.enabled === 'boolean' ? r.enabled : true,
    };
    if (!validateHealthCheckInput(check).ok) continue;
    seen.add(id);
    out.push(check);
  }
  return out.slice(0, 200);
}

export function computeSessionUptimePercent(
  liveSamples: number | undefined,
  totalSamples: number | undefined,
): number | null {
  if (
    typeof liveSamples !== 'number' ||
    typeof totalSamples !== 'number' ||
    !Number.isFinite(liveSamples) ||
    !Number.isFinite(totalSamples) ||
    totalSamples <= 0
  ) {
    return null;
  }
  const pct = (Math.max(0, Math.min(totalSamples, liveSamples)) / totalSamples) * 100;
  return Number(pct.toFixed(2));
}
