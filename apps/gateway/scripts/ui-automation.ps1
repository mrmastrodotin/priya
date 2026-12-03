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

begin { $inputText = "" }
process { $inputText += $Request }

end {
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
  $allChildren = New-Object System.Windows.Automation.Condition(
    [System.Windows.Automation.Automation]::TrueCondition)

  function Get-ForegroundWindow {
    $wins = $root.FindAll([System.Windows.Automation.TreeScope]::Children, $allChildren)
    foreach ($w in $wins) {
      $handle = $w.Current.NativeWindowHandle
      if ($handle -ne 0) {
        $fg = [System.Windows.Automation.AutomationElement]::FromHandle([IntPtr]$handle)
        if ($fg) { return $fg }
      }
    }
    return $null
  }

  if ($req.op -eq "activeWindow") {
    # The top-level window with a real handle whose name is nonempty.
    $wins = $root.FindAll([System.Windows.Automation.TreeScope]::Children, $allChildren)
    $chosen = $null
    foreach ($w in $wins) {
      if ($w.Current.NativeWindowHandle -ne 0 -and $w.Current.Name) {
        $chosen = $w
        break
      }
    }
    if (-not $chosen) { Fail "No active window found" }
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

  # Locate a descendant window-level container for the remaining operations.
  $wins = $root.FindAll([System.Windows.Automation.TreeScope]::Children, $allChildren)
  $window = $null
  foreach ($w in $wins) {
    if ($w.Current.NativeWindowHandle -ne 0 -and $w.Current.Name) { $window = $w; break }
  }
  if (-not $window) { Fail "No active window found" }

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
