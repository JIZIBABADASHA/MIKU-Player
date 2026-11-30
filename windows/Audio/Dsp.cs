using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Threading;

namespace Miku.Audio;

public sealed class Biquad
{
    public readonly double B0, B1, B2, A1, A2;
    double _z1L, _z2L, _z1R, _z2R;

    Biquad(double b0, double b1, double b2, double a0, double a1, double a2)
    {
        B0 = b0 / a0; B1 = b1 / a0; B2 = b2 / a0; A1 = a1 / a0; A2 = a2 / a0;
    }

    public static Biquad Create(EqBand band, int rate)
    {
        double f = Math.Clamp(band.Fc, 5, rate * 0.49);
        double q = Math.Clamp(band.Q <= 0 ? 0.707 : band.Q, 0.05, 40);
        double A = Math.Pow(10, band.Gain / 40.0);
        double w = 2 * Math.PI * f / rate, c = Math.Cos(w), s = Math.Sin(w);
        double alpha = s / (2 * q);
        double sq = 2 * Math.Sqrt(A) * alpha;
        switch ((band.Type ?? "PK").ToUpperInvariant())
        {
            case "LSC":
            case "LS":
                return new Biquad(A * ((A + 1) - (A - 1) * c + sq), 2 * A * ((A - 1) - (A + 1) * c), A * ((A + 1) - (A - 1) * c - sq),
                    (A + 1) + (A - 1) * c + sq, -2 * ((A - 1) + (A + 1) * c), (A + 1) + (A - 1) * c - sq);
            case "HSC":
            case "HS":
                return new Biquad(A * ((A + 1) + (A - 1) * c + sq), -2 * A * ((A - 1) + (A + 1) * c), A * ((A + 1) + (A - 1) * c - sq),
                    (A + 1) - (A - 1) * c + sq, 2 * ((A - 1) - (A + 1) * c), (A + 1) - (A - 1) * c - sq);
            case "LP":
            case "LPQ":
                return new Biquad((1 - c) / 2, 1 - c, (1 - c) / 2, 1 + alpha, -2 * c, 1 - alpha);
            case "HP":
            case "HPQ":
                return new Biquad((1 + c) / 2, -(1 + c), (1 + c) / 2, 1 + alpha, -2 * c, 1 - alpha);
            default:
                return new Biquad(1 + alpha * A, -2 * c, 1 - alpha * A, 1 + alpha / A, -2 * c, 1 - alpha / A);
        }
    }

    public static bool IsIdentity(EqBand b) => (b.Type ?? "PK").ToUpperInvariant() switch
    {
        "LP" or "LPQ" or "HP" or "HPQ" => false,
        _ => Math.Abs(b.Gain) < 1e-6,
    };

    public double Magnitude(double f, int rate)
    {
        double w = 2 * Math.PI * f / rate;
        double c1 = Math.Cos(w), s1 = Math.Sin(w), c2 = Math.Cos(2 * w), s2 = Math.Sin(2 * w);
        double nr = B0 + B1 * c1 + B2 * c2, ni = -(B1 * s1 + B2 * s2);
        double dr = 1 + A1 * c1 + A2 * c2, di = -(A1 * s1 + A2 * s2);
        return Math.Sqrt((nr * nr + ni * ni) / (dr * dr + di * di));
    }

    /// <summary>Maximum boost (dB) of a filter bank, used for automatic clipping protection.</summary>
    public static double MaxBoostDb(IList<Biquad> filters, int rate)
    {
        if (filters.Count == 0) return 0;
        double max = double.MinValue;
        for (int i = 0; i <= 240; i++)
        {
            double f = 20 * Math.Pow(1000, i / 240.0); // 20 Hz – 20 kHz
            if (f >= rate * 0.49) break;
            double m = 1;
            foreach (var b in filters) m *= b.Magnitude(f, rate);
            max = Math.Max(max, 20 * Math.Log10(m));
        }
        return max;
    }

    /// <summary>One channel (the left state): the L / R / mid / side bands.</summary>
    public void ProcessOne(ref double x)
    {
        double y = B0 * x + _z1L;
        _z1L = B1 * x - A1 * y + _z2L;
        _z2L = B2 * x - A2 * y;
        x = y;
    }

    /// <summary>The analog prototype's magnitude (no bilinear cramping near Nyquist): what the linear-phase EQ is drawn from.</summary>
    public static double AnalogMagnitude(EqBand b, double f)
    {
        double w = f / Math.Max(b.Fc, 1), q = Math.Clamp(b.Q <= 0 ? 0.707 : b.Q, 0.05, 40), A = Math.Pow(10, b.Gain / 40.0), w2 = w * w;
        static double Mag(double nr, double ni, double dr, double di) => Math.Sqrt((nr * nr + ni * ni) / (dr * dr + di * di));
        switch ((b.Type ?? "PK").ToUpperInvariant())
        {
            case "LSC": case "LS": { double k = Math.Sqrt(A) / q; return A * Mag(A - w2, k * w, 1 - A * w2, k * w); }
            case "HSC": case "HS": { double k = Math.Sqrt(A) / q; return A * Mag(1 - A * w2, k * w, A - w2, k * w); }
            case "LP": case "LPQ": return Mag(1, 0, 1 - w2, w / q);
            case "HP": case "HPQ": return Mag(-w2, 0, 1 - w2, w / q);
            default: return Mag(1 - w2, w * A / q, 1 - w2, w / (A * q));
        }
    }

    public void Process(ref double l, ref double r)
    {
        double yl = B0 * l + _z1L;
        _z1L = B1 * l - A1 * yl + _z2L;
        _z2L = B2 * l - A2 * yl;
        double yr = B0 * r + _z1R;
        _z1R = B1 * r - A1 * yr + _z2R;
        _z2R = B2 * r - A2 * yr;
        l = yl; r = yr;
    }
}

/// <summary>Bauer stereophonic-to-binaural crossfeed (bs2b algorithm).</summary>
public sealed class Crossfeed
{
    readonly double _a0Lo, _b1Lo, _a0Hi, _a1Hi, _b1Hi, _gain;
    double _loL, _loR, _hiL, _hiR, _inL, _inR;

    public Crossfeed(double fcut, double feedDb, int rate)
    {
        double gbLo = feedDb * -5 / 6 - 3;
        double gbHi = feedDb / 6 - 3;
        double gLo = Math.Pow(10, gbLo / 20);
        double gHi = 1 - Math.Pow(10, gbHi / 20);
        double fcHi = fcut * Math.Pow(2, (gbLo - 20 * Math.Log10(gHi)) / 12);
        double x = Math.Exp(-2 * Math.PI * fcut / rate);
        _b1Lo = x; _a0Lo = gLo * (1 - x);
        x = Math.Exp(-2 * Math.PI * fcHi / rate);
        _b1Hi = x; _a0Hi = 1 - gHi * (1 - x); _a1Hi = -x;
        _gain = 1 / (1 - gHi + gLo);
    }

    public void Process(ref double l, ref double r)
    {
        _loL = _a0Lo * l + _b1Lo * _loL;
        _loR = _a0Lo * r + _b1Lo * _loR;
        _hiL = _a0Hi * l + _a1Hi * _inL + _b1Hi * _hiL;
        _hiR = _a0Hi * r + _a1Hi * _inR + _b1Hi * _hiR;
        _inL = l; _inR = r;
        l = (_hiL + _loR) * _gain;
        r = (_hiR + _loL) * _gain;
    }
}

/// <summary>Immutable processing graph built from a DspConfig for one sample rate.</summary>
sealed class DspGraph
{
    public Biquad[] Filters;                                   // both channels
    public Biquad[] FL = Array.Empty<Biquad>(), FR = Array.Empty<Biquad>(), FM = Array.Empty<Biquad>(), FS = Array.Empty<Biquad>();
    public ConvKernel Kernel;                                  // linear-phase EQ and / or the impulse response (run by the processor)
    public CompParams Comp;                                    // three-band compressor (run by the processor)
    public Crossfeed Crossfeed;
    public double PreGain = 1;
    public double GainLimit = 1;
    public double GainL = 1, GainR = 1;
    public bool Invert;
    public bool Mono;
    public bool Swap;
    public double Width = 1;
    public bool Limiter;
    // per-channel delay lines (speaker distance); empty when not delayed
    double[] _dl = Array.Empty<double>(), _dr = Array.Empty<double>();
    int _il, _ir;
    public bool Active;

    /// <summary>The two loudness shelves for a strength of 0–100 %: up to +8 dB at 100 Hz and +4 dB at 10 kHz.</summary>
    public static IEnumerable<EqBand> LoudnessBands(double strength)
    {
        double s = Math.Clamp(strength, 0, 100) / 100;
        if (s <= 0) yield break;
        yield return new EqBand { On = true, Type = "LSC", Fc = 100, Gain = 8 * s, Q = 0.7 };
        yield return new EqBand { On = true, Type = "HSC", Fc = 10000, Gain = 4 * s, Q = 0.7 };
    }

    static readonly object s_kernelLock = new();
    static string s_kernelKey;
    static ConvKernel s_kernel;
    static double s_kernelBoost;

    public static DspGraph Build(DspConfig cfg, int rate)
    {
        var g = new DspGraph { Filters = Array.Empty<Biquad>() };
        if (cfg == null || !cfg.Enabled) return g;
        var all = cfg.EqOn ? cfg.Bands.Where(b => b.On && !Biquad.IsIdentity(b)).ToList() : new List<EqBand>();
        string Ch(EqBand b) => (b.Ch ?? "LR").ToUpperInvariant() switch { "L" => "L", "R" => "R", "M" => "M", "S" => "S", _ => "LR" };
        var bands = all.Where(b => Ch(b) == "LR").ToList();
        if (cfg.LoudnessOn) bands.AddRange(LoudnessBands(cfg.Loudness));
        Biquad[] Of(string ch) => all.Where(b => Ch(b) == ch).Select(b => Biquad.Create(b, rate)).ToArray();
        g.FL = Of("L"); g.FR = Of("R"); g.FM = Of("M"); g.FS = Of("S");
        // the linear-phase EQ: the LR bands (and loudness) as one symmetric FIR, from the analog curves; the impulse
        // response (with its own gain) convolved into the same kernel. Building one takes tens of ms, so the last one is
        // kept and used again while only other settings change (a balance or compressor slider being dragged).
        bool lin = cfg.LinPhase && bands.Count > 0;
        bool conv = cfg.Conv != null && cfg.Conv.On && !string.IsNullOrEmpty(cfg.Conv.Path);
        if (!lin) g.Filters = bands.Select(b => Biquad.Create(b, rate)).ToArray();
        double irBoost = 0;
        if (lin || conv)
        {
            var key = new System.Text.StringBuilder().Append(rate);
            if (lin) foreach (var b in bands) key.Append('|').Append(b.Type).Append(',').Append(b.Fc.ToString("R")).Append(',').Append(b.Gain.ToString("R")).Append(',').Append(b.Q.ToString("R"));
            if (conv) { key.Append("|ir|").Append(cfg.Conv.Path).Append('|').Append(cfg.Conv.GainDb.ToString("R")); try { key.Append('|').Append(File.GetLastWriteTimeUtc(cfg.Conv.Path).Ticks); } catch { } }
            string k = key.ToString();
            lock (s_kernelLock)
            {
                if (k != s_kernelKey)
                {
                    double[] fir = null, irL = null, irR = null;
                    if (lin) fir = ConvKernel.LinearPhase(f => { double m = 1; foreach (var b in bands) m *= Biquad.AnalogMagnitude(b, f); return m; }, rate, ConvKernel.LinearPhaseTaps(rate));
                    if (conv && ImpulseResponse.Load(cfg.Conv.Path, rate) is { } ir)
                    {
                        double gk = Math.Pow(10, Math.Clamp(cfg.Conv.GainDb, -24, 12) / 20);
                        irL = ir.l.Select(x => x * gk).ToArray(); irR = ir.r.Select(x => x * gk).ToArray();
                    }
                    ConvKernel kern = null; double boost = 0;
                    if (fir != null || irL != null)
                    {
                        double[] kl = irL == null ? fir : fir == null ? irL : ConvKernel.Convolve(fir, irL, ConvKernel.MaxTaps);
                        double[] kr = irR == null ? fir : fir == null ? irR : ConvKernel.Convolve(fir, irR, ConvKernel.MaxTaps);
                        kern = ConvKernel.FromTaps(kl, kr, rate, fir != null ? fir.Length / 2 : 0);
                        if (irL != null) boost = Math.Max(ConvKernel.PeakDb(irL), ConvKernel.PeakDb(irR));
                    }
                    s_kernelKey = k; s_kernel = kern; s_kernelBoost = boost;
                }
                g.Kernel = s_kernel; irBoost = s_kernelBoost;
            }
        }
        if (cfg.Comp != null && cfg.Comp.On) g.Comp = CompParams.Build(cfg.Comp, rate);
        double pre = cfg.EqOn ? cfg.PreampDb : 0;
        if (cfg.AutoPreamp && (cfg.EqOn || cfg.LoudnessOn || g.Kernel != null || g.Comp != null))
        {
            // Automatic clipping protection works together with the volume: EQ boosts stay audible while the
            // digital volume leaves enough headroom, and the overall gain is only capped when it would clip.
            // The worst path counts: the LR bands with the L, R, mid or side ones, plus the impulse response's peak.
            pre = 0;
            var lr = bands.Select(b => Biquad.Create(b, rate)).ToList();
            double boost = new[] { g.FL, g.FR, g.FM, g.FS }.Max(x => Biquad.MaxBoostDb(lr.Concat(x).ToList(), rate));
            boost = Math.Max(0, boost) + Math.Max(0, irBoost) + (g.Comp == null ? 0 : Math.Max(0, g.Comp.Makeup.Max()));
            g.GainLimit = boost > 0 ? Math.Pow(10, -(boost + 0.1) / 20) : 1;
        }
        g.PreGain = Math.Pow(10, pre / 20);
        if (cfg.Crossfeed != null && cfg.Crossfeed.On) g.Crossfeed = new Crossfeed(cfg.Crossfeed.Fc, cfg.Crossfeed.Feed, rate);
        double bal = Math.Clamp(cfg.Balance, -1, 1);
        g.GainL = bal > 0 ? 1 - bal : 1;
        g.GainR = bal < 0 ? 1 + bal : 1;
        g.Invert = cfg.Invert;
        g.Mono = cfg.Mono;
        g.Width = Math.Clamp(cfg.Width, 0, 200) / 100;
        g.Swap = cfg.Swap;
        g.Limiter = cfg.Limiter;
        int nl = (int)Math.Round(Math.Clamp(cfg.DelayL, 0, 20) * rate / 1000), nr = (int)Math.Round(Math.Clamp(cfg.DelayR, 0, 20) * rate / 1000);
        if (nl > 0) g._dl = new double[nl];
        if (nr > 0) g._dr = new double[nr];
        // the limiter alone changes nothing below full scale, so it does not make the stage active (bit-perfect stays)
        g.Active = g.Filters.Length > 0 || g.FL.Length + g.FR.Length + g.FM.Length + g.FS.Length > 0 || g.Kernel != null || g.Comp != null
                   || g.Crossfeed != null || Math.Abs(pre) > 1e-9 || bal != 0 || g.Invert || g.Mono
                   || Math.Abs(g.Width - 1) > 1e-9 || g.Swap || nl > 0 || nr > 0;
        return g;
    }

    public void Process(ref double l, ref double r)
    {
        l *= PreGain; r *= PreGain;
        var f = Filters;
        for (int i = 0; i < f.Length; i++) f[i].Process(ref l, ref r);
        for (int i = 0; i < FL.Length; i++) FL[i].ProcessOne(ref l);
        for (int i = 0; i < FR.Length; i++) FR[i].ProcessOne(ref r);
        if (FM.Length + FS.Length > 0)
        {
            double m = (l + r) * 0.5, sd = (l - r) * 0.5;
            for (int i = 0; i < FM.Length; i++) FM[i].ProcessOne(ref m);
            for (int i = 0; i < FS.Length; i++) FS[i].ProcessOne(ref sd);
            l = m + sd; r = m - sd;
        }
        Crossfeed?.Process(ref l, ref r);
        if (Mono) { l = r = (l + r) * 0.5; }
        else if (Width != 1) { double m = (l + r) * 0.5, sd = (l - r) * 0.5 * Width; l = m + sd; r = m - sd; }
        if (Swap) (l, r) = (r, l);
        l *= GainL; r *= GainR;
        if (Invert) { l = -l; r = -r; }
        if (_dl.Length > 0) { double d = _dl[_il]; _dl[_il] = l; l = d; if (++_il == _dl.Length) _il = 0; }
        if (_dr.Length > 0) { double d = _dr[_ir]; _dr[_ir] = r; r = d; if (++_ir == _dr.Length) _ir = 0; }
    }
}

/// <summary>Real-time DSP: EQ, loudness, crossfeed, mono / width, swap, balance, delay, smooth volume ramp, limiter, metering.</summary>
public sealed class DspProcessor
{
    readonly int _rate;
    DspGraph _graph, _old;
    DspGraph _pending;
    int _fade;
    const int FadeLength = 2048;
    double _gain = 1, _target = 1;
    readonly double _ramp;
    // limiter: gain envelope, down at once, back up with ~60 ms
    double _lim = 1;
    readonly double _limRel;
    // after the graph: convolution (linear-phase EQ / impulse response), then the compressor; both outlive graph swaps
    readonly Convolver _conv = new();
    readonly Compressor _comp = new();
    const double LimitAt = 0.891; // −1 dBFS
    public volatile bool ForceBypass; // DoP

    public double PeakL, PeakR;
    public long Clips;

    public DspProcessor(int rate, DspConfig cfg, double gain)
    {
        _rate = rate;
        _graph = DspGraph.Build(cfg, rate);
        _conv.SetKernel(_graph.Kernel);
        _comp.Set(_graph.Comp);
        _gain = _target = gain;
        _ramp = 1 - Math.Exp(-1.0 / (0.025 * rate)); // ~25 ms time constant
        _limRel = 1 - Math.Exp(-1.0 / (0.06 * rate));
    }

    public void SetConfig(DspConfig cfg) => Interlocked.Exchange(ref _pending, DspGraph.Build(cfg, _rate));
    public void SetGain(double linear) => Volatile.Write(ref _target, Math.Max(0, linear));
    public bool IsActive => _graph.Active;

    /// <summary>True when the stage is mathematically transparent for this buffer.</summary>
    public bool Bypassed => ForceBypass || (!_graph.Active && _old == null && !_conv.Running && !_comp.Running && _pending == null && _gain == 1.0 && Volatile.Read(ref _target) == 1.0);

    public void Process(double[] buf, int frames)
    {
        var pending = Interlocked.Exchange(ref _pending, null);
        if (pending != null) { _old = _graph; _graph = pending; _fade = FadeLength; _conv.SetKernel(pending.Kernel); _comp.Set(pending.Comp); }
        double target = Volatile.Read(ref _target);
        double pl = 0, pr = 0;
        if (Bypassed)
        {
            for (int i = 0; i < frames * 2; i += 2)
            {
                double a = Math.Abs(buf[i]), b = Math.Abs(buf[i + 1]);
                if (a > pl) pl = a;
                if (b > pr) pr = b;
            }
            PeakL = pl; PeakR = pr;
            return;
        }
        var g = _graph;
        if (g.GainLimit < target) target = g.GainLimit;
        bool active = g.Active || _old != null || _conv.Running || _comp.Running;
        bool lim = g.Limiter;
        for (int i = 0; i < frames * 2; i += 2)
        {
            double l = buf[i], r = buf[i + 1];
            if (active)
            {
                double l2 = l, r2 = r;
                g.Process(ref l, ref r);
                if (_old != null)
                {
                    _old.Process(ref l2, ref r2);
                    double m = (double)_fade / FadeLength;
                    l = l * (1 - m) + l2 * m;
                    r = r * (1 - m) + r2 * m;
                    if (--_fade <= 0) _old = null;
                }
            }
            if (_conv.Running) _conv.Process(ref l, ref r);
            if (_comp.Running) _comp.Process(ref l, ref r);
            if (_gain != target)
            {
                _gain += (target - _gain) * _ramp;
                if (Math.Abs(_gain - target) < 1e-7) _gain = target;
            }
            l *= _gain; r *= _gain;
            if (lim)
            {
                // back up towards 1, but never past what keeps this sample at the ceiling
                if (_lim < 1) { _lim += (1 - _lim) * _limRel; if (_lim > 0.999999) _lim = 1; }
                double pk = Math.Max(Math.Abs(l), Math.Abs(r));
                if (pk * _lim > LimitAt) _lim = LimitAt / pk;
                l *= _lim; r *= _lim;
            }
            double al = Math.Abs(l), ar = Math.Abs(r);
            if (al > pl) pl = al;
            if (ar > pr) pr = ar;
            if (al >= 1.0) { Clips++; l = l > 0 ? 0.99999994 : -1.0; }
            if (ar >= 1.0) { Clips++; r = r > 0 ? 0.99999994 : -1.0; }
            buf[i] = l; buf[i + 1] = r;
        }
        PeakL = pl; PeakR = pr;
    }
}
