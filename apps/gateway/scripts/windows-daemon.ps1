param(
  [Parameter(Mandatory=$true)]
  [ValidateSet('Start','Stop','Save','Resurrect','Logs','TrimLogs')]
  [string]$Action,
  [int]$LogLimitMiB = 20
)
$ErrorActionPreference = 'Stop'
$root = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '../../..'))
$gateway = Join-Path $root 'apps/gateway'
$node = (Get-Command node.exe -ErrorAction Stop).Source
$pm2 = Join-Path $gateway 'node_modules/pm2/bin/pm2'
if (-not $env:PM2_HOME) { $env:PM2_HOME = Join-Path $env:LOCALAPPDATA 'Priya/pm2' }
$logs = Join-Path $root 'logs'
if ($Action -eq 'TrimLogs') {
  if ($LogLimitMiB -lt 1 -or $LogLimitMiB -gt 1024) { throw 'LogLimitMiB must be 1-1024' }
  foreach ($name in @('agent-out.log','agent-error.log')) {
    $file = Join-Path $logs $name
    if (Test-Path -LiteralPath $file) {
      $item = Get-Item -LiteralPath $file
      if (($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0 -or $item.PSIsContainer) { throw 'Log target must be a regular file, not a link' }
    }
    if ((Test-Path -LiteralPath $file) -and (Get-Item -LiteralPath $file).Length -gt ($LogLimitMiB * 1MB)) {
      $stream = [IO.File]::Open($file, 'Open', 'Write', 'ReadWrite')
      try { $stream.SetLength(0) } finally { $stream.Dispose() }
    }
  }
  exit 0
}
$arguments = switch ($Action) {
  'Start' { @('start', (Join-Path $root 'ecosystem.config.cjs')) }
  'Stop' { @('stop','personal-agent') }
  'Save' { @('save') }
  'Resurrect' { @('resurrect') }
  'Logs' { @('logs','personal-agent') }
}
& $node $pm2 @arguments
exit $LASTEXITCODE
