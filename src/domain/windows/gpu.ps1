$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [Text.Encoding]::UTF8

Add-Type -ErrorAction Stop -TypeDefinition @'
using System;
using System.Runtime.InteropServices;

namespace NC {
    public static class GpuAdapters {
        [StructLayout(LayoutKind.Sequential)]
        private struct Enumeration {
            public uint Count;
            public IntPtr Adapters;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct AdapterInfo {
            public uint Handle;
            public uint LuidLow;
            public int LuidHigh;
            public uint NumSources;
            public int PrecisePresentRegionsPreferred;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct AdapterQuery {
            public uint Handle;
            public int Type;
            public IntPtr Data;
            public uint Size;
        }

        // D3DKMT_SEGMENTSIZEINFO in d3dkmthk.h, in native field order.
        [StructLayout(LayoutKind.Sequential)]
        private struct SegmentSizes {
            public ulong DedicatedVideoMemory;
            public ulong DedicatedSystemMemory;
            public ulong SharedSystemMemory;
        }

        public sealed class Adapter {
            public string Luid;
            public string Name;
            public int NameStatus;
            public ulong? DedicatedBytes;
            public ulong? SharedBytes;
        }

        [DllImport("gdi32.dll")]
        private static extern int D3DKMTEnumAdapters2(ref Enumeration adapters);

        [DllImport("gdi32.dll")]
        private static extern int D3DKMTQueryAdapterInfo(ref AdapterQuery query);

        // D3DKMT_CLOSEADAPTER contains just the adapter handle.
        [DllImport("gdi32.dll")]
        private static extern int D3DKMTCloseAdapter(ref uint handle);

        public static Adapter[] Read() {
            var enumeration = new Enumeration();
            if (D3DKMTEnumAdapters2(ref enumeration) != 0 || enumeration.Count == 0) return new Adapter[0];

            int capacity = checked((int)enumeration.Count);
            int adapterSize = Marshal.SizeOf(typeof(AdapterInfo));
            // D3DKMT_ADAPTERREGISTRYINFO contains four WCHAR[MAX_PATH] strings.
            const int registrySize = 4 * 260 * 2;
            IntPtr data = IntPtr.Zero;
            IntPtr adapters = Marshal.AllocHGlobal(checked(capacity * adapterSize));
            try {
                data = Marshal.AllocHGlobal(registrySize);
                enumeration.Adapters = adapters;
                if (D3DKMTEnumAdapters2(ref enumeration) != 0) return new Adapter[0];
                int count = (int)Math.Min(enumeration.Count, (uint)capacity);
                var result = new Adapter[count];
                try {
                    for (int i = 0; i < count; i++) {
                        var info = (AdapterInfo)Marshal.PtrToStructure(IntPtr.Add(adapters, i * adapterSize), typeof(AdapterInfo));
                        var adapter = new Adapter { Luid = string.Format("luid_0x{0:x8}_0x{1:x8}", info.LuidHigh, info.LuidLow) };
                        var query = new AdapterQuery { Handle = info.Handle, Type = 8, Data = data, Size = registrySize };
                        adapter.NameStatus = D3DKMTQueryAdapterInfo(ref query);
                        if (adapter.NameStatus == 0) {
                            adapter.Name = Marshal.PtrToStringUni(data, 260).Split('\0')[0].Trim();
                            query.Type = 3;
                            query.Size = (uint)Marshal.SizeOf(typeof(SegmentSizes));
                            if (D3DKMTQueryAdapterInfo(ref query) == 0) {
                                var sizes = (SegmentSizes)Marshal.PtrToStructure(data, typeof(SegmentSizes));
                                adapter.DedicatedBytes = sizes.DedicatedVideoMemory;
                                adapter.SharedBytes = sizes.SharedSystemMemory;
                            }
                        }
                        result[i] = adapter;
                    }
                } finally {
                    for (int i = 0; i < count; i++) {
                        uint handle = unchecked((uint)Marshal.ReadInt32(adapters, i * adapterSize));
                        D3DKMTCloseAdapter(ref handle);
                    }
                }
                return result;
            } finally {
                Marshal.FreeHGlobal(data);
                Marshal.FreeHGlobal(adapters);
            }
        }
    }
}
'@

function Format-GpuNumber($value, $scale = 1) {
    if ($null -eq $value) { return 'N/A' }
    ([double]$value / $scale).ToString('F0', [Globalization.CultureInfo]::InvariantCulture)
}

$adapters = @([NC.GpuAdapters]::Read())
# Virtual and indirect adapters return STATUS_OBJECT_NAME_NOT_FOUND for the registry query.
$named = @($adapters | Where-Object { $_.NameStatus -eq 0 -and $_.Name })
foreach ($adapter in $named) {
    $adapter.Name = ($adapter.Name -replace '[\t\r\n]', ' ' -replace '\|', '/' -replace ' ;; ', ' ').Trim()
}
if (!$named -or ($covered -and !(Compare-Object @($named.Name) @($covered) | Where-Object SideIndicator -eq '<='))) {
    'GPU:'
    return
}

$paths = '\GPU Engine(*engtype_3D)\Utilization Percentage',
    '\GPU Adapter Memory(*)\Dedicated Usage',
    '\GPU Adapter Memory(*)\Shared Usage'
$counterErrors = @()
try {
    $samples = (Get-Counter -Counter $paths -ErrorAction SilentlyContinue -ErrorVariable counterErrors).CounterSamples
} catch {
    $counterErrors += $_
}
foreach ($err in $counterErrors) {
    if ($err.CategoryInfo.Category -eq 'PermissionDenied' -or
        $err.Exception -is [UnauthorizedAccessException] -or
        $err.Exception.Message -match 'access.*denied|c0000bdb|3221228507') {
        '__NC_WINGPU_DENIED__'
        return
    }
}
# Error text is localized (e.g. zh-CN), so a total failure is treated as "counters unreadable for this account".
if (!$samples -and $counterErrors.Count) {
    '__NC_WINGPU_DENIED__'
    return
}

$utilization = @{}
$dedicated = @{}
$shared = @{}
foreach ($sample in $samples) {
    $value = $sample.CookedValue
    if ($sample.Status -gt 1 -or [double]::IsNaN($value) -or [double]::IsInfinity($value) -or $value -lt 0) { continue }
    if ($sample.InstanceName -notmatch '(luid_0x[\da-f]{8}_0x[\da-f]{8})_phys_') { continue }
    $luid = $Matches[1]
    if ($sample.InstanceName -like '*_engtype_3D') {
        $utilization[$luid] += $value
    } elseif ($sample.Path -like '*\Dedicated Usage') {
        $dedicated[$luid] += $value
    } elseif ($sample.Path -like '*\Shared Usage') {
        $shared[$luid] += $value
    }
}

$index = $usedSum = $totalSum = $utilSum = $utilCount = 0
$records = foreach ($adapter in $named) {
    $luid = $adapter.Luid
    $used = $dedicated[$luid]
    $total = $adapter.DedicatedBytes
    if ($null -ne $total -and $total -eq 0) {
        $used = $shared[$luid]
        $total = $adapter.SharedBytes
    }
    if ($null -eq $used) { $usedSum = $null } elseif ($null -ne $usedSum) { $usedSum += $used }
    if ($null -eq $total) { $totalSum = $null } elseif ($null -ne $totalSum) { $totalSum += $total }
    $busy = $null
    # A GPU with successful memory counters and no active 3D instances is idle.
    if ($null -ne $utilization[$luid] -or $null -ne $used) {
        $busy = [math]::Min(100, [double]$utilization[$luid])
        $utilSum += $busy
        $utilCount++
    }
    $index, $adapter.Name, (Format-GpuNumber $busy), (Format-GpuNumber $used 1MB), (Format-GpuNumber $total 1MB), 'N/A', 'N/A' -join "`t"
    $index++
}
$average = if ($utilCount) { Format-GpuNumber ($utilSum / $utilCount) } else { 'N/A' }
$summary = $average, (Format-GpuNumber $usedSum 1MB), (Format-GpuNumber $totalSum 1MB), $named[0].Name -join ' '
'GPU:' + ((@($summary) + $records) -join ' ;; ')
