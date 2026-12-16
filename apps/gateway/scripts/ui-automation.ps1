# Priya UI Automation helper.
#
# Reads one JSON request from stdin and writes one JSON response to stdout.
# This is the accessibility-tree ("DOM level") path: controls are found by name
# or automation id and invoked through UI Automation patterns, with no pixel
# coordinates involved.
#
# Operations:
#   {"op":"activeWindow"}
#   {"op":"find","name":"...","automationId":"...","controlType":"Button"}
#   {"op":"invoke","name":"...","automationId":"..."}
#   {"op":"setValue","name":"...","automationId":"...","value":"..."}
#   {"op":"focus","name":"...","automationId":"..."}
#
# It performs no input unless an invoke/setValue/focus operation is requested,
# and it never evaluates caller-supplied code.

param([Parameter(ValueFromPipeline = $true)] [string] $Request)

begin { $chunks = New-Object System.Collections.ArrayList }
process { if ($null -ne $Request) { [void]$chunks.Add($Request) } }

end {
  # Read the whole request from stdin. Reading the console stream directly is
  # more reliable than relying on pipeline parameter binding for a JSON blob.
  $stdinText = ""
  if ($chunks.Count -gt 0) {
    $stdinText = ($chunks -join "")
  } else {
    $stdinText = [Console]::In.ReadToEnd()
  }
  $inputText = $stdinText.Trim()
  Add-Type -AssemblyName UIAutomationClient
  Add-Type -AssemblyName UIAutomationTypes

  function Write-Result($Object) {
    $Object | ConvertTo-Json -Depth 6 -Compress
  }

  function Fail($Message) {
    Write-Result @{ ok = $false; error = $Message }
    exit 0
  }

  try {
    $req = $inputText | ConvertFrom-Json
  } catch {
    Fail "Request is not valid JSON"
  }
  if (-not $req -or -not $req.op) { Fail "Request needs an op" }

  $root = [System.Windows.Automation.AutomationElement]::RootElement
  # TrueCondition matches every element; Condition itself is abstract.
  $allChildren = [System.Windows.Automation.Condition]::TrueCondition

  # The foreground window, not "the first child with a handle". Picking the
  # wrong window would make every document-safety check meaningless.
  Add-Type -Namespace Priya -Name Native -MemberDefinition @'
public delegate bool EnumWindowsProc(System.IntPtr hWnd, System.IntPtr lParam);

[System.Runtime.InteropServices.DllImport("user32.dll")]
public static extern System.IntPtr GetForegroundWindow();

[System.Runtime.InteropServices.DllImport("user32.dll")]
public static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, System.IntPtr lParam);

[System.Runtime.InteropServices.DllImport("user32.dll")]
public static extern bool IsWindowVisible(System.IntPtr hWnd);

[System.Runtime.InteropServices.DllImport("user32.dll", CharSet = System.Runtime.InteropServices.CharSet.Unicode)]
public static extern int GetWindowText(System.IntPtr hWnd, System.Text.StringBuilder lpString, int nMaxCount);

[System.Runtime.InteropServices.DllImport("user32.dll")]
public static extern int GetWindowTextLength(System.IntPtr hWnd);

[System.Runtime.InteropServices.DllImport("user32.dll")]
public static extern uint GetWindowThreadProcessId(System.IntPtr hWnd, out uint lpdwProcessId);

[System.Runtime.InteropServices.DllImport("user32.dll")]
public static extern bool IsIconic(System.IntPtr hWnd);

[System.Runtime.InteropServices.DllImport("user32.dll")]
public static extern bool ShowWindow(System.IntPtr hWnd, int nCmdShow);

[System.Runtime.InteropServices.DllImport("user32.dll")]
public static extern bool SetForegroundWindow(System.IntPtr hWnd);

[System.Runtime.InteropServices.DllImport("user32.dll")]
public static extern bool PostMessage(System.IntPtr hWnd, uint Msg, System.IntPtr wParam, System.IntPtr lParam);

public static System.IntPtr[] ListVisibleWindows() {
  var list = new System.Collections.Generic.List<System.IntPtr>();
  EnumWindows(delegate(System.IntPtr hWnd, System.IntPtr lParam) {
    if (IsWindowVisible(hWnd) && GetWindowTextLength(hWnd) > 0) {
      list.Add(hWnd);
    }
    return true;
  }, System.IntPtr.Zero);
  return list.ToArray();
}

public static string ReadWindowTitle(System.IntPtr hWnd) {
  int len = GetWindowTextLength(hWnd);
  if (len <= 0) return "";
  var sb = new System.Text.StringBuilder(len + 1);
  GetWindowText(hWnd, sb, sb.Capacity);
  return sb.ToString();
}
'@

  function Get-VisibleWindowList {
    $handles = [Priya.Native]::ListVisibleWindows()
    $out = @()
    foreach ($h in $handles) {
      $title = [Priya.Native]::ReadWindowTitle($h)
      if ([string]::IsNullOrWhiteSpace($title)) { continue }
      [uint32]$procId = 0
      [void][Priya.Native]::GetWindowThreadProcessId($h, [ref]$procId)
      $procName = ""
      try { $procName = (Get-Process -Id ([int]$procId) -ErrorAction Stop).ProcessName } catch { }
      $out += @{
        hwnd        = [string]$h.ToInt64()
        rawHwnd     = $h
        pid         = [int]$procId
        title       = $title
        processName = $procName
        minimized   = [bool][Priya.Native]::IsIconic($h)
      }
    }
    return $out
  }

  function Get-TargetWindow {
    $hwnd = [Priya.Native]::GetForegroundWindow()
    if ($hwnd -eq [System.IntPtr]::Zero) { return $null }
    try {
      $element = [System.Windows.Automation.AutomationElement]::FromHandle($hwnd)
      if ($element) { return $element }
    } catch { }
    return $null
  }

  if ($req.op -eq "list_windows") {
    $wins = @(Get-VisibleWindowList | ForEach-Object {
      @{
        hwnd        = $_.hwnd
        pid         = $_.pid
        title       = $_.title
        processName = $_.processName
        minimized   = $_.minimized
      }
    })
    Write-Result @{ ok = $true; windows = $wins }
    exit 0
  }

  if ($req.op -eq "minimize_all") {
    $shell = New-Object -ComObject Shell.Application
    $shell.MinimizeAll()
    Write-Result @{ ok = $true; action = "minimize_all" }
    exit 0
  }

  if ($req.op -in @("minimize_window", "maximize_window", "restore_window", "focus_window", "close_window")) {
    $query = if ($req.title) { ([string]$req.title).Trim() } else { "" }
    $targetHwnd = [System.IntPtr]::Zero
    $targetTitle = ""
    if ($query.Length -gt 0) {
      $allWins = @(Get-VisibleWindowList)
      $match = $allWins | Where-Object { $_.title.IndexOf($query, [System.StringComparison]::OrdinalIgnoreCase) -ge 0 } | Select-Object -First 1
      if (-not $match) {
        $match = $allWins | Where-Object { $_.processName.IndexOf($query, [System.StringComparison]::OrdinalIgnoreCase) -ge 0 } | Select-Object -First 1
      }
      if ($match) {
        $targetHwnd = $match.rawHwnd
        $targetTitle = $match.title
      }
    } else {
      $fg = [Priya.Native]::GetForegroundWindow()
      if ($fg -ne [System.IntPtr]::Zero) {
        $targetHwnd = $fg
        $targetTitle = [Priya.Native]::ReadWindowTitle($fg)
      }
    }
    if ($targetHwnd -eq [System.IntPtr]::Zero) { Fail "No matching window found" }
    switch ($req.op) {
      "minimize_window" { [void][Priya.Native]::ShowWindow($targetHwnd, 6) }
      "maximize_window" { [void][Priya.Native]::ShowWindow($targetHwnd, 3) }
      "restore_window"  { [void][Priya.Native]::ShowWindow($targetHwnd, 9) }
      "focus_window"    {
        if ([Priya.Native]::IsIconic($targetHwnd)) { [void][Priya.Native]::ShowWindow($targetHwnd, 9) }
        [void][Priya.Native]::SetForegroundWindow($targetHwnd)
      }
      "close_window"    { [void][Priya.Native]::PostMessage($targetHwnd, 0x0010, [System.IntPtr]::Zero, [System.IntPtr]::Zero) }
    }
    Write-Result @{
      ok     = $true
      action = [string]$req.op
      title  = $targetTitle
      hwnd   = [string]$targetHwnd.ToInt64()
    }
    exit 0
  }

  if ($req.op -eq "activeWindow") {
    $chosen = Get-TargetWindow
    if (-not $chosen) { Fail "No foreground window found" }
    $procId = $chosen.Current.ProcessId
    $procName = ""
    try { $procName = (Get-Process -Id $procId -ErrorAction Stop).ProcessName } catch { }
    $title = $chosen.Current.Name
    Write-Result @{
      ok          = $true
      hwnd        = [string]$chosen.Current.NativeWindowHandle
      pid         = $procId
      title       = $title
      processName = $procName
      dirty       = $title.StartsWith("*")
      controls    = $chosen.Current.IsControlElement
    }
    exit 0
  }

  # Locate the foreground window for the remaining operations.
  $window = Get-TargetWindow
  if (-not $window) { Fail "No foreground window found" }

  if ($req.op -eq "list") {
    $wantedTypes = @(
      [System.Windows.Automation.ControlType]::Button,
      [System.Windows.Automation.ControlType]::Edit,
      [System.Windows.Automation.ControlType]::TabItem,
      [System.Windows.Automation.ControlType]::MenuItem,
      [System.Windows.Automation.ControlType]::CheckBox,
      [System.Windows.Automation.ControlType]::ComboBox,
      [System.Windows.Automation.ControlType]::Hyperlink,
      [System.Windows.Automation.ControlType]::ListItem,
      [System.Windows.Automation.ControlType]::Document
    )
    $typeConds = @()
    foreach ($ct in $wantedTypes) {
      $typeConds += New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty, $ct)
    }
    $orCond = New-Object System.Windows.Automation.OrCondition($typeConds)
    $all = $window.FindAll([System.Windows.Automation.TreeScope]::Descendants, $orCond)
    $controls = @()
    foreach ($el in $all) {
      if ($controls.Count -ge 40) { break }
      try {
        $cur = $el.Current
        if ($cur.IsPassword -or $cur.IsOffscreen) { continue }
        $name = [string]$cur.Name
        $aid = [string]$cur.AutomationId
        if ([string]::IsNullOrWhiteSpace($name) -and [string]::IsNullOrWhiteSpace($aid)) { continue }
        $controls += @{
          name         = $name
          automationId = $aid
          controlType  = [string]$cur.ControlType.ProgrammaticName
          enabled      = [bool]$cur.IsEnabled
        }
      } catch { }
    }
    Write-Result @{
      ok          = $true
      windowTitle = [string]$window.Current.Name
      controls    = @($controls)
    }
    exit 0
  }

  $conditions = @()
  if ($req.name) {
    $conditions += New-Object System.Windows.Automation.PropertyCondition(
      [System.Windows.Automation.AutomationElement]::NameProperty, [string]$req.name)
  }
  if ($req.automationId) {
    $conditions += New-Object System.Windows.Automation.PropertyCondition(
      [System.Windows.Automation.AutomationElement]::AutomationIdProperty, [string]$req.automationId)
  }
  if ($conditions.Count -eq 0) { Fail "find/invoke needs a name or automationId" }

  $condition = $conditions[0]
  for ($i = 1; $i -lt $conditions.Count; $i++) {
    $condition = New-Object System.Windows.Automation.AndCondition($condition, $conditions[$i])
  }

  $element = $window.FindFirst([System.Windows.Automation.TreeScope]::Descendants, $condition)
  if (-not $element) { Fail "Control not found in the active window" }

  $rect = $element.Current.BoundingRectangle
  $info = @{
    ok           = $true
    name         = $element.Current.Name
    automationId = $element.Current.AutomationId
    controlType  = $element.Current.ControlType.ProgrammaticName
    enabled      = $element.Current.IsEnabled
    x            = [int]$rect.X
    y            = [int]$rect.Y
    width        = [int]$rect.Width
    height       = [int]$rect.Height
  }

  switch ($req.op) {
    "find" { Write-Result $info; exit 0 }
    "focus" {
      $element.SetFocus()
      Write-Result @{ ok = $true; action = "focus"; name = $info.name }
      exit 0
    }
    "invoke" {
      $pattern = $null
      if ($element.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern, [ref]$pattern)) {
        $pattern.Invoke()
        Write-Result @{ ok = $true; action = "invoke"; name = $info.name; method = "InvokePattern" }
        exit 0
      }
      if ($element.TryGetCurrentPattern([System.Windows.Automation.SelectionItemPattern]::Pattern, [ref]$pattern)) {
        $pattern.Select()
        Write-Result @{ ok = $true; action = "invoke"; name = $info.name; method = "SelectionItemPattern" }
        exit 0
      }
      Fail "Control does not support invoke or select"
    }
    "setValue" {
      if ($null -eq $req.value) { Fail "setValue needs a value" }
      $pattern = $null
      if ($element.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$pattern)) {
        $pattern.SetValue([string]$req.value)
        Write-Result @{ ok = $true; action = "setValue"; name = $info.name; method = "ValuePattern"; length = ([string]$req.value).Length }
        exit 0
      }
      Fail "Control does not support ValuePattern"
    }
    default { Fail "Unsupported op" }
  }
}
