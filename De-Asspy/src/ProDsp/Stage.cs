using System;
using System.Collections.Generic;
using System.Text;
using System.Linq;
using System.Threading;
using Miku.Extensibility;

namespace Miku.ProDsp;

/// <summary>One stream's stage: the native engine. Process / Reset on the audio thread, the rest elsewhere.</summary>
sealed unsafe class Stage : IDspStage
{
    readonly ProDspExtension _ext;
    readonly object _lock = new();   // configure / dispose (never taken on the audio thread)
    IntPtr _p;
    int _readers;
    ProSettings _configured;

    // A status query may outlive Live()'s snapshot. Never wait on the audio
    // thread: take a short lease, and let only Dispose wait for existing calls.
    readonly ref struct Lease
    {
        readonly Stage _stage;
        public readonly IntPtr Pointer;
        public Lease(Stage stage)
        {
            if (Volatile.Read(ref stage._p) == IntPtr.Zero)
            {
                _stage = null;
                Pointer = IntPtr.Zero;
                return;
            }
            _stage = stage;
            Interlocked.Increment(ref stage._readers);
            Pointer = Volatile.Read(ref stage._p);
        }
        public void Dispose() { if (_stage != null) Interlocked.Decrement(ref _stage._readers); }
    }

    IReadOnlyList<DspBand> _hostEq = Array.Empty<DspBand>();

    public string Error { get; private set; }

    public Stage(ProDspExtension ext, double rate, int maxFrames)
    {
        _ext = ext;
        _p = Native.prodsp_create(rate, Math.Max(1, maxFrames));
        if (_p == IntPtr.Zero) throw new InvalidOperationException("prodsp_create failed");
        Configure();
    }

    /// <summary>Hands the current settings (and MIKU's EQ, for the linear-phase FIR) to the engine.</summary>
    public void Configure()
    {
        lock (_lock)
        {
            if (_p == IntPtr.Zero) return;
            var s = _ext.Current;
            var bands = new List<Native.Band>();
            var linear = new List<Native.Band>();
            if (s.On)
            {
                if (s.BandsOn) foreach (var b in s.Bands)
                {
                    int ch = Native.ChannelOf(b.Ch);
                    if (b.On && ch >= 0 && Native.Shapes(b)) bands.Add(Native.BandOf(b, ch));
                }
                if (s.LinearPhase)
                    foreach (var b in _hostEq)
                        linear.Add(new Native.Band { Type = Native.TypeOf(b.Type), Freq = b.Freq, GainDb = b.Gain, Q = b.Q });
            }
            byte[] path = s.On && s.Ir.On && !string.IsNullOrEmpty(s.Ir.Path) ? Encoding.UTF8.GetBytes(s.Ir.Path + "\0") : null;
            var sp = s.Space ?? new SpaceSettings();
            string head = s.On && sp.On ? _ext.HeadPath(sp.Head) : null;
            byte[] hrtf = string.IsNullOrEmpty(head) ? null : Encoding.UTF8.GetBytes(head + "\0");
            var bandArr = bands.ToArray(); var linArr = linear.ToArray();
            var err = new byte[256];
            fixed (Native.Band* pb = bandArr)
            fixed (Native.Band* pl = linArr)
            fixed (byte* pp = path)
            fixed (byte* ph = hrtf)
            fixed (byte* pe = err)
            {
                var c = new Native.Config
                {
                    Size = sizeof(Native.Config), NBands = bandArr.Length, Bands = pb, NLinear = linArr.Length, Linear = pl,
                    IrPath = pp, IrGainDb = s.Ir.Gain, Comp = s.On && s.Comp.On ? 1 : 0,
                    CompLo = s.Comp.Lo, CompHi = s.Comp.Hi, CompAttackMs = s.Comp.Attack, CompReleaseMs = s.Comp.Release,
                    AutoPreamp = s.AutoPreamp ? 1 : 0,
                    Space = hrtf != null ? 1 : 0, SpaceTimbre = sp.Timbre == "speakers" ? 1 : 0, HrtfPath = ph,
                    SpaceAngle = sp.Angle, SpaceRoom = sp.Room, SpaceAmount = sp.Amount, SpaceHead = sp.Size,
                };
                for (int i = 0; i < 3; i++)
                {
                    var cb = i < s.Comp.Bands.Count ? s.Comp.Bands[i] : new CompBand();
                    c.CompThrDb[i] = cb.Threshold; c.CompRatio[i] = cb.Ratio; c.CompMakeupDb[i] = cb.Makeup;
                }
                int r = Native.prodsp_configure(_p, &c, pe, err.Length);
                _configured = r == 0 ? s : null;
                Error = r == 0 ? null : Encoding.UTF8.GetString(err, 0, Math.Max(0, Array.IndexOf(err, (byte)0)));
            }
        }
    }

    public void Process(Span<double> buffer, int frames)
    {
        if (frames <= 0 || buffer.Length < 2 * frames) return;
        using var lease = new Lease(this);
        if (lease.Pointer != IntPtr.Zero)
            fixed (double* b = buffer) Native.prodsp_process(lease.Pointer, b, frames);
    }

    public void Reset()
    {
        using var lease = new Lease(this);
        if (lease.Pointer != IntPtr.Zero) Native.prodsp_reset(lease.Pointer);
    }

    public void Bypass(bool on)
    {
        using var lease = new Lease(this);
        if (lease.Pointer != IntPtr.Zero) Native.prodsp_bypass(lease.Pointer, on ? 1 : 0);
    }

    public void InputGain(double gain)
    {
        using var lease = new Lease(this);
        if (lease.Pointer != IntPtr.Zero) Native.prodsp_input_gain(lease.Pointer, gain);
    }

    public void SetHostEq(IReadOnlyList<DspBand> bands)
    {
        lock (_lock)
        {
            if (_p == IntPtr.Zero) return;
            bands ??= Array.Empty<DspBand>();
            var s = _ext.Current;
            // SettingsChanged sends the host curve back after Configure. Avoid
            // posting a duplicate graph, but keep checking external files.
            if (ReferenceEquals(s, _configured) && !s.Ir.On && s.Space?.On != true && _hostEq.SequenceEqual(bands)) return;
            _hostEq = bands.ToArray();
            if (s.LinearPhase) Configure();
        }
    }

    public int Latency
    {
        get { using var lease = new Lease(this); return lease.Pointer == IntPtr.Zero ? 0 : Native.prodsp_latency(lease.Pointer); }
    }
    public double MaxGainDb
    {
        get { using var lease = new Lease(this); return lease.Pointer == IntPtr.Zero ? 0 : Native.prodsp_max_gain_db(lease.Pointer); }
    }
    public bool Active
    {
        get { using var lease = new Lease(this); return lease.Pointer != IntPtr.Zero && Native.prodsp_active(lease.Pointer) != 0; }
    }

    public void Dispose()
    {
        lock (_lock)
        {
            if (_p == IntPtr.Zero) return;
            var pointer = Interlocked.Exchange(ref _p, IntPtr.Zero);
            var wait = new SpinWait();
            while (Volatile.Read(ref _readers) != 0) wait.SpinOnce();
            Native.prodsp_destroy(pointer);
        }
        _ext.Forget(this);
    }
}
