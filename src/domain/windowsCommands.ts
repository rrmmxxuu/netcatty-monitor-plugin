import { WINDOWS_GPU_GZIP_BASE64 } from './windows/gpu.generated';
import { WINDOWS_STATS_GZIP_BASE64 } from './windows/stats.generated';

export const WINDOWS_MAX_COMMAND_CHARS = 8191;
export const WINDOWS_GPU_DENIED = '__NC_WINGPU_DENIED__';
export const WINDOWS_SERVICES_DENIED = '__NC_WINSVC_DENIED__';
export const WINDOWS_LOGS_DENIED = '__NC_WINLOG_DENIED__';
const POWERSHELL_PREFIX = 'powershell.exe -NoLogo -NoProfile -NonInteractive -EncodedCommand ';

export function buildPowerShellCommand(script: string): string {
  let bytes = '';
  for (let i = 0; i < script.length; i++) {
    const unit = script.charCodeAt(i);
    bytes += String.fromCharCode(unit & 0xff, unit >>> 8);
  }
  const command = POWERSHELL_PREFIX + btoa(bytes);
  if (command.length > WINDOWS_MAX_COMMAND_CHARS) {
    throw new Error(`PowerShell command exceeds the ${WINDOWS_MAX_COMMAND_CHARS}-character cmd.exe limit`);
  }
  return command;
}

export function buildWindowsStatsCommand(): string {
  return buildPowerShellCommand(gzipPowerShellScript(WINDOWS_STATS_GZIP_BASE64));
}

export function buildWindowsGenericGpuCommand(coveredNames: readonly string[] = []): string {
  const script = gzipPowerShellScript(WINDOWS_GPU_GZIP_BASE64);
  if (coveredNames.length === 0) return buildPowerShellCommand(script);
  // Only interpolate names that cannot introduce PowerShell syntax.
  const names = coveredNames.filter((name) => /^[a-z0-9 .(),_+/-]+$/i.test(name));
  if (names.length === 0) return buildPowerShellCommand(script);
  const prelude = `$covered=${names.map((name) => `'${name}'`).join(',')};`;
  const commandLength = POWERSHELL_PREFIX.length + 4 * Math.ceil((prelude.length + script.length) * 2 / 3);
  // Large adapter inventories can still use the generic probe and deduplicate locally.
  return buildPowerShellCommand(commandLength <= WINDOWS_MAX_COMMAND_CHARS ? prelude + script : script);
}

function gzipPowerShellScript(payload: string): string {
  // The decompressor and its static payload must both fit inside -EncodedCommand.
  return `$b=[Convert]::FromBase64String('${payload}');` +
    'iex ([IO.StreamReader]::new([IO.Compression.GZipStream]::new([IO.MemoryStream]::new($b),[IO.Compression.CompressionMode]::Decompress))).ReadToEnd()';
}

export const WINDOWS_OUTPUT_SETUP = "$ProgressPreference='SilentlyContinue'; [Console]::OutputEncoding=[Text.Encoding]::UTF8";
