using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Threading;

namespace AudioCapture
{
    // ─── Entry point ─────────────────────────────────────────────────────────────
    //
    // Sub-commands:
    //   list-processes              → JSON array of { pid, name, title, path, audio }
    //                                 (path = exe path or null; audio = has an
    //                                 active audio session right now)
    //   icons                       → JSON paths on stdin, { path: base64 PNG } out
    //   tray                        → notification-area icon; "open"/"quit" on
    //                                 stdout, "tip <text>"/"live 0|1" on stdin
    //   capture --pid <n> [--exclude-tree] [--verbose]
    //                               → raw s16le stereo 48 kHz PCM on stdout
    //                               → STATUS:/ERROR: lines on stderr
    //                               → --verbose adds per-sample diagnostics
    //   dpapi encrypt               → plaintext on stdin, base64 ciphertext on stdout
    //   dpapi decrypt               → base64 on stdin, plaintext on stdout
    //
    internal static class Program
    {
        static int Main(string[] args)
        {
            if (args.Length == 0)
            {
                PrintUsage();
                return 1;
            }

            return args[0].ToLowerInvariant() switch
            {
                "list-processes" => ListProcesses(),
                "capture"        => Capture(args[1..]),
                "pick-window"    => PickWindow(),
                "icons"          => UiCommands.Icons(),
                "tray"           => UiCommands.Tray(),
                "dpapi"          => Dpapi(args[1..]),
                _                => Unknown(args[0])
            };
        }

        // ── list-processes ────────────────────────────────────────────────────────

        static int ListProcesses()
        {
            var playing = AudioSessions.ActivePids();
            var list = new List<object>();
            foreach (var p in Process.GetProcesses())
            {
                try
                {
                    var title = p.MainWindowTitle;
                    list.Add(new
                    {
                        pid   = p.Id,
                        name  = p.ProcessName,
                        title,
                        // Path lookup costs a handle open; only needed for icons,
                        // which the UI shows for windowed or playing processes.
                        path  = title.Length > 0 || playing.Contains(p.Id) ? AudioSessions.ExePath(p.Id) : null,
                        audio = playing.Contains(p.Id)
                    });
                }
                catch { /* access denied for some system processes */ }
                finally { p.Dispose(); }
            }

            list.Sort((a, b) =>
            {
                var aName = (string)a.GetType().GetProperty("name")!.GetValue(a)!;
                var bName = (string)b.GetType().GetProperty("name")!.GetValue(b)!;
                return string.Compare(aName, bName, StringComparison.OrdinalIgnoreCase);
            });

            Console.WriteLine(JsonSerializer.Serialize(list,
                new JsonSerializerOptions { WriteIndented = false }));
            return 0;
        }

        // ── pick-window ───────────────────────────────────────────────────────────
        //
        // Waits for the user to left-click any window, then prints JSON:
        //   {"pid":1234,"name":"chrome","title":"My Tab - Google Chrome"}

        static int PickWindow()
        {
            Console.Error.WriteLine("STATUS: Move your mouse over the application window and left-click it.");

            // Drain any click that was already pending when we started
            NativeMethods.GetAsyncKeyState(NativeMethods.VK_LBUTTON);

            while (true)
            {
                Thread.Sleep(15);

                // Low-order bit is set if button was pressed since last call
                if ((NativeMethods.GetAsyncKeyState(NativeMethods.VK_LBUTTON) & 0x0001) == 0)
                    continue;

                NativeMethods.GetCursorPos(out var pt);
                IntPtr hwnd = NativeMethods.WindowFromPoint(pt);
                if (hwnd == IntPtr.Zero) continue;

                // Walk up to the top-level (root) window
                IntPtr root = NativeMethods.GetAncestor(hwnd, NativeMethods.GA_ROOT);
                if (root != IntPtr.Zero) hwnd = root;

                NativeMethods.GetWindowThreadProcessId(hwnd, out uint pid);
                if (pid == 0) continue;

                var titleSb = new System.Text.StringBuilder(512);
                NativeMethods.GetWindowText(hwnd, titleSb, titleSb.Capacity);
                string title = titleSb.ToString();

                string procName = "";
                try { procName = Process.GetProcessById((int)pid).ProcessName; }
                catch { /* process may have exited */ }

                var result = new { pid = (int)pid, name = procName, title };
                Console.WriteLine(JsonSerializer.Serialize(result));
                return 0;
            }
        }

        // ── capture ───────────────────────────────────────────────────────────────

        static int Capture(string[] args)
        {
            int  pid         = 0;
            bool excludeTree = false;
            bool verbose     = false;

            for (int i = 0; i < args.Length; i++)
            {
                if (args[i] == "--pid" && i + 1 < args.Length)
                    pid = int.Parse(args[++i]);
                else if (args[i] == "--exclude-tree")
                    excludeTree = true;
                else if (args[i] == "--verbose")
                    verbose = true;
            }

            if (pid == 0)
            {
                Console.Error.WriteLine("ERROR: --pid is required");
                return 1;
            }

            // Verify the process is alive (and keep the handle so we can detect its exit)
            Process targetProc;
            try { targetProc = Process.GetProcessById(pid); }
            catch
            {
                Console.Error.WriteLine($"ERROR: No process with PID {pid} found.");
                return 1;
            }

            Console.Error.WriteLine($"STATUS: Initializing process loopback for PID {pid}");

            using var loopback = new ProcessLoopback { Verbose = verbose };
            try
            {
                loopback.Initialize(pid, excludeTree);
            }
            catch (Exception ex)
            {
                Console.Error.WriteLine($"ERROR: {ex.Message}");
                return 1;
            }

            // Write raw PCM to stdout in binary mode
            var stdout = new BinaryWriter(Console.OpenStandardOutput());

            using var cts = new CancellationTokenSource();

            // Graceful shutdown on Ctrl+C
            Console.CancelKeyPress += (_, e) =>
            {
                e.Cancel = true;
                cts.Cancel();
            };
            // Also stop if the parent process (Node.js) closes our stdin
            var stdinEof = new Thread(() =>
            {
                try { while (Console.In.Read() >= 0) { } }
                catch { }
                cts.Cancel();
            }) { IsBackground = true };
            stdinEof.Start();

            // Detect the target process exiting. WASAPI loopback simply stops
            // delivering packets when the source dies, so without this the helper
            // would idle forever and the bot would stream dead air. On exit we
            // emit an ERROR line (Node tears down + notifies) and stop.
            var targetExited = false;
            var exitWatcher = new Thread(() =>
            {
                try { targetProc.WaitForExit(); }
                catch { /* lost access to the handle — treat as exit below */ }
                if (!cts.IsCancellationRequested)
                {
                    targetExited = true;
                    Console.Error.WriteLine("ERROR: Target process exited.");
                    cts.Cancel();
                }
            }) { IsBackground = true };
            exitWatcher.Start();

            Console.Error.WriteLine("STATUS: Capture started — streaming PCM s16le 48kHz stereo");

            // The loopback writes directly to the stdout stream
            var outStream = Console.OpenStandardOutput();
            try
            {
                loopback.Start(outStream);
                cts.Token.WaitHandle.WaitOne();
            }
            finally
            {
                loopback.Stop();
                Console.Error.WriteLine(targetExited
                    ? "STATUS: Capture stopped (target process exited)"
                    : "STATUS: Capture stopped");
            }

            return 0;
        }

        // ── dpapi ─────────────────────────────────────────────────────────────────

        // The payload is read from stdin, NOT argv: command lines are visible to
        // every same-user process (Win32_Process.CommandLine, ETW, Process
        // Explorer), which would leak the very secret DPAPI is protecting.
        static int Dpapi(string[] args)
        {
            if (args.Length < 1)
            {
                Console.Error.WriteLine("Usage: AudioCapture.exe dpapi encrypt   (plaintext on stdin)");
                Console.Error.WriteLine("       AudioCapture.exe dpapi decrypt   (base64 on stdin)");
                return 1;
            }

            string sub  = args[0].ToLowerInvariant();
            string data = Console.In.ReadToEnd().Trim();

            if (data.Length == 0)
            {
                Console.Error.WriteLine("ERROR: dpapi expects the payload on stdin.");
                return 1;
            }

            try
            {
                if (sub == "encrypt")
                {
                    byte[] plain   = Encoding.UTF8.GetBytes(data);
                    byte[] cipher  = ProtectedData.Protect(plain, null,
                                         DataProtectionScope.CurrentUser);
                    Console.Write(Convert.ToBase64String(cipher));
                    return 0;
                }

                if (sub == "decrypt")
                {
                    byte[] cipher  = Convert.FromBase64String(data);
                    byte[] plain   = ProtectedData.Unprotect(cipher, null,
                                         DataProtectionScope.CurrentUser);
                    Console.Write(Encoding.UTF8.GetString(plain));
                    return 0;
                }

                Console.Error.WriteLine($"ERROR: Unknown dpapi sub-command '{args[0]}'");
                return 1;
            }
            catch (Exception ex)
            {
                Console.Error.WriteLine($"ERROR: DPAPI operation failed: {ex.Message}");
                return 1;
            }
        }

        // ── helpers ───────────────────────────────────────────────────────────────

        static int Unknown(string cmd)
        {
            Console.Error.WriteLine($"ERROR: Unknown command '{cmd}'");
            PrintUsage();
            return 1;
        }

        static void PrintUsage()
        {
            Console.Error.WriteLine("AudioCapture — WASAPI process loopback helper");
            Console.Error.WriteLine("Usage:");
            Console.Error.WriteLine("  AudioCapture.exe list-processes");
            Console.Error.WriteLine("  AudioCapture.exe capture --pid <n> [--exclude-tree] [--verbose]");
            Console.Error.WriteLine("  AudioCapture.exe dpapi encrypt   (plaintext on stdin, base64 on stdout)");
            Console.Error.WriteLine("  AudioCapture.exe dpapi decrypt   (base64 on stdin, plaintext on stdout)");
            Console.Error.WriteLine("  AudioCapture.exe icons           (JSON array of exe paths on stdin)");
            Console.Error.WriteLine("  AudioCapture.exe tray            (notification-area icon; see Program.cs header)");
        }
    }
}
