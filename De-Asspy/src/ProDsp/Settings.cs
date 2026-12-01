using System.Collections.Generic;

namespace Miku.ProDsp;

/// <summary>The extension's settings (saved with MIKU's, key "prodsp.settings"). Defaults: everything off.</summary>
public sealed class ProSettings
{
    public bool On { get; set; } = true;
    /// <summary>Bands on one channel or mid / side (Ch: L, R, M, S).</summary>
    public List<ProBand> Bands { get; set; } = new();
    /// <summary>The per-channel bands' own switch (off: kept, not run).</summary>
    public bool BandsOn { get; set; } = true;
    /// <summary>The other set (A / B): kept, not run; AbSlot names the one in Bands.</summary>
    public List<ProBand> BandsB { get; set; } = new();
    public string AbSlot { get; set; } = "A";
    /// <summary>MIKU's own EQ as a linear-phase FIR (the stage takes it over).</summary>
    public bool LinearPhase { get; set; }
    public IrSettings Ir { get; set; } = new();
    public CompSettings Comp { get; set; } = new();
    /// <summary>Take the stage's largest boost off in front of it.</summary>
    public bool AutoPreamp { get; set; } = true;
    /// <summary>Virtual speakers for headphones.</summary>
    public SpaceSettings Space { get; set; } = new();
}

public sealed class SpaceSettings
{
    public bool On { get; set; }
    /// <summary>A built-in head (hrtf\&lt;id&gt;.dahrtf beside the module) or "user:&lt;name&gt;" (imported, in the data folder).</summary>
    public string Head { get; set; } = "sadie-d1";
    public double Angle { get; set; } = 30;
    public double Room { get; set; } = 0.3;
    public double Amount { get; set; } = 0.4;
    /// <summary>Head size (the interaural time difference) 0.8 .. 1.2.</summary>
    public double Size { get; set; } = 1;
    /// <summary>"original": the centre keeps its tone; "speakers": real loudspeakers' tone.</summary>
    public string Timbre { get; set; } = "original";
    /// <summary>The head's file, resolved for the cores (not saved by the page).</summary>
    public string Path { get; set; } = "";
}

public sealed class ProBand
{
    public bool On { get; set; } = true;
    public string Type { get; set; } = "PK";
    public string Ch { get; set; } = "L";
    public double Fc { get; set; } = 1000;
    public double Gain { get; set; }
    public double Q { get; set; } = 0.707;
    /// <summary>LP / HP: dB per octave, 6 .. 96 (12: the RBJ filter with its Q).</summary>
    public int Slope { get; set; } = 12;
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
