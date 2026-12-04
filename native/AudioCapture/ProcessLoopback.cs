using System;
using System.IO;
using System.Runtime.InteropServices;
using System.Threading;

namespace AudioCapture
{
    // Captures audio from a specific process via WASAPI process loopback
    // and writes signed 16-bit LE PCM (48 kHz, 2 ch) to a Stream.
    //
    // Requires Windows 10 build 20348 or Windows 11.
    internal sealed class ProcessLoopback : IDisposable
    {
        private IAudioClient?        _client;
        private IAudioCaptureClient? _captureClient;
        private IntPtr               _formatPtr;    // CoTaskMem-allocated
        private IntPtr               _eventHandle;
        private Thread?              _thread;
        private CancellationTokenSource _cts = new();

        // Describes the mix format returned by GetMixFormat
        private bool   _isFloat;       // true = float32, false = int16

        // Linear gain applied in float before the 16-bit conversion. Used with
        // "quiet on this PC": the app's mixer volume is turned far down so the
        // host doesn't hear it twice, and this restores the level losslessly.
        public float Gain = 1f;
        private float _bufGain = 1f;   // Gain, lowered for a buffer that would clip
        private int    _srcChannels;
        private int    _srcSampleRate;
        private int    _srcBytesPerFrame;

        // When false (default), the per-sample diagnostic scan, 3-second diag
        // line, and one-shot hex dump are skipped entirely — no wasted work on
        // the hot path and a clean console. Node sets this only when DEBUG_AUDIO.
        public bool Verbose { get; set; }

        // Diagnostic counters — reset every 3 seconds
        private int   _diagTotal;
        private int   _diagSilent;
        private float _diagPeakReal;   // peak amplitude ignoring SILENT flag
        private float _diagPeakFlagged; // peak amplitude of SILENT-flagged frames
        private DateTime _diagNext = DateTime.UtcNow.AddSeconds(3);
        private bool  _hexDumped;

        public void Initialize(int pid, bool excludeTree)
        {
            var activationParams = new AUDIOCLIENT_ACTIVATION_PARAMS
            {
                ActivationType = AUDIOCLIENT_ACTIVATION_TYPE.PROCESS_LOOPBACK,
                ProcessLoopbackParams = new AUDIOCLIENT_PROCESS_LOOPBACK_PARAMS
                {
                    TargetProcessId   = (uint)pid,
                    ProcessLoopbackMode = excludeTree
                        ? PROCESS_LOOPBACK_MODE.EXCLUDE_TARGET_PROCESS_TREE
                        : PROCESS_LOOPBACK_MODE.INCLUDE_TARGET_PROCESS_TREE
                }
            };

            // Marshal params to unmanaged memory for PROPVARIANT blob
            int paramsSize = Marshal.SizeOf<AUDIOCLIENT_ACTIVATION_PARAMS>();
            IntPtr paramsPtr = Marshal.AllocHGlobal(paramsSize);
            try
            {
                Marshal.StructureToPtr(activationParams, paramsPtr, false);

                var propVariant = new PROPVARIANT
                {
                    vt           = NativeMethods.VT_BLOB,
                    blobCbSize   = (uint)paramsSize,
                    blobPBlobData = paramsPtr
                };

                var handler = new CompletionHandler();
                var audioClientIid = typeof(IAudioClient).GUID;

                // Keep asyncOp alive until WaitForCompletion returns so the GC
                // cannot release it before the OS fires the callback.
                int hr = NativeMethods.ActivateAudioInterfaceAsync(
                    NativeMethods.VIRTUAL_AUDIO_DEVICE_PROCESS_LOOPBACK,
                    ref audioClientIid,
                    ref propVariant,
                    handler,
                    out var asyncOp);

                if (hr != 0)
                    throw new InvalidOperationException(
                        $"ActivateAudioInterfaceAsync failed: 0x{hr:X8}");

                // Blocks until the async activation completes (usually <100ms)
                _client = handler.WaitForCompletion();
                GC.KeepAlive(asyncOp);
            }
            finally
            {
                Marshal.FreeHGlobal(paramsPtr);
            }

            SetupCapture();
        }

        // Candidate formats to try for Initialize, in preference order.
        // The process loopback virtual device does not expose GetMixFormat,
        // so we probe formats until one is accepted.
        private static readonly (bool isFloat, int sampleRate, int channels)[] FormatCandidates =
        [
            (true,  48000, 2),
            (true,  44100, 2),
            (false, 48000, 2),
            (false, 44100, 2),
        ];

        private void SetupCapture()
        {
            _eventHandle = NativeMethods.CreateEventW(IntPtr.Zero, false, false, null);
            if (_eventHandle == IntPtr.Zero)
                throw new InvalidOperationException("Failed to create event handle.");

            var sessionGuid = Guid.Empty;
            int hr;
            bool initialized = false;

            foreach (var (isFloat, sampleRate, channels) in FormatCandidates)
            {
                _formatPtr = AllocFormat(isFloat, sampleRate, channels);

                // Initialize BEFORE SetEventHandle (MSDN requirement).
                // AUDCLNT_STREAMFLAGS_LOOPBACK is required for process loopback
                // per the official Microsoft ApplicationLoopback SDK sample.
                hr = _client!.Initialize(
                    NativeMethods.AUDCLNT_SHAREMODE_SHARED,
                    NativeMethods.AUDCLNT_STREAMFLAGS_LOOPBACK | NativeMethods.AUDCLNT_STREAMFLAGS_EVENTCALLBACK,
                    0, 0,
                    _formatPtr, ref sessionGuid);

                if (hr == 0)
                {
                    _isFloat          = isFloat;
                    _srcChannels      = channels;
                    _srcSampleRate    = sampleRate;
                    _srcBytesPerFrame = channels * (isFloat ? 4 : 2);
                    initialized       = true;
                    Console.Error.WriteLine(
                        $"STATUS: Initialized with {(isFloat ? "float32" : "int16")} " +
                        $"{sampleRate} Hz {channels}ch");
                    break;
                }

                // Free and try next format
                Marshal.FreeHGlobal(_formatPtr);
                _formatPtr = IntPtr.Zero;
                Console.Error.WriteLine(
                    $"STATUS: Format {(isFloat ? "float32" : "int16")} {sampleRate} Hz rejected: 0x{hr:X8}");
            }

            if (!initialized)
                throw new InvalidOperationException(
                    "IAudioClient.Initialize failed for all candidate formats. " +
                    "The target process may be sandboxed or not producing audio.");

            hr = _client!.SetEventHandle(_eventHandle);
            if (hr != 0) throw new InvalidOperationException($"SetEventHandle failed: 0x{hr:X8}");

            var captureClientIid = typeof(IAudioCaptureClient).GUID;
            hr = _client.GetService(ref captureClientIid, out object captureObj);
            if (hr != 0) throw new InvalidOperationException($"GetService(IAudioCaptureClient) failed: 0x{hr:X8}");
            _captureClient = (IAudioCaptureClient)captureObj;
        }

        // Allocates a WAVEFORMATEXTENSIBLE in unmanaged heap memory.
        // Caller is responsible for freeing with Marshal.FreeHGlobal.
        private static IntPtr AllocFormat(bool isFloat, int sampleRate, int channels)
        {
            int bytesPerSample = isFloat ? 4 : 2;
            int blockAlign     = channels * bytesPerSample;

            var wfx = new WAVEFORMATEXTENSIBLE
            {
                Format = new WAVEFORMATEX
                {
                    wFormatTag      = WaveFormatTags.WAVE_FORMAT_EXTENSIBLE,
                    nChannels       = (ushort)channels,
                    nSamplesPerSec  = (uint)sampleRate,
                    wBitsPerSample  = (ushort)(bytesPerSample * 8),
                    nBlockAlign     = (ushort)blockAlign,
                    nAvgBytesPerSec = (uint)(sampleRate * blockAlign),
                    cbSize          = 22, // sizeof(WAVEFORMATEXTENSIBLE) - sizeof(WAVEFORMATEX)
                },
                wValidBitsPerSample = (ushort)(bytesPerSample * 8),
                dwChannelMask       = channels == 2 ? 3u : 4u, // FL+FR or FC
                SubFormat           = isFloat
                    ? KsDataFormat.SUBTYPE_IEEE_FLOAT
                    : KsDataFormat.SUBTYPE_PCM,
            };

            int size = Marshal.SizeOf<WAVEFORMATEXTENSIBLE>();
            IntPtr ptr = Marshal.AllocHGlobal(size);
            Marshal.StructureToPtr(wfx, ptr, false);
            return ptr;
        }

        // Starts capture on a background thread; writes PCM to `sink`.
        public void Start(Stream sink)
        {
            _cts = new CancellationTokenSource();
            int hr = _client!.Start();
            Marshal.ThrowExceptionForHR(hr);

            _thread = new Thread(() => CaptureLoop(sink, _cts.Token))
            {
                IsBackground = true,
                Name = "WasapiCapture"
            };
            _thread.Start();
        }

        public void Stop()
        {
            _cts.Cancel();
            _thread?.Join(TimeSpan.FromSeconds(3));
            _client?.Stop();
        }

        private void CaptureLoop(Stream sink, CancellationToken ct)
        {
            // Simple linear resampler state for 44.1 → 48 kHz
            bool needResample = _srcSampleRate == 44100;
            double resampleRatio = needResample ? 48000.0 / 44100.0 : 1.0;
            double resamplePos   = 0.0;

            // Working buffers
            short[] prevFrame = new short[2]; // for interpolation

            while (!ct.IsCancellationRequested)
            {
                uint waitResult = NativeMethods.WaitForSingleObject(_eventHandle, 500);
                if (waitResult == NativeMethods.WAIT_TIMEOUT)
                    continue;
                if (waitResult != NativeMethods.WAIT_OBJECT_0)
                    break;

                DrainBuffer(sink, needResample, resampleRatio, ref resamplePos, prevFrame, ct);
            }
        }

        private unsafe void DrainBuffer(
            Stream sink, bool needResample, double ratio,
            ref double pos, short[] prev, CancellationToken ct)
        {
            while (!ct.IsCancellationRequested)
            {
                int hr = _captureClient!.GetNextPacketSize(out uint packetFrames);
                if (hr != 0 || packetFrames == 0) break;

                hr = _captureClient.GetBuffer(
                    out IntPtr dataPtr, out uint numFrames,
                    out uint flags, out _, out _);
                if (hr != 0) break;

                bool silent = (flags & NativeMethods.AUDCLNT_BUFFERFLAGS_SILENT) != 0;

                // Diagnostic: sample peak amplitude before honouring the SILENT flag.
                // Skipped unless --verbose so we don't scan every sample on the hot path.
                if (Verbose)
                    DiagSample(dataPtr, numFrames, silent, flags);
                if (!silent) PrepareGain(dataPtr, numFrames);

                if (!needResample)
                {
                    // Fast path: 48 kHz source, no resampling
                    byte[] pcm = silent
                        ? new byte[numFrames * 2 * sizeof(short)]
                        : ConvertFrames(dataPtr, numFrames, silent);
                    sink.Write(pcm, 0, pcm.Length);
                }
                else
                {
                    // Slow path: 44100 → 48000 linear interpolation
                    byte[] pcm = ResampleFrames(
                        dataPtr, numFrames, silent, ratio, ref pos, prev);
                    sink.Write(pcm, 0, pcm.Length);
                }

                sink.Flush();
                _captureClient.ReleaseBuffer(numFrames);
            }
        }

        // Converts source frames to s16le stereo without resampling.
        private unsafe byte[] ConvertFrames(IntPtr dataPtr, uint numFrames, bool silent)
        {
            int outBytes = (int)numFrames * 2 * sizeof(short);
            byte[] output = new byte[outBytes];

            if (silent)
                return output;

            byte* src = (byte*)dataPtr.ToPointer();
            int srcChannels = _srcChannels;

            fixed (byte* dst = output)
            {
                short* dstS16 = (short*)dst;
                for (int f = 0; f < (int)numFrames; f++)
                {
                    short L, R;
                    ReadStereoFrame(src, f, srcChannels, out L, out R);
                    dstS16[f * 2]     = L;
                    dstS16[f * 2 + 1] = R;
                }
            }
            return output;
        }

        // Resamples 44100 → 48000 with linear interpolation while converting format.
        private unsafe byte[] ResampleFrames(
            IntPtr dataPtr, uint numFrames, bool silent,
            double ratio, ref double pos, short[] prev)
        {
            if (numFrames == 0) return Array.Empty<byte>();

            byte* src = silent ? null : (byte*)dataPtr.ToPointer();

            // Read all source frames into a short buffer first
            short[] srcL = new short[numFrames];
            short[] srcR = new short[numFrames];
            for (int f = 0; f < (int)numFrames; f++)
            {
                if (silent) { srcL[f] = 0; srcR[f] = 0; }
                else ReadStereoFrame(src, f, _srcChannels, out srcL[f], out srcR[f]);
            }

            // Estimate output frame count
            int estimatedOut = (int)Math.Ceiling(numFrames * ratio) + 2;
            byte[] output = new byte[estimatedOut * 2 * sizeof(short)];
            int written = 0;

            fixed (byte* dst = output)
            {
                short* dstS16 = (short*)dst;
                while (pos < numFrames)
                {
                    int   lo  = (int)pos;
                    float frac = (float)(pos - lo);
                    int   hi  = lo + 1;

                    short lL = lo < (int)numFrames ? srcL[lo] : prev[0];
                    short lR = lo < (int)numFrames ? srcR[lo] : prev[1];
                    short hL = hi < (int)numFrames ? srcL[hi] : (lo < (int)numFrames ? srcL[lo] : prev[0]);
                    short hR = hi < (int)numFrames ? srcR[hi] : (lo < (int)numFrames ? srcR[lo] : prev[1]);

                    dstS16[written * 2]     = Lerp(lL, hL, frac);
                    dstS16[written * 2 + 1] = Lerp(lR, hR, frac);
                    written++;
                    pos += 1.0 / ratio;

                    if (written * 2 * sizeof(short) >= output.Length)
                    {
                        // Grow buffer
                        Array.Resize(ref output, output.Length + 64 * 2 * sizeof(short));
                    }
                }
            }

            // Save last frame for cross-buffer interpolation
            if (numFrames > 0)
            {
                prev[0] = srcL[numFrames - 1];
                prev[1] = srcR[numFrames - 1];
            }
            pos -= numFrames;

            int finalBytes = written * 2 * sizeof(short);
            if (finalBytes < output.Length)
                Array.Resize(ref output, finalBytes);
            return output;
        }

        private static short Lerp(short a, short b, float t)
            => (short)(a + (int)((b - a) * t));

        // Reads one stereo frame from the source buffer, handling mono/multi-channel
        // and float32/int16 formats.
        private unsafe void ReadStereoFrame(
            byte* src, int frame, int channels, out short L, out short R)
        {
            if (_isFloat)
            {
                float* fSrc = (float*)src + frame * channels;
                float fL = fSrc[0] * _bufGain;
                float fR = (channels >= 2 ? fSrc[1] : fSrc[0]) * _bufGain;
                L = FloatToS16(fL);
                R = FloatToS16(fR);
            }
            else
            {
                short* sSrc = (short*)src + frame * channels;
                L = sSrc[0];
                R = channels >= 2 ? sSrc[1] : L;
            }
        }

        // With a large Gain (the app turned far down in the mixer), a session
        // that is briefly NOT turned down (a new browser tab, before the duck
        // loop catches it) would be multiplied into a full-scale blast. Such a
        // buffer is scaled to peak at 0 dBFS instead; the bot's limiter does
        // the rest.
        private unsafe void PrepareGain(IntPtr dataPtr, uint numFrames)
        {
            _bufGain = Gain;
            if (!_isFloat || Gain <= 1f) return;
            float* p = (float*)dataPtr.ToPointer();
            long n = (long)numFrames * _srcChannels;
            float peak = 0f;
            for (long i = 0; i < n; i++) { float a = p[i] < 0 ? -p[i] : p[i]; if (a > peak) peak = a; }
            if (peak * Gain > 1f) _bufGain = 1f / peak;
        }

        private static short FloatToS16(float f)
        {
            int v = (int)(f * 32767f);
            if (v > 32767)  v = 32767;
            if (v < -32768) v = -32768;
            return (short)v;
        }

        private unsafe void DiagSample(IntPtr dataPtr, uint numFrames, bool silent, uint flags)
        {
            _diagTotal += (int)numFrames;
            if (silent) _diagSilent += (int)numFrames;

            // Read raw peak regardless of silent flag so we can see if real data is there
            if (dataPtr != IntPtr.Zero && numFrames > 0)
            {
                float peak = 0f;
                if (_isFloat)
                {
                    float* p = (float*)dataPtr.ToPointer();
                    int samples = (int)numFrames * _srcChannels;
                    for (int i = 0; i < samples; i++)
                    {
                        float a = Math.Abs(p[i]);
                        if (a > peak) peak = a;
                    }
                }
                else
                {
                    short* p = (short*)dataPtr.ToPointer();
                    int samples = (int)numFrames * _srcChannels;
                    for (int i = 0; i < samples; i++)
                    {
                        float a = Math.Abs(p[i]) / 32768f;
                        if (a > peak) peak = a;
                    }
                }

                if (silent) { if (peak > _diagPeakFlagged) _diagPeakFlagged = peak; }
                else        { if (peak > _diagPeakReal)    _diagPeakReal    = peak; }
            }

            // One-shot hex dump of the first buffer so we can see raw bytes
            if (!_hexDumped && dataPtr != IntPtr.Zero && numFrames > 0)
            {
                _hexDumped = true;
                byte* raw = (byte*)dataPtr.ToPointer();
                int dumpBytes = Math.Min(32, (int)numFrames * _srcBytesPerFrame);
                var sb = new System.Text.StringBuilder($"hex[flags=0x{flags:X2} ptr=0x{dataPtr:X}]: ");
                for (int i = 0; i < dumpBytes; i++)
                    sb.Append(raw[i].ToString("X2")).Append(' ');
                Console.Error.WriteLine($"STATUS: {sb}");
            }

            var now = DateTime.UtcNow;
            if (now >= _diagNext)
            {
                int pct = _diagTotal > 0 ? (int)(100.0 * _diagSilent / _diagTotal) : 0;
                Console.Error.WriteLine(
                    $"STATUS: diag | frames={_diagTotal} silent={pct}% " +
                    $"| peak_real={_diagPeakReal:F4} peak_flagged={_diagPeakFlagged:F4}");
                _diagTotal = 0; _diagSilent = 0;
                _diagPeakReal = 0; _diagPeakFlagged = 0;
                _diagNext = now.AddSeconds(3);
            }
        }

        public void Dispose()
        {
            Stop();
            if (_formatPtr != IntPtr.Zero)
            {
                Marshal.FreeHGlobal(_formatPtr);
                _formatPtr = IntPtr.Zero;
            }
            if (_eventHandle != IntPtr.Zero)
            {
                NativeMethods.CloseHandle(_eventHandle);
                _eventHandle = IntPtr.Zero;
            }
            if (_client != null)
            {
                Marshal.ReleaseComObject(_client);
                _client = null;
            }
            if (_captureClient != null)
            {
                Marshal.ReleaseComObject(_captureClient);
                _captureClient = null;
            }
        }
    }

    // COM completion handler — marshalled as a COM object into the OS callback
    [ClassInterface(ClassInterfaceType.None)]
    internal sealed class CompletionHandler : IActivateAudioInterfaceCompletionHandler, IAgileObject
    {
        private readonly ManualResetEventSlim _done = new(false);
        private IAudioClient? _result;
        private Exception?    _error;

        public void ActivateCompleted(IActivateAudioInterfaceAsyncOperation op)
        {
            try
            {
                op.GetActivateResult(out int hr, out object intf);
                if (hr != 0)
                    _error = new Exception(
                        $"Audio interface activation failed: 0x{hr:X8} — " +
                        (Marshal.GetExceptionForHR(hr)?.Message ?? "unknown error"));
                else
                    _result = (IAudioClient)intf;
            }
            catch (Exception ex)
            {
                _error = ex;
            }
            finally
            {
                _done.Set();
            }
        }

        // Blocks the calling thread until the OS fires ActivateCompleted.
        public IAudioClient WaitForCompletion(int timeoutMs = 5000)
        {
            if (!_done.Wait(timeoutMs))
                throw new TimeoutException("Audio interface activation timed out.");
            if (_error != null)
                throw _error;
            return _result!;
        }
    }
}
