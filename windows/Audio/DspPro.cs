using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;

namespace Miku.Audio;

/* The heavier ("pro") DSP stages: convolution with an impulse response (room / speaker / headphone correction), the
 * linear-phase EQ (the EQ's curve as a symmetric FIR, run by the same convolver) and a three-band compressor.
 * Ported line for line to mac/native/audio.mm, mac/app/engine/dsp-worklet.js and Daphne's dsp::Pro: keep them alike. */

/// <summary>In-place radix-2 complex FFT on separate re / im arrays.</summary>
public static class Fft
{
    static readonly Dictionary<int, (double[] cos, double[] sin, int[] rev)> s_tables = new();

    static (double[] cos, double[] sin, int[] rev) Tables(int n)
    {
        lock (s_tables)
        {
            if (s_tables.TryGetValue(n, out var t)) return t;
            var c = new double[n / 2]; var s = new double[n / 2]; var rev = new int[n];
            for (int i = 0; i < n / 2; i++) { c[i] = Math.Cos(2 * Math.PI * i / n); s[i] = Math.Sin(2 * Math.PI * i / n); }
            int bits = 0; while ((1 << bits) < n) bits++;
            for (int i = 0; i < n; i++) { int r = 0; for (int b = 0; b < bits; b++) r |= ((i >> b) & 1) << (bits - 1 - b); rev[i] = r; }
            t = (c, s, rev);
            s_tables[n] = t;
            return t;
        }
    }

    /// <summary>Prepares the tables for size n (call off the audio thread).</summary>
    public static void Prepare(int n) => Tables(n);

    /// <summary>Forward (inverse = false: e^-i) or inverse (e^+i, not scaled) transform.</summary>
    public static void Transform(double[] re, double[] im, int n, bool inverse)
    {
        var (cs, sn, rev) = Tables(n);
        for (int i = 0; i < n; i++)
        {
            int j = rev[i];
            if (j > i) { (re[i], re[j]) = (re[j], re[i]); (im[i], im[j]) = (im[j], im[i]); }
        }
        double sign = inverse ? 1 : -1;
        for (int size = 2; size <= n; size <<= 1)
        {
            int half = size >> 1, step = n / size;
            for (int start = 0; start < n; start += size)
                for (int k = 0; k < half; k++)
                {
                    double wr = cs[k * step], wi = sign * sn[k * step];
                    int a = start + k, b = a + half;
                    double tr = re[b] * wr - im[b] * wi, ti = re[b] * wi + im[b] * wr;
                    re[b] = re[a] - tr; im[b] = im[a] - ti;
                    re[a] += tr; im[a] += ti;
                }
        }
    }
}

/// <summary>A stereo FIR ready for the partitioned convolver: P partitions of B taps, each as a 2B-point half spectrum.</summary>
public sealed class ConvKernel
{
    public int B, P, Latency;          // block size, partitions, delay in frames (the block, plus the linear-phase EQ's half length)
    public double[] HLr, HLi, HRr, HRi; // [p * (B + 1) + k]
    public string Key = "";            // what it was built from (to keep the convolver's history when only that changes)

    /// <summary>Block size for a rate: ~10 ms, a power of two.</summary>
    public static int BlockFor(int rate) { int b = 256; while (b < rate / 100) b <<= 1; return b; }

    public static ConvKernel FromTaps(double[] l, double[] r, int rate, int extraLatency)
    {
        // ~10 ms blocks, larger for long kernels so there are at most 32 partitions: the cost per frame follows the
        // partition count, and a long kernel (a room correction) already brings its own delay
        int len = Math.Max(l.Length, r.Length), B = BlockFor(rate);
        while (B * 32 < len && B < 16384) B <<= 1;
        int N = 2 * B;
        int P = Math.Max(1, (len + B - 1) / B);
        var k = new ConvKernel { B = B, P = P, Latency = B + extraLatency };
        k.HLr = new double[P * (B + 1)]; k.HLi = new double[P * (B + 1)];
        k.HRr = new double[P * (B + 1)]; k.HRi = new double[P * (B + 1)];
        Fft.Prepare(N);
        var re = new double[N]; var im = new double[N];
        for (int p = 0; p < P; p++)
        {
            Array.Clear(re); Array.Clear(im);
            // both channels in one transform: L real, R imaginary
            for (int i = 0; i < B; i++)
            {
                int t = p * B + i;
                re[i] = t < l.Length ? l[t] : 0;
                im[i] = t < r.Length ? r[t] : 0;
            }
            Fft.Transform(re, im, N, false);
            for (int i = 0; i <= B; i++)
            {
                int j = (N - i) & (N - 1);
                // X_L = (Z[k] + conj Z[N-k]) / 2, X_R = (Z[k] - conj Z[N-k]) / 2i
                k.HLr[p * (B + 1) + i] = (re[i] + re[j]) * 0.5; k.HLi[p * (B + 1) + i] = (im[i] - im[j]) * 0.5;
                k.HRr[p * (B + 1) + i] = (im[i] + im[j]) * 0.5; k.HRi[p * (B + 1) + i] = (re[j] - re[i]) * 0.5;
            }
        }
        return k;
    }

    /// <summary>Linear convolution of a and b (FFT).</summary>
    public static double[] Convolve(double[] a, double[] b, int maxLen)
    {
        int len = Math.Min(maxLen, a.Length + b.Length - 1), n = 1;
        while (n < a.Length + b.Length) n <<= 1;
        var ar = new double[n]; var ai = new double[n]; var br = new double[n]; var bi = new double[n];
        Array.Copy(a, ar, a.Length); Array.Copy(b, br, b.Length);
        Fft.Transform(ar, ai, n, false); Fft.Transform(br, bi, n, false);
        for (int i = 0; i < n; i++) { double r = ar[i] * br[i] - ai[i] * bi[i], m = ar[i] * bi[i] + ai[i] * br[i]; ar[i] = r; ai[i] = m; }
        Fft.Transform(ar, ai, n, true);
        var o = new double[len];
        for (int i = 0; i < len; i++) o[i] = ar[i] / n;
        return o;
    }

    /// <summary>The EQ curve (product of the filters' magnitudes) as a linear-phase FIR of n taps (latency n / 2).</summary>
    public static double[] LinearPhase(Func<double, double> magnitude, int rate, int n)
    {
        var re = new double[n]; var im = new double[n];
        for (int i = 0; i <= n / 2; i++)
        {
            double f = (double)i * rate / n, m = magnitude(Math.Max(f, 0.5));
            re[i] = m;
            if (i > 0 && i < n / 2) re[n - i] = m;
        }
        Fft.Transform(re, im, n, true);
        var h = new double[n];
        for (int i = 0; i < n; i++)
        {
            double v = re[(i + n / 2) % n] / n;                                    // centred
            double w = 0.42 - 0.5 * Math.Cos(2 * Math.PI * i / (n - 1)) + 0.08 * Math.Cos(4 * Math.PI * i / (n - 1));   // Blackman
            h[i] = v * w;
        }
        return h;
    }

    /// <summary>Largest gain of an FIR's frequency response, in dB.</summary>
    public static double PeakDb(double[] h)
    {
        int n = 1; while (n < h.Length) n <<= 1; n = Math.Max(n, 1024) * 2;
        var re = new double[n]; var im = new double[n];
        Array.Copy(h, re, h.Length);
        Fft.Transform(re, im, n, false);
        double max = 0;
        for (int i = 0; i <= n / 2; i++) max = Math.Max(max, re[i] * re[i] + im[i] * im[i]);
        return 10 * Math.Log10(max + 1e-30);
    }

    /// <summary>Taps of the linear-phase EQ for a rate: ~0.34 s (16384 at 48 kHz), a power of two.</summary>
    public static int LinearPhaseTaps(int rate) { int n = 4096; while (n < rate / 3) n <<= 1; return Math.Min(n, 131072); }
    public const int MaxTaps = 1 << 18;
}

/// <summary>Impulse responses read from .wav files (PCM 16 / 24 / 32-bit, float 32 / 64), resampled and cached.</summary>
public static class ImpulseResponse
{
    static readonly Dictionary<string, (double[] l, double[] r)> s_cache = new();

    /// <summary>Left / right taps at `rate`, or null when the file cannot be read.</summary>
    public static (double[] l, double[] r)? Load(string path, int rate)
    {
        if (string.IsNullOrEmpty(path)) return null;
        string key;
        try { key = path + "|" + File.GetLastWriteTimeUtc(path).Ticks + "|" + rate; }
        catch { return null; }
        lock (s_cache) if (s_cache.TryGetValue(key, out var hit)) return hit;
        try
        {
            var (ch, srcRate) = ReadWav(File.ReadAllBytes(path));
            if (ch == null || ch.Length == 0 || ch[0].Length == 0) return null;
            var l = ch[0]; var r = ch.Length > 1 ? ch[1] : ch[0];
            if (srcRate != rate) { l = Resample(l, srcRate, rate); r = ch.Length > 1 ? Resample(r, srcRate, rate) : l; }
            if (l.Length > ConvKernel.MaxTaps) { Array.Resize(ref l, ConvKernel.MaxTaps); }
            if (r.Length > ConvKernel.MaxTaps) { Array.Resize(ref r, ConvKernel.MaxTaps); }
            var v = (l, r);
            lock (s_cache) { if (s_cache.Count > 8) s_cache.Clear(); s_cache[key] = v; }
            return v;
        }
        catch (Exception ex) { Log.Error("IR " + path, ex); return null; }
    }

    /// <summary>Channels as doubles (±1.0) and the rate, from a RIFF / RF64 WAVE file.</summary>
    public static (double[][] ch, int rate) ReadWav(byte[] b)
    {
        if (b.Length < 12 || (b[0] != 'R' && b[0] != 'r') || b[8] != 'W') return (null, 0);
        int pos = 12, fmt = 0, chans = 0, rate = 0, bits = 0;
        while (pos + 8 <= b.Length)
        {
            string id = System.Text.Encoding.ASCII.GetString(b, pos, 4);
            long size = BitConverter.ToUInt32(b, pos + 4);
            int body = pos + 8;
            if (id == "fmt ")
            {
                fmt = BitConverter.ToUInt16(b, body); chans = BitConverter.ToUInt16(b, body + 2);
                rate = BitConverter.ToInt32(b, body + 4); bits = BitConverter.ToUInt16(b, body + 14);
                if (fmt == 0xFFFE && size >= 40) fmt = BitConverter.ToUInt16(b, body + 24);   // WAVE_FORMAT_EXTENSIBLE: the sub-format
            }
            else if (id == "data")
            {
                if (chans <= 0 || bits <= 0) return (null, 0);
                long avail = Math.Min(size == 0xFFFFFFFF ? b.Length - body : size, b.Length - body);
                int bps = bits / 8, frames = (int)(avail / (bps * chans));
                frames = Math.Min(frames, 4 * ConvKernel.MaxTaps);
                var ch = new double[Math.Min(chans, 2)][];
                for (int c = 0; c < ch.Length; c++) ch[c] = new double[frames];
                for (int f = 0; f < frames; f++)
                    for (int c = 0; c < ch.Length; c++)
                    {
                        int o = body + (f * chans + c) * bps;
                        ch[c][f] = (fmt, bits) switch
                        {
                            (3, 32) => BitConverter.ToSingle(b, o),
                            (3, 64) => BitConverter.ToDouble(b, o),
                            (_, 16) => BitConverter.ToInt16(b, o) / 32768.0,
                            (_, 24) => ((b[o] | (b[o + 1] << 8) | (b[o + 2] << 16)) << 8 >> 8) / 8388608.0,
                            (_, 32) => BitConverter.ToInt32(b, o) / 2147483648.0,
                            (_, 8) => (b[o] - 128) / 128.0,
                            _ => 0,
                        };
                    }
                return (ch, rate);
            }
            pos = body + (int)size + (int)(size & 1);
        }
        return (null, 0);
    }

    /// <summary>Windowed-sinc resampling of an impulse response (offline, once per file and rate); its gain is kept.</summary>
    public static double[] Resample(double[] x, int from, int to)
    {
        if (from <= 0 || to <= 0 || from == to) return x;
        double ratio = (double)to / from, cut = Math.Min(1.0, ratio);
        int half = 32;
        // starts half a kernel early, so a response that starts at its first sample keeps the whole kernel
        int D = (int)Math.Ceiling(half * ratio);
        int n = (int)Math.Ceiling(x.Length * ratio) + 2 * D;
        var y = new double[n];
        for (int i = 0; i < n; i++)
        {
            double t = (i - D) / ratio;
            int c = (int)Math.Floor(t);
            double acc = 0, wsum = 0;
            for (int k = c - half + 1; k <= c + half; k++)
            {
                double d = t - k, s = d == 0 ? 1 : Math.Sin(Math.PI * d * cut) / (Math.PI * d * cut);
                double w = 0.5 + 0.5 * Math.Cos(Math.PI * d / half);
                wsum += s * w * cut;   // the whole kernel's, also past the ends (zeros there)
                if (k >= 0 && k < x.Length) acc += x[k] * s * w * cut;
            }
            // each output a normalized weighted sum (exact at DC), scaled by from / to so the response keeps its gain
            y[i] = (Math.Abs(wsum) > 1e-9 ? acc / wsum : acc) / ratio;
        }
        return y;
    }
}

/// <summary>Uniformly partitioned overlap-save convolution, both channels in one complex transform. Lives in the
/// processor (outside the swapped graphs): a new kernel keeps the input history and is crossfaded in over one block;
/// switching on waits for the kernel's latency (until the wet output holds signal) and fades from the dry signal to the wet one, switching off fades back.</summary>
public sealed class Convolver
{
    ConvKernel _k, _prev;              // in use; the one being faded out (one block)
    bool _on;                          // the target: wet (true) or dry (false, then stops)
    double _mix, _step;                // wet share, per-frame change
    int _warm;                         // frames until the wet output holds signal (the kernel's latency)
    int _B, _cap;                      // block size; partitions the history holds
    double[] _xr, _xi, _yr, _yi;       // input history half spectra: L (x), R (y), [slot * (B + 1) + k]
    int _head;                         // newest slot
    double[] _inL, _inR, _outL, _outR; // B input frames being filled; B output frames being played
    double[] _lastL, _lastR;           // the previous block's input
    double[] _wr, _wi, _w2r, _w2i, _tr, _ti;
    int _pos;

    public bool Running => _k != null;
    public int Latency => _k?.Latency ?? 0;

    /// <summary>Switches to kernel k (null: off). Call on the audio thread at a graph swap; allocates only when
    /// the block size changes or the history must grow.</summary>
    public void SetKernel(ConvKernel k)
    {
        if (k == null) { _on = false; return; }
        _on = true;
        if (k == _k) return;
        if (_k == null || k.B != _B)
        {
            // a fresh start: empty history, dry until the wet output holds signal (the kernel's latency: the block plus a
            // linear-phase FIR's half length; earlier it would be the empty history, a gap), then a fade
            Alloc(k.B, Math.Max(k.P, k.B == _B ? _cap : 0), false);
            _k = k; _prev = null; _mix = 0; _warm = k.Latency; _step = 1.0 / k.B;
            return;
        }
        if (k.P > _cap) Alloc(_B, k.P, true);
        if (_prev == null) _prev = _k;   // several swaps before the next block: fade from the one playing
        _k = k;
    }

    void Alloc(int B, int cap, bool keep)
    {
        var xr = new double[cap * (B + 1)]; var xi = new double[cap * (B + 1)];
        var yr = new double[cap * (B + 1)]; var yi = new double[cap * (B + 1)];
        if (keep)
        {
            for (int s = 0; s < _cap; s++)   // newest first, into slots head, head-1, ... of the larger ring
            {
                int from = ((_head - s) % _cap + _cap) % _cap * (B + 1), to = ((cap - s) % cap) * (B + 1);
                Array.Copy(_xr, from, xr, to, B + 1); Array.Copy(_xi, from, xi, to, B + 1);
                Array.Copy(_yr, from, yr, to, B + 1); Array.Copy(_yi, from, yi, to, B + 1);
            }
            _head = 0;
        }
        else
        {
            _inL = new double[B]; _inR = new double[B]; _outL = new double[B]; _outR = new double[B];
            _lastL = new double[B]; _lastR = new double[B];
            _wr = new double[2 * B]; _wi = new double[2 * B]; _w2r = new double[2 * B]; _w2i = new double[2 * B];
            _tr = new double[B + 1]; _ti = new double[B + 1];
            _pos = 0; _head = 0;
            Fft.Prepare(2 * B);
        }
        _xr = xr; _xi = xi; _yr = yr; _yi = yi; _B = B; _cap = cap;
    }

    public void Process(ref double l, ref double r)
    {
        if (_k == null) return;
        _inL[_pos] = l; _inR[_pos] = r;
        double wl = _outL[_pos], wr = _outR[_pos];
        if (++_pos == _B) { _pos = 0; Block(); }
        if (_on) { if (_warm > 0) _warm--; else if (_mix < 1) _mix = Math.Min(1, _mix + _step); }
        else if ((_mix = Math.Max(0, _mix - _step)) == 0) { _k = null; _prev = null; return; }   // faded out: stop
        if (_mix >= 1) { l = wl; r = wr; return; }
        l = l * (1 - _mix) + wl * _mix;
        r = r * (1 - _mix) + wr * _mix;
    }

    void Block()
    {
        int B = _B, N = 2 * B, P1 = B + 1;
        for (int i = 0; i < B; i++) { _wr[i] = _lastL[i]; _wi[i] = _lastR[i]; _wr[B + i] = _inL[i]; _wi[B + i] = _inR[i]; }
        Array.Copy(_inL, _lastL, B); Array.Copy(_inR, _lastR, B);
        Fft.Transform(_wr, _wi, N, false);
        _head = (_head + 1) % _cap;
        int h = _head * P1;
        for (int i = 0; i <= B; i++)
        {
            int j = (N - i) & (N - 1);
            _xr[h + i] = (_wr[i] + _wr[j]) * 0.5; _xi[h + i] = (_wi[i] - _wi[j]) * 0.5;
            _yr[h + i] = (_wi[i] + _wi[j]) * 0.5; _yi[h + i] = (_wr[j] - _wr[i]) * 0.5;
        }
        Accumulate(_k, _wr, _wi);
        double inv = 1.0 / N;
        if (_prev != null)
        {
            Accumulate(_prev, _w2r, _w2i);
            for (int i = 0; i < B; i++)   // old kernel out, new kernel in, over this block
            {
                double m = (double)(i + 1) / B;
                _outL[i] = (_wr[B + i] * m + _w2r[B + i] * (1 - m)) * inv;
                _outR[i] = (_wi[B + i] * m + _w2i[B + i] * (1 - m)) * inv;
            }
            _prev = null;
            return;
        }
        for (int i = 0; i < B; i++) { _outL[i] = _wr[B + i] * inv; _outR[i] = _wi[B + i] * inv; }
    }

    /// <summary>Sum over the partitions of history x kernel, as Z = Y_L + i Y_R over the full spectrum, then back.</summary>
    void Accumulate(ConvKernel k, double[] or, double[] oi)
    {
        int B = _B, N = 2 * B, P1 = B + 1, P = Math.Min(k.P, _cap);
        double[] aLr = or, aLi = oi, aRr = _tr, aRi = _ti;
        Array.Clear(or, 0, N); Array.Clear(oi, 0, N); Array.Clear(aRr); Array.Clear(aRi);
        for (int p = 0; p < P; p++)
        {
            int s = ((_head - p) % _cap + _cap) % _cap * P1, q = p * P1;
            for (int i = 0; i <= B; i++)
            {
                double xr = _xr[s + i], xi = _xi[s + i], yr = _yr[s + i], yi = _yi[s + i];
                double hlr = k.HLr[q + i], hli = k.HLi[q + i], hrr = k.HRr[q + i], hri = k.HRi[q + i];
                aLr[i] += xr * hlr - xi * hli; aLi[i] += xr * hli + xi * hlr;
                aRr[i] += yr * hrr - yi * hri; aRi[i] += yr * hri + yi * hrr;
            }
        }
        // upper half from conjugate symmetry: Z[N-j] = conj(YL[j]) + i conj(YR[j])
        for (int j = 1; j < B; j++) { or[N - j] = aLr[j] + aRi[j]; oi[N - j] = aRr[j] - aLi[j]; }
        for (int i = 0; i <= B; i++) { double lr = aLr[i], li = aLi[i]; or[i] = lr - aRi[i]; oi[i] = li + aRr[i]; }
        Fft.Transform(or, oi, N, true);
    }
}

/// <summary>Settings of the three-band compressor for one rate.</summary>
public sealed class CompParams
{
    public double[] LoLp, LoHp, HiLp, HiHp, HiAp;   // biquad coefficients b0 b1 b2 a1 a2 (Butterworth, Q 0.7071)
    public double Att, Rel, Smooth, Fade;            // one-pole coefficients; gain smoothing (~5 ms); on / off fade step (20 ms)
    public double[] Thr = new double[3], Ratio = new double[3], Makeup = new double[3];
    public const double Knee = 6;

    static double[] Coef(string type, double f, int rate)
    {
        double w = 2 * Math.PI * Math.Clamp(f, 20, rate * 0.45) / rate, c = Math.Cos(w), s = Math.Sin(w), al = s / (2 * 0.7071067811865476);
        double b0, b1, b2, a0 = 1 + al, a1 = -2 * c, a2 = 1 - al;
        switch (type)
        {
            case "LP": b0 = (1 - c) / 2; b1 = 1 - c; b2 = (1 - c) / 2; break;
            case "HP": b0 = (1 + c) / 2; b1 = -(1 + c); b2 = (1 + c) / 2; break;
            default: b0 = 1 - al; b1 = -2 * c; b2 = 1 + al; break;   // all-pass
        }
        return new[] { b0 / a0, b1 / a0, b2 / a0, a1 / a0, a2 / a0 };
    }

    public static CompParams Build(CompConfig c, int rate)
    {
        double lo = Math.Clamp(c.Lo, 40, 2000), hi = Math.Clamp(c.Hi, Math.Max(lo * 1.5, 500), 16000);
        var p = new CompParams
        {
            LoLp = Coef("LP", lo, rate), LoHp = Coef("HP", lo, rate),
            HiLp = Coef("LP", hi, rate), HiHp = Coef("HP", hi, rate), HiAp = Coef("AP", hi, rate),
            Att = 1 - Math.Exp(-1.0 / (Math.Clamp(c.Attack, 0.1, 200) * 1e-3 * rate)),
            Rel = 1 - Math.Exp(-1.0 / (Math.Clamp(c.Release, 5, 2000) * 1e-3 * rate)),
            Smooth = 1 - Math.Exp(-1.0 / (0.005 * rate)),
            Fade = 1.0 / (0.02 * rate),
        };
        for (int b = 0; b < 3; b++)
        {
            var cb = c.Bands != null && b < c.Bands.Count ? c.Bands[b] : new CompBand();
            p.Thr[b] = Math.Clamp(cb.Thr, -60, 0); p.Ratio[b] = Math.Clamp(cb.Ratio, 1, 20); p.Makeup[b] = Math.Clamp(cb.Gain, -12, 12);
        }
        return p;
    }

    /// <summary>Gain change in dB for a level in dB (soft knee).</summary>
    public static double GainDb(double x, double thr, double ratio)
    {
        double over = x - thr;
        if (over <= -Knee / 2) return 0;
        if (over >= Knee / 2) return -over * (1 - 1 / ratio);
        double t = over + Knee / 2;
        return -(1 - 1 / ratio) * t * t / (2 * Knee);
    }
}

/// <summary>Three-band compressor state: Linkwitz-Riley 4th-order crossovers (the low band through the high
/// crossover's all-pass, so the bands sum flat), a linked peak detector per band, the gains smoothed (~5 ms) so a
/// threshold dragged never steps, and a 20 ms fade between the dry signal and the compressed one on a switch.</summary>
public sealed class Compressor
{
    // per filter: z1, z2 for L and R; filters: lo LP x2, lo HP x2, hi LP x2, hi HP x2, hi AP
    readonly double[] _z = new double[9 * 4];
    readonly double[] _env = new double[3];
    readonly double[] _g = { 1, 1, 1 };
    double _mix;                       // compressed share
    CompParams _p;
    bool _on;

    public bool Running => _p != null;

    /// <summary>New settings (null: off, after a fade).</summary>
    public void Set(CompParams p)
    {
        if (p == null) { _on = false; return; }
        if (_p == null) { Array.Clear(_z); Array.Clear(_env); _g[0] = _g[1] = _g[2] = 1; _mix = 0; }
        _p = p; _on = true;
    }

    static double Run(double[] c, double[] z, int at, double x)
    {
        double y = c[0] * x + z[at];
        z[at] = c[1] * x - c[3] * y + z[at + 1];
        z[at + 1] = c[2] * x - c[4] * y;
        return y;
    }

    public void Process(ref double l, ref double r)
    {
        var p = _p;
        if (p == null) return;
        var z = _z;
        double lowL = Run(p.LoLp, z, 0, Run(p.LoLp, z, 2, l)), lowR = Run(p.LoLp, z, 4, Run(p.LoLp, z, 6, r));
        double restL = Run(p.LoHp, z, 8, Run(p.LoHp, z, 10, l)), restR = Run(p.LoHp, z, 12, Run(p.LoHp, z, 14, r));
        double midL = Run(p.HiLp, z, 16, Run(p.HiLp, z, 18, restL)), midR = Run(p.HiLp, z, 20, Run(p.HiLp, z, 22, restR));
        double highL = Run(p.HiHp, z, 24, Run(p.HiHp, z, 26, restL)), highR = Run(p.HiHp, z, 28, Run(p.HiHp, z, 30, restR));
        lowL = Run(p.HiAp, z, 32, lowL); lowR = Run(p.HiAp, z, 34, lowR);
        double g0 = Gain(p, 0, Math.Max(Math.Abs(lowL), Math.Abs(lowR)));
        double g1 = Gain(p, 1, Math.Max(Math.Abs(midL), Math.Abs(midR)));
        double g2 = Gain(p, 2, Math.Max(Math.Abs(highL), Math.Abs(highR)));
        // LR4: the bands are in phase with each other (the low one through the high crossover's all-pass)
        double cl = lowL * g0 + midL * g1 + highL * g2, cr = lowR * g0 + midR * g1 + highR * g2;
        if (_on) _mix = Math.Min(1, _mix + p.Fade);
        else if ((_mix = Math.Max(0, _mix - p.Fade)) == 0) { _p = null; return; }
        if (_mix >= 1) { l = cl; r = cr; return; }
        l = l * (1 - _mix) + cl * _mix;
        r = r * (1 - _mix) + cr * _mix;
    }

    double Gain(CompParams p, int b, double level)
    {
        double e = _env[b];
        e += (level - e) * (level > e ? p.Att : p.Rel);
        _env[b] = e;
        double db = 20 * Math.Log10(e + 1e-12);
        double target = Math.Pow(10, (CompParams.GainDb(db, p.Thr[b], p.Ratio[b]) + p.Makeup[b]) / 20);
        return _g[b] += (target - _g[b]) * p.Smooth;
    }
}
