using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.IO;
using System.Runtime.InteropServices;
using System.Threading;

namespace AudioCapture
{
    internal static class UiCommands
    {
        // ── icons ──────────────────────────────────────────────────────────────
        // stdin:  JSON array of exe paths
        // stdout: JSON object { path: base64 PNG } for paths that have an icon
        public static int Icons()
        {
            string[] paths;
            try { paths = Json.ParseStringArray(Console.In.ReadToEnd()); }
            catch { Console.Error.WriteLine("ERROR: icons expects a JSON array of paths on stdin."); return 1; }

            var result = new Dictionary<string, string>();
            foreach (var path in paths)
            {
                if (string.IsNullOrEmpty(path) || result.ContainsKey(path) || !File.Exists(path)) continue;
                try
                {
                    using var icon = Icon.ExtractAssociatedIcon(path);
                    if (icon == null) continue;
                    using var bmp = icon.ToBitmap();
                    using var ms = new MemoryStream();
                    bmp.Save(ms, ImageFormat.Png);
                    result[path] = Convert.ToBase64String(ms.ToArray());
                }
                catch { /* unreadable file — no icon */ }
            }
            Console.WriteLine(Json.Map(result));
            return 0;
        }

        // ── tray ───────────────────────────────────────────────────────────────
        // Notification-area icon for the bot, in plain Win32 (no WinForms — it
        // would double the helper's size).
        // stdout lines: "open" (icon clicked / Open window), "quit" (Quit bot),
        //               "mute" (menu item or global hotkey pressed),
        //               "hotkey ok|fail" (reply to a hotkey request)
        // stdin lines:  "tip <text>" sets the tooltip, "live 1|0" swaps the
        //               icon's live dot, "muted 1|0" sets the menu label,
        //               "hotkey <modifiers> <vk>" registers a global hotkey
        //               (RegisterHotKey modifiers; "hotkey off" removes it),
        //               "window <title>" names the app window (exact title),
        //               "minimize-to-tray 1|0" hides that window from the
        //               taskbar when it is minimised, "show" brings it back.
        //               stdin EOF (bot exited) removes the icon.
        // Clicking the icon restores the app window if one is open; only when
        // there is none does it print "open" (the bot then launches one).

        const uint WM_DESTROY = 0x0002, WM_CLOSE = 0x0010, WM_COMMAND = 0x0111;
        const uint WM_LBUTTONUP = 0x0202, WM_RBUTTONUP = 0x0205, WM_CONTEXTMENU = 0x007B;
        const uint WM_APP = 0x8000, WM_HOTKEY = 0x0312, MOD_NOREPEAT = 0x4000;
        const uint WM_TRAY = WM_APP + 1, WM_STDIN = WM_APP + 2;
        const uint NIM_ADD = 0, NIM_MODIFY = 1, NIM_DELETE = 2, NIM_SETVERSION = 4;
        const uint NIF_MESSAGE = 1, NIF_ICON = 2, NIF_TIP = 4;
        const uint NOTIFYICON_VERSION = 3;
        const uint MF_STRING = 0, MF_SEPARATOR = 0x800;
        const uint TPM_RETURNCMD = 0x100, TPM_RIGHTBUTTON = 0x2;
        const int ID_OPEN = 1, ID_QUIT = 2, ID_MUTE = 3, HOTKEY_ID = 1;
        const uint EVENT_SYSTEM_MINIMIZESTART = 0x0016, WINEVENT_OUTOFCONTEXT = 0, WINEVENT_SKIPOWNPROCESS = 2;
        const int SW_HIDE = 0, SW_SHOW = 5, SW_RESTORE = 9;

        static IntPtr _hwnd, _iconIdle, _iconLive;
        static uint _taskbarCreated;
        static string _tip = "Discord App Audio Bot";
        static bool _live, _muted, _hotkey, _minToTray;
        static string _windowTitle = "";
        static IntPtr _hiddenWindow, _winEventHook;
        static WinEventProc? _winEventProc; // keep the delegate alive
        static readonly ConcurrentQueue<string> _inbox = new();
        static WndProc? _wndProc; // keep the delegate alive

        public static int Tray()
        {
            _iconIdle = MakeIcon(false);
            _iconLive = MakeIcon(true);
            _taskbarCreated = RegisterWindowMessageW("TaskbarCreated");

            _wndProc = WindowProc;
            var wc = new WNDCLASSEXW
            {
                cbSize = (uint)Marshal.SizeOf<WNDCLASSEXW>(),
                lpfnWndProc = Marshal.GetFunctionPointerForDelegate(_wndProc),
                hInstance = GetModuleHandleW(null),
                lpszClassName = "DiscordAppAudioBotTray",
            };
            if (RegisterClassExW(ref wc) == 0) { Console.Error.WriteLine("ERROR: RegisterClassEx failed"); return 1; }

            // Hidden top-level window (not message-only, so it also receives the
            // TaskbarCreated broadcast when Explorer restarts).
            _hwnd = CreateWindowExW(0, wc.lpszClassName, "Discord App Audio Bot", 0, 0, 0, 0, 0,
                                    IntPtr.Zero, IntPtr.Zero, wc.hInstance, IntPtr.Zero);
            if (_hwnd == IntPtr.Zero) { Console.Error.WriteLine("ERROR: CreateWindowEx failed"); return 1; }

            AddIcon();

            // Minimise-to-tray: hear about any window being minimised (out of
            // context — no DLL injection) and hide ours from the taskbar.
            _winEventProc = OnMinimize;
            _winEventHook = SetWinEventHook(EVENT_SYSTEM_MINIMIZESTART, EVENT_SYSTEM_MINIMIZESTART, IntPtr.Zero,
                                            _winEventProc, 0, 0, WINEVENT_OUTOFCONTEXT | WINEVENT_SKIPOWNPROCESS);

            var reader = new Thread(() =>
            {
                string? line;
                while ((line = Console.In.ReadLine()) != null)
                {
                    _inbox.Enqueue(line);
                    PostMessageW(_hwnd, WM_STDIN, IntPtr.Zero, IntPtr.Zero);
                }
                PostMessageW(_hwnd, WM_CLOSE, IntPtr.Zero, IntPtr.Zero);
            }) { IsBackground = true };
            reader.Start();

            while (GetMessageW(out var msg, IntPtr.Zero, 0, 0) > 0)
            {
                TranslateMessage(ref msg);
                DispatchMessageW(ref msg);
            }
            return 0;
        }

        static void Send(string line)
        {
            try { Console.Out.WriteLine(line); Console.Out.Flush(); } catch { }
        }

        static NOTIFYICONDATAW IconData(uint flags) => new()
        {
            cbSize = (uint)Marshal.SizeOf<NOTIFYICONDATAW>(),
            hWnd = _hwnd,
            uID = 1,
            uFlags = flags,
            uCallbackMessage = WM_TRAY,
            hIcon = _live ? _iconLive : _iconIdle,
            szTip = _tip.Length > 127 ? _tip.Substring(0, 127) : _tip,
        };

        static void AddIcon()
        {
            var d = IconData(NIF_MESSAGE | NIF_ICON | NIF_TIP);
            Shell_NotifyIconW(NIM_ADD, ref d);
            d.uTimeoutOrVersion = NOTIFYICON_VERSION;
            Shell_NotifyIconW(NIM_SETVERSION, ref d);
        }

        static void ShowMenu()
        {
            IntPtr menu = CreatePopupMenu();
            AppendMenuW(menu, MF_STRING, (UIntPtr)ID_OPEN, "Open window");
            AppendMenuW(menu, MF_STRING, (UIntPtr)ID_MUTE, _muted ? "Unmute stream" : "Mute stream");
            AppendMenuW(menu, MF_SEPARATOR, UIntPtr.Zero, null);
            AppendMenuW(menu, MF_STRING, (UIntPtr)ID_QUIT, "Quit bot");
            SetMenuDefaultItem(menu, ID_OPEN, 0);
            GetCursorPos(out var pt);
            SetForegroundWindow(_hwnd); // required so the menu closes on outside click
            int cmd = TrackPopupMenu(menu, TPM_RETURNCMD | TPM_RIGHTBUTTON, pt.X, pt.Y, 0, _hwnd, IntPtr.Zero);
            DestroyMenu(menu);
            if (cmd == ID_OPEN) ShowAppWindow();
            else if (cmd == ID_QUIT) Send("quit");
            else if (cmd == ID_MUTE) Send("mute");
        }

        static IntPtr WindowProc(IntPtr hwnd, uint msg, IntPtr wParam, IntPtr lParam)
        {
            if (msg == WM_TRAY)
            {
                uint ev = (uint)(lParam.ToInt64() & 0xFFFF);
                if (ev == WM_LBUTTONUP) ShowAppWindow();
                else if (ev == WM_RBUTTONUP || ev == WM_CONTEXTMENU) ShowMenu();
                return IntPtr.Zero;
            }
            if (msg == WM_STDIN)
            {
                while (_inbox.TryDequeue(out var line))
                {
                    if (line.StartsWith("tip ")) _tip = line.Substring(4);
                    else if (line.StartsWith("live ")) _live = line.EndsWith("1");
                    else if (line.StartsWith("muted ")) _muted = line.EndsWith("1");
                    else if (line.StartsWith("hotkey ")) SetHotkey(line.Substring(7));
                    else if (line.StartsWith("window ")) _windowTitle = line.Substring(7);
                    else if (line.StartsWith("minimize-to-tray ")) _minToTray = line.EndsWith("1");
                    else if (line == "show") ShowAppWindow();
                }
                var d = IconData(NIF_ICON | NIF_TIP);
                Shell_NotifyIconW(NIM_MODIFY, ref d);
                return IntPtr.Zero;
            }
            if (msg == WM_HOTKEY && wParam.ToInt64() == HOTKEY_ID)
            {
                Send("mute");
                return IntPtr.Zero;
            }
            if (msg == _taskbarCreated && _taskbarCreated != 0)
            {
                AddIcon(); // Explorer restarted — the old icon is gone
                return IntPtr.Zero;
            }
            if (msg == WM_CLOSE)
            {
                if (_hiddenWindow != IntPtr.Zero && IsWindow(_hiddenWindow))
                    ShowWindow(_hiddenWindow, SW_SHOW); // never leave a window hidden behind us
                if (_winEventHook != IntPtr.Zero) UnhookWinEvent(_winEventHook);
                var d = IconData(0);
                Shell_NotifyIconW(NIM_DELETE, ref d);
                DestroyWindow(hwnd);
                return IntPtr.Zero;
            }
            if (msg == WM_DESTROY)
            {
                PostQuitMessage(0);
                return IntPtr.Zero;
            }
            return DefWindowProcW(hwnd, msg, wParam, lParam);
        }

        // ── app window ─────────────────────────────────────────────────────────

        static bool IsAppWindow(IntPtr hwnd)
        {
            if (_windowTitle.Length == 0 || hwnd == IntPtr.Zero) return false;
            var sb = new System.Text.StringBuilder(256);
            GetWindowTextW(hwnd, sb, sb.Capacity);
            return sb.ToString() == _windowTitle;
        }

        static IntPtr FindAppWindow()
        {
            if (_hiddenWindow != IntPtr.Zero && IsWindow(_hiddenWindow) && IsAppWindow(_hiddenWindow)) return _hiddenWindow;
            IntPtr found = IntPtr.Zero;
            EnumWindows((h, _) =>
            {
                if (IsAppWindow(h)) { found = h; return false; }
                return true;
            }, IntPtr.Zero);
            return found;
        }

        static void OnMinimize(IntPtr hook, uint ev, IntPtr hwnd, int idObject, int idChild, uint thread, uint time)
        {
            if (!_minToTray || idObject != 0 || !IsAppWindow(hwnd)) return;
            ShowWindow(hwnd, SW_HIDE);
            _hiddenWindow = hwnd;
        }

        // Restore the app window (hidden in the tray, minimised or behind
        // others); if there is none, ask the bot to open one.
        static void ShowAppWindow()
        {
            IntPtr h = FindAppWindow();
            if (h == IntPtr.Zero) { _hiddenWindow = IntPtr.Zero; Send("open"); return; }
            ShowWindow(h, SW_SHOW);
            if (IsIconic(h)) ShowWindow(h, SW_RESTORE);
            SetForegroundWindow(h);
            _hiddenWindow = IntPtr.Zero;
        }

        static void SetHotkey(string spec)
        {
            if (_hotkey) { UnregisterHotKey(_hwnd, HOTKEY_ID); _hotkey = false; }
            if (spec.Trim() == "off") { Send("hotkey ok"); return; }
            var parts = spec.Split(' ');
            if (parts.Length == 2 && uint.TryParse(parts[0], out uint mods) && uint.TryParse(parts[1], out uint vk))
                _hotkey = RegisterHotKey(_hwnd, HOTKEY_ID, mods | MOD_NOREPEAT, vk);
            Send(_hotkey ? "hotkey ok" : "hotkey fail");
        }

        // The app mark at the tray's small-icon size (16/20/24 px with display
        // scaling), taken from the icon embedded in this exe (assets/icon.ico,
        // pixel-tuned per size), with a red dot in the corner while live.
        static IntPtr MakeIcon(bool live)
        {
            int S = Math.Max(16, GetSystemMetrics(SM_CXSMICON));
            using var bmp = new Bitmap(S, S, PixelFormat.Format32bppArgb);
            using (var g = Graphics.FromImage(bmp))
            {
                g.SmoothingMode = SmoothingMode.AntiAlias;
                g.Clear(Color.Transparent);

                // The SDK embeds <ApplicationIcon> as icon group 32512.
                IntPtr app = LoadImageW(GetModuleHandleW(null), (IntPtr)32512, IMAGE_ICON, S, S, 0);
                if (app != IntPtr.Zero)
                {
                    using (var ic = Icon.FromHandle(app))
                    using (var art = ic.ToBitmap())
                        g.DrawImage(art, 0, 0, S, S);
                    DestroyIcon(app);
                }
                else DrawMark(g, S);

                if (live)
                {
                    float d = S * 0.44f, x = S - d - 0.5f, y = 0.5f;
                    using var red = new SolidBrush(Color.FromArgb(0xFF, 0x4F, 0x40));
                    using var ring = new Pen(Color.FromArgb(0x22, 0x25, 0x2C), Math.Max(1f, S / 16f));
                    g.FillEllipse(red, x, y, d, d);
                    g.DrawEllipse(ring, x, y, d, d);
                }
            }
            return bmp.GetHicon(); // lives for the process lifetime
        }

        // Fallback when the exe has no embedded icon (e.g. a debug build).
        static void DrawMark(Graphics g, int S)
        {
            float k = S / 32f;
            using (var bg = new SolidBrush(Color.FromArgb(0x2E, 0x33, 0x3C)))
                FillRounded(g, bg, 0, 0, S, S, 8 * k);
            var green = Color.FromArgb(0x4F, 0xE0, 0xA0);
            (float x, float top, Color c)[] bars = {
                (7, 14, green), (12.5f, 9, green), (18, 12, Color.FromArgb(0xFF, 0xB5, 0x47)), (23.5f, 17, Color.FromArgb(0xA5, 0x92, 0xFF)) };
            foreach (var (x, top, c) in bars)
                using (var b = new SolidBrush(c)) FillRounded(g, b, x * k, top * k, 3 * k, (23 - top) * k, 1.5f * k);
        }

        static void FillRounded(Graphics g, Brush b, float x, float y, float w, float h, float r)
        {
            using var p = new GraphicsPath();
            float d = r * 2;
            p.AddArc(x, y, d, d, 180, 90);
            p.AddArc(x + w - d, y, d, d, 270, 90);
            p.AddArc(x + w - d, y + h - d, d, d, 0, 90);
            p.AddArc(x, y + h - d, d, d, 90, 90);
            p.CloseFigure();
            g.FillPath(b, p);
        }

        // ── Win32 ──────────────────────────────────────────────────────────────

        delegate IntPtr WndProc(IntPtr hwnd, uint msg, IntPtr wParam, IntPtr lParam);
        delegate void WinEventProc(IntPtr hook, uint ev, IntPtr hwnd, int idObject, int idChild, uint thread, uint time);
        delegate bool EnumWindowsProc(IntPtr hwnd, IntPtr lParam);

        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        struct WNDCLASSEXW
        {
            public uint cbSize, style;
            public IntPtr lpfnWndProc;
            public int cbClsExtra, cbWndExtra;
            public IntPtr hInstance, hIcon, hCursor, hbrBackground;
            public string? lpszMenuName;
            public string lpszClassName;
            public IntPtr hIconSm;
        }

        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        struct NOTIFYICONDATAW
        {
            public uint cbSize;
            public IntPtr hWnd;
            public uint uID, uFlags, uCallbackMessage;
            public IntPtr hIcon;
            [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 128)] public string szTip;
            public uint dwState, dwStateMask;
            [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 256)] public string szInfo;
            public uint uTimeoutOrVersion;
            [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 64)] public string szInfoTitle;
            public uint dwInfoFlags;
            public Guid guidItem;
            public IntPtr hBalloonIcon;
        }

        [StructLayout(LayoutKind.Sequential)]
        struct MSG { public IntPtr hwnd; public uint message; public IntPtr wParam, lParam; public uint time; public POINT pt; }

        [StructLayout(LayoutKind.Sequential)]
        struct POINT { public int X, Y; }

        [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern ushort RegisterClassExW(ref WNDCLASSEXW wc);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern IntPtr CreateWindowExW(uint exStyle, string className, string windowName, uint style, int x, int y, int w, int h, IntPtr parent, IntPtr menu, IntPtr instance, IntPtr param);
        [DllImport("user32.dll")] static extern IntPtr DefWindowProcW(IntPtr hwnd, uint msg, IntPtr wParam, IntPtr lParam);
        [DllImport("user32.dll")] static extern bool DestroyWindow(IntPtr hwnd);
        [DllImport("user32.dll")] static extern void PostQuitMessage(int code);
        [DllImport("user32.dll")] static extern int GetMessageW(out MSG msg, IntPtr hwnd, uint min, uint max);
        [DllImport("user32.dll")] static extern bool TranslateMessage(ref MSG msg);
        [DllImport("user32.dll")] static extern IntPtr DispatchMessageW(ref MSG msg);
        [DllImport("user32.dll")] static extern bool PostMessageW(IntPtr hwnd, uint msg, IntPtr wParam, IntPtr lParam);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern uint RegisterWindowMessageW(string name);
        [DllImport("user32.dll")] static extern IntPtr CreatePopupMenu();
        [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern bool AppendMenuW(IntPtr menu, uint flags, UIntPtr id, string? text);
        [DllImport("user32.dll")] static extern bool SetMenuDefaultItem(IntPtr menu, int item, uint byPos);
        [DllImport("user32.dll")] static extern int TrackPopupMenu(IntPtr menu, uint flags, int x, int y, int reserved, IntPtr hwnd, IntPtr rect);
        [DllImport("user32.dll")] static extern bool DestroyMenu(IntPtr menu);
        [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr hwnd);
        [DllImport("user32.dll")] static extern bool GetCursorPos(out POINT pt);
        [DllImport("user32.dll")] static extern IntPtr SetWinEventHook(uint min, uint max, IntPtr module, WinEventProc proc, uint pid, uint thread, uint flags);
        [DllImport("user32.dll")] static extern bool UnhookWinEvent(IntPtr hook);
        [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr hwnd, int cmd);
        [DllImport("user32.dll")] static extern bool IsWindow(IntPtr hwnd);
        [DllImport("user32.dll")] static extern bool IsIconic(IntPtr hwnd);
        [DllImport("user32.dll")] static extern bool EnumWindows(EnumWindowsProc proc, IntPtr lParam);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowTextW(IntPtr hwnd, System.Text.StringBuilder text, int max);
        [DllImport("user32.dll")] static extern bool RegisterHotKey(IntPtr hwnd, int id, uint mods, uint vk);
        [DllImport("user32.dll")] static extern bool UnregisterHotKey(IntPtr hwnd, int id);
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] static extern IntPtr GetModuleHandleW(string? name);
        [DllImport("user32.dll")] static extern IntPtr LoadImageW(IntPtr inst, IntPtr name, uint type, int cx, int cy, uint flags);
        [DllImport("user32.dll")] static extern bool DestroyIcon(IntPtr icon);
        [DllImport("user32.dll")] static extern int GetSystemMetrics(int index);
        const uint IMAGE_ICON = 1;
        const int SM_CXSMICON = 49;
        [DllImport("shell32.dll", CharSet = CharSet.Unicode)] static extern bool Shell_NotifyIconW(uint message, ref NOTIFYICONDATAW data);
    }
}
