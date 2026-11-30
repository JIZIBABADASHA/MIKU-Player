using System;
using System.Runtime.InteropServices;

namespace Miku.ProDsp;

/// <summary>The C ABI of native/prodsp.h.</summary>
static unsafe class Native
{
    public const int Abi = 1;
    public const int PK = 0, LSC = 1, HSC = 2, LP = 3, HP = 4;
    public const int L = 0, R = 1, M = 2, S = 3;

    [StructLayout(LayoutKind.Sequential)]
    public struct Band { public int Type, Ch; public double Freq, GainDb, Q; }

    [StructLayout(LayoutKind.Sequential)]
    public struct Config
    {
        public int Size, NBands;
        public Band* Bands;
        public int NLinear;
        public Band* Linear;
        public byte* IrPath;
        public double IrGainDb;
        public int Comp;
        public double CompLo, CompHi, CompAttackMs, CompReleaseMs;
        public fixed double CompThrDb[3];
        public fixed double CompRatio[3];
        public fixed double CompMakeupDb[3];
        public int AutoPreamp;
    }

    const string Lib = "prodsp";
    [DllImport(Lib)] public static extern int prodsp_abi();
    [DllImport(Lib)] public static extern IntPtr prodsp_create(double rate, int maxFrames);
    [DllImport(Lib)] public static extern void prodsp_destroy(IntPtr p);
    [DllImport(Lib)] public static extern int prodsp_configure(IntPtr p, Config* c, byte* err, int errLen);
    [DllImport(Lib)] public static extern void prodsp_bypass(IntPtr p, int on);
    [DllImport(Lib)] public static extern void prodsp_input_gain(IntPtr p, double gain);
    [DllImport(Lib)] public static extern void prodsp_process(IntPtr p, double* buf, int frames);
    [DllImport(Lib)] public static extern void prodsp_reset(IntPtr p);
    [DllImport(Lib)] public static extern int prodsp_latency(IntPtr p);
    [DllImport(Lib)] public static extern double prodsp_max_gain_db(IntPtr p);
    [DllImport(Lib)] public static extern int prodsp_active(IntPtr p);

    public static int TypeOf(string t) => (t ?? "").ToUpperInvariant() switch
    {
        "LSC" or "LS" => LSC, "HSC" or "HS" => HSC, "LP" or "LPQ" => LP, "HP" or "HPQ" => HP, _ => PK,
    };
    public static int ChannelOf(string c) => (c ?? "").ToUpperInvariant() switch { "L" => L, "R" => R, "M" => M, "S" => S, _ => -1 };
}
