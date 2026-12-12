using System;
using System.Collections.Generic;
using System.Threading.Tasks;

namespace Miku.Audio;

/// <summary>
/// The playback core used by Player / MainForm: <see cref="AudioEngine"/> (MIKU's own core, "miku"), or one an extension
/// module provides (<see cref="IAudioCoreProvider"/>). Settings.AudioCore picks one by id.
/// </summary>
public interface IAudioEngine : IDisposable
{
    Func<Track> PeekNext { get; set; }
    /// <summary>Asks other audio inside MIKU (the YouTube Music page) to let go of the DAC before a local track opens it.</summary>
    Func<Task> ReleaseOthers { get; set; }

    event Action<Track> TrackStarted;   // gapless transition
    event Action Ended;
    event Action<string> Failed;
    event Action Changed;
    /// <summary>A track is about to be loaded (used to pause YouTube before a local track takes the DAC).</summary>
    event Action<Track> Loading;

    SignalInfo Signal { get; }
    /// <summary>The last load failed because the output device could not be opened (not because the file is bad).</summary>
    bool LastFailureWasDevice { get; }
    /// <summary>The last load failed (an error, not a load that ended paused or was replaced by a newer one). A core
    /// without it: not loaded counts as failed.</summary>
    bool LastLoadFailed => !IsLoaded;
    Track Track { get; }
    bool IsPlaying { get; }
    bool IsLoaded { get; }
    /// <summary>A load is running. While it runs, Pause / Resume only set how it ends (paused or playing).</summary>
    bool IsLoading => false;
    /// <summary>Playing, or loading a track that will play (IsPlaying is false while a load reopens the output).</summary>
    bool PlayIntended => IsPlaying;
    DeviceCaps Caps { get; }
    double Position { get; }

    Task LoadAsync(Track t, double seek, bool play);
    void Pause();
    /// <summary>user false: a pause the listener did not ask for (the YouTube page paused itself). It must not change how a
    /// load running now ends (MIKU's core then leaves it to the load); a core without loads of its own just pauses.</summary>
    void Pause(bool user) => Pause();
    void Resume();
    Task SeekAsync(double pos);
    void Stop();
    /// <summary>Output settings changed: reopen the device at the current position.</summary>
    Task ReconfigureAsync();
    void InvalidateNext();
    void ApplyVolume();
    void ApplyDsp();
    (double l, double r, long clips, long underruns) Meter();
    /// <summary>Pre-quantization SRC peak data, when the core exposes it.</summary>
    (long overloads, double peak) ResamplingMeter() => (0, 0);
    bool ResamplingMeterAvailable => false;
    void RefreshSignal();
    /// <summary>Seconds between a YouTube Music sample entering the core and being heard; null: MIKU's own estimate.</summary>
    double? LiveLatency => null;
    /// <summary>PCM rates the ASIO driver accepts, when the core has it open and knows (null: not known / not open).</summary>
    List<int> AsioRates(string driver) => null;
    /// <summary>
    /// The core reads a file still being copied here (遠端音樂庫): its whole size is in &lt;file&gt;.growing until it is
    /// complete, and the core waits for the bytes not there yet instead of taking them as the end of the song. Then a
    /// song of another computer starts once its first part has arrived, not after the whole file.
    /// </summary>
    bool ReadsGrowingFiles => false;
}
