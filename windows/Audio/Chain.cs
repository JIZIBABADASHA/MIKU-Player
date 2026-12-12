using System;
using System.Collections.Generic;
using System.Threading;
using NAudio.Wave;

namespace Miku.Audio;

public sealed class Segment
{
    public long StartFrame;
    public Track Track;      // null = silence after the end of the queue
    public double Offset;    // seconds into the track at StartFrame
    public bool FromSeek;
}

/// <summary>
/// A short sound of the app's own (the logo's secret, wwwroot/egg.js), mixed into what the chain sends the device: in
/// exclusive mode and on ASIO nothing else in the system can sound on the DAC. Mono, at its own rate.
/// </summary>
public sealed class OverlaySound
{
    readonly float[] _data;
    readonly double _rate;
    double _pos;

    public OverlaySound(float[] data, double rate) { _data = data; _rate = rate > 0 ? rate : 48000; }

    public bool Done => _pos >= _data.Length - 1;

    /// <summary>Adds the sound to interleaved stereo frames at the chain's rate (linear interpolation; the sum kept in range).</summary>
    public void Mix(double[] work, int frames, int rate)
    {
        double step = _rate / rate, last = _data.Length - 1;
        for (int i = 0; i < frames && _pos < last; i++, _pos += step)
        {
            int k = (int)_pos;
            double v = _data[k] + (_data[k + 1] - _data[k]) * (_pos - k);
            work[2 * i] = Math.Clamp(work[2 * i] + v, -1.0, 1.0);
            work[2 * i + 1] = Math.Clamp(work[2 * i + 1] + v, -1.0, 1.0);
        }
    }
}

/// <summary>
/// The provider handed to the output device. Pulls stereo doubles from the current source,
/// switches to the pre-loaded next source sample-accurately (gapless), runs DSP and converts
/// to the exact output sample format.
/// </summary>
public sealed class PlaybackChain : IWaveProvider
{
    public WaveFormat WaveFormat { get; }
    public int Rate { get; }
    public int OutChannels { get; }
    public SampleFormat Format { get; }
    public bool Dop { get; }
    public DspProcessor Dsp { get; }

    PcmSource _current, _next;
    readonly object _lock = new();
    readonly List<Segment> _segments = new();
    long _framesOut;
    double[] _work = new double[0];
    uint _rng = 0x9E3779B9;
    public long QuantizationClips;
    public long Underruns;
    /// <summary>The sound being mixed in, if any (set by the host's overlay.play; it outlives a chain that is rebuilt).</summary>
    public static volatile OverlaySound Overlay;

    public PlaybackChain(int rate, int outChannels, SampleFormat format, bool dop, DspConfig dsp, double gain, bool asio = false)
    {
        Rate = rate; OutChannels = outChannels; Format = format; Dop = dop;
        // ASIO's converter only understands plain PCM / IEEE float headers
        WaveFormat = !asio ? Formats.Create(rate, outChannels, format)
            : format == SampleFormat.Float32 ? WaveFormat.CreateIeeeFloatWaveFormat(rate, outChannels)
            : new WaveFormat(rate, Formats.ContainerBits(format), outChannels);
        Dsp = new DspProcessor(rate, dsp, gain, dop);
    }

    public long FramesOut => Interlocked.Read(ref _framesOut);
    public PcmSource Current { get { lock (_lock) return _current; } }
    public PcmSource Next { get { lock (_lock) return _next; } }

    /// <summary>Replace what is playing (track change or seek). Old sources are returned for disposal.</summary>
    public List<PcmSource> SetSource(PcmSource src, bool fromSeek)
    {
        var dead = new List<PcmSource>();
        lock (_lock)
        {
            if (_current != null) dead.Add(_current);
            if (_next != null) dead.Add(_next);
            _current = src; _next = null;
            Dsp.ResetStage();   // a seek or another track: an extension stage's history is not this sound's
            // an end marker not heard yet belongs to what is replaced: left in, it would still raise Ended (a seek
            // or a load while an extension stage's tail plays out after the last track)
            _segments.RemoveAll(s => s.Track == null);
            _segments.Add(new Segment { StartFrame = _framesOut, Track = src.Track, Offset = src.StartOffset, FromSeek = fromSeek });
            Trim();
        }
        return dead;
    }

    public void SetNext(PcmSource src)
    {
        PcmSource old;
        lock (_lock) { old = _next; _next = src; }
        old?.Dispose();
    }

    public void ClearNext() => SetNext(null);

    /// <summary>
    /// A gapless pre-load becomes the next source only while <paramref name="current"/> still plays and
    /// <paramref name="valid"/> holds (checked under the chain's lock, so a ClearNext can't slip in between).
    /// </summary>
    public bool SetNextIf(PcmSource src, PcmSource current, Func<bool> valid)
    {
        PcmSource old;
        lock (_lock)
        {
            if (!ReferenceEquals(_current, current) || !valid()) return false;
            old = _next; _next = src;
        }
        old?.Dispose();
        return true;
    }

    void Trim()
    {
        if (_segments.Count > 16) _segments.RemoveRange(0, _segments.Count - 16);
    }

    /// <summary>Segment that is audible at the given played-frame position, and the latest one.</summary>
    public (Segment audible, Segment latest) SegmentAt(long playedFrames)
    {
        lock (_lock)
        {
            Segment audible = null;
            foreach (var s in _segments) if (s.StartFrame <= playedFrames) audible = s;
            audible ??= _segments.Count > 0 ? _segments[0] : null;
            return (audible, _segments.Count > 0 ? _segments[^1] : null);
        }
    }

    /// <summary>
    /// A load or seek has been written to the device but is not heard yet: what still plays out until it starts is the
    /// sound it replaces, not a track change.
    /// </summary>
    public bool ReplacedAfter(long playedFrames)
    {
        lock (_lock)
        {
            foreach (var s in _segments) if (s.FromSeek && s.StartFrame > playedFrames) return true;
            return false;
        }
    }

    public int Read(byte[] buffer, int offset, int count)
    {
        int frames = count / WaveFormat.BlockAlign;
        if (frames <= 0) return 0;
        if (_work.Length < frames * 2) _work = new double[frames * 2];
        var work = _work;
        int filled = 0;
        List<PcmSource> finished = null;
        lock (_lock)
        {
            while (filled < frames)
            {
                var src = _current;
                if (src == null) break;
                int got = src.Read(work, filled * 2, frames - filled);
                filled += got;
                if (filled >= frames) break;
                if (src.IsEnded)
                {
                    (finished ??= new()).Add(src);
                    if (_next != null)
                    {
                        _current = _next; _next = null;
                        _segments.Add(new Segment { StartFrame = _framesOut + filled, Track = _current.Track, Offset = _current.StartOffset });
                        Trim();
                        continue;
                    }
                    _current = null;
                    _segments.Add(new Segment { StartFrame = _framesOut + filled, Track = null });
                    break;
                }
                if (got == 0) { Underruns++; break; }
            }
        }
        // silence for whatever could not be filled
        if (filled < frames)
        {
            if (Dop) FillDopSilence(work, filled, frames);
            else Array.Clear(work, filled * 2, (frames - filled) * 2);
        }
        Dsp.Process(work, frames);
        if (Dop) StampDop(work, frames);
        // the app's own sound on top (never into DSD: a DoP stream's words must stay as they are)
        var overlay = Overlay;
        bool mixed = overlay != null && !Dop && !overlay.Done;
        if (mixed) overlay.Mix(work, frames, Rate);
        else if (overlay != null && overlay.Done) Overlay = null;
        bool dither = (!Dsp.Unchanged || mixed) && (Format == SampleFormat.Int16 || Format == SampleFormat.Int24 || Format == SampleFormat.Int32Valid24);
        Convert(work, frames, buffer, offset, dither);
        Interlocked.Add(ref _framesOut, frames);
        if (finished != null)
            foreach (var f in finished) ThreadPool.QueueUserWorkItem(_ => f.Dispose());
        return frames * WaveFormat.BlockAlign;
    }

    /// <summary>DSD silence (0x69 pattern); its DoP markers are set by StampDop.</summary>
    static void FillDopSilence(double[] work, int from, int to)
    {
        double v = DopSource.ToDouble(0x05, 0x69, 0x69);
        for (int f = from; f < to; f++) { work[2 * f] = v; work[2 * f + 1] = v; }
    }

    bool _dopFa;   // the marker of the next DoP frame: 0x05, 0xFA, 0x05 … across the whole stream
    /// <summary>
    /// DoP: one marker sequence for the whole stream. Each source and the silence started their own at 0x05, so at a
    /// seek, a gapless join after an odd number of frames or an underrun the same marker came twice, and the DAC took
    /// those frames for PCM (a click, or a burst of noise) until the pattern was back. The 16 DSD bits stay as they are.
    /// </summary>
    void StampDop(double[] work, int frames)
    {
        for (int f = 0; f < frames; f++)
        {
            int marker = _dopFa ? 0xFA : 0x05;
            _dopFa = !_dopFa;
            int l = (int)Math.Round(work[2 * f] * 8388608.0) & 0xFFFF, r = (int)Math.Round(work[2 * f + 1] * 8388608.0) & 0xFFFF;
            work[2 * f] = DopSource.ToDouble(marker, l >> 8, l & 0xFF);
            work[2 * f + 1] = DopSource.ToDouble(marker, r >> 8, r & 0xFF);
        }
    }

    double Tpdf(double lsb)
    {
        _rng ^= _rng << 13; _rng ^= _rng >> 17; _rng ^= _rng << 5;
        double a = _rng / 4294967296.0;
        _rng ^= _rng << 13; _rng ^= _rng >> 17; _rng ^= _rng << 5;
        double b = _rng / 4294967296.0;
        return (a - b) * lsb;
    }

    unsafe void Convert(double[] work, int frames, byte[] buffer, int offset, bool dither)
    {
        int outCh = OutChannels;
        fixed (byte* basePtr = &buffer[offset])
        {
            switch (Format)
            {
                case SampleFormat.Int16:
                {
                    short* p = (short*)basePtr;
                    for (int f = 0; f < frames; f++)
                    {
                        for (int c = 0; c < outCh; c++)
                        {
                            double x = c < 2 ? work[2 * f + c] : 0;
                            if (x > 1 || x < -1) QuantizationClips++;
                            if (dither) x += Tpdf(1.0 / 32768);
                            double v = Math.Round(x * 32768.0);
                            p[f * outCh + c] = (short)(v > 32767 ? 32767 : v < -32768 ? -32768 : v);
                        }
                    }
                    break;
                }
                case SampleFormat.Int24:
                {
                    byte* p = basePtr;
                    for (int f = 0; f < frames; f++)
                    {
                        for (int c = 0; c < outCh; c++)
                        {
                            double x = c < 2 ? work[2 * f + c] : 0;
                            if (x > 1 || x < -1) QuantizationClips++;
                            if (dither) x += Tpdf(1.0 / 8388608);
                            double v = Math.Round(x * 8388608.0);
                            int i = (int)(v > 8388607 ? 8388607 : v < -8388608 ? -8388608 : v);
                            p[0] = (byte)i; p[1] = (byte)(i >> 8); p[2] = (byte)(i >> 16);
                            p += 3;
                        }
                    }
                    break;
                }
                case SampleFormat.Int32Valid24:
                {
                    int* p = (int*)basePtr;
                    for (int f = 0; f < frames; f++)
                    {
                        for (int c = 0; c < outCh; c++)
                        {
                            double x = c < 2 ? work[2 * f + c] : 0;
                            if (x > 1 || x < -1) QuantizationClips++;
                            if (dither) x += Tpdf(1.0 / 8388608);
                            double v = Math.Round(x * 8388608.0);
                            int i = (int)(v > 8388607 ? 8388607 : v < -8388608 ? -8388608 : v);
                            p[f * outCh + c] = i << 8;
                        }
                    }
                    break;
                }
                case SampleFormat.Int32:
                {
                    int* p = (int*)basePtr;
                    for (int f = 0; f < frames; f++)
                    {
                        for (int c = 0; c < outCh; c++)
                        {
                            double x = c < 2 ? work[2 * f + c] : 0;
                            if (x > 1 || x < -1) QuantizationClips++;
                            double v = Math.Round(x * 2147483648.0);
                            p[f * outCh + c] = (int)(v > 2147483647.0 ? 2147483647.0 : v < -2147483648.0 ? -2147483648.0 : v);
                        }
                    }
                    break;
                }
                default:
                {
                    float* p = (float*)basePtr;
                    for (int f = 0; f < frames; f++)
                        for (int c = 0; c < outCh; c++)
                            p[f * outCh + c] = c < 2 ? (float)work[2 * f + c] : 0f;
                    break;
                }
            }
        }
    }

    public void DisposeSources()
    {
        lock (_lock)
        {
            _current?.Dispose(); _next?.Dispose();
            _current = null; _next = null;
        }
        Dsp.Dispose();   // (the output has stopped: nothing calls Process any more)
    }
}
