using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;

namespace AudioCapture
{
    // Which processes currently have an *active* audio session (are playing
    // sound) on any active playback device, plus exe-path lookup. Used by
    // list-processes so the UI can show "playing" apps and real icons.
    internal static class AudioSessions
    {
        const int eRender = 0;
        const uint DEVICE_STATE_ACTIVE = 1;
        const int AudioSessionStateActive = 1;
        const uint CLSCTX_ALL = 0x17;

        static readonly Guid IID_IAudioSessionManager2 = new("77AA99A0-1BD6-484F-8BC7-2C654C9A9B6F");

        /// <summary>PIDs with an active audio session. Never throws.</summary>
        public static HashSet<int> ActivePids()
        {
            var pids = new HashSet<int>();
            try
            {
                var enumerator = (IMMDeviceEnumerator)new MMDeviceEnumeratorComObject();
                Marshal.ThrowExceptionForHR(enumerator.EnumAudioEndpoints(eRender, DEVICE_STATE_ACTIVE, out var devices));
                devices.GetCount(out uint count);

                for (uint i = 0; i < count; i++)
                {
                    try
                    {
                        devices.Item(i, out var device);
                        var iid = IID_IAudioSessionManager2;
                        Marshal.ThrowExceptionForHR(device.Activate(ref iid, CLSCTX_ALL, IntPtr.Zero, out object mgrObj));
                        var mgr = (IAudioSessionManager2)mgrObj;
                        Marshal.ThrowExceptionForHR(mgr.GetSessionEnumerator(out var sessions));
                        sessions.GetCount(out int n);

                        for (int s = 0; s < n; s++)
                        {
                            try
                            {
                                sessions.GetSession(s, out object ctlObj);
                                var ctl = (IAudioSessionControl2)ctlObj;
                                ctl.GetState(out int state);
                                if (state != AudioSessionStateActive) continue;
                                ctl.GetProcessId(out uint pid);
                                if (pid != 0) pids.Add((int)pid);
                            }
                            catch { /* one bad session must not hide the rest */ }
                        }
                    }
                    catch { /* device went away mid-enumeration */ }
                }
            }
            catch { /* no audio stack available — report nothing */ }
            return pids;
        }

        /// <summary>
        /// Reads, and when <paramref name="level"/> is given sets, the mixer
        /// volume of every session of <paramref name="exeName"/>. Returns the
        /// number of sessions and the first one's level before the change.
        /// </summary>
        public static (int sessions, float? previous) SetVolume(string exeName, float? level)
        {
            var ctx = Guid.Empty;
            float? prev = null;
            int n = ForEachSession(exeName, v =>
            {
                if (v.GetMasterVolume(out float cur) != 0) return false;
                if (prev == null) prev = cur;
                if (level == null) return true;
                float want = Math.Max(0f, Math.Min(1f, level.Value));
                return Math.Abs(cur - want) < 1e-7f || v.SetMasterVolume(want, ref ctx) == 0;
            });
            return (n, prev);
        }

        // Runs `act` on the volume control of every session (on every active
        // playback device) owned by a process named exeName. Counts successes.
        static int ForEachSession(string exeName, Func<ISimpleAudioVolume, bool> act)
        {
            int changed = 0;
            var names = new Dictionary<uint, string>();
            string NameOf(uint pid)
            {
                if (names.TryGetValue(pid, out var n)) return n;
                try { using var p = System.Diagnostics.Process.GetProcessById((int)pid); n = p.ProcessName; }
                catch { n = ""; }
                names[pid] = n;
                return n;
            }

            var enumerator = (IMMDeviceEnumerator)new MMDeviceEnumeratorComObject();
            Marshal.ThrowExceptionForHR(enumerator.EnumAudioEndpoints(eRender, DEVICE_STATE_ACTIVE, out var devices));
            devices.GetCount(out uint count);
            for (uint i = 0; i < count; i++)
            {
                try
                {
                    devices.Item(i, out var device);
                    var iid = IID_IAudioSessionManager2;
                    Marshal.ThrowExceptionForHR(device.Activate(ref iid, CLSCTX_ALL, IntPtr.Zero, out object mgrObj));
                    var mgr = (IAudioSessionManager2)mgrObj;
                    Marshal.ThrowExceptionForHR(mgr.GetSessionEnumerator(out var sessions));
                    sessions.GetCount(out int n);
                    for (int s = 0; s < n; s++)
                    {
                        try
                        {
                            sessions.GetSession(s, out object ctlObj);
                            ((IAudioSessionControl2)ctlObj).GetProcessId(out uint pid);
                            if (pid == 0 || !string.Equals(NameOf(pid), exeName, StringComparison.OrdinalIgnoreCase)) continue;
                            if (act((ISimpleAudioVolume)ctlObj)) changed++;
                        }
                        catch { }
                    }
                }
                catch { }
            }
            return changed;
        }

        const uint PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;

        /// <summary>Full exe path, or null when the process can't be queried.</summary>
        public static string? ExePath(int pid)
        {
            IntPtr h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, (uint)pid);
            if (h == IntPtr.Zero) return null;
            try
            {
                var sb = new StringBuilder(1024);
                uint size = (uint)sb.Capacity;
                return QueryFullProcessImageNameW(h, 0, sb, ref size) ? sb.ToString(0, (int)size) : null;
            }
            finally { CloseHandle(h); }
        }

        [DllImport("kernel32.dll", SetLastError = true)]
        static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        static extern bool QueryFullProcessImageNameW(IntPtr hProcess, uint flags, StringBuilder exeName, ref uint size);

        [DllImport("kernel32.dll", SetLastError = true)]
        static extern bool CloseHandle(IntPtr h);

        // ── COM declarations (classic interop; every vtable slot in order) ─────────

        [ComImport, Guid("BCDE0395-E52F-467C-8E3D-C4579291692E")]
        class MMDeviceEnumeratorComObject { }

        [ComImport, Guid("A95664D2-9614-4F35-A746-DE8DB63617E6"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
        interface IMMDeviceEnumerator
        {
            [PreserveSig] int EnumAudioEndpoints(int dataFlow, uint stateMask, out IMMDeviceCollection devices);
            [PreserveSig] int GetDefaultAudioEndpoint(int dataFlow, int role, out IMMDevice endpoint);
            [PreserveSig] int GetDevice([MarshalAs(UnmanagedType.LPWStr)] string id, out IMMDevice device);
            [PreserveSig] int RegisterEndpointNotificationCallback(IntPtr client);
            [PreserveSig] int UnregisterEndpointNotificationCallback(IntPtr client);
        }

        [ComImport, Guid("0BD7A1BE-7A1A-44DB-8397-CC5392387B5E"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
        interface IMMDeviceCollection
        {
            [PreserveSig] int GetCount(out uint count);
            [PreserveSig] int Item(uint index, out IMMDevice device);
        }

        [ComImport, Guid("D666063F-1587-4E43-81F1-B948E807363F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
        interface IMMDevice
        {
            [PreserveSig] int Activate(ref Guid iid, uint clsCtx, IntPtr activationParams,
                                       [MarshalAs(UnmanagedType.IUnknown)] out object iface);
            [PreserveSig] int OpenPropertyStore(uint access, out IntPtr properties);
            [PreserveSig] int GetId([MarshalAs(UnmanagedType.LPWStr)] out string id);
            [PreserveSig] int GetState(out uint state);
        }

        [ComImport, Guid("77AA99A0-1BD6-484F-8BC7-2C654C9A9B6F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
        interface IAudioSessionManager2
        {
            // IAudioSessionManager
            [PreserveSig] int GetAudioSessionControl(IntPtr sessionGuid, uint flags, out IntPtr control);
            [PreserveSig] int GetSimpleAudioVolume(IntPtr sessionGuid, uint flags, out IntPtr volume);
            // IAudioSessionManager2
            [PreserveSig] int GetSessionEnumerator(out IAudioSessionEnumerator sessionEnum);
            [PreserveSig] int RegisterSessionNotification(IntPtr notification);
            [PreserveSig] int UnregisterSessionNotification(IntPtr notification);
            [PreserveSig] int RegisterDuckNotification([MarshalAs(UnmanagedType.LPWStr)] string sessionId, IntPtr notification);
            [PreserveSig] int UnregisterDuckNotification(IntPtr notification);
        }

        [ComImport, Guid("E2F5BB11-0570-40CA-ACDD-3AA01277DEE8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
        interface IAudioSessionEnumerator
        {
            [PreserveSig] int GetCount(out int count);
            [PreserveSig] int GetSession(int index, [MarshalAs(UnmanagedType.IUnknown)] out object session);
        }

        [ComImport, Guid("87CE5498-68D6-44E5-9215-6DA47EF883D8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
        interface ISimpleAudioVolume
        {
            [PreserveSig] int SetMasterVolume(float level, ref Guid eventContext);
            [PreserveSig] int GetMasterVolume(out float level);
            [PreserveSig] int SetMute(bool mute, ref Guid eventContext);
            [PreserveSig] int GetMute(out bool mute);
        }

        [ComImport, Guid("bfb7ff88-7239-4fc9-8fa2-07c950be9c6d"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
        interface IAudioSessionControl2
        {
            // IAudioSessionControl
            [PreserveSig] int GetState(out int state);
            [PreserveSig] int GetDisplayName(out IntPtr name);
            [PreserveSig] int SetDisplayName(IntPtr name, IntPtr eventContext);
            [PreserveSig] int GetIconPath(out IntPtr path);
            [PreserveSig] int SetIconPath(IntPtr path, IntPtr eventContext);
            [PreserveSig] int GetGroupingParam(out Guid groupingParam);
            [PreserveSig] int SetGroupingParam(IntPtr groupingParam, IntPtr eventContext);
            [PreserveSig] int RegisterAudioSessionNotification(IntPtr notifications);
            [PreserveSig] int UnregisterAudioSessionNotification(IntPtr notifications);
            // IAudioSessionControl2
            [PreserveSig] int GetSessionIdentifier(out IntPtr id);
            [PreserveSig] int GetSessionInstanceIdentifier(out IntPtr id);
            [PreserveSig] int GetProcessId(out uint pid);
            [PreserveSig] int IsSystemSoundsSession();
            [PreserveSig] int SetDuckingPreference(bool optOut);
        }
    }
}
