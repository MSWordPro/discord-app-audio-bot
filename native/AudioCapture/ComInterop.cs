using System;
using System.Runtime.InteropServices;

namespace AudioCapture
{
    // ─── WASAPI activation types ────────────────────────────────────────────────

    internal enum AUDIOCLIENT_ACTIVATION_TYPE : int
    {
        DEFAULT = 0,
        PROCESS_LOOPBACK = 1
    }

    internal enum PROCESS_LOOPBACK_MODE : int
    {
        INCLUDE_TARGET_PROCESS_TREE = 0,
        EXCLUDE_TARGET_PROCESS_TREE = 1
    }

    [StructLayout(LayoutKind.Sequential)]
    internal struct AUDIOCLIENT_PROCESS_LOOPBACK_PARAMS
    {
        public uint TargetProcessId;
        public PROCESS_LOOPBACK_MODE ProcessLoopbackMode;
    }

    [StructLayout(LayoutKind.Sequential)]
    internal struct AUDIOCLIENT_ACTIVATION_PARAMS
    {
        public AUDIOCLIENT_ACTIVATION_TYPE ActivationType;
        public AUDIOCLIENT_PROCESS_LOOPBACK_PARAMS ProcessLoopbackParams;
    }

    // PROPVARIANT — only the VT_BLOB layout, x64 only.
    // Layout (x64): vt(2) + reserved(6) + cbSize(4) + padding(4) + pBlobData(8) = 24 bytes
    [StructLayout(LayoutKind.Explicit, Size = 24)]
    internal struct PROPVARIANT
    {
        [FieldOffset(0)]  public ushort vt;
        [FieldOffset(8)]  public uint   blobCbSize;
        [FieldOffset(16)] public IntPtr blobPBlobData;
    }

    // ─── WAVEFORMATEX / WAVEFORMATEXTENSIBLE ────────────────────────────────────

    [StructLayout(LayoutKind.Sequential, Pack = 1)]
    internal struct WAVEFORMATEX
    {
        public ushort wFormatTag;
        public ushort nChannels;
        public uint   nSamplesPerSec;
        public uint   nAvgBytesPerSec;
        public ushort nBlockAlign;
        public ushort wBitsPerSample;
        public ushort cbSize;
    }

    [StructLayout(LayoutKind.Sequential, Pack = 1)]
    internal struct WAVEFORMATEXTENSIBLE
    {
        public WAVEFORMATEX Format;
        public ushort       wValidBitsPerSample;
        public uint         dwChannelMask;
        public Guid         SubFormat;
    }

    internal static class WaveFormatTags
    {
        public const ushort WAVE_FORMAT_PCM        = 0x0001;
        public const ushort WAVE_FORMAT_IEEE_FLOAT = 0x0003;
        public const ushort WAVE_FORMAT_EXTENSIBLE = 0xFFFE;
    }

    // SubFormat GUIDs
    internal static class KsDataFormat
    {
        // {00000001-0000-0010-8000-00aa00389b71}
        public static readonly Guid SUBTYPE_PCM =
            new Guid("00000001-0000-0010-8000-00aa00389b71");
        // {00000003-0000-0010-8000-00aa00389b71}
        public static readonly Guid SUBTYPE_IEEE_FLOAT =
            new Guid("00000003-0000-0010-8000-00aa00389b71");
    }

    // ─── WASAPI COM interfaces ───────────────────────────────────────────────────

    [ComImport]
    [Guid("1CB9AD4C-DBFA-4c32-B178-C2F568A703B2")]
    [InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    internal interface IAudioClient
    {
        [PreserveSig]
        int Initialize(int ShareMode, uint StreamFlags,
                       long hnsBufferDuration, long hnsPeriodicity,
                       IntPtr pFormat, ref Guid AudioSessionGuid);

        [PreserveSig] int GetBufferSize(out uint pNumBufferFrames);
        [PreserveSig] int GetStreamLatency(out long phnsLatency);
        [PreserveSig] int GetCurrentPadding(out uint pNumPaddingFrames);

        [PreserveSig]
        int IsFormatSupported(int ShareMode, IntPtr pFormat, out IntPtr ppClosestMatch);

        [PreserveSig] int GetMixFormat(out IntPtr ppDeviceFormat);

        [PreserveSig]
        int GetDevicePeriod(out long phnsDefaultDevicePeriod,
                            out long phnsMinimumDevicePeriod);

        [PreserveSig] int Start();
        [PreserveSig] int Stop();
        [PreserveSig] int Reset();
        [PreserveSig] int SetEventHandle(IntPtr eventHandle);

        [PreserveSig]
        int GetService(ref Guid riid,
                       [MarshalAs(UnmanagedType.IUnknown)] out object ppv);
    }

    [ComImport]
    [Guid("C8ADBD64-E71E-48a0-A4DE-185C395CD317")]
    [InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    internal interface IAudioCaptureClient
    {
        [PreserveSig]
        int GetBuffer(out IntPtr ppData, out uint pNumFramesToRead,
                      out uint pdwFlags,
                      out ulong pu64DevicePosition, out ulong pu64QPCPosition);

        [PreserveSig] int ReleaseBuffer(uint NumFramesRead);
        [PreserveSig] int GetNextPacketSize(out uint pNumFramesInNextPacket);
    }

    // ─── ActivateAudioInterfaceAsync completion handler ──────────────────────────

    [ComImport]
    [Guid("41D949AB-9862-444A-80F6-C261334DA5EB")]
    [InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    internal interface IActivateAudioInterfaceCompletionHandler
    {
        void ActivateCompleted(IActivateAudioInterfaceAsyncOperation activateOperation);
    }

    // Marker interface: ActivateAudioInterfaceAsync rejects a completion handler
    // that isn't agile (E_ILLEGAL_METHOD_CALL, 0x8000000E). .NET 8's COM wrappers
    // answer IAgileObject on their own; .NET Framework's do not, so the handler
    // declares it explicitly. It has no methods.
    [ComImport]
    [Guid("94EA2B94-E9CC-49E0-C0FF-EE64CA8F5B90")]
    [InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    internal interface IAgileObject { }

    [ComImport]
    [Guid("72A22D78-CDE4-431D-B8CC-843A71199B6D")]
    [InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    internal interface IActivateAudioInterfaceAsyncOperation
    {
        void GetActivateResult(
            [MarshalAs(UnmanagedType.Error)] out int activateResult,
            [MarshalAs(UnmanagedType.IUnknown)] out object activatedInterface);
    }

    // ─── P/Invoke ────────────────────────────────────────────────────────────────

    internal static class NativeMethods
    {
        public const ushort VT_BLOB = 0x41;

        // Process loopback virtual device path
        public const string VIRTUAL_AUDIO_DEVICE_PROCESS_LOOPBACK = @"VAD\Process_Loopback";

        // WASAPI stream flags
        public const uint AUDCLNT_STREAMFLAGS_LOOPBACK      = 0x00020000;
        public const uint AUDCLNT_STREAMFLAGS_EVENTCALLBACK = 0x00040000;

        // Buffer flags
        public const uint AUDCLNT_BUFFERFLAGS_SILENT      = 0x00000002;
        public const uint AUDCLNT_BUFFERFLAGS_DATA_DISCONTINUITY = 0x00000001;

        public const int  AUDCLNT_SHAREMODE_SHARED = 0;
        public const uint WAIT_OBJECT_0 = 0x00000000;
        public const uint WAIT_TIMEOUT  = 0x00000102;

        [DllImport("Mmdevapi.dll", CharSet = CharSet.Unicode)]
        public static extern int ActivateAudioInterfaceAsync(
            string deviceInterfacePath,
            ref Guid riid,
            ref PROPVARIANT activationParams,
            IActivateAudioInterfaceCompletionHandler completionHandler,
            out IActivateAudioInterfaceAsyncOperation activationOperation);

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern IntPtr CreateEventW(
            IntPtr lpEventAttributes, bool bManualReset,
            bool bInitialState, string? lpName);

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern uint WaitForSingleObject(IntPtr hHandle, uint dwMilliseconds);

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern bool CloseHandle(IntPtr hObject);

        [DllImport("ole32.dll")]
        public static extern void CoTaskMemFree(IntPtr ptr);

        // ── Window picking ────────────────────────────────────────────────────

        [StructLayout(LayoutKind.Sequential)]
        public struct POINT { public int X; public int Y; }

        [DllImport("user32.dll")]
        public static extern bool GetCursorPos(out POINT lpPoint);

        [DllImport("user32.dll")]
        public static extern IntPtr WindowFromPoint(POINT point);

        // GA_ROOT = 2 — walks up to the top-level window
        [DllImport("user32.dll")]
        public static extern IntPtr GetAncestor(IntPtr hwnd, uint gaFlags);

        [DllImport("user32.dll")]
        public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);

        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        public static extern int GetWindowText(IntPtr hWnd, System.Text.StringBuilder lpString, int nMaxCount);

        // Returns the low-order bit set if the key was pressed since the last call
        [DllImport("user32.dll")]
        public static extern short GetAsyncKeyState(int vKey);

        public const int  VK_LBUTTON = 0x01;
        public const uint GA_ROOT    = 2;
    }
}
