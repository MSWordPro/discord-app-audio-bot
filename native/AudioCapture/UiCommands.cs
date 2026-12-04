using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.IO;
using System.Runtime.InteropServices;
using System.Text.Json;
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
            try { paths = JsonSerializer.Deserialize<string[]>(Console.In.ReadToEnd()) ?? Array.Empty<string>(); }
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
            Console.WriteLine(JsonSerializer.Serialize(result));
            return 0;
        }

        // ── tray ───────────────────────────────────────────────────────────────
        // Notification-area icon for the bot, in plain Win32 (no WinForms — it
        // would double the helper's size).
        // stdout lines: "open" (icon clicked / Open window), "quit" (Quit bot)
        // stdin lines:  "tip <text>" sets the tooltip, "live 1|0" swaps the
        //               icon's live dot. stdin EOF (bot exited) removes the icon.

        const uint WM_DESTROY = 0x0002, WM_CLOSE = 0x0010, WM_COMMAND = 0x0111;
        const uint WM_LBUTTONUP = 0x0202, WM_RBUTTONUP = 0x0205, WM_CONTEXTMENU = 0x007B;
        const uint WM_APP = 0x8000;
        const uint WM_TRAY = WM_APP + 1, WM_STDIN = WM_APP + 2;
        const uint NIM_ADD = 0, NIM_MODIFY = 1, NIM_DELETE = 2, NIM_SETVERSION = 4;
        const uint NIF_MESSAGE = 1, NIF_ICON = 2, NIF_TIP = 4;
        const uint NOTIFYICON_VERSION = 3;
        const uint MF_STRING = 0, MF_SEPARATOR = 0x800;
        const uint TPM_RETURNCMD = 0x100, TPM_RIGHTBUTTON = 0x2;
        const int ID_OPEN = 1, ID_QUIT = 2;

        static IntPtr _hwnd, _iconIdle, _iconLive;
        static uint _taskbarCreated;
        static string _tip = "Discord App Audio Bot";
        static bool _live;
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
            AppendMenuW(menu, MF_SEPARATOR, UIntPtr.Zero, null);
            AppendMenuW(menu, MF_STRING, (UIntPtr)ID_QUIT, "Quit bot");
            SetMenuDefaultItem(menu, ID_OPEN, 0);
            GetCursorPos(out var pt);
            SetForegroundWindow(_hwnd); // required so the menu closes on outside click
            int cmd = TrackPopupMenu(menu, TPM_RETURNCMD | TPM_RIGHTBUTTON, pt.X, pt.Y, 0, _hwnd, IntPtr.Zero);
            DestroyMenu(menu);
            if (cmd == ID_OPEN) Send("open");
            else if (cmd == ID_QUIT) Send("quit");
        }

        static IntPtr WindowProc(IntPtr hwnd, uint msg, IntPtr wParam, IntPtr lParam)
        {
            if (msg == WM_TRAY)
            {
                uint ev = (uint)(lParam.ToInt64() & 0xFFFF);
                if (ev == WM_LBUTTONUP) Send("open");
                else if (ev == WM_RBUTTONUP || ev == WM_CONTEXTMENU) ShowMenu();
                return IntPtr.Zero;
            }
            if (msg == WM_STDIN)
            {
                while (_inbox.TryDequeue(out var line))
                {
                    if (line.StartsWith("tip ")) _tip = line.Substring(4);
                    else if (line.StartsWith("live ")) _live = line.EndsWith("1");
                }
                var d = IconData(NIF_ICON | NIF_TIP);
                Shell_NotifyIconW(NIM_MODIFY, ref d);
                return IntPtr.Zero;
            }
            if (msg == _taskbarCreated && _taskbarCreated != 0)
            {
                AddIcon(); // Explorer restarted — the old icon is gone
                return IntPtr.Zero;
            }
            if (msg == WM_CLOSE)
            {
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

        // Small level-meter glyph matching the app window's favicon; a red dot
        // in the corner while live.
        static IntPtr MakeIcon(bool live)
        {
            const int S = 32;
            using var bmp = new Bitmap(S, S, PixelFormat.Format32bppArgb);
            using (var g = Graphics.FromImage(bmp))
            {
                g.SmoothingMode = SmoothingMode.AntiAlias;
                g.Clear(Color.Transparent);
                using (var bg = new SolidBrush(Color.FromArgb(0x14, 0x1A, 0x26)))
                    FillRounded(g, bg, 0, 0, S, S, 8);

                var green = Color.FromArgb(0x46, 0xD3, 0x9A);
                var amber = Color.FromArgb(0xF2, 0xB2, 0x3E);
                (int x, int h, Color c)[] bars = { (6, 9, green), (12, 14, green), (18, 11, amber), (24, 6, green) };
                foreach (var (x, h, c) in bars)
                    using (var b = new SolidBrush(c)) FillRounded(g, b, x, 24 - h, 3, h, 1.5f);

                if (live)
                    using (var red = new SolidBrush(Color.FromArgb(0xF0, 0x58, 0x4A)))
                    using (var ring = new Pen(Color.FromArgb(0x14, 0x1A, 0x26), 2))
                    {
                        g.FillEllipse(red, 19, 1, 12, 12);
                        g.DrawEllipse(ring, 19, 1, 12, 12);
                    }
            }
            return bmp.GetHicon(); // lives for the process lifetime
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
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] static extern IntPtr GetModuleHandleW(string? name);
        [DllImport("shell32.dll", CharSet = CharSet.Unicode)] static extern bool Shell_NotifyIconW(uint message, ref NOTIFYICONDATAW data);
    }
}
