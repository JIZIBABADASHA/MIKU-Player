using System.Collections.Generic;

namespace Miku.ProDsp;

/// <summary>The extension's settings (saved with MIKU's, key "prodsp.settings"). Defaults: everything off.</summary>
public sealed class ProSettings
{
    public bool On { get; set; } = true;
    /// <summary>Bands on one channel or mid / side (Ch: L, R, M, S).</summary>
    public List<ProBand> Bands { get; set; } = new();
    /// <summary>MIKU's own EQ as a linear-phase FIR (the stage takes it over).</summary>
    public bool LinearPhase { get; set; }
    public IrSettings Ir { get; set; } = new();
    public CompSettings Comp { get; set; } = new();
    /// <summary>Take the stage's largest boost off in front of it.</summary>
    public bool AutoPreamp { get; set; } = true;
}

public sealed class ProBand
{
    public bool On { get; set; } = true;
    public string Type { get; set; } = "PK";
    public string Ch { get; set; } = "L";
    public double Fc { get; set; } = 1000;
    public double Gain { get; set; }
    public double Q { get; set; } = 0.707;
}

public sealed class IrSettings
{
    public bool On { get; set; }
    public string Path { get; set; } = "";
    public double Gain { get; set; }
}

public sealed class CompSettings
{
    public bool On { get; set; }
    public double Lo { get; set; } = 200;
    public double Hi { get; set; } = 3000;
    public double Attack { get; set; } = 10;
    public double Release { get; set; } = 150;
    public List<CompBand> Bands { get; set; } = new() { new(), new(), new() };
}

public sealed class CompBand
{
    public double Threshold { get; set; } = -24;
    public double Ratio { get; set; } = 2;
    public double Makeup { get; set; }
}
