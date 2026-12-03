$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::InputEncoding = New-Object System.Text.UTF8Encoding($false)
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
try {
    $buffer = New-Object char[] 65537
    $length = 0
    while ($length -lt $buffer.Length) {
        $read = [Console]::In.Read($buffer, $length, $buffer.Length - $length)
        if ($read -eq 0) { break }
        $length += $read
    }
    if ($length -gt 65536) { throw 'Request exceeds limit' }
    $request = (-join $buffer[0..($length - 1)]) | ConvertFrom-Json
    if ($null -eq $request -or $request -is [Array] -or $request -is [string]) { throw 'Invalid request' }
    Add-Type -AssemblyName System.Drawing, UIAutomationClient, UIAutomationTypes, WindowsBase
    Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Imaging;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Windows.Automation;

public static class PriyaWindowsComputer {
    [StructLayout(LayoutKind.Sequential)] struct USEROBJECTFLAGS { public int inherit, reserved; public uint flags; }
    [StructLayout(LayoutKind.Sequential)] struct MOUSEINPUT { public int dx, dy; public uint mouseData, flags, time; public UIntPtr extra; }
    [StructLayout(LayoutKind.Sequential)] struct KEYBDINPUT { public ushort vk, scan; public uint flags, time; public UIntPtr extra; }
    [StructLayout(LayoutKind.Explicit)] struct INPUTUNION { [FieldOffset(0)] public MOUSEINPUT mouse; [FieldOffset(0)] public KEYBDINPUT key; }
    [StructLayout(LayoutKind.Sequential)] struct INPUT { public uint type; public INPUTUNION data; }
    [DllImport("user32.dll", SetLastError=true)] static extern IntPtr OpenInputDesktop(uint flags, bool inherit, uint access);
    [DllImport("user32.dll")] static extern bool CloseDesktop(IntPtr desktop);
    [DllImport("user32.dll")] static extern IntPtr GetThreadDesktop(uint thread);
    [DllImport("kernel32.dll")] static extern uint GetCurrentThreadId();
    [DllImport("user32.dll")] static extern IntPtr GetProcessWindowStation();
    [DllImport("user32.dll", CharSet=CharSet.Unicode, SetLastError=true)] static extern bool GetUserObjectInformation(IntPtr handle, int index, StringBuilder data, int size, out int needed);
    [DllImport("user32.dll", EntryPoint="GetUserObjectInformationW", SetLastError=true)] static extern bool GetUserObjectFlags(IntPtr handle, int index, out USEROBJECTFLAGS data, int size, out int needed);
    [DllImport("wtsapi32.dll", CharSet=CharSet.Unicode)] static extern bool WTSQuerySessionInformation(IntPtr server, int session, int info, out IntPtr buffer, out int bytes);
    [DllImport("wtsapi32.dll")] static extern void WTSFreeMemory(IntPtr buffer);
    [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] static extern int GetSystemMetrics(int index);
    [DllImport("user32.dll")] static extern short GetAsyncKeyState(int key);
    [DllImport("user32.dll", SetLastError=true)] static extern uint SendInput(uint count, INPUT[] inputs, int size);
    [DllImport("user32.dll")] static extern bool SetProcessDPIAware();

    public sealed class SessionStatus { public bool active; public bool unlocked; public int sessionId; public string desktop; }
    public sealed class NodeInfo {
        public int depth; public string name, controlType, automationId, className;
        public double[] bounds; public bool enabled, password;
    }
    public sealed class Inspection { public NodeInfo[] nodes; public bool truncated; }
    public sealed class Capture { public int width, height; public long bytes; }
    static string DesktopName(IntPtr handle) {
        StringBuilder name = new StringBuilder(256); int needed;
        if (!GetUserObjectInformation(handle, 2, name, 512, out needed)) throw new InvalidOperationException("Cannot identify input desktop");
        return name.ToString();
    }
    public static SessionStatus Status() {
        int session = Process.GetCurrentProcess().SessionId;
        if (session == 0 || !Environment.UserInteractive) throw new InvalidOperationException("Interactive session required");
        IntPtr state; int bytes;
        if (!WTSQuerySessionInformation(IntPtr.Zero, session, 8, out state, out bytes)) throw new InvalidOperationException("Cannot identify Windows session");
        try { if (bytes < 4 || Marshal.ReadInt32(state) != 0) throw new InvalidOperationException("Windows session is not active"); }
        finally { WTSFreeMemory(state); }
        USEROBJECTFLAGS flags; int needed;
        if (!GetUserObjectFlags(GetProcessWindowStation(), 1, out flags, Marshal.SizeOf(typeof(USEROBJECTFLAGS)), out needed) || (flags.flags & 1) == 0) throw new InvalidOperationException("Visible window station required");
        IntPtr desktop = OpenInputDesktop(0, false, 0x0101);
        if (desktop == IntPtr.Zero) throw new InvalidOperationException("Input desktop unavailable or locked");
        string name;
        try { name = DesktopName(desktop); }
        finally { CloseDesktop(desktop); }
        if (!String.Equals(name, "Default", StringComparison.OrdinalIgnoreCase) || !String.Equals(DesktopName(GetThreadDesktop(GetCurrentThreadId())), name, StringComparison.OrdinalIgnoreCase) || GetForegroundWindow() == IntPtr.Zero) throw new InvalidOperationException("Active unlocked input desktop required");
        SetProcessDPIAware();
        return new SessionStatus { active = true, unlocked = true, sessionId = session, desktop = name };
    }
    static Rectangle ScreenBounds() {
        Rectangle bounds = new Rectangle(GetSystemMetrics(76), GetSystemMetrics(77), GetSystemMetrics(78), GetSystemMetrics(79));
        if (bounds.Width < 1 || bounds.Height < 1 || bounds.Width > 32768 || bounds.Height > 32768 || (long)bounds.Width * bounds.Height > 16777216) throw new InvalidOperationException("Virtual desktop exceeds capture/input bounds");
        return bounds;
    }
    public static Capture Screenshot(string artifactPath, int maxWidth, int maxHeight, int maxBytes) {
        Status();
        if (maxWidth < 64 || maxWidth > 1920 || maxHeight < 64 || maxHeight > 1080 || maxBytes < 1 || maxBytes > 8388608) throw new ArgumentException("Invalid capture limits");
        if (!Path.IsPathRooted(artifactPath) || artifactPath.StartsWith(@"\\") || artifactPath.StartsWith("//") || !String.Equals(Path.GetExtension(artifactPath), ".png", StringComparison.OrdinalIgnoreCase)) throw new ArgumentException("Local PNG path required");
        Rectangle bounds = ScreenBounds();
        double ratio = Math.Min(1, Math.Min((double)maxWidth / bounds.Width, (double)maxHeight / bounds.Height));
        int width = Math.Max(1, (int)(bounds.Width * ratio)), height = Math.Max(1, (int)(bounds.Height * ratio));
        byte[] bytes;
        using (Bitmap full = new Bitmap(bounds.Width, bounds.Height, PixelFormat.Format32bppArgb)) {
            using (Graphics graphics = Graphics.FromImage(full)) { Status(); graphics.CopyFromScreen(bounds.X, bounds.Y, 0, 0, bounds.Size, CopyPixelOperation.SourceCopy); }
            using (Bitmap scaled = new Bitmap(width, height, PixelFormat.Format32bppArgb)) {
                using (Graphics graphics = Graphics.FromImage(scaled)) { graphics.InterpolationMode = System.Drawing.Drawing2D.InterpolationMode.HighQualityBicubic; graphics.DrawImage(full, new Rectangle(0, 0, width, height)); }
                using (MemoryStream stream = new MemoryStream()) { scaled.Save(stream, ImageFormat.Png); if (stream.Length > maxBytes) throw new InvalidOperationException("PNG exceeds byte cap"); bytes = stream.ToArray(); }
            }
        }
        using (FileStream file = new FileStream(artifactPath, FileMode.CreateNew, FileAccess.Write, FileShare.None)) { file.Write(bytes, 0, bytes.Length); }
        return new Capture { width = width, height = height, bytes = bytes.Length };
    }
    static string Bounded(string value) { if (value == null) return ""; return value.Length <= 256 ? value : value.Substring(0, 256); }
    static NodeInfo ReadNode(AutomationElement element, int depth) {
        AutomationElement.AutomationElementInformation current = element.Current;
        bool password = current.IsPassword;
        System.Windows.Rect rect = current.BoundingRectangle;
        double[] bounds = rect.IsEmpty || Double.IsInfinity(rect.X) || Double.IsNaN(rect.X) ? null : new double[] { rect.X, rect.Y, rect.Width, rect.Height };
        return new NodeInfo { depth = depth, name = password ? "[password control]" : Bounded(current.Name), controlType = Bounded(current.ControlType.ProgrammaticName), automationId = Bounded(current.AutomationId), className = Bounded(current.ClassName), bounds = bounds, enabled = current.IsEnabled, password = password };
    }
    public static Inspection Inspect(int maxNodes, int maxDepth) {
        Status();
        if (maxNodes < 1 || maxNodes > 200 || maxDepth < 0 || maxDepth > 8) throw new ArgumentException("Invalid inspection limits");
        AutomationElement root = AutomationElement.FromHandle(GetForegroundWindow());
        if (root == null) throw new InvalidOperationException("No foreground UI Automation root");
        List<NodeInfo> nodes = new List<NodeInfo>(); bool truncated = false;
        Queue<Tuple<AutomationElement, int>> pending = new Queue<Tuple<AutomationElement, int>>();
        pending.Enqueue(Tuple.Create(root, 0));
        TreeWalker walker = TreeWalker.ControlViewWalker;
        while (pending.Count > 0 && nodes.Count < maxNodes) {
            Tuple<AutomationElement, int> next = pending.Dequeue();
            NodeInfo info = ReadNode(next.Item1, next.Item2); nodes.Add(info);
            if (info.password) continue;
            AutomationElement child = walker.GetFirstChild(next.Item1);
            if (next.Item2 >= maxDepth) { if (child != null) truncated = true; continue; }
            while (child != null) {
                if (nodes.Count + pending.Count >= maxNodes) { truncated = true; break; }
                pending.Enqueue(Tuple.Create(child, next.Item2 + 1));
                child = walker.GetNextSibling(child);
            }
        }
        return new Inspection { nodes = nodes.ToArray(), truncated = truncated || pending.Count > 0 };
    }
    static void ReadyForInput() {
        Status();
        foreach (int key in new int[] { 16, 17, 18, 91, 92, 1, 2, 4 }) if ((GetAsyncKeyState(key) & 0x8000) != 0) throw new InvalidOperationException("Release held modifiers and mouse buttons before native input");
    }
    static void Submit(INPUT[] inputs) {
        ReadyForInput();
        if (inputs.Length < 1 || inputs.Length > 8000 || SendInput((uint)inputs.Length, inputs, Marshal.SizeOf(typeof(INPUT))) != inputs.Length) throw new InvalidOperationException("Native input not fully accepted; outcome unknown, do not retry");
    }
    public static void Click(int x, int y, string button) {
        Status();
        Rectangle bounds = ScreenBounds();
        if (!bounds.Contains(x, y) || (button != "left" && button != "right")) throw new ArgumentException("Click outside virtual desktop or invalid button");
        INPUT move = new INPUT { type = 0, data = new INPUTUNION { mouse = new MOUSEINPUT {
            dx = (int)((long)(x - bounds.X) * 65535 / Math.Max(1, bounds.Width - 1)),
            dy = (int)((long)(y - bounds.Y) * 65535 / Math.Max(1, bounds.Height - 1)), flags = 0xC001 } } };
        INPUT down = new INPUT { type = 0, data = new INPUTUNION { mouse = new MOUSEINPUT { flags = button == "left" ? 2u : 8u } } };
        INPUT up = new INPUT { type = 0, data = new INPUTUNION { mouse = new MOUSEINPUT { flags = button == "left" ? 4u : 16u } } };
        Submit(new INPUT[] { move, down, up });
    }
    static INPUT Keyboard(ushort vk, ushort scan, uint flags) { return new INPUT { type = 1, data = new INPUTUNION { key = new KEYBDINPUT { vk = vk, scan = scan, flags = flags } } }; }
    public static void Type(string text) {
        if (String.IsNullOrEmpty(text) || text.Length > 2000) throw new ArgumentException("Text exceeds limit");
        List<INPUT> inputs = new List<INPUT>();
        for (int i = 0; i < text.Length; i++) {
            char character = text[i];
            if (Char.IsControl(character) || (Char.IsHighSurrogate(character) && (i + 1 >= text.Length || !Char.IsLowSurrogate(text[i + 1]))) || (Char.IsLowSurrogate(character) && (i == 0 || !Char.IsHighSurrogate(text[i - 1])))) throw new ArgumentException("Text contains invalid control or Unicode characters");
            inputs.Add(Keyboard(0, character, 4)); inputs.Add(Keyboard(0, character, 6));
        }
        Submit(inputs.ToArray());
    }
    public static void Key(string key) {
        Dictionary<string, ushort> keys = new Dictionary<string, ushort> { { "ENTER", 13 }, { "TAB", 9 }, { "ESC", 27 }, { "BACKSPACE", 8 }, { "DELETE", 46 }, { "HOME", 36 }, { "END", 35 }, { "LEFT", 37 }, { "RIGHT", 39 }, { "UP", 38 }, { "DOWN", 40 }, { "PAGEUP", 33 }, { "PAGEDOWN", 34 }, { "SPACE", 32 } };
        ushort vk; if (!keys.TryGetValue(key, out vk)) throw new ArgumentException("Key is not allowed");
        uint flags = vk >= 33 && vk <= 46 ? 1u : 0u;
        Submit(new INPUT[] { Keyboard(vk, 0, flags), Keyboard(vk, 0, flags | 2) });
    }
}
'@ -ReferencedAssemblies @('System.dll', [System.Drawing.Bitmap].Assembly.Location, [System.Windows.Automation.AutomationElement].Assembly.Location, [System.Windows.Automation.AutomationProperty].Assembly.Location, [System.Windows.Rect].Assembly.Location)
    function Require-Integer($value, [int]$minimum, [int]$maximum) {
        if (($value -isnot [int] -and $value -isnot [long]) -or $value -lt $minimum -or $value -gt $maximum) { throw 'Invalid integer' }
        return [int]$value
    }
    $allowed = @{
        status = @('action'); screenshot = @('action', 'maxWidth', 'maxHeight', 'maxBytes', 'artifactPath');
        inspect = @('action', 'maxNodes', 'maxDepth'); click = @('action', 'x', 'y', 'button');
        type = @('action', 'text'); key = @('action', 'key')
    }
    $action = $request.action
    if ($action -isnot [string] -or -not $allowed.ContainsKey($action)) { throw 'Unknown action' }
    foreach ($property in $request.PSObject.Properties.Name) { if ($property -cnotin $allowed[$action]) { throw 'Unknown request property' } }
    $result = @{ ok = $true; action = $action }
    switch -CaseSensitive ($action) {
        'status' { $result.status = [PriyaWindowsComputer]::Status() }
        'screenshot' {
            if ($request.artifactPath -isnot [string]) { throw 'Invalid artifact path' }
            $result.capture = [PriyaWindowsComputer]::Screenshot($request.artifactPath, (Require-Integer $request.maxWidth 64 1920), (Require-Integer $request.maxHeight 64 1080), (Require-Integer $request.maxBytes 1 8388608))
        }
        'inspect' {
            $inspection = [PriyaWindowsComputer]::Inspect((Require-Integer $request.maxNodes 1 200), (Require-Integer $request.maxDepth 0 8))
            $result.nodes = @($inspection.nodes); $result.truncated = $inspection.truncated
        }
        'click' {
            if ($request.button -isnot [string]) { throw 'Invalid mouse button' }
            [PriyaWindowsComputer]::Click((Require-Integer $request.x -32768 32767), (Require-Integer $request.y -32768 32767), $request.button)
            $result.inputAccepted = $true
        }
        'type' { if ($request.text -isnot [string]) { throw 'Invalid text' }; [PriyaWindowsComputer]::Type($request.text); $result.inputAccepted = $true }
        'key' { if ($request.key -isnot [string]) { throw 'Invalid key' }; [PriyaWindowsComputer]::Key($request.key); $result.inputAccepted = $true }
        default { throw 'Unknown action' }
    }
    [Console]::Out.WriteLine(($result | ConvertTo-Json -Depth 12 -Compress))
    exit 0
} catch {
    [Console]::Out.WriteLine('{"ok":false,"error":"Native Windows helper refused or failed; outcome may be unknown. Do not retry automatically."}')
    [Console]::Error.WriteLine($_.Exception.Message)
    exit 1
}
