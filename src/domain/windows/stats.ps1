$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [Text.Encoding]::UTF8

Add-Type -Namespace NC -Name N -MemberDefinition @'
[StructLayout(LayoutKind.Sequential)]
public struct SPPI {
    public long Idle, Kernel, User, Dpc, Interrupt;
    public uint Count;
}

[StructLayout(LayoutKind.Sequential)]
public struct PI {
    public uint cb;
    public UIntPtr CommitTotal, CommitLimit, CommitPeak, PhysicalTotal, PhysicalAvailable,
        SystemCache, KernelTotal, KernelPaged, KernelNonpaged, PageSize;
    public uint HandleCount, ProcessCount, ThreadCount;
}

[DllImport("ntdll.dll")]
public static extern int NtQuerySystemInformation(int cls, IntPtr buf, int len, out int ret);
[DllImport("psapi.dll")]
public static extern bool GetPerformanceInfo(out PI p, uint cb);
[DllImport("kernel32.dll")]
public static extern ulong GetTickCount64();

public static string Cpu(int n, out string total) {
    int sz = Marshal.SizeOf(typeof(SPPI)), len = sz * n, r;
    IntPtr b = Marshal.AllocHGlobal(len);
    try {
        if (NtQuerySystemInformation(8, b, len, out r) != 0 || r < sz || r > len)
            throw new InvalidOperationException("CPU counters unavailable");
        var parts = new string[r / sz];
        long ticks = 0, idle = 0;
        for (int i = 0; i < parts.Length; i++) {
            var s = (SPPI)Marshal.PtrToStructure(IntPtr.Add(b, i * sz), typeof(SPPI));
            // Kernel time already includes idle.
            long t = s.Kernel + s.User;
            ticks += t;
            idle += s.Idle;
            parts[i] = t + ":" + s.Idle;
        }
        total = ticks + " " + idle;
        return string.Join(",", parts);
    } finally {
        Marshal.FreeHGlobal(b);
    }
}

public static long[] PageFile() {
    const int len = 65536;
    IntPtr b = Marshal.AllocHGlobal(len);
    long total = 0, used = 0;
    try {
        int r;
        if (NtQuerySystemInformation(18, b, len, out r) == 0) {
            for (int off = 0; off <= r - 12;) {
                total += (uint)Marshal.ReadInt32(b, off + 4);
                used += (uint)Marshal.ReadInt32(b, off + 8);
                int next = Marshal.ReadInt32(b, off);
                if (next < 12 || next > r - off) break;
                off += next;
            }
        }
        return new long[] {total, used};
    } finally {
        Marshal.FreeHGlobal(b);
    }
}
'@

$reg = Get-ItemProperty 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion'
$build = [int]$reg.CurrentBuild
$os = $reg.ProductName
if ($build -ge 22000) { $os = $os -replace 'Windows 10', 'Windows 11' }
if ($reg.DisplayVersion) { $os = "$os $($reg.DisplayVersion)" }
$kernel = "$($reg.CurrentMajorVersionNumber).$($reg.CurrentMinorVersionNumber).$build.$($reg.UBR)"

$cores = [Environment]::ProcessorCount
$totalCpu = ''
$perCore = [NC.N]::Cpu($cores, [ref]$totalCpu)

# The wire format uses MiB. Free plus cache is the available physical memory.
$p = New-Object NC.N+PI
if (![NC.N]::GetPerformanceInfo([ref]$p, [Runtime.InteropServices.Marshal]::SizeOf($p))) {
    throw 'Physical memory counters unavailable'
}
$page = [double][uint64]$p.PageSize
$total = [math]::Floor([uint64]$p.PhysicalTotal * $page / 1MB)
$available = [math]::Floor([uint64]$p.PhysicalAvailable * $page / 1MB)
$cache = [math]::Min($available, [math]::Floor([uint64]$p.SystemCache * $page / 1MB))
$free = $available - $cache
$pf = [NC.N]::PageFile()
$swapTotal = [math]::Floor($pf[0] * $page / 1MB)
$swapFree = [math]::Floor(($pf[0] - $pf[1]) * $page / 1MB)

$disks = ([IO.DriveInfo]::GetDrives() | Where-Object { $_.DriveType -eq 'Fixed' -and $_.IsReady } | ForEach-Object {
    $used = ($_.TotalSize - $_.TotalFreeSpace) / 1GB
    $size = $_.TotalSize / 1GB
    if ($size -gt 0) {
        $fields = @($_.Name.TrimEnd('\'), $used, $size, [int]($used * 100 / $size), $_.DriveFormat)
        [string]::Format([Globalization.CultureInfo]::InvariantCulture, '{0}:{1:F6}:{2:F6}:{3}:fs={4}:', $fields)
    }
}) -join ','

$net = ([Net.NetworkInformation.NetworkInterface]::GetAllNetworkInterfaces() | Where-Object {
    $_.OperationalStatus -eq 'Up' -and $_.NetworkInterfaceType -ne 'Loopback'
} | ForEach-Object {
    try {
        $s = $_.GetIPStatistics()
        "$($_.Name -replace '[:,|\r\n]', '_'):$($s.BytesReceived):$($s.BytesSent)"
    } catch {}
}) -join ','

$up = [math]::Floor([NC.N]::GetTickCount64() / 1000)
[Console]::WriteLine("OSFAM:windows|CPURAW:$totalCpu|CORES:$cores|PERCORERAW:$perCore|MEMINFO:$total $free 0 $cache $swapTotal $swapFree|DISKS:$disks|NET:$net|HOST:$env:COMPUTERNAME|OS:$os|KERNEL:$kernel|UPTIME:$up")
