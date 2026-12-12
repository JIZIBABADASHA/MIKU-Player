using System.Runtime.InteropServices;
using Miku.Extensibility;
using Miku.ProDsp;

[DllImport("prodsp")] static extern int probe_configs();
[DllImport("prodsp")] static extern int probe_destroyed();
[DllImport("prodsp")] static extern int probe_gate(int state);
static void Check(bool ok, string reason) { if (!ok) throw new Exception(reason); }

var ext = new ProDspExtension();
ext.Current.LinearPhase = true;
using var stage = new Stage(ext, 48000, 128);
var curve = Enumerable.Range(0, 15).Select(i => new DspBand("PK", 30 * Math.Pow(2, i * 0.6), 3, 1)).ToArray();
stage.SetHostEq(curve);
int before = probe_configs();
for (int i = 0; i < 100; ++i) stage.SetHostEq(curve.ToArray());
int duplicates = probe_configs() - before;
Console.WriteLine($"100 identical curves: {duplicates} extra native configurations");
curve[0] = curve[0] with { Gain = 6 };
stage.SetHostEq(curve);
Check(probe_configs() == before + duplicates + 1, "changed curve lost");
var buffer = new double[256];
for (int i = 0; i < 300; ++i) stage.Process(buffer, 128);
Check(stage.Latency == 8704, "unexpected linear phase delay");
// Resolve and warm every native entry point before measuring the steady state.
_ = stage.MaxGainDb;
_ = stage.Active;
long start = GC.GetAllocatedBytesForCurrentThread();
for (int i = 0; i < 2000; ++i) {
    stage.Process(buffer, 128);
    _ = stage.MaxGainDb;
    _ = stage.Active;
    _ = stage.Latency;
}
long bytes = GC.GetAllocatedBytesForCurrentThread() - start;
Console.WriteLine($"2000 audio buffers + status: {bytes} managed bytes");
Check(bytes == 0, "allocation in steady state");
probe_gate(1);
var reader = Task.Run(() => stage.Latency);
bool early;
try
{
    Check(SpinWait.SpinUntil(() => probe_gate(-1) == 2, 3000), "reader timeout");
    var release = Task.Run(stage.Dispose);
    Check(SpinWait.SpinUntil(() => stage.Latency == 0 || release.IsCompleted, 3000), "dispose timeout");
    early = probe_destroyed() != 0;
    Console.WriteLine($"Destroyed during live native read: {early}");
    probe_gate(0);
    await release;
}
finally { probe_gate(0); }
Check(await reader == 8704 && !early && probe_destroyed() == 1, "unsafe lifetime");
Check(duplicates == 0, "duplicate native configurations");
Check(stage.Latency == 0 && stage.MaxGainDb == 0 && !stage.Active, "stale status");
Console.WriteLine("PASS");
