import { DISK_IO_ASSIGNMENT, PARTITION_IO_ASSIGNMENT } from './disks';
import { GPU_ASSIGNMENT, THERMAL_ASSIGNMENT } from './gpu';
import type { LogPriorityFilter, MonitorOsFamily, SystemLogSource } from './types';
import {
  buildPowerShellCommand,
  WINDOWS_LOGS_DENIED,
  WINDOWS_OUTPUT_SETUP,
  WINDOWS_SERVICES_DENIED,
} from './windowsCommands';

export { buildWindowsGpuCommand } from './gpu';
export { buildWindowsGenericGpuCommand, buildWindowsStatsCommand } from './windowsCommands';

export const DROPBEAR_MAX_COMMAND_BYTES = 8192;

const LINUX_DISK_AWK = String.raw`awk '
  $0 == "__NETCATTY_DF__" { in_df = 1; next }
  !in_df {
    on_marker = index($0, " on ");
    if (on_marker > 1) {
      mount_rest = substr($0, on_marker + 4);
      type_marker = index(mount_rest, " type ");
      if (type_marker > 1) {
        mount_point = substr(mount_rest, 1, type_marker - 1);
        filesystem_type = substr(mount_rest, type_marker + 6);
        sub(/[[:space:]].*$/, "", filesystem_type);
        mount_filesystem_types[mount_point] = filesystem_type;
      }
    }
    next
  }
  $1 == "Filesystem" { has_type = ($2 == "Type"); next }
  NF > 0 {
    source = $1;
    if (has_type) {
      filesystem_type = $2; total_kb = $3; used_kb = $4; percent = $6;
      mount_point = $7; for (i = 8; i <= NF; i++) mount_point = mount_point " " $i;
    } else {
      filesystem_type = ""; total_kb = $2; used_kb = $3; percent = $5;
      mount_point = $6; for (i = 7; i <= NF; i++) mount_point = mount_point " " $i;
    }
    if ((filesystem_type == "" || filesystem_type == "-") && (mount_point in mount_filesystem_types)) {
      filesystem_type = mount_filesystem_types[mount_point];
    }
    if (mount_point == "") next;
    if (source ~ /^\/dev\/loop/ && mount_point != "/") next;
    if (mount_point != "/" && mount_point ~ /^\/(etc|proc|sys|dev|snap)(\/|$)/) next;
    if (mount_point != "/" && source ~ /^(overlay|overlayfs)(\/|$|:)/) next;
    fstype = tolower(filesystem_type);
    source_lower = tolower(source);
    is_net = 0;
    if (fstype ~ /^fuse\.(rclone|sshfs|s3fs|gcsfuse|ufs|mergerfs|unionfs|unionfs-fuse|ceph|ceph-fuse|cephfs|glusterfs)$/) is_net = 1;
    if (fstype ~ /clouddrive/) is_net = 1;
    if (fstype ~ /^(fuse|rclone|sshfs|s3fs|gcsfuse|mergerfs|unionfs|unionfs-fuse|nfs|nfs4|cifs|smb|smb3|smbfs|afs|ceph|cephfs|glusterfs)$/) is_net = 1;
    if ((filesystem_type == "" || filesystem_type == "-") && source_lower ~ /clouddrive/) is_net = 1;
    if ((filesystem_type == "" || filesystem_type == "-") && source_lower ~ /^(fuse|fuse\..*|rclone|rclone:.*|sshfs|s3fs|gcsfuse|mergerfs|unionfs|unionfs-fuse|ceph|ceph-fuse|cephfs|gluster|glusterfs|ufs)$/) is_net = 1;
    if ((filesystem_type == "" || filesystem_type == "-") && source_lower ~ /^\/\//) is_net = 1;
    if ((filesystem_type == "" || filesystem_type == "-") && source_lower !~ /^(apfs|overlay|overlayfs):/ && source_lower ~ /^([a-z0-9._-]+|\[[0-9a-f:]+(%[a-z0-9._-]+)?\]):\//) is_net = 1;
    if (is_net) next;
    pseudo_type = (fstype != "" && fstype != "-") ? fstype : source_lower;
    if (mount_point != "/" && pseudo_type ~ /^(tmpfs|shm|devtmpfs|udev|none|proc|sysfs|cgroup|cgroup2|devpts|mqueue|hugetlbfs|debugfs|tracefs|securityfs|pstore|bpf|fusectl|configfs|ramfs|rpc_pipefs|binfmt_misc|efivarfs)$/) next;
    total = total_kb / 1048576;
    used = used_kb / 1048576;
    if (total <= 0) next;
    gsub(/%/, "", percent);
    if (percent !~ /^[0-9]+$/) percent = int(used * 100 / total + 0.5);
    metadata = source;
    if (filesystem_type != "" && filesystem_type != "-") metadata = "fs=" filesystem_type ":" source;
    printf "%s:%.6f:%.6f:%s:%s,", mount_point, used, total, percent, metadata;
  }
'`;

/**
 * Primary multi-OS stats command (Linux + macOS + FreeBSD/OpenBSD/NetBSD).
 * Stays strictly < 8192 bytes for Dropbear / host-exec compatibility.
 */
export function buildPrimaryStatsCommand(): string {
  const linux = [
    `c=$(nproc||grep -c ^processor /proc/cpuinfo||echo 1)`,
    `eval $(awk '/^cpu /{t=0;for(i=2;i<=NF;i++)t+=$i;u=$2+$3;s=$4+$7+$8;printf "cr=\\"%d %d %d %d %d %d\\";",t,$5,$6+0,$9+0,u,s}/^cpu[0-9]/{t=0;for(i=2;i<=NF;i++)t+=$i;pc=pc t":"$5","}/^ctxt /{cx=$2}/^intr /{ir=$2}/^procs_running /{pr=$2}/^procs_blocked /{pb=$2}END{sub(/,$/,"",pc);printf "pcr=\\"%s\\";ce=\\"%s %s %s %s\\"",pc,cx,ir,pr,pb}' /proc/stat)`,
    `mi=$(awk 'BEGIN{ma=-1}/^MemTotal:/{t=$2}/^MemFree:/{f=$2}/^MemAvailable:/{ma=$2}/^Buffers:/{b=$2}/^Cached:/{c=$2}/^SReclaimable:/{s=$2}/^SwapTotal:/{st=$2}/^SwapFree:/{sf=$2}/^Active:/{ac=$2}/^Slab:/{sl=$2}END{printf "%d %d %d %d %d %d %d %d %d",t/1024,f/1024,b/1024,(c+s)/1024,st/1024,sf/1024,ac/1024,sl/1024,(ma>=0?int(ma/1024):-1)}' /proc/meminfo)`,
    `ps=$([ -r /proc/pressure/cpu ]&&awk 'function g(s,k){return match(s,k"=[0-9.]+")?substr(s,RSTART+length(k)+1,RLENGTH-length(k)-1):""}FILENAME~/cpu$/&&/^some/{a=g($0,"avg10");b=g($0,"avg60")}FILENAME~/memory$/&&/^some/{c=g($0,"avg10");d=g($0,"avg60")}FILENAME~/memory$/&&/^full/{e=g($0,"avg10")}FILENAME~/io$/&&/^some/{f=g($0,"avg10");h=g($0,"avg60")}FILENAME~/io$/&&/^full/{j=g($0,"avg10")}END{printf "%s,%s,%s,%s,%s,%s,%s,%s",a,b,c,d,e,f,h,j}' /proc/pressure/cpu /proc/pressure/memory /proc/pressure/io)`,
    `nt=$(awk 'NR>2{gsub(/^[ \t]+/,"");split($0,a,":");n=a[1];if(n!="lo"&&n!~/^(veth|docker|br-)/){split(a[2],b);o=o n":"b[1]":"b[9]":"b[2]":"b[10]":"b[3]":"b[4]":"b[11]":"b[12]","}}END{sub(/,$/,"",o);printf "%s",o}' /proc/net/dev)`,
    `tr=$(awk '/^Tcp:/{if(h){print $13;exit}h=1}' /proc/net/snmp)`,
    `fd=$(awk '{printf "%s:%s",$1,$3}' /proc/sys/fs/file-nr)`,
    `rb=$([ -f /var/run/reboot-required ]||[ -f /run/reboot-required ]&&echo 1||echo 0)`,
    `osn=$(awk -F= '/^PRETTY_NAME=/{gsub(/"/,"",$2);print $2;exit}' /etc/os-release||uname -s)`,
    `up=$(awk '{printf "%.0f",$1}' /proc/uptime)`,
    `la=$(awk '{print $1" "$2" "$3}' /proc/loadavg)`,
    DISK_IO_ASSIGNMENT,
    PARTITION_IO_ASSIGNMENT,
    THERMAL_ASSIGNMENT,
    `echo "OSFAM:linux|CPURAW:$cr|CPUEXTRA:$ce|CORES:$c|PERCORERAW:$pcr|MEMINFO:$mi|PSI:$ps|NET:$nt|TCPRETRANS:$tr|DISKIO:$diskio|PARTITIONIO:$partitionio|DISKMOUNTS:$diskmounts|THERMALS:$thermals|FD:$fd|USERS:$us|REBOOT:$rb|HOST:$hv|OS:$osn|KERNEL:$kn|UPTIME:$up|LOAD:$la"`,
  ].join(';');

  const macos = [
    `c=$(sysctl -n hw.logicalcpu||echo 1)`,
    `ps=$(sysctl -n hw.pagesize||echo 4096)`,
    `ms=$(sysctl -n hw.memsize||echo 0)`,
    `cb=$(top -l 2 -n 0 -s 0|awk '/CPU usage:/{u=$3;s=$5;id=$7}END{gsub(/%/,"",u);gsub(/%/,"",s);gsub(/%/,"",id);if(id!="")printf "%.1f %.1f %.1f",u+0,s+0,id+0}')`,
    `cp=$([ -n "$cb" ]&&echo "$cb"|awk '{v=100-$3;if(v<0)v=0;if(v>100)v=100;printf "%.1f",v}'||{ iostat -c 2 -w 1|awk 'END{if(NF>=3){v=100-$NF;if(v<0)v=0;if(v>100)v=100;printf "%.1f",v}}'; })`,
    `vm=$(vm_stat|awk -v p="$ps" '/^Pages free:/{gsub(/[^0-9]/,"",$NF);f=$NF+0}/^Pages speculative:/{gsub(/[^0-9]/,"",$NF);sp=$NF+0}/^Pages inactive:/{gsub(/[^0-9]/,"",$NF);ia=$NF+0}/^Pages purgeable:/{gsub(/[^0-9]/,"",$NF);pg=$NF+0}END{printf "%d 0 %d",int((f+sp)*p/1048576),int((ia+pg)*p/1048576)}')`,
    `mt=$(awk -v m="$ms" 'BEGIN{printf "%d",m/1048576}')`,
    `sw=$(sysctl vm.swapusage|awk '{for(i=1;i<=NF;i++){if($i=="total"&&$(i+1)=="="){v=$(i+2);m=(v~/G/?1024:1);gsub(/[MmGg]/,"",v);st=v*m}if($i=="used"&&$(i+1)=="="){v=$(i+2);m=(v~/G/?1024:1);gsub(/[MmGg]/,"",v);su=v*m}}}END{printf "%.0f %.0f",st+0,(st-su>0?st-su:0)}')`,
    `dk=$({ mount;printf "__DF__\\n";df -kP; }|awk '$0=="__DF__"{d=1;next}!d{if(index($1,"/dev/disk")==1&&(index($0,"(apfs,")||index($0,"(apfs)"))){k=$1;sub(/s[0-9].*$/,"",k);cap[$1]="apfs:"k}next}$1=="Filesystem"{next}index($1,"/dev/")==1{m=$6;for(i=7;i<=NF;i++)m=m" "$i;if(m~/^\\/Volumes\\/(Recovery|Preboot|VM|Update)(\\/|$)/)next;if(m=="/"||index(m,"/Volumes/")==1){t=$2/1048576;k=($1 in cap)?cap[$1]:$1;if(k~/^apfs:/){u=($2-$4)/1048576;p=t>0?int(u*100/t+0.5):0}else{u=$3/1048576;p=$5;gsub(/%/,"",p)}o=o sprintf("%s:%.6f:%.6f:%s:%s,",m,u,t,p,k)}}END{sub(/,$/,"",o);printf "%s",o}')`,
    `nt=$(netstat -ibn|awk '$0~/<Link#/&&$1~/^[[:alpha:]]/{n=$1;gsub(/[*]/,"",n);if(n~/^(lo|awdl|llw|utun|bridge|vmenet|gif|stf|anpi|ap|XHC|nan|pktap)/)next;ib=$(NF-4)+0;ob=$(NF-1)+0;ip=$(NF-6)+0;op=$(NF-3)+0;if(ib>0||ob>0||ip>0||op>0)s[n]=ib":"ob":"ip":"op":"($(NF-5)+0)":0:"($(NF-2)+0)":"($NF+0)}END{for(n in s)o=o n":"s[n]",";sub(/,$/,"",o);printf "%s",o}')`,
    `ts=$(date +%s||echo 0)`,
    `mio=$(iostat -I -d -K -c 1|awk -v t="$ts" 'NR==3{for(i=2;i<=NF;i+=3){x+=$i;k+=$(i+1)}if(t+0>0&&(k+0>0||x+0>0))printf "%s;%.3f:%.0f",t,k,x}')`,
    `fd=$(printf "%s:%s" "$(sysctl -n kern.num_files)" "$(sysctl -n kern.maxfiles)")`,
    `osn="$(sw_vers -productName) $(sw_vers -productVersion)"`,
    `bs=$(sysctl -n kern.boottime|awk -F'[ ,]+' '{for(i=1;i<=NF;i++)if($i=="sec"){print $(i+2);exit}}')`,
    `up=$(awk -v n="$ts" -v b="$bs" 'BEGIN{if(n>0&&b>0)printf "%.0f",n-b}')`,
    `la=$(sysctl -n vm.loadavg|tr -d '{}'|awk '{print $1" "$2" "$3}')`,
    `echo "OSFAM:macos|CPU:$cp|CPUBREAK:$cb|CORES:$c|MEMINFO:$mt $vm $sw|DISKS:$dk|MACIO:$mio|NET:$nt|FD:$fd|USERS:$us|HOST:$hv|OS:$osn|KERNEL:$kn|UPTIME:$up|LOAD:$la"`,
  ].join(';');

  const bsd = [
    `of=$(printf "%s" "$ostype"|tr A-Z a-z)`,
    `c=$(sysctl -n hw.ncpu||echo 1)`,
    `cp=$(ps -axo %cpu=|awk -v c="$c" '{s+=$1}END{if(c<=0)c=1;s/=c;if(s<0)s=0;if(s>100)s=100;printf "%.1f",s}')`,
    `mt=$(sysctl -n hw.physmem|awk '{printf "%d",$1/1048576}'||echo 0)`,
    `ps=$(sysctl -n hw.pagesize||echo 4096)`,
    `vf=$(sysctl -n vm.stats.vm.v_free_count||echo "")`,
    `if [ -n "$vf" ];then mf=$(awk -v p="$vf" -v s="$ps" 'BEGIN{printf "%d",p*s/1048576}');mc=$(awk -v p="$(sysctl -n vm.stats.vm.v_inactive_count||echo 0)" -v s="$ps" 'BEGIN{printf "%d",p*s/1048576}');else mf=$(vmstat|awk 'NR==3{v=$5;u=substr(v,length(v),1);gsub(/[^0-9.]/,"",v);if(u=="G")m=v*1024;else if(u=="M")m=v;else m=v/1024;printf "%d",m}'||echo 0);mc=0;fi`,
    `sw=$(command -v swapinfo >/dev/null&&swapinfo -k|awk 'NR>1{t+=$2;u+=$3}END{printf "%d %d",t/1024,(t-u>0?(t-u)/1024:0)}'||echo "0 0")`,
    `dk=$(df -kP|awk '$1!="Filesystem"&&$1!~/^(devfs|tmpfs|procfs|fdescfs)$/{t=$2/1048576;u=$3/1048576;p=$5;gsub(/%/,"",p);m=$6;for(i=7;i<=NF;i++)m=m" "$i;if(t>0)o=o sprintf("%s:%.6f:%.6f:%s:%s,",m,u,t,p,$1)}END{sub(/,$/,"",o);printf "%s",o}')`,
    `nt=$(netstat -ibn|awk 'NR==1{hn=NF;for(i=1;i<=NF;i++){if($i=="Ipkts")ip=i;if($i=="Ierrs")ie=i;if($i=="Idrop")id=i;if($i=="Ibytes")ib=i;if($i=="Opkts")op=i;if($i=="Oerrs")oe=i;if($i=="Obytes")ob=i;if($i=="Drop"||$i=="Coll")od=i}next}ib&&ob&&$0~/<Link#/&&$1!~/^lo/{d=hn-NF;n=$1;gsub(/[*]/,"",n);rv=$(ib-d)+0;tv=$(ob-d)+0;if(rv>0||tv>0)s[n]=rv":"tv":"(ip?$(ip-d)+0:0)":"(op?$(op-d)+0:0)":"(ie?$(ie-d)+0:0)":"(id?$(id-d)+0:0)":"(oe?$(oe-d)+0:0)":"(od?$(od-d)+0:0)}END{for(n in s)o=o n":"s[n]",";sub(/,$/,"",o);printf "%s",o}')`,
    `fd=$(printf "%s:%s" "$(sysctl -n kern.openfiles)" "$(sysctl -n kern.maxfiles)")`,
    `osn=$(uname -sr||echo BSD)`,
    `bs=$(sysctl -n kern.boottime|awk '{if($0~/^[0-9]+$/){print $1;exit}for(i=1;i<=NF;i++)if($i=="sec"){v=$(i+2);gsub(/[^0-9]/,"",v);print v;exit}}')`,
    `up=$(awk -v n="$(date +%s||echo 0)" -v b="$bs" 'BEGIN{if(n>0&&b>0)printf "%.0f",n-b}')`,
    `la=$(sysctl -n vm.loadavg|tr -d '{}'|awk '{print $1" "$2" "$3}')`,
    `echo "OSFAM:$of|CPU:$cp|CORES:$c|MEMINFO:$mt $mf 0 $mc $sw|DISKS:$dk|NET:$nt|FD:$fd|USERS:$us|HOST:$hv|OS:$osn|KERNEL:$kn|UPTIME:$up|LOAD:$la"`,
  ].join(';');

  return `{ ostype=$(uname -s||echo Unknown);hv=$(hostname||uname -n);kn=$(uname -r);us=$(who|wc -l|tr -d ' ');if [ "$ostype" = "Linux" ];then ${linux};elif [ "$ostype" = "Darwin" ];then ${macos};elif [ "$ostype" = "FreeBSD" ]||[ "$ostype" = "OpenBSD" ]||[ "$ostype" = "NetBSD" ];then ${bsd};else echo "UNSUPPORTED_OS:$ostype";fi; } 2>/dev/null`;
}

/**
 * Separate Linux disk capacity + inode utilization command (kept distinct to stay under 8192 bytes).
 */
export function buildLinuxDiskCommand(): string {
  const diskTable = `{ LC_ALL=C mount 2>/dev/null; printf "%s\\n" "__NETCATTY_DF__"; LC_ALL=C df -kPT 2>/dev/null || LC_ALL=C df -kP 2>/dev/null; }`;
  const diskRoot = `{ LC_ALL=C mount 2>/dev/null; printf "%s\\n" "__NETCATTY_DF__"; LC_ALL=C df -kPT / 2>/dev/null || LC_ALL=C df -kP / 2>/dev/null; }`;
  const inodesCmd = `inodes=$( (LC_ALL=C df -iP 2>/dev/null || LC_ALL=C df -i 2>/dev/null) | awk 'NR>1 && $2 ~ /^[0-9]+$/ && $2+0 > 0 {p=$5; gsub(/%/,"",p); if(p!~/^[0-9]+$/) p=int($3*100/$2+0.5); m=$6; for(i=7;i<=NF;i++) m=m " " $i; printf "%s:%s:%s:%s,", m, $3, $2, p}' | sed 's/,$//')`;
  return [
    `disks=$( { ${diskTable}; } | ${LINUX_DISK_AWK} | sed 's/,$//' )`,
    `[ -n "$disks" ] || disks=$( { ${diskRoot}; } | ${LINUX_DISK_AWK} | sed 's/,$//' )`,
    inodesCmd,
    `echo "DISKS:$disks|INODES:$inodes"`,
  ].join('; ');
}

export function buildGpuProbeCommand(): string {
  return `if [ "$(uname -s 2>/dev/null)" = "Linux" ]; then ${GPU_ASSIGNMENT}; echo "GPU:$gpustat"; fi`;
}

export function buildWindowsProcessesCommand(limit = 150): string {
  const safeLimit = Number.isNaN(limit) ? 150 : Math.max(20, Math.min(300, Math.trunc(limit)));
  return buildPowerShellCommand(`${WINDOWS_OUTPUT_SETUP}
Add-Type -Namespace NC -Name Memory -ErrorAction Stop -MemberDefinition @'
[StructLayout(LayoutKind.Sequential)]
public struct PI {
    public uint cb;
    public UIntPtr CommitTotal, CommitLimit, CommitPeak, PhysicalTotal, PhysicalAvailable,
        SystemCache, KernelTotal, KernelPaged, KernelNonpaged, PageSize;
    public uint HandleCount, ProcessCount, ThreadCount;
}
[DllImport("psapi.dll")]
public static extern bool GetPerformanceInfo(out PI p, uint cb);
'@
$p = New-Object NC.Memory+PI
if (![NC.Memory]::GetPerformanceInfo([ref]$p, [Runtime.InteropServices.Marshal]::SizeOf($p))) {
    throw 'Physical memory counters unavailable'
}
$total = [double][uint64]$p.PhysicalTotal * [uint64]$p.PageSize
$culture = [Globalization.CultureInfo]::InvariantCulture
$cores = [Environment]::ProcessorCount
$first = @{}
$clock = [Diagnostics.Stopwatch]::StartNew()
foreach ($process in Get-Process) {
    $cpuTime = $process.TotalProcessorTime
    if ($null -ne $cpuTime) {
        $first[$process.Id] = @{ CpuTime = $cpuTime; StartTime = $process.StartTime }
    }
}
Start-Sleep -Milliseconds 500
$wallSeconds = $clock.Elapsed.TotalSeconds
$rows = foreach ($process in Get-Process) {
    $cpuPercent = 0.0
    $previous = $first[$process.Id]
    if ($previous -and $null -ne $previous.StartTime -and $previous.StartTime -eq $process.StartTime) {
        $cpuTime = $process.TotalProcessorTime
        if ($null -ne $cpuTime) {
            $deltaSeconds = ($cpuTime - $previous.CpuTime).TotalSeconds
            $cpuPercent = [math]::Max(0.0, [math]::Min(100.0, $deltaSeconds / $wallSeconds / $cores * 100))
        }
    }
    [pscustomobject]@{ Process = $process; CpuPercent = $cpuPercent }
}
Write-Output '__NC_PS_WIN__'
$rows | Sort-Object CpuPercent -Descending | Select-Object -First ${safeLimit} | ForEach-Object {
    $process = $_.Process
    $rss = [long]($process.WorkingSet64 / 1KB)
    $mem = [math]::Round($process.WorkingSet64 * 100 / $total, 1).ToString($culture)
    $cpu = $_.CpuPercent.ToString('F1', $culture)
    $cmd = if ($process.Path) { $process.Path } else { $process.ProcessName }
    "{0}\`t-\`t{1}\`t{2}\`t{3}\`tR\`t-\`t{4}" -f $process.Id,$cpu,$mem,$rss,$cmd
}`);
}

export function buildProcessesCommand(limit = 150, osFamily?: MonitorOsFamily): string {
  if (osFamily === 'windows') return buildWindowsProcessesCommand(limit);
  const safeLimit = Math.max(20, Math.min(300, Math.trunc(limit)));
  return [
    `ostype=$(uname -s 2>/dev/null || echo "Linux")`,
    `if [ "$ostype" = "Darwin" ]; then ps -axo pid=,user=,%cpu=,%mem=,rss=,state=,etime=,command= 2>/dev/null | sort -k3 -rn | head -n ${safeLimit}; elif ps -eo pid=,user=,%cpu=,%mem=,rss=,stat=,etime=,args= --sort=-%cpu >/dev/null 2>&1; then ps -eo pid=,user=,%cpu=,%mem=,rss=,stat=,etime=,args= --sort=-%cpu 2>/dev/null | head -n ${safeLimit}; elif ps -eo pid=,user=,%cpu=,%mem=,rss=,stat=,etime=,args= >/dev/null 2>&1; then ps -eo pid=,user=,%cpu=,%mem=,rss=,stat=,etime=,args= 2>/dev/null | sort -k3 -rn | head -n ${safeLimit}; else echo "__NC_PS_BUSYBOX__"; ps -o pid,user,rss,stat,args 2>/dev/null | tail -n +2 | head -n ${safeLimit}; fi`,
  ].join('; ');
}

export function buildWindowsServicesCommand(): string {
  return buildPowerShellCommand(`${WINDOWS_OUTPUT_SETUP}
try {
    $services = Get-Service -ErrorAction Stop | Select-Object -First 200
} catch [System.InvalidOperationException], [System.UnauthorizedAccessException] {
    Write-Output '${WINDOWS_SERVICES_DENIED}'
    return
}
Write-Output '__NC_WINSVC__'
$services | ForEach-Object { "{0}\`t{1}\`t{2}\`t{3}" -f $_.Name,$_.StartType,$_.Status,$_.DisplayName }`);
}

export function buildServicesAndContainersCommand(osFamily?: MonitorOsFamily): string {
  if (osFamily === 'windows') return buildWindowsServicesCommand();
  return [
    `ostype=$(uname -s 2>/dev/null || echo "Linux")`,
    `echo "__NC_SYSTEMD__"`,
    `if command -v systemctl >/dev/null 2>&1; then LC_ALL=C systemctl list-units --type=service --all --no-pager --no-legend --plain 2>/dev/null | head -n 200; fi`,
    `echo "__NC_LAUNCHD__"`,
    `if [ "$ostype" = "Darwin" ] && command -v launchctl >/dev/null 2>&1; then launchctl list 2>/dev/null | tail -n +2 | head -n 200; fi`,
    `echo "__NC_OPENRC__"`,
    `if ! command -v systemctl >/dev/null 2>&1 && command -v rc-status >/dev/null 2>&1; then LC_ALL=C rc-status -a 2>/dev/null | head -n 200; fi`,
    `echo "__NC_BSDSVC__"`,
    `if [ "$ostype" = "FreeBSD" ] && command -v service >/dev/null 2>&1; then service -e 2>/dev/null | head -n 200; fi`,
    `echo "__NC_DOCKER__"`,
    `if command -v docker >/dev/null 2>&1; then docker ps -a --no-trunc --format '{{.ID}}\\t{{.Names}}\\t{{.Image}}\\t{{.State}}\\t{{.Status}}\\t{{.Ports}}' 2>/dev/null | head -n 100; fi`,
    `echo "__NC_DOCKER_STATS__"`,
    `if command -v docker >/dev/null 2>&1; then docker stats --no-stream --no-trunc --format '{{.ID}}\\t{{.CPUPerc}}\\t{{.MemUsage}}\\t{{.MemPerc}}\\t{{.NetIO}}\\t{{.BlockIO}}' 2>/dev/null | head -n 100; fi`,
    `echo "__NC_PODMAN__"`,
    `if command -v podman >/dev/null 2>&1; then podman ps -a --no-trunc --format '{{.ID}}\\t{{.Names}}\\t{{.Image}}\\t{{.State}}\\t{{.Status}}\\t{{.Ports}}' 2>/dev/null | head -n 100; fi`,
    `echo "__NC_PODMAN_STATS__"`,
    `if command -v podman >/dev/null 2>&1; then podman stats --no-stream --no-trunc --format '{{.ID}}\\t{{.CPUPerc}}\\t{{.MemUsage}}\\t{{.MemPerc}}\\t{{.NetIO}}\\t{{.BlockIO}}' 2>/dev/null | head -n 100; fi`,
  ].join('; ');
}

export function buildWindowsPortsCommand(): string {
  return buildPowerShellCommand(`${WINDOWS_OUTPUT_SETUP}
$rows = netstat.exe -ano
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
Write-Output '__NC_PORT_PROCESSES__'
Get-Process | ForEach-Object { "{0}\`t{1}" -f $_.Id,$_.ProcessName }
Write-Output '__NC_NETSTAT_WIN__'
$rows`);
}

export function buildPortsCommand(osFamily?: MonitorOsFamily): string {
  if (osFamily === 'windows') return buildWindowsPortsCommand();
  return [
    `ostype=$(uname -s 2>/dev/null || echo "Linux")`,
    `echo "__NC_PORTS__"`,
    `if [ "$ostype" = "Darwin" ] && command -v lsof >/dev/null 2>&1; then LC_ALL=C lsof -nP -iTCP -sTCP:LISTEN 2>/dev/null | head -n 150; LC_ALL=C lsof -nP -iUDP 2>/dev/null | head -n 80; elif command -v ss >/dev/null 2>&1; then LC_ALL=C ss -tulnpH 2>/dev/null || LC_ALL=C ss -tulnp 2>/dev/null | tail -n +2 || LC_ALL=C ss -tulnH 2>/dev/null || LC_ALL=C ss -tuln 2>/dev/null | tail -n +2; elif command -v netstat >/dev/null 2>&1; then LC_ALL=C netstat -tulnp 2>/dev/null || LC_ALL=C netstat -an 2>/dev/null | head -n 150; elif command -v lsof >/dev/null 2>&1; then LC_ALL=C lsof -nP -iTCP -sTCP:LISTEN 2>/dev/null | head -n 150; fi`,
    `echo "__NC_SOCKSUMMARY__"`,
    `if [ "$ostype" = "Darwin" ] || [ "$ostype" = "FreeBSD" ] || [ "$ostype" = "OpenBSD" ] || [ "$ostype" = "NetBSD" ]; then LC_ALL=C netstat -an -p tcp 2>/dev/null | awk '/^tcp/{c[$NF]++} END{for(k in c) printf "%s:%d\\n",k,c[k]}'; elif command -v ss >/dev/null 2>&1; then (LC_ALL=C ss -tanH 2>/dev/null || LC_ALL=C ss -tan 2>/dev/null | tail -n +2) | awk '{c[$1]++} END{for(k in c) printf "%s:%d\\n",k,c[k]}'; elif command -v netstat >/dev/null 2>&1; then LC_ALL=C netstat -ant 2>/dev/null | awk 'NR>2 && /^tcp/{c[$NF]++} END{for(k in c) printf "%s:%d\\n",k,c[k]}'; fi`,
  ].join('; ');
}

const WINDOWS_INTERFACE_ADDRESSES = `[Net.NetworkInformation.NetworkInterface]::GetAllNetworkInterfaces() | ForEach-Object {
    $nic = $_
    foreach ($ip in $nic.GetIPProperties().UnicastAddresses) {
        [pscustomobject]@{
            Name = $nic.Name
            State = $nic.OperationalStatus.ToString().ToUpperInvariant()
            Family = $ip.Address.AddressFamily
            Address = $ip.Address.IPAddressToString
            Prefix = $ip.PrefixLength
        }
    }
}`;

export function buildWindowsSystemAuditCommand(): string {
  return buildPowerShellCommand([
    `$userRows = quser.exe 2>$null | Select-Object -Skip 1`,
    WINDOWS_OUTPUT_SETUP,
    `Write-Output '__NC_FD__'`,
    `Write-Output '__NC_REBOOT__'`,
    `$rb=(Test-Path 'HKLM:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Component Based Servicing\\RebootPending') -or (Test-Path 'HKLM:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\WindowsUpdate\\Auto Update\\RebootRequired'); if($rb){'1'}else{'0'}`,
    `Write-Output '__NC_WHO__'`,
    String.raw`$userRows | ForEach-Object {
    if ($_ -match '^\s*>?\s*(?<user>\S+)(?:\s+(?<session>\S+))?\s+\d+\s+\S+\s+\S+\s+(?<since>\S+(?:\s+\S+){1,2})\s*$') {
        $session = if ($Matches.session) { $Matches.session } else { '-' }
        '{0} {1} {2}' -f $Matches.user,$session,$Matches.since
    }
}`,
    `Write-Output '__NC_LAST__'`,
    `Write-Output '__NC_FAILEDAUTH__'`,
    `Write-Output '__NC_UPDATES__'`,
    `Write-Output '__NC_TIMERS__'`,
    `Write-Output '__NC_CRON__'`,
    `Write-Output '__NC_SMART__'`,
    `Write-Output '__NC_IFACES__'`,
    `${WINDOWS_INTERFACE_ADDRESSES} | Where-Object { $_.Family -eq 'InterNetwork' } | ForEach-Object { "{0}\`t{1}\`t{2}/{3}" -f $_.Name,$_.State,$_.Address,$_.Prefix }`,
  ].join('\n'));
}

/**
 * Active-tab System & Security Audit collector (on-demand only — NEVER run on 1s poll!).
 * Includes FDs, multi-distro reboot check, logged-in users, recent logins, honest failed SSH auth,
 * pending package updates, systemd timers + crontab inventory, optional non-sudo SMART health,
 * and network interface IP summary.
 */
export function buildSystemAuditCommand(osFamily?: MonitorOsFamily): string {
  if (osFamily === 'windows') return buildWindowsSystemAuditCommand();
  return [
    `ostype=$(uname -s 2>/dev/null || echo "Linux")`,
    `echo "__NC_FD__"`,
    `if [ -r /proc/sys/fs/file-nr ]; then awk '{printf "%s:%s\\n",$1,$3}' /proc/sys/fs/file-nr 2>/dev/null; elif [ "$ostype" = "Darwin" ]; then printf "%s:%s\\n" "$(sysctl -n kern.num_files 2>/dev/null)" "$(sysctl -n kern.maxfiles 2>/dev/null)"; else printf "%s:%s\\n" "$(sysctl -n kern.openfiles 2>/dev/null)" "$(sysctl -n kern.maxfiles 2>/dev/null)"; fi`,
    `echo "__NC_REBOOT__"`,
    `if [ -f /var/run/reboot-required ] || [ -f /run/reboot-required ] || [ -f /run/reboot-needed ]; then echo 1; elif command -v needs-restarting >/dev/null 2>&1; then needs-restarting -r >/dev/null 2>&1 && echo 0 || echo 1; else echo 0; fi`,
    `echo "__NC_WHO__"`,
    `LC_ALL=C who 2>/dev/null | head -n 30 || true`,
    `echo "__NC_LAST__"`,
    `LC_ALL=C last -n 8 2>/dev/null | head -n 12 || true`,
    `echo "__NC_FAILEDAUTH__"`,
    `if command -v journalctl >/dev/null 2>&1; then jout=$(LC_ALL=C journalctl -u ssh -u sshd --since "24 hours ago" --no-pager 2>&1); jrc=$?; if [ "$jrc" -eq 0 ] && ! printf '%s\\n' "$jout" | grep -qiE "not seeing messages|Permission denied|No journal files"; then printf '%s\\n' "$jout" | grep -cE "Failed password|Invalid user|authentication failure" || true; fi; fi`,
    `echo "__NC_UPDATES__"`,
    `if command -v apt-get >/dev/null 2>&1; then c=$(apt-get -s upgrade 2>/dev/null | grep -c '^Inst ' || true); printf "apt:%s\\n" "$c"; elif command -v dnf >/dev/null 2>&1; then dout=$(dnf -C check-update -q 2>/dev/null); rc=$?; if [ "$rc" -eq 100 ]; then c=$(printf '%s\\n' "$dout" | awk 'NF>=3{n++} END{print n+0}'); printf "dnf:%s\\n" "$c"; elif [ "$rc" -eq 0 ]; then echo "dnf:0"; fi; elif command -v apk >/dev/null 2>&1; then c=$(apk list -u 2>/dev/null | grep -c . || true); printf "apk:%s\\n" "$c"; elif command -v pacman >/dev/null 2>&1; then c=$(pacman -Qu 2>/dev/null | grep -c . || true); printf "pacman:%s\\n" "$c"; elif [ "$ostype" = "Darwin" ] && command -v brew >/dev/null 2>&1; then c=$(HOMEBREW_NO_AUTO_UPDATE=1 brew outdated -q 2>/dev/null | grep -c . || true); printf "brew:%s\\n" "$c"; fi`,
    `echo "__NC_TIMERS__"`,
    `if command -v systemctl >/dev/null 2>&1; then LC_ALL=C systemctl list-timers --all --no-pager --no-legend 2>/dev/null | head -n 40; fi`,
    `echo "__NC_CRON__"`,
    `crontab -l 2>/dev/null | grep -vE '^[[:space:]]*(#|$)' | head -n 40 || true`,
    `echo "__NC_SMART__"`,
    `if command -v smartctl >/dev/null 2>&1; then for d in /dev/sd[a-z] /dev/nvme[0-9]n[0-9]; do [ -r "$d" ] || continue; st=$(smartctl -H "$d" 2>/dev/null | awk -F: '/overall-health|Health Status/{gsub(/^[ \\t]+/,"",$2);print $2;exit}'); [ -n "$st" ] && printf "%s\\t%s\\n" "$d" "$st"; done; fi`,
    `echo "__NC_IFACES__"`,
    `if command -v ip >/dev/null 2>&1; then LC_ALL=C ip -br addr 2>/dev/null | head -n 40; elif command -v ifconfig >/dev/null 2>&1; then LC_ALL=C ifconfig 2>/dev/null | awk '/^[a-zA-Z0-9._-]+:/{gsub(/:.*/,"",$1);if(iface&&addrs)printf "%s\\tUP\\t%s\\n",iface,addrs;iface=$1;addrs=""} /inet /{addrs=(addrs?addrs" ":"")$2} END{if(iface&&addrs)printf "%s\\tUP\\t%s\\n",iface,addrs}'; fi`,
  ].join('; ');
}

// Strict allowlists: MUST begin with an alphanumeric character (prevents leading-dash option injection).
const SAFE_UNIT_NAME = /^[a-zA-Z0-9][a-zA-Z0-9@_.:-]{0,159}$/;
const SAFE_CONTAINER_ID = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/;
const SAFE_NET_TARGET = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,252}$/;

function priorityToJournalFlag(priority: LogPriorityFilter = 'all'): string {
  if (priority === 'err') return '-p err ';
  if (priority === 'warn') return '-p warning ';
  return '';
}

export function buildServiceLogsCommand(
  unit: string,
  lines = 120,
  priority: LogPriorityFilter = 'all',
): string {
  if (!SAFE_UNIT_NAME.test(unit)) {
    throw new Error(`Invalid systemd unit name: ${unit}`);
  }
  const safeLines = Math.max(10, Math.min(500, Math.trunc(lines)));
  const prio = priorityToJournalFlag(priority);
  return `LC_ALL=C journalctl -u '${unit}' ${prio}-n ${safeLines} --no-pager --output=short-iso 2>&1`;
}

export function buildContainerLogsCommand(runtime: 'docker' | 'podman', id: string, lines = 120): string {
  if (!SAFE_CONTAINER_ID.test(id)) {
    throw new Error(`Invalid container identifier: ${id}`);
  }
  const safeLines = Math.max(10, Math.min(500, Math.trunc(lines)));
  const bin = runtime === 'podman' ? 'podman' : 'docker';
  return `${bin} logs --tail ${safeLines} --timestamps -- '${id}' 2>&1`;
}

export function buildSystemLogsCommand(
  source: SystemLogSource,
  lines = 120,
  priority: LogPriorityFilter = 'warn',
  osFamily?: MonitorOsFamily,
): string {
  const safeLines = Number.isNaN(lines) ? 120 : Math.max(10, Math.min(500, Math.trunc(lines)));
  if (source === 'windows' || osFamily === 'windows') {
    const levels = priority === 'err' ? ';Level=1,2' : priority === 'warn' ? ';Level=1,2,3' : '';
    return buildPowerShellCommand(`${WINDOWS_OUTPUT_SETUP}
try {
    Get-WinEvent -FilterHashtable @{LogName='System'${levels}} -MaxEvents ${safeLines} -ErrorAction Stop | ForEach-Object { "{0:yyyy-MM-dd HH:mm:ss} [{1}] {2}: {3}" -f $_.TimeCreated,$_.LevelDisplayName,$_.ProviderName,($_.Message -replace '[\\r\\n]+',' ') }
} catch {
    if ($_.Exception.GetBaseException() -is [System.UnauthorizedAccessException]) {
        Write-Output '${WINDOWS_LOGS_DENIED}'
    } elseif ($_.FullyQualifiedErrorId -like 'NoMatchingEventsFound,*') {
        # FilterHashtable reports an unreadable log as "no matching events"; probe without a filter to tell them apart.
        try { Get-WinEvent -LogName System -MaxEvents 1 -ErrorAction Stop | Out-Null } catch {
            if ($_.Exception.GetBaseException() -is [System.UnauthorizedAccessException]) { Write-Output '${WINDOWS_LOGS_DENIED}' }
        }
        exit 0
    } else {
        throw
    }
}`);
  }
  if (source === 'dmesg') {
    return `LC_ALL=C dmesg -T 2>/dev/null | tail -n ${safeLines} || dmesg 2>/dev/null | tail -n ${safeLines}`;
  }
  if (source === 'syslog') {
    return `if [ -r /var/log/syslog ]; then tail -n ${safeLines} /var/log/syslog 2>&1; elif [ -r /var/log/messages ]; then tail -n ${safeLines} /var/log/messages 2>&1; else echo "System log file (/var/log/syslog or /var/log/messages) is not readable."; fi`;
  }
  if (source === 'macos' || osFamily === 'macos') {
    const pred =
      priority === 'err'
        ? `--predicate 'messageType >= 16'`
        : priority === 'warn'
          ? `--predicate 'messageType >= 1'`
          : '';
    return `log show --last 5m --style compact ${pred} 2>&1 | tail -n ${safeLines}`;
  }
  const prio = priorityToJournalFlag(priority);
  return `if command -v journalctl >/dev/null 2>&1; then LC_ALL=C journalctl ${prio}-n ${safeLines} --no-pager --output=short-iso 2>&1; else tail -n ${safeLines} /var/log/syslog 2>/dev/null || tail -n ${safeLines} /var/log/messages 2>/dev/null || dmesg 2>/dev/null | tail -n ${safeLines}; fi`;
}

export type SafeServiceAction = 'start' | 'stop' | 'restart' | 'reload';
const ALLOWED_SERVICE_ACTIONS = new Set<SafeServiceAction>(['start', 'stop', 'restart', 'reload']);

export function buildServiceActionCommand(unit: string, action: SafeServiceAction): string {
  if (!SAFE_UNIT_NAME.test(unit)) {
    throw new Error(`Invalid systemd unit name: ${unit}`);
  }
  if (!ALLOWED_SERVICE_ACTIONS.has(action)) {
    throw new Error(`Unsupported systemd action: ${action}`);
  }
  return `SYSTEMCTL_PAGER= systemctl --no-ask-password ${action} -- '${unit}' 2>&1`;
}

export type SafeContainerAction = 'start' | 'stop' | 'restart';
const ALLOWED_CONTAINER_ACTIONS = new Set<SafeContainerAction>(['start', 'stop', 'restart']);

export function buildContainerActionCommand(
  runtime: 'docker' | 'podman',
  id: string,
  action: SafeContainerAction,
): string {
  if (!SAFE_CONTAINER_ID.test(id)) {
    throw new Error(`Invalid container identifier: ${id}`);
  }
  if (!ALLOWED_CONTAINER_ACTIONS.has(action)) {
    throw new Error(`Unsupported container action: ${action}`);
  }
  const bin = runtime === 'podman' ? 'podman' : 'docker';
  return `${bin} ${action} -- '${id}' 2>&1`;
}

export type SafeProcessSignal = 'SIGTERM' | 'SIGKILL' | 'SIGHUP' | 'SIGINT';
const ALLOWED_SIGNALS = new Set<SafeProcessSignal>(['SIGTERM', 'SIGKILL', 'SIGHUP', 'SIGINT']);

export function buildProcessSignalCommand(
  pid: number,
  signal: SafeProcessSignal,
  osFamily?: MonitorOsFamily,
): string {
  if (!Number.isSafeInteger(pid) || pid <= 1 || (osFamily === 'windows' && pid > 0x7fffffff)) {
    throw new Error(`Refusing to signal invalid or init PID: ${pid}`);
  }
  if (!ALLOWED_SIGNALS.has(signal)) {
    throw new Error(`Unsupported process signal: ${signal}`);
  }
  if (osFamily === 'windows') {
    const force = signal === 'SIGKILL' ? ' -Force' : '';
    return buildPowerShellCommand(`${WINDOWS_OUTPUT_SETUP}\nStop-Process -Id ${pid}${force} -ErrorAction Stop`);
  }
  return `kill -s ${signal} ${pid}`;
}

export function validateNetworkTarget(target: string): string {
  const clean = target.trim();
  if (!clean || !SAFE_NET_TARGET.test(clean)) {
    throw new Error(`Invalid network diagnostic target: ${target}`);
  }
  return clean;
}

export function buildPingCommand(target: string, osFamily?: MonitorOsFamily): string {
  const safe = validateNetworkTarget(target);
  if (osFamily === 'windows') {
    return buildPowerShellCommand(`$lines = ping.exe -n 4 '${safe}'
${WINDOWS_OUTPUT_SETUP}
Write-Output $lines
exit $LASTEXITCODE`);
  }
  return `if [ "$(uname -s 2>/dev/null)" = "Darwin" ]; then ping -c 4 -t 5 -- '${safe}' 2>&1; else ping -c 4 -W 3 -- '${safe}' 2>&1; fi`;
}

export function buildDnsLookupCommand(target: string, osFamily?: MonitorOsFamily): string {
  const safe = validateNetworkTarget(target);
  if (osFamily === 'windows') {
    return buildPowerShellCommand(`${WINDOWS_OUTPUT_SETUP}\nResolve-DnsName -Name '${safe}' -ErrorAction Stop | Format-Table -AutoSize`);
  }
  return `if command -v dig >/dev/null 2>&1; then dig +noall +answer +stats '${safe}' 2>&1; elif command -v getent >/dev/null 2>&1; then getent hosts -- '${safe}' 2>&1; elif command -v nslookup >/dev/null 2>&1; then nslookup '${safe}' 2>&1; else host '${safe}' 2>&1; fi`;
}

export function buildInterfacesCommand(osFamily?: MonitorOsFamily): string {
  if (osFamily === 'windows') {
    return buildPowerShellCommand(`${WINDOWS_OUTPUT_SETUP}\n${WINDOWS_INTERFACE_ADDRESSES} | Format-Table -AutoSize`);
  }
  return `if command -v ip >/dev/null 2>&1; then LC_ALL=C ip -br addr 2>&1; else LC_ALL=C ifconfig 2>&1; fi`;
}
