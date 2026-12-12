import { WINDOWS_STATS_GZIP_BASE64 } from './windows/stats.generated';

export const WINDOWS_MAX_COMMAND_CHARS = 8191;
export const WINDOWS_SERVICES_DENIED = '__NC_WINSVC_DENIED__';
export const WINDOWS_LOGS_DENIED = '__NC_WINLOG_DENIED__';

export function buildPowerShellCommand(script: string): string {
  let bytes = '';
  for (let i = 0; i < script.length; i++) {
    const unit = script.charCodeAt(i);
    bytes += String.fromCharCode(unit & 0xff, unit >>> 8);
  }
  const command = `powershell.exe -NoLogo -NoProfile -NonInteractive -EncodedCommand ${btoa(bytes)}`;
  if (command.length > WINDOWS_MAX_COMMAND_CHARS) {
    throw new Error(`PowerShell command exceeds the ${WINDOWS_MAX_COMMAND_CHARS}-character cmd.exe limit`);
  }
  return command;
}

export function buildWindowsStatsCommand(): string {
  // The decompressor and its static payload must both fit inside -EncodedCommand.
  return buildPowerShellCommand(
    `$b=[Convert]::FromBase64String('${WINDOWS_STATS_GZIP_BASE64}');` +
    '$s=New-Object IO.StreamReader((New-Object IO.Compression.GZipStream((New-Object IO.MemoryStream(,$b)),[IO.Compression.CompressionMode]::Decompress)));' +
    'iex $s.ReadToEnd()',
  );
}

export const WINDOWS_OUTPUT_SETUP = "$ProgressPreference='SilentlyContinue'; [Console]::OutputEncoding=[Text.Encoding]::UTF8";
