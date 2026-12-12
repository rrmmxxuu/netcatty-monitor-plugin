import type { MonitorGpuCard, MonitorThermalSensor } from './types';

const NVIDIA_GPU_QUERY = 'nvidia-smi --query-gpu=index,name,utilization.gpu,memory.used,memory.total,temperature.gpu,power.draw --format=csv,noheader,nounits';

const AMD_GPU_FALLBACK = `{
  read_gpu_value() { if IFS= read -r gpu_value 2>/dev/null < "$1"; then printf '%s' "$gpu_value"; fi; }
  for card in /sys/class/drm/card[0-9]*; do
    idx=\${card##*/card}
    case "$idx" in (*[!0-9]*|'') continue;; esac
    device=$card/device
    [ -r "$device/gpu_busy_percent" ] || continue
    busy=$(read_gpu_value "$device/gpu_busy_percent")
    used=$(read_gpu_value "$device/mem_info_vram_used")
    total=$(read_gpu_value "$device/mem_info_vram_total")
    name=$(read_gpu_value "$device/product_name")
    temp= power= power_input=
    for hwmon in "$device"/hwmon/hwmon*; do
      [ -d "$hwmon" ] || continue
      [ -n "$temp" ] || temp=$(read_gpu_value "$hwmon/temp1_input")
      [ -n "$power" ] || power=$(read_gpu_value "$hwmon/power1_average")
      [ -n "$power_input" ] || power_input=$(read_gpu_value "$hwmon/power1_input")
    done
    printf '%s\\t%s\\t%s\\t%s\\t%s\\t%s\\t%s\\n' "$idx" "$busy" "$used" "$total" "$temp" "\${power:-$power_input}" "$name"
  done
} | LC_ALL=C awk -F '\\t' '
  function mib(v) { return v ~ /^[0-9]+$/ ? sprintf("%.0f", v/1048576) : "N/A" }
  $2 ~ /^[0-9]+$/ {
    idx=$1; busy=$2; used=mib($3); total=mib($4)
    temp=($5 ~ /^-?[0-9]+$/ ? sprintf("%.0f", $5/1000) : "N/A")
    power=($6 ~ /^[0-9]+$/ ? sprintf("%.1f", $6/1000000) : "N/A")
    name=$7; for (i=8; i<=NF; i++) name=name " " $i
    gsub(/^[[:space:]]+|[[:space:]]+$/, "", name)
    gsub(/\\|/, "/", name); gsub(/ ;; /, " ", name)
    if (name=="") name="AMD GPU " idx
    if (!count) firstName=name
    count++; busySum+=busy
    if (used!="N/A") { usedCount++; usedSum+=$3 }
    if (total!="N/A") { totalCount++; totalSum+=$4 }
    list=list " ;; " idx "\\t" name "\\t" busy "\\t" used "\\t" total "\\t" temp "\\t" power
  }
  END {
    if (count) printf "%.0f %s %s %s%s", busySum/count, (usedCount==count ? sprintf("%.0f", usedSum/1048576) : "N/A"), (totalCount==count ? sprintf("%.0f", totalSum/1048576) : "N/A"), firstName, list
  }'`;

// Exact parity with Netcatty electron/bridges/sshBridge/monitorGpuStats.cjs + extended temp/power/AMD support.
export const GPU_ASSIGNMENT = `gpustat=$(gpucsv=$(timeout -s KILL 2 ${NVIDIA_GPU_QUERY} 2>/dev/null) && [ -n "$gpucsv" ] && printf '%s\\n' "$gpucsv" | awk -F', *' 'NF >= 5 {idx=$1; hasExt=(NF>=7); pwr=(hasExt?$NF:"N/A"); temp=(hasExt?$(NF-1):"N/A"); total=(hasExt?$(NF-2):$NF); used=(hasExt?$(NF-3):$(NF-1)); util=(hasExt?$(NF-4):$(NF-2)); nameEnd=(hasExt?NF-5:NF-3); gsub(/^[ \\t"]+|[ \\t"]+$/, "", idx); gsub(/^[ \\t"]+|[ \\t"]+$/, "", util); gsub(/^[ \\t"]+|[ \\t"]+$/, "", used); gsub(/^[ \\t"]+|[ \\t"]+$/, "", total); gsub(/^[ \\t"]+|[ \\t"]+$/, "", temp); gsub(/^[ \\t"]+|[ \\t"]+$/, "", pwr); if (idx !~ /^[0-9]+$/) next; name=$2; for (i=3; i<=nameEnd; i++) name=name ", " $i; gsub(/^[ \\t"]+|[ \\t"]+$/, "", name); gsub(/\\t/, " ", name); gsub(/\\|/, "/", name); gsub(/ ;; /, " ", name); g++; if (util ~ /^[0-9]+(\\.[0-9]+)?$/) {n++; u+=util} if (used ~ /^[0-9]+(\\.[0-9]+)?$/) {mu+=used; uc++} if (total ~ /^[0-9]+(\\.[0-9]+)?$/) {mt+=total; tc++} if (name0=="") name0=name; utilOut=(util ~ /^[0-9]+(\\.[0-9]+)?$/) ? sprintf("%.0f", util) : "N/A"; usedOut=(used ~ /^[0-9]+(\\.[0-9]+)?$/) ? sprintf("%.0f", used) : "N/A"; totalOut=(total ~ /^[0-9]+(\\.[0-9]+)?$/) ? sprintf("%.0f", total) : "N/A"; tempOut=(temp ~ /^[0-9]+(\\.[0-9]+)?$/) ? sprintf("%.0f", temp) : "N/A"; pwrOut=(pwr ~ /^[0-9]+(\\.[0-9]+)?$/) ? sprintf("%.1f", pwr) : "N/A"; rec=idx "\\t" name "\\t" utilOut "\\t" usedOut "\\t" totalOut "\\t" tempOut "\\t" pwrOut; list=(list=="") ? rec : list " ;; " rec} END{if (n>0) {printf "%.0f %s %s %s", u/n, (uc==g ? sprintf("%.0f", mu) : "N/A"), (tc==g ? sprintf("%.0f", mt) : "N/A"), name0; if (list != "") printf " ;; %s", list}}' 2>/dev/null || ${AMD_GPU_FALLBACK})`;

export const THERMAL_ASSIGNMENT = String.raw`thermals=$(for z in /sys/class/thermal/thermal_zone*; do [ -r "$z/temp" ] || continue; t=$(cat "$z/temp" 2>/dev/null); lbl=$(cat "$z/type" 2>/dev/null || basename "$z"); printf "%s:%s," "$lbl" "$t"; done | sed 's/,$//')`;

export interface ParsedGpuStats {
  gpu: number | null;
  gpuName: string | null;
  gpuMemUsed: number | null;
  gpuMemTotal: number | null;
  gpus: MonitorGpuCard[];
}

const GPU_LIST_MARK = ' ;; ';

export function emptyGpuStats(): ParsedGpuStats {
  return {
    gpu: null,
    gpuName: null,
    gpuMemUsed: null,
    gpuMemTotal: null,
    gpus: [],
  };
}

function parseGpuNumber(value: string | null | undefined, signed = false): number | null {
  if (value == null) return null;
  const trimmed = String(value).trim();
  if (!(signed ? /^-?\d+(?:\.\d+)?$/ : /^\d+(?:\.\d+)?$/).test(trimmed)) return null;
  const num = Number(trimmed);
  return Number.isFinite(num) ? num : null;
}

export function buildWindowsGpuCommand(): string {
  return NVIDIA_GPU_QUERY;
}

function trimGpuCsvField(value: string): string {
  return value.trim().replace(/^[ \t"]+|[ \t"]+$/g, '');
}

function formatGpuNumber(value: number | null, decimals: 0 | 1 = 0): string {
  if (value == null) return 'N/A';
  // Match the Linux awk printf, which rounds exact halfway values to even.
  if (decimals === 0 && value % 2 === 0.5) return (value - 0.5).toFixed(0);
  if (decimals === 1 && value % 1 === 0.25) return (value - 0.05).toFixed(1);
  return value.toFixed(decimals);
}

export function buildWindowsGpuPayload(csv: string): string {
  const records: string[] = [];
  let firstName = '';
  let utilizationSum = 0;
  let utilizationCount = 0;
  let memoryUsedSum: number | null = 0;
  let memoryTotalSum: number | null = 0;

  for (const line of csv.split(/\r?\n/)) {
    const fields = line.split(/, */);
    if (fields.length < 7) continue;
    const index = trimGpuCsvField(fields[0]);
    if (!/^\d+$/.test(index)) continue;

    // Match the Linux probe's field boundaries and keep names safe for the GPU payload.
    const name = trimGpuCsvField(fields.slice(1, -5).join(', '))
      .replaceAll('\t', ' ')
      .replaceAll('|', '/')
      .replaceAll(GPU_LIST_MARK, ' ');
    const [utilization, memoryUsed, memoryTotal, temperature, power] = fields.slice(-5)
      .map((field) => parseGpuNumber(trimGpuCsvField(field)));

    firstName ||= name;
    if (utilization != null) {
      utilizationSum += utilization;
      utilizationCount += 1;
    }
    memoryUsedSum = memoryUsedSum == null || memoryUsed == null ? null : memoryUsedSum + memoryUsed;
    memoryTotalSum = memoryTotalSum == null || memoryTotal == null ? null : memoryTotalSum + memoryTotal;
    records.push([
      index, name, formatGpuNumber(utilization), formatGpuNumber(memoryUsed), formatGpuNumber(memoryTotal),
      formatGpuNumber(temperature), formatGpuNumber(power, 1),
    ].join('\t'));
  }

  if (!utilizationCount) return 'GPU:';
  const summary = [
    formatGpuNumber(utilizationSum / utilizationCount), formatGpuNumber(memoryUsedSum),
    formatGpuNumber(memoryTotalSum), firstName,
  ].join(' ');
  return `GPU:${[summary, ...records].join(GPU_LIST_MARK)}`;
}

export function mergeWindowsGpuStats(
  nvidia: ParsedGpuStats | null,
  generic: ParsedGpuStats | null,
): ParsedGpuStats {
  const nvidiaCards = nvidia?.gpus ?? [];
  const covered = new Map<string, number>();
  for (const card of nvidiaCards) {
    const name = card.name.toLowerCase();
    covered.set(name, (covered.get(name) ?? 0) + 1);
  }
  const extraCards = (generic?.gpus ?? []).filter((card) => {
    const name = card.name.toLowerCase();
    const remaining = covered.get(name) ?? 0;
    if (remaining === 0) return true;
    covered.set(name, remaining - 1);
    return false;
  });
  const gpus = [...nvidiaCards, ...extraCards].map((card, index) => ({ ...card, index }));
  if (!nvidiaCards.length || !extraCards.length) {
    return { ...(nvidiaCards.length ? nvidia : generic) ?? emptyGpuStats(), gpus };
  }

  const utilization = gpus.flatMap((card) => card.utilization == null ? [] : [card.utilization]);
  const sum = (metric: 'memoryUsed' | 'memoryTotal') => (
    gpus.every((card) => card[metric] != null)
      ? gpus.reduce((total, card) => total + (card[metric] ?? 0), 0)
      : null
  );
  return {
    gpu: utilization.length ? Number(formatGpuNumber(utilization.reduce((a, b) => a + b, 0) / utilization.length)) : null,
    gpuName: gpus[0].name || null,
    gpuMemUsed: sum('memoryUsed'),
    gpuMemTotal: sum('memoryTotal'),
    gpus,
  };
}

export function parseGpuCard(record: string): MonitorGpuCard | null {
  const fields = String(record || '').split('\t');
  if (fields.length < 5) return null;
  const indexRaw = parseGpuNumber(fields[0]);
  if (indexRaw == null) return null;
  const index = Math.trunc(indexRaw);
  const hasExtended = fields.length >= 7;
  const powerWatts = hasExtended ? parseGpuNumber(fields[fields.length - 1]) : null;
  const temperatureC = hasExtended ? parseGpuNumber(fields[fields.length - 2], true) : null;
  const memoryTotal = parseGpuNumber(fields[hasExtended ? fields.length - 3 : fields.length - 1]);
  const memoryUsed = parseGpuNumber(fields[hasExtended ? fields.length - 4 : fields.length - 2]);
  const utilization = parseGpuNumber(fields[hasExtended ? fields.length - 5 : fields.length - 3]);
  const nameEnd = hasExtended ? fields.length - 5 : fields.length - 3;
  const name = fields.slice(1, nameEnd).join('\t').trim();
  const vendor = /nvidia|geforce|rtx|gtx|tesla|quadro|a100|h100|l40/i.test(name)
    ? 'nvidia'
    : /amd|radeon|instinct|mi\d+/i.test(name)
      ? 'amd'
      : /intel|arc|iris/i.test(name)
        ? 'intel'
        : 'unknown';
  return {
    index,
    name,
    vendor,
    utilization: utilization == null ? null : Math.max(0, Math.min(100, Math.round(utilization))),
    memoryUsed: memoryUsed == null ? null : Math.round(memoryUsed),
    memoryTotal: memoryTotal == null ? null : Math.round(memoryTotal),
    ...(hasExtended ? { temperatureC: temperatureC == null ? null : Math.round(temperatureC), powerWatts } : {}),
  };
}

export function parseGpuStats(output: string | null | undefined): ParsedGpuStats {
  const payload =
    String(output || '')
      .split('|')
      .find((part) => part.startsWith('GPU:'))
      ?.slice(4)
      .trim() ?? '';
  if (!payload) return emptyGpuStats();
  const markAt = payload.indexOf(GPU_LIST_MARK);
  const summary = (markAt === -1 ? payload : payload.slice(0, markAt)).trim();
  const list = markAt === -1 ? '' : payload.slice(markAt + GPU_LIST_MARK.length);
  const raw = summary.split(/\s+/).filter(Boolean);
  const utilization = parseGpuNumber(raw[0]);
  const gpus = list
    ? list
        .split(GPU_LIST_MARK)
        .map(parseGpuCard)
        .filter((card): card is MonitorGpuCard => card !== null)
    : [];
  if (utilization == null && (!gpus.length || raw[0] !== 'N/A')) return emptyGpuStats();
  const memUsed = parseGpuNumber(raw[1]);
  const memTotal = parseGpuNumber(raw[2]);
  return {
    gpu: utilization == null ? null : Math.max(0, Math.min(100, Math.round(utilization))),
    gpuName: raw.slice(3).join(' ') || null,
    gpuMemUsed: memUsed == null ? null : Math.round(memUsed),
    gpuMemTotal: memTotal == null ? null : Math.round(memTotal),
    gpus,
  };
}

export function parseThermalSensors(raw: string | null | undefined): MonitorThermalSensor[] {
  if (!raw || !raw.trim()) return [];
  const sensors: MonitorThermalSensor[] = [];
  const seen = new Map<string, number>();
  for (const entry of raw.split(',')) {
    const idx = entry.lastIndexOf(':');
    if (idx <= 0) continue;
    const rawLabel = entry.slice(0, idx).trim();
    const rawValue = Number(entry.slice(idx + 1).trim());
    if (!rawLabel || !Number.isFinite(rawValue)) continue;
    // Linux thermal_zone temp is in millidegrees Celsius when > 200.
    const temperatureC = rawValue > 200 ? Number((rawValue / 1000).toFixed(1)) : Number(rawValue.toFixed(1));
    if (temperatureC < -50 || temperatureC > 180) continue;
    const count = (seen.get(rawLabel) ?? 0) + 1;
    seen.set(rawLabel, count);
    const id = count === 1 ? rawLabel : `${rawLabel}-${count}`;
    const label = count === 1 ? rawLabel : `${rawLabel} #${count}`;
    sensors.push({ id, label, temperatureC });
  }
  return sensors;
}
