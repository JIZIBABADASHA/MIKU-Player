using System;
using System.Collections.Generic;
using System.Text.Json;
using System.Text.Json.Serialization;

namespace Miku;

public sealed class Track
{
    public string Id { get; set; }
    public string Path { get; set; }
    public string Title { get; set; } = "";
    public string Artist { get; set; } = "";
    public string AlbumArtist { get; set; } = "";
    public string Album { get; set; } = "";
    public string Genre { get; set; } = "";
    public string Composer { get; set; } = "";
    public int Year { get; set; }
    public int TrackNo { get; set; }
    public int DiscNo { get; set; }
    /// <summary>The disc this track is on within its album: the disc number tag, or the "[Disc 2]" in its album title
    /// when the tag doesn't tell the discs apart (each disc tagged 1, or not at all). Set when the library is grouped.</summary>
    [JsonIgnore] public int Disc { get => _disc > 0 ? _disc : DiscNo; set => _disc = value; }
    int _disc;
    public double Duration { get; set; }
    public int SampleRate { get; set; }
    public int Bits { get; set; }
    public int Channels { get; set; } = 2;
    public int Bitrate { get; set; }
    public string Codec { get; set; } = "";
    public long Size { get; set; }
    public long Mtime { get; set; }
    /// <summary>UTC ticks when this track first entered the library; preserved when its tags or path change.</summary>
    public long Added { get; set; }
    public bool HasPic { get; set; }
    public double? RgTrack { get; set; }
    public double? RgAlbum { get; set; }
    /// <summary>ReplayGain peaks (linear, 1.0 = full scale), so a core can raise a quiet track only as far as its peak allows.</summary>
    public double? RgTrackPeak { get; set; }
    public double? RgAlbumPeak { get; set; }
    /// <summary>Version of the tag reading rules this was read with (<see cref="Library.TagReader.Version"/>); 0 = before versions.</summary>
    public int ReadVer { get; set; }
    [JsonIgnore] public string AlbumId { get; set; }

    [JsonIgnore] public bool IsDsd => Codec == "DSF" || Codec == "DFF";
    [JsonIgnore] public bool IsLossy => Codec is "MP3" or "AAC" or "OGG" or "OPUS" or "WMA" or "YouTube";
    [JsonIgnore] public bool IsLive => Codec == "YouTube";
    [JsonIgnore] public string Ext => System.IO.Path.GetExtension(Path).ToLowerInvariant();
}

public sealed class Album
{
    public string Id { get; set; }
    public string Title { get; set; }
    public string Artist { get; set; }
    public int Year { get; set; }
    public string Genre { get; set; }
    public string Folder { get; set; }
    public string ArtPath { get; set; }
    public long Added { get; set; }
    public List<Track> Tracks { get; } = new();
    public bool Loose { get; set; }
    /// <summary>Albums that are versions of the same album (other folders, formats): same id; null when there is only this one.</summary>
    public string VersionGroup { get; set; }
}

public sealed class EqBand
{
    public bool On { get; set; } = true;
    public string Type { get; set; } = "PK"; // PK, LSC, HSC, LP, HP
    public double Fc { get; set; } = 1000;
    public double Gain { get; set; }
    public double Q { get; set; } = 0.707;
}

public sealed class CrossfeedConfig
{
    public bool On { get; set; }
    public double Fc { get; set; } = 700;
    public double Feed { get; set; } = 6;
}

public sealed class DspConfig
{
    public bool Enabled { get; set; }
    public bool EqOn { get; set; } = true;
    public double PreampDb { get; set; }
    public bool AutoPreamp { get; set; } = true;
    public List<EqBand> Bands { get; set; } = new();
    public string PresetName { get; set; } = "";
    public int PresetStrength { get; set; } = 100;
    public CrossfeedConfig Crossfeed { get; set; } = new();
    public double Balance { get; set; }
    public bool Invert { get; set; }
    /// <summary>Mix left and right into one channel, (L+R)/2 on both sides: the sum never clips.</summary>
    public bool Mono { get; set; }
    /// <summary>Stereo width in percent: 0 = mono, 100 = as recorded, 200 = twice as wide (mid/side).</summary>
    public double Width { get; set; } = 100;
    /// <summary>Left and right swapped.</summary>
    public bool Swap { get; set; }
    /// <summary>Loudness: a low and a high shelf for quiet listening, Loudness = strength 0–100 %.</summary>
    public bool LoudnessOn { get; set; }
    public double Loudness { get; set; } = 50;
    /// <summary>Peak limiter just under full scale, instead of hard clipping.</summary>
    public bool Limiter { get; set; }
    /// <summary>Delay per channel in ms (0–20), for speakers at different distances.</summary>
    public double DelayL { get; set; }
    public double DelayR { get; set; }
    /// <summary>"Hold to hear the original": every effect off for the moment, at the processed sound's loudness. Never saved.</summary>
    [JsonIgnore] public bool Compare { get; set; }
}

public sealed class EqPreset
{
    public string Name { get; set; }
    public bool? AutoPreamp { get; set; }
    public double PreampDb { get; set; }
    public List<EqBand> Bands { get; set; } = new();
    /// <summary>The modules' parts of the EQ (De-Asspy: its own bands, linear phase), as the panel wrote them.</summary>
    public JsonElement? Ext { get; set; }
}

public sealed class Settings
{
    public List<string> Folders { get; set; } = new();
    /// <summary>Watch the library folders and add new / changed music by itself (MusicLibrary.Watch).</summary>
    public bool WatchFolders { get; set; } = true;
    // Output
    public string AudioCore { get; set; } = "miku";       // miku（MIKU 本身的內核）| 擴充模組提供的內核 id
    public string OutputMode { get; set; } = "exclusive"; // exclusive | shared | asio
    // YouTube Music's own output (the YouTube bar): null = as set above; shared | asio = switched to while YouTube plays
    public string YtOutputMode { get; set; }
    // set while YouTube plays in YtOutputMode: the output mode the library's tracks go back to
    public string YtRestoreMode { get; set; }
    public string DeviceId { get; set; }
    public string AsioDriver { get; set; }
    public int BufferMs { get; set; } = 100;
    public string Upsampling { get; set; } = "off"; // off | 2x | max | fixed
    public int FixedRate { get; set; } = 192000;
    public bool Dop { get; set; } = false;                // older on/off setting, read when DsdMode isn't set
    /// <summary>How DSD files are played: native (ASIO native DSD) | dop | pcm. null = from the older Dop switch.</summary>
    public string DsdMode { get; set; }
    /// <summary>
    /// DSD playback as chosen, for an output. ASIO: native | dop | pcm (native falls back to PCM when the driver has
    /// no native DSD). WASAPI: dop | pcm — DoP only in exclusive mode; "native" (the older switch off) means PCM.
    /// </summary>
    public string DsdFor(string outputMode)
    {
        string m = DsdMode is "native" or "dop" or "pcm" ? DsdMode : (Dop ? "dop" : "native");
        if (outputMode == "asio") return m;
        return m == "dop" && outputMode != "shared" ? "dop" : "pcm";
    }
    public int DsdPcmRate { get; set; } = 176400;
    /// <summary>
    /// The highest DSD multiple the DAC takes (64 | 128 | 256 | 512); 0 = no limit. Some drivers accept DSD rates their
    /// DAC cannot play without reporting an error, so every core keeps DSD output at or below it (DSD files above it play
    /// as PCM). Shared by the cores.
    /// </summary>
    public int MaxDsd { get; set; }
    /// <summary>MaxDsd when it is one of the multiples, else 0 (no limit).</summary>
    public int DsdLimit() => MaxDsd is 64 or 128 or 256 or 512 ? MaxDsd : 0;
    public bool Gapless { get; set; } = true;
    public string ReplayGain { get; set; } = "off"; // off | track | album | source（只在播放量測響度的模組的頻道時，依曲目）
    public double ReplayGainPreamp { get; set; }
    /// <summary>
    /// The level (dB, 0 or below) for a track with no ReplayGain tag and no measurement while ReplayGain is on, so it
    /// is not louder than the levelled ones (foobar2000's "without RG info" preamp). 0 (the default): left as it is.
    /// </summary>
    public double ReplayGainNoInfoPreamp { get; set; }
    /// <summary>
    /// ReplayGain for a track (dB, preamp included), or null when off or the track has no gain tag (then the
    /// no-info preamp, when one is set). A track is raised
    /// only as far as its peak tag allows (the peak reaches full scale at most: foobar2000's "prevent clipping
    /// according to peak"); without a peak tag the gain only lowers the level. Every core uses this rule.
    /// </summary>
    public double? ReplayGainDb(Track t)
    {
        if (ReplayGain == "off" || t == null) return null;
        // a module that measures loudness (Miku.Extensibility.ILoudnessProvider): its measurement first (ReplayGain 2's
        // -18 LUFS reference, true peak), tags where it has none. "album": the album's loudness from its tracks', once
        // every track is measured (MeasuredAlbum), so an album is never half measured, half tagged
        if (ReplayGain == "source" && !PlayingLoudnessSource()) return null;
        if ((ReplayGain == "album" ? MeasuredAlbum?.Invoke(t) : Measured?.Invoke(t)) is var (lufs, tp) && double.IsFinite(lufs))
        {
            double top = tp > 0 ? -20 * Math.Log10(tp) : 0;
            return Math.Clamp(Math.Min(-18 - lufs + ReplayGainPreamp, top), -24, 24);
        }
        bool album = ReplayGain == "album";
        double? g = album ? (t.RgAlbum ?? t.RgTrack) : (t.RgTrack ?? t.RgAlbum);
        if (!g.HasValue) return NoInfoDb();
        double? peak = album ? (t.RgAlbum.HasValue ? t.RgAlbumPeak : t.RgTrackPeak) : (t.RgTrack.HasValue ? t.RgTrackPeak : t.RgAlbumPeak);
        double max = peak is > 0 ? -20 * Math.Log10(peak.Value) : 0;
        return Math.Clamp(Math.Min(g.Value + ReplayGainPreamp, max), -24, 24);
    }
    /// <summary>The no-info preamp in effect (only lowers: without a peak there is nothing to raise by), or null at 0.</summary>
    double? NoInfoDb() => ReplayGainNoInfoPreamp < -1e-9 ? Math.Max(ReplayGainNoInfoPreamp, -24) : null;
    /// <summary>
    /// The loudness module's measurement of a track (LUFS, true peak linear), or null when not measured; LUFS is
    /// -∞ for a track measured as silent (nothing to level). Set at start-up.
    /// </summary>
    public static Func<Track, (double Lufs, double Peak)?> Measured;
    /// <summary>The same for the track's album: from all its tracks (null until every one is measured). Set at start-up.</summary>
    public static Func<Track, (double Lufs, double Peak)?> MeasuredAlbum;

    /// <summary>
    /// An album's loudness from its tracks' (BS.1770 sums energy over time: the tracks' powers weighted by their
    /// length) and its highest peak; silent tracks add nothing. Null while a track is not measured. Each track is
    /// gated on its own, so it can differ a little from measuring the album in one go (well under 1 dB but for long
    /// silences).
    /// </summary>
    public static (double Lufs, double Peak)? AlbumLoudness(IEnumerable<Track> tracks)
    {
        double energy = 0, time = 0, peak = 0;
        foreach (var x in tracks)
        {
            if (Measured?.Invoke(x) is not var (l, p)) return null;
            if (!double.IsFinite(l)) continue;
            double w = x.Duration > 0 ? x.Duration : 1;
            energy += w * Math.Pow(10, l / 10);
            time += w;
            peak = Math.Max(peak, p);
        }
        return time > 0 ? (10 * Math.Log10(energy / time), peak) : null;
    }
    /// <summary>The loudness module's id (the queue source's "ext"), or null when there is none.</summary>
    public static string LoudnessSource;

    /// <summary>Whether the queue playing came from the loudness module (ReplayGain "source").</summary>
    bool PlayingLoudnessSource()
    {
        var src = QueueSource;
        return LoudnessSource != null && src is { ValueKind: JsonValueKind.Object } q
            && q.TryGetProperty("ext", out var ext) && ext.ValueKind == JsonValueKind.String && ext.GetString() == LoudnessSource;
    }

    /// <summary>What the ReplayGain of a track is based on, for the signal path ("MoodWave 量測", "依曲目" …).</summary>
    public string ReplayGainBasis(Track t)
    {
        if (ReplayGain == "album") return MeasuredAlbum?.Invoke(t) is var (al, _) && double.IsFinite(al) ? "measured-album" : "album";
        if (ReplayGain is "track" or "source" && Measured?.Invoke(t) is var (l, _) && double.IsFinite(l) && (ReplayGain == "track" || PlayingLoudnessSource()))
            return "measured";
        if (!(ReplayGain == "album" ? t.RgAlbum ?? t.RgTrack : t.RgTrack ?? t.RgAlbum).HasValue) return "no-info";
        return "track";
    }

    // Volume
    public string VolumeMode { get; set; } = "digital"; // digital | hardware | fixed
    public double VolumeDb { get; set; } = -20;
    public bool Muted { get; set; }
    // DSP
    public DspConfig Dsp { get; set; } = new();
    public List<EqPreset> Presets { get; set; } = new();
    /// <summary>The DSP panel's saves (整組存檔 and each effect's own), kept as the panel wrote them:
    /// { all: [{ name, v }], parts: { kind: [{ name, v }] } }.</summary>
    public JsonElement? DspSlots { get; set; }
    // Online
    public bool OnlineArt { get; set; } = true;
    public bool OnlineLyrics { get; set; } = true;
    public bool ArtistImages { get; set; } = true;
    public bool LyricsTranslation { get; set; } = true;
    /// <summary>AcoustID application key for the tag editor's 聲紋辨識 (acoustid.org/new-application).</summary>
    public string AcoustIdKey { get; set; }
    // Player state
    public string Repeat { get; set; } = "off"; // off | all | one
    public string AutoContinue { get; set; } = "off"; // off | albums | tracks: keep playing random music when the queue runs out
    public bool Shuffle { get; set; }
    public List<string> Queue { get; set; } = new();
    public int QueueIndex { get; set; } = -1;
    public int QueueContinuedFrom { get; set; } = -1;   // where the queue goes on with a module's Smart Playlist (Player.ContinuedFrom)
    public double ResumePosition { get; set; }
    /// <summary>Where the queue came from, when an extension module started it (MikuExt play's source); null otherwise.</summary>
    public JsonElement? QueueSource { get; set; }
    public HashSet<string> Favorites { get; set; } = new();
    /// <summary>The listener's own playlists (播放清單), in the order shown.</summary>
    public List<Playlist> Playlists { get; set; } = new();
    public List<string> Recent { get; set; } = new();         // track ids, most recent first
    public List<string> SearchHistory { get; set; } = new();  // search queries, most recent first
    public HashSet<string> ArtConfirmed { get; set; } = new();
    /// <summary>How a non-square album cover is framed (picked in the cover view): "full" (the whole picture on a
    /// blurred square) or "c:0.37" (a square cut, offset along the long side 0..1). No entry: as before.</summary>
    public Dictionary<string, string> ArtFrame { get; set; } = new();
    public Dictionary<string, double> LyricOffsets { get; set; } = new();
    public Dictionary<string, string> Ui { get; set; } = new();
    /// <summary>Settings of extension modules: id → key → value (see Host/Extensions.cs).</summary>
    public Dictionary<string, Dictionary<string, JsonElement>> Ext { get; set; } = new();
    /// <summary>Check GitHub for a new MIKU and download it in the background (Host/Updater.cs; 設定 → 其他).</summary>
    public bool AutoUpdate { get; set; } = true;
    /// <summary>
    /// 設定 → 音訊 → 進階 DSP: De-Asspy (per-channel EQ, linear phase, IR, virtual speakers, compressor) and the EQ card's
    /// 進階 view. Off: De-Asspy is not loaded at all. Null until chosen (then: on if De-Asspy was switched on before).
    /// </summary>
    public bool? AdvancedDsp { get; set; }
    /// <summary>進階 DSP was switched by hand; until then it follows whether De-Asspy itself was switched on.</summary>
    public bool AdvancedDspChosen { get; set; }
    // Phone remote (LAN web server)
    public bool RemoteEnabled { get; set; } = true;
    public int RemotePort { get; set; } = 8765;
    /// <summary>遠端音樂庫: another computer's MIKU whose library this one shows and plays (Library/RemoteLibrary.cs).</summary>
    public RemoteLibSettings RemoteLib { get; set; } = new();
    // Window
    public int[] Window { get; set; }
    public int WindowDpi { get; set; } // DPI associated with the saved physical size; 0 for older settings
    public bool Maximized { get; set; }
}

/// <summary>Settings.RemoteLib: the other computers' MIKU this one reads the library of (遠端音樂庫), shown together.</summary>
public sealed class RemoteLibSettings
{
    public List<RemoteEntry> Remotes { get; set; } = new();
    public bool Active { get; set; }
    /// <summary>Key of the one remote shown, or "" for all of them.</summary>
    public string Only { get; set; } = "";
    /// <summary>orig | 320 | 192 | 128</summary>
    public string Quality { get; set; } = "orig";
    public double CacheGB { get; set; } = 5;
    /// <summary>Folder offline albums are kept in; "" for MIKU's own.</summary>
    public string OfflineDir { get; set; } = "";
    /// <summary>Older settings held a single remote here; moved into Remotes on load.</summary>
    public string Url { get; set; }
    public string Token { get; set; }
}

/// <summary>One paired MIKU.</summary>
public sealed class RemoteEntry
{
    public string Url { get; set; }
    public string Token { get; set; }
    public string Name { get; set; }
}

/// <summary>A playlist the listener made (播放清單): a name and track ids, in order (a track may be in it more than once).</summary>
public sealed class Playlist
{
    public string Id { get; set; }
    public string Name { get; set; }
    public List<string> Tracks { get; set; } = new();
    public long Created { get; set; }
    public long Updated { get; set; }
}
