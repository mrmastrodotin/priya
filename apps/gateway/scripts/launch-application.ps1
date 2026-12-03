Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::InputEncoding = New-Object System.Text.UTF8Encoding($false)
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)

function Assert-LocalPath([string]$Value) {
    if ([string]::IsNullOrEmpty($Value) -or $Value.Length -gt 4096 -or $Value -notmatch '^[A-Za-z]:[\\/]' -or $Value -match '[\x00-\x1f\x7f<>|"?*]' -or $Value.Substring(2).Contains(':')) {
        throw 'Only absolute local paths without devices, network shares or alternate streams are allowed'
    }
    foreach ($part in ($Value.Substring(3) -split '[\\/]')) {
        if ($part -eq '' -or $part -eq '.' -or $part -eq '..') { continue }
        if ($part -match '[. ]$' -or $part -match '^(con|prn|aux|nul|clock\$|conin\$|conout\$|com[1-9]|lpt[1-9])(?:\.|$)' -or
            $part -match '(?:^|[._-])(?:credentials?|secrets?|tokens?|passwords?|api[-_]?keys?|private[-_]?keys?)(?:$|[._-])' -or
            $part -match '^(?:\.env.*|\.?auth(?:entication|orization)?(?:[._-].*)?|\.?oauth(?:[._-].*)?|\.?(?:ssh|aws|azure|gnupg|kube)|\.(?:npmrc|netrc|pypirc)|id_(?:rsa|dsa|ecdsa|ed25519)(?:\..*)?)$') {
            throw 'Credential, authentication and reserved device paths are refused'
        }
    }
}
function Within-Root([string]$Root, [string]$Value) {
    $rootPath = [IO.Path]::GetFullPath($Root).TrimEnd([char[]]@('\', '/'))
    $valuePath = [IO.Path]::GetFullPath($Value).TrimEnd([char[]]@('\', '/'))
    return $valuePath.Equals($rootPath, [StringComparison]::OrdinalIgnoreCase) -or $valuePath.StartsWith($rootPath + '\', [StringComparison]::OrdinalIgnoreCase)
}
function Assert-ApplicationPath([string]$Value, $AllowedRoots, $DeniedPaths) {
    Assert-LocalPath $Value
    $full = [IO.Path]::GetFullPath($Value)
    if ([IO.Path]::GetExtension($full) -notin @('.exe', '.com')) { throw 'Application must be a native .exe or .com file, not a script or shortcut' }
    if (-not [IO.File]::Exists($full)) { throw 'Application executable is not installed' }
    for ($probe = $full; -not [string]::IsNullOrEmpty($probe); $probe = [IO.Path]::GetDirectoryName($probe)) {
        if (([IO.File]::GetAttributes($probe) -band [IO.FileAttributes]::ReparsePoint) -ne 0) { throw 'Application paths cannot contain links or junctions' }
    }
    $permitted = $false
    foreach ($root in $AllowedRoots) {
        if ($root -eq '*') { $permitted = $true; continue }
        if (Within-Root $root $full) { $permitted = $true }
    }
    if (-not $permitted) { throw 'Application path is outside the allowed roots' }
    foreach ($denied in $DeniedPaths) {
        if (Within-Root $denied $full) { throw 'Protected credential path is refused' }
    }
    return $full
}
function Resolve-InstalledApplication([string]$Name) {
    if ($Name -notmatch '^[A-Za-z0-9][A-Za-z0-9 ._-]{0,99}$' -or $Name.Contains('..')) { throw 'Invalid installed application name' }
    $exeName = $Name
    if (-not $exeName.EndsWith('.exe', [StringComparison]::OrdinalIgnoreCase)) { $exeName += '.exe' }
    foreach ($hive in @([Microsoft.Win32.RegistryHive]::CurrentUser, [Microsoft.Win32.RegistryHive]::LocalMachine)) {
        foreach ($view in @([Microsoft.Win32.RegistryView]::Registry64, [Microsoft.Win32.RegistryView]::Registry32)) {
            $base = $null
            $key = $null
            try {
                $base = [Microsoft.Win32.RegistryKey]::OpenBaseKey($hive, $view)
                $key = $base.OpenSubKey('Software\Microsoft\Windows\CurrentVersion\App Paths\' + $exeName, $false)
                if ($null -ne $key) {
                    $entry = $key.GetValue('', $null, [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
                    if ($entry -is [string] -and -not [string]::IsNullOrWhiteSpace($entry)) {
                        $entry = $entry.Trim()
                        if ($entry.StartsWith('"') -and $entry.EndsWith('"')) { $entry = $entry.Substring(1, $entry.Length - 2) }
                        $entry = $entry.Replace('%SystemRoot%', $env:SystemRoot).Replace('%windir%', $env:SystemRoot)
                        if ($entry.Contains('%')) { throw 'Installed application path contains unsupported environment expansion' }
                        return $entry
                    }
                }
            } finally {
                if ($null -ne $key) { $key.Dispose() }
                if ($null -ne $base) { $base.Dispose() }
            }
        }
    }
    $builtins = @{
        'notepad.exe' = [IO.Path]::Combine($env:SystemRoot, 'System32\notepad.exe')
        'calc.exe' = [IO.Path]::Combine($env:SystemRoot, 'System32\calc.exe')
        'mspaint.exe' = [IO.Path]::Combine($env:SystemRoot, 'System32\mspaint.exe')
        'explorer.exe' = [IO.Path]::Combine($env:SystemRoot, 'explorer.exe')
    }
    if ($builtins.ContainsKey($exeName)) { return $builtins[$exeName] }
    throw 'Application name is not registered; provide an absolute installed executable path'
}
function Assert-BrowserUrl([string]$Value) {
    if ($Value -notmatch '^https?://' -or $Value -match '[\x00-\x20\x7f\\]') { throw 'Only absolute HTTP/HTTPS URLs are allowed' }
    $uri = $null
    if (-not [Uri]::TryCreate($Value, [UriKind]::Absolute, [ref]$uri) -or $uri.Scheme -notin @('http', 'https') -or $uri.UserInfo) { throw 'Invalid or credential-bearing URL' }
    $hostname = $uri.Host.TrimEnd('.').Trim('[', ']').ToLowerInvariant()
    if ($hostname -in @('localhost', 'local', 'localhost.localdomain') -or $hostname -match '\.(localhost|local|internal|lan|home)$') { throw 'Local browser URLs are refused' }
    $ip = $null
    if ([Net.IPAddress]::TryParse($hostname, [ref]$ip)) {
        $bytes = $ip.GetAddressBytes()
        if ($bytes.Length -eq 4) {
            $a = [int]$bytes[0]; $b = [int]$bytes[1]; $c = [int]$bytes[2]
            if ($a -in @(0, 10, 127) -or $a -ge 224 -or ($a -eq 100 -and $b -ge 64 -and $b -le 127) -or
                ($a -eq 169 -and $b -eq 254) -or ($a -eq 172 -and $b -ge 16 -and $b -le 31) -or
                ($a -eq 192 -and $b -in @(0, 168)) -or ($a -eq 198 -and ($b -in @(18, 19) -or ($b -eq 51 -and $c -eq 100))) -or
                ($a -eq 203 -and $b -eq 0 -and $c -eq 113)) { throw 'Private, loopback or reserved browser addresses are refused' }
        } elseif ($bytes.Length -eq 16) {
            $prefix = ([int]$bytes[0] -shl 8) + [int]$bytes[1]
            if ($prefix -lt 0x2000 -or $prefix -gt 0x3fff -or $prefix -eq 0x2002 -or
                ($prefix -eq 0x2001 -and (($bytes[2] -eq 0 -and $bytes[3] -eq 0) -or ($bytes[2] -eq 0x0d -and $bytes[3] -eq 0xb8)))) { throw 'Private or reserved IPv6 browser address is refused' }
        } else { throw 'Invalid browser address' }
    } elseif (-not $hostname.Contains('.')) { throw 'Local browser hostnames are refused' }
}
# Start-Process joins ArgumentList; Windows native quoting preserves each JSON argument.
function Quote-NativeArgument([string]$Value) {
    $quoted = '"'
    $slashes = 0
    foreach ($character in $Value.ToCharArray()) {
        if ($character -eq '\') { $slashes++; continue }
        if ($character -eq '"') {
            $quoted += ('\' * (2 * $slashes + 1)) + '"'
        } else {
            $quoted += ('\' * $slashes) + $character
        }
        $slashes = 0
    }
    return $quoted + ('\' * (2 * $slashes)) + '"'
}
try {
    $buffer = New-Object char[] 65537
    $length = 0
    while ($length -lt $buffer.Length) {
        $read = [Console]::In.Read($buffer, $length, $buffer.Length - $length)
        if ($read -eq 0) { break }
        $length += $read
    }
    if ($length -gt 65536) { throw 'Application request exceeds input cap' }
    $raw = New-Object string($buffer, 0, $length)
    if ([Text.Encoding]::UTF8.GetByteCount($raw) -gt 65536) { throw 'Application request exceeds byte cap' }
    $request = ConvertFrom-Json -InputObject $raw
    if ($null -eq $request -or $request -is [array]) { throw 'Invalid application request' }
    $keys = @($request.PSObject.Properties.Name)
    if ($keys.Count -ne 6 -or @($keys | Where-Object { $_ -notin @('target', 'kind', 'args', 'allowedRoots', 'deniedPaths', 'cwd') }).Count -ne 0) { throw 'Unexpected application request fields' }
    if ($request.target -isnot [string] -or $request.target.Length -lt 1 -or $request.target.Length -gt 4096 -or $request.target -match '[\x00-\x1f\x7f]' -or
        $request.kind -notin @('url', 'name', 'path') -or $request.args -isnot [array] -or $request.args.Count -gt 128 -or
        $request.allowedRoots -isnot [array] -or $request.allowedRoots.Count -eq 0 -or $request.deniedPaths -isnot [array]) { throw 'Invalid application request values' }
    Assert-LocalPath $request.cwd
    foreach ($root in $request.allowedRoots) { if ($root -ne '*') { Assert-LocalPath $root } }
    # Explicit credential paths are policy data, not targets; do not read them.
    foreach ($denied in $request.deniedPaths) {
        if ($denied -isnot [string] -or $denied -notmatch '^[A-Za-z]:[\\/]' -or $denied -match '[\x00-\x1f]' -or $denied.Substring(2).Contains(':')) { throw 'Invalid protected path policy' }
    }
    foreach ($arg in $request.args) {
        if ($arg -isnot [string] -or $arg.Length -gt 16384 -or $arg.Contains([char]0)) { throw 'Invalid application argument' }
    }
    if ($request.kind -eq 'url') {
        Assert-BrowserUrl $request.target
        if ($request.args.Count -ne 0) { throw 'Browser URL cannot have application arguments' }
        Start-Process -FilePath $request.target -ErrorAction Stop
    } else {
        $target = $request.target
        if ($request.kind -eq 'name') { $target = Resolve-InstalledApplication $target }
        $target = Assert-ApplicationPath $target $request.allowedRoots $request.deniedPaths
        $parameters = @{ FilePath = $target; WorkingDirectory = $request.cwd; ErrorAction = 'Stop' }
        if ($request.args.Count -gt 0) {
            $parameters.ArgumentList = (@($request.args | ForEach-Object { Quote-NativeArgument $_ }) -join ' ')
        }
        Start-Process @parameters
    }
    [Console]::Out.WriteLine('{"ok":true,"action":"openApplication","started":true}')
} catch {
    [Console]::Error.WriteLine('Application launch failed; do not retry automatically. ' + $_.Exception.Message)
    exit 1
}
