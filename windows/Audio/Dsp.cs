using System;
using System.Collections.Generic;
using System.Linq;
using System.Threading;
using Miku.Extensibility;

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
    public Biquad[] Filters;
    public Crossfeed Crossfeed;
    public double PreGain = 1;
    public double GainLimit = 1;
    public double BoostDb;          // what GainLimit takes off (an extension stage's largest gain is added to it)
    public bool AutoPreamp;
    public double GainL = 1, GainR = 1;
    public bool Invert;
    public bool Mono;
    public bool Swap;
    public double Width = 1;
    public bool Limiter;
    // per-channel delay lines (speaker distance); empty when not delayed
    double[] _dl = Array.Empty<double>(), _dr = Array.Empty<double>();
    int _il, _ir;
    public int DelayFrames => Math.Max(_dl.Length, _dr.Length);
    public bool Active;
    // Compare: "hold to hear the original" (no effect, matched in loudness); Measure: the DSP is on and the loudness of
    // what goes in and what comes out is followed, for that match
    public bool Compare, Measure;

    /// <summary>The two loudness shelves for a strength of 0–100 %: up to +8 dB at 100 Hz and +4 dB at 10 kHz.</summary>
    public static IEnumerable<EqBand> LoudnessBands(double strength)
    {
        double s = Math.Clamp(strength, 0, 100) / 100;
        if (s <= 0) yield break;
        yield return new EqBand { On = true, Type = "LSC", Fc = 100, Gain = 8 * s, Q = 0.7 };
        yield return new EqBand { On = true, Type = "HSC", Fc = 10000, Gain = 4 * s, Q = 0.7 };
    }

    /// <summary>The parametric EQ's bands that play (a stage that runs the EQ itself gets these).</summary>
    public static List<EqBand> EqBands(DspConfig cfg) =>
        cfg != null && cfg.Enabled && cfg.EqOn ? cfg.Bands.Where(b => b.On && !Biquad.IsIdentity(b)).ToList() : new List<EqBand>();

    /// <summary>eqToStage: an extension stage runs the parametric EQ (as a linear-phase FIR): its bands are left out here.</summary>
    public static DspGraph Build(DspConfig cfg, int rate, bool eqToStage = false)
    {
        var g = new DspGraph { Filters = Array.Empty<Biquad>(), Compare = cfg != null && cfg.Enabled && cfg.Compare };
        if (cfg == null || !cfg.Enabled || cfg.Compare) return g;
        g.Measure = true;
        var bands = eqToStage ? new List<EqBand>() : EqBands(cfg);
        if (cfg.LoudnessOn) bands.AddRange(LoudnessBands(cfg.Loudness));
        g.Filters = bands.Select(b => Biquad.Create(b, rate)).ToArray();
        double pre = cfg.EqOn ? cfg.PreampDb : 0;
        if (cfg.AutoPreamp && (cfg.EqOn || cfg.LoudnessOn))
        {
            // Automatic clipping protection works together with the volume: EQ boosts stay audible while the
            // digital volume leaves enough headroom, and the overall gain is only capped when it would clip.
            pre = 0;
            g.BoostDb = Math.Max(0, Biquad.MaxBoostDb(g.Filters, rate));
        }
        // a width above 100% gains up to the width itself (a signal opposite in the two channels): counted in the
        // clipping protection too; 100% and below add nothing
        double wide = Math.Clamp(cfg.Width, 0, 200) / 100;
        if (cfg.AutoPreamp && !cfg.Mono && wide > 1) g.BoostDb += 20 * Math.Log10(wide);
        if (cfg.AutoPreamp) g.GainLimit = g.BoostDb > 0 ? Math.Pow(10, -(g.BoostDb + 0.1) / 20) : 1;
        g.AutoPreamp = cfg.AutoPreamp;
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
        g.Active = g.Filters.Length > 0 || g.Crossfeed != null || Math.Abs(pre) > 1e-9 || bal != 0 || g.Invert || g.Mono
                   || Math.Abs(g.Width - 1) > 1e-9 || g.Swap || g.Limiter || nl > 0 || nr > 0;
        return g;
    }

    public void Process(ref double l, ref double r)
    {
        l *= PreGain; r *= PreGain;
        var f = Filters;
        for (int i = 0; i < f.Length; i++) f[i].Process(ref l, ref r);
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

/// <summary>
/// Real-time DSP: EQ, loudness, crossfeed, mono / width, swap, balance, delay, then an extension's stage (if one is
/// installed: IDspStageProvider), then the smooth volume ramp, limiter and metering.
/// </summary>
public sealed class DspProcessor : IDisposable
{
    /// <summary>The installed module that adds a stage to the chain (Miku.Extensibility.IDspStageProvider), or null; set by the host.</summary>
    public static volatile IDspStageProvider StageProvider;
    /// <summary>The largest block handed to the stage at once (longer buffers go in pieces).</summary>
    public const int StageBlock = 4096;

    readonly int _rate;
    DspGraph _graph, _old, _next;
    DspGraph _pending;
    int _fade, _warmup;
    const int FadeLength = 2048;
    double _gain = 1, _target = 1;
    readonly double _ramp, _rampFast;
    // the cap of the setting being faded out, for _holdN more frames
    double _hold = 1;
    int _holdN;
    // limiter: gain envelope, down at once, back up with ~60 ms
    double _lim = 1;
    readonly double _limRel;
    const double LimitAt = 0.8912509381337456; // −1 dBFS
    public volatile bool ForceBypass; // DoP
    // the extension's stage: after the channel delay, before the volume. Once made it runs for the whole stream (in
    // bypass when the DSP is off or held for the original), so its delay never jumps
    readonly IDspStageProvider _prov;
    IDspStage _stage;
    volatile bool _resetStage;
    DspConfig _cfg;
    readonly object _cfgLock = new();

    public double PeakL, PeakR;
    public long Clips;
    // loudness match for "hold to hear the original": K-weighted (BS.1770) energy of what goes in (at the volume) and of
    // what comes out (after the volume, before the limiter), followed over ~3 s while the DSP plays; held, the original
    // gets their ratio, ramped like the volume
    readonly KMeter _kin, _kout;
    double _match = 1, _matchTo = 1;
    const double MatchMax = 15.848931924611133;   // ±24 dB

    public DspProcessor(int rate, DspConfig cfg, double gain, bool dop = false)
    {
        _rate = rate;
        ForceBypass = dop;
        _cfg = cfg;
        if (!dop && StageProvider is { } prov)
        {
            try { _stage = prov.CreateStage(rate, StageBlock); } catch (Exception e) { Log.Error("[dsp] the extension's stage", e); }
            if (_stage != null) { _prov = prov; prov.SettingsChanged += OnStageSettings; }
        }
        _graph = Build(cfg);
        if (_stage != null && _stageBypass) _bypFrames = rate;   // a new stage starts at its bypass (no fade to wait for)
        _gain = _target = gain;
        _ramp = 1 - Math.Exp(-1.0 / (0.025 * rate)); // ~25 ms time constant
        _rampFast = 1 - Math.Exp(-1.0 / (0.005 * rate));
        _kin = new KMeter(rate); _kout = new KMeter(rate);
        _limRel = 1 - Math.Exp(-1.0 / (0.06 * rate));
    }

    // the graph for cfg; with a stage that runs the EQ itself, MIKU's EQ bands go to it instead (off the audio thread)
    DspGraph Build(DspConfig cfg)
    {
        bool toStage = _stage != null && _prov.TakesHostEq;
        if (_stage != null)
        {
            try
            {
                _stage.SetHostEq(toStage ? DspGraph.EqBands(cfg).Select(b => new DspBand(
                    (b.Type ?? "PK").ToUpperInvariant() switch { "LS" => "LSC", "HS" => "HSC", var t => t }, b.Fc, b.Gain, b.Q)).ToList() : Array.Empty<DspBand>());
                _stageBypass = cfg == null || !cfg.Enabled || cfg.Compare;
                _stage.Bypass(_stageBypass);
            }
            catch (Exception e) { Log.Error("[dsp] the extension's stage", e); }
        }
        return DspGraph.Build(cfg, _rate, toStage);
    }

    void OnStageSettings() { DspConfig c; lock (_cfgLock) c = _cfg; SetConfig(c); }

    public void SetConfig(DspConfig cfg)
    {
        lock (_cfgLock) { _cfg = cfg; Interlocked.Exchange(ref _pending, Build(cfg)); }
    }
    public void SetGain(double linear) => Volatile.Write(ref _target, Math.Max(0, linear));
    public bool IsActive => _graph.Active || (_stage?.Active ?? false);
    /// <summary>The extension stage's delay in frames (the playback clock subtracts it).</summary>
    public int Latency => _stage?.Latency ?? 0;
    public bool HasStage => _stage != null;
    /// <summary>A seek or a new track: the stage forgets the history (on the audio thread, at the next buffer).</summary>
    public void ResetStage() { if (_stage != null) _resetStage = true; }

    /// <summary>True when the last output buffer passed through the DSP unchanged.</summary>
    public bool Bypassed { get; private set; } = true;
    /// <summary>True when the last output buffer's samples are the input's, bit for bit: bypassed, or only an extension
    /// stage in bypass (its delay line) in the way. No dither then, so bit-perfect stays with De-Asspy installed.</summary>
    public bool Unchanged { get; private set; } = true;
    volatile bool _stageBypass;
    int _bypFrames;   // audio thread: frames since the stage went into bypass (capped)

    public void Dispose()
    {
        if (_prov != null) _prov.SettingsChanged -= OnStageSettings;
        var s = Interlocked.Exchange(ref _stage, null);
        try { s?.Dispose(); } catch (Exception e) { Log.Error("[dsp] the extension's stage", e); }
    }

    public void Process(double[] buf, int frames)
    {
        // Keep the live mix intact and take the latest pending setting after this fade.
        if (_old == null && Interlocked.Exchange(ref _pending, null) is { } pending)
        {
            _next = pending;
            _warmup = pending.DelayFrames;
        }
        // Old and new mix during the fade, so the volume must suit both: a setting that needs more headroom waits for the
        // volume to come down to it first, and one that needs less keeps the old cap until the old sound is out (stage delay too)
        if (!ForceBypass && _next != null)
        {
            if (_warmup == 0 && _gain <= Limit(_next, _stage) * 1.002)
            {
                _hold = Math.Min(_holdN > 0 ? _hold : 1, Limit(_graph, _stage));
                _holdN = FadeLength + (_stage?.Latency ?? 0);
                _old = _graph;
                _graph = _next;
                _next = null;
                _fade = FadeLength;
            }
            else
            {
                // Fill the new delay line with real audio before fading it in.
                for (int i = 0; i < frames * 2; i += 2)
                {
                    double l = buf[i], r = buf[i + 1];
                    _next.Process(ref l, ref r);
                }
                _warmup = Math.Max(0, _warmup - frames);
            }
        }
        double target = Volatile.Read(ref _target);
        double pl = 0, pr = 0;
        Bypassed = ForceBypass || (_stage == null && !_graph.Active && !_graph.Compare && _old == null && _gain == 1.0 && target == 1.0
                                   && _lim == 1.0 && _match == 1.0);
        // The stage fades into its bypass over 10 ms: count its bypassed frames and call the output unchanged after 50 ms.
        bool stageByp = _stageBypass;
        Unchanged = Bypassed || (_stage != null && stageByp && _bypFrames >= _rate / 20 && !_graph.Active && !_graph.Compare && _old == null && _gain == 1.0
                                 && target == 1.0 && _lim == 1.0 && _match == 1.0);
        _bypFrames = stageByp ? Math.Min(_bypFrames + frames, _rate) : 0;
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
        var stage = _stage;
        double volume = target;
        bool measure = g.Measure && (g.Active || stage != null);
        if (measure) _kin.Add(buf, frames, volume);
        else if (g.Compare && _kin.E > 1e-10) _matchTo = Math.Clamp(Math.Sqrt(_kout.E / _kin.E), 1 / MatchMax, MatchMax);
        double matchTo = g.Compare ? _matchTo : 1;
        if (stage != null && _resetStage) { _resetStage = false; stage.Reset(); }
        double limit = Limit(g, stage);
        if (_holdN > 0) limit = Math.Min(limit, _hold);
        if (_next != null) limit = Math.Min(limit, Limit(_next, stage));
        if (limit < target) target = limit;
        double ramp = _next != null && _gain > target ? _rampFast : _ramp;   // (~5 ms down before a waiting setting)
        bool active = g.Active || _old != null;
        bool lim = g.Limiter;
        if (stage != null)
        {
            // the graph, the stage on the whole buffer, then the volume and the limiter
            if (active) for (int i = 0; i < frames * 2; i += 2) Graph(g, ref buf[i], ref buf[i + 1]);
            for (int at = 0; at < frames; at += StageBlock) stage.Process(buf.AsSpan(2 * at), Math.Min(StageBlock, frames - at));
            active = false;
        }
        for (int i = 0; i < frames * 2; i += 2)
        {
            double l = buf[i], r = buf[i + 1];
            if (active) Graph(g, ref l, ref r);
            if (_gain != target)
            {
                _gain += (target - _gain) * ramp;
                if (Math.Abs(_gain - target) < 1e-7) _gain = target;
            }
            l *= _gain; r *= _gain;
            if (measure) _kout.Add(l, r);
            if (_match != matchTo || matchTo != 1)
            {
                _match += (matchTo - _match) * _ramp;
                if (Math.Abs(_match - matchTo) < 1e-7) _match = matchTo;
                l *= _match; r *= _match;
            }
            if (_lim < 1)
            {
                _lim += (1 - _lim) * _limRel;
                if (_lim > 0.999999) _lim = 1;
            }
            if (lim)
            {
                // Apply the current sample's ceiling after the release step.
                double pk = Math.Max(Math.Abs(l), Math.Abs(r));
                if (pk * _lim > LimitAt) _lim = LimitAt / pk;
            }
            l *= _lim; r *= _lim;
            double al = Math.Abs(l), ar = Math.Abs(r);
            if (al > pl) pl = al;
            if (ar > pr) pr = ar;
            if (al >= 1.0) { Clips++; l = l > 0 ? 0.99999994 : -1.0; }
            if (ar >= 1.0) { Clips++; r = r > 0 ? 0.99999994 : -1.0; }
            buf[i] = l; buf[i + 1] = r;
        }
        PeakL = pl; PeakR = pr;
        if (_holdN > 0) _holdN = Math.Max(0, _holdN - frames);
    }

    // clipping protection: the graph's cap, counting the stage's largest gain too (0 when it guards itself)
    static double Limit(DspGraph g, IDspStage stage)
    {
        double sg = stage != null && g.AutoPreamp ? stage.MaxGainDb : 0;
        return sg > 0 ? Math.Pow(10, -(g.BoostDb + sg + 0.1) / 20) : g.GainLimit;
    }

    // the graph on one frame, crossfading from the previous one after a change
    void Graph(DspGraph g, ref double l, ref double r)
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
}

/// <summary>K-weighted (ITU-R BS.1770) energy of a stereo signal, followed with a ~3 s time constant.</summary>
sealed class KMeter
{
    readonly Biquad _shelf, _hp;
    readonly double _a;
    public double E;

    public KMeter(int rate)
    {
        _shelf = Biquad.Create(new EqBand { On = true, Type = "HS", Fc = 1681.974450955533, Gain = 3.999843853973347, Q = 0.7071752369554196 }, rate);
        _hp = Biquad.Create(new EqBand { On = true, Type = "HP", Fc = 38.13547087602444, Q = 0.5003270373238773 }, rate);
        _a = 1 - Math.Exp(-1.0 / (3.0 * rate));
    }

    public void Add(double l, double r)
    {
        _shelf.Process(ref l, ref r); _hp.Process(ref l, ref r);
        E += _a * (l * l + r * r - E);
    }

    public void Add(double[] buf, int frames, double gain)
    {
        for (int i = 0; i < frames * 2; i += 2) Add(buf[i] * gain, buf[i + 1] * gain);
    }
}
