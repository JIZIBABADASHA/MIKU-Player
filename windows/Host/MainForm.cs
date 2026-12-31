using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.Drawing;
using System.IO;
using System.Linq;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Text.Json;
using System.Threading;
using System.Threading.Tasks;
using System.Windows.Forms;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;
using Miku.Audio;
using Miku.Library;

namespace Miku.Host;

public sealed class MainForm : Form
{
    const string AppHost = "app.miku";
    const string MediaHost = "media.miku";
    static readonly Color Bg = Color.FromArgb(14, 15, 19);

    readonly WebView2 _web;
    readonly Settings _s;
    readonly MusicLibrary _lib;
    // library.json (tens of MB in a large library) is read on a worker thread while the window and the page start
    // (_libLoad); the modules read the library as they start, so they come after it (_started). The page's and the phone's
    // requests wait for _started, covers and library.json for _libLoad.
    readonly Task _libLoad;
    readonly TaskCompletionSource _started = new();
    readonly CdService _cd;
    readonly RemoteLibrary _remoteLib;
    readonly ArtworkService _art;
    readonly LyricsService _lyrics;
    readonly MetadataService _meta = new();
    readonly FingerprintService _fp;
    CancellationTokenSource _fpJob;
    IAudioEngine _engine;
    readonly Player _player;
    readonly System.Windows.Forms.Timer _tick;
    System.Threading.Timer _offlineTimer;   // looks whether each library folder is there (LIB-18)
    readonly System.Windows.Forms.Timer _saveTimer;
    bool _ready;
    /// <summary>The load running now is of a library song (not the YouTube Music live track): see yt-pause.</summary>
    volatile bool _loadingLibrary;
    volatile bool _closing;
    long _lastWebRecovery;
    CancellationTokenSource _artJob;
    CancellationTokenSource _artSearch;
    string _artSearchId;
    CancellationTokenSource _lyricsJob;
    readonly string _debugDir;
    readonly System.Windows.Forms.Timer _debugTimer;
    bool _debugBusy;
    bool _scanStarted;
    WebView2 _yt;
    Task _ytInit;

    /// <summary>YouTube Music runs in its own WebView2 layered over the content area (same profile, so the login persists).</summary>
    Task EnsureYt() => _ytInit ??= InitYt();

    CoreWebView2SharedBuffer _ytBuf;
    YtMeta _ytMeta = new();
    Track _liveTrack;

    sealed class YtMeta
    {
        public double T { get; set; }
        public double D { get; set; }
        public bool P { get; set; }
        public string Title { get; set; }
        public string By { get; set; }
        public string Img { get; set; }
        public double Gap { get; set; }
    }
    string _ytSink;
    long _ytMetaAt;          // Stopwatch timestamp when _ytMeta arrived
    double _liveLatency;     // smoothed seconds from the page's currentTime to the DAC

    /// <summary>
    /// Position of YouTube Music as heard from the DAC. The page reports currentTime only about every 0.5 s while the
    /// state goes out every 0.2 s, so it is extrapolated from the moment the report arrived (otherwise the same old
    /// value is sent two or three times and the progress bar keeps jumping back). The page also runs ahead of what is
    /// heard by the capture / output buffers (about 0.4 s with the MIKU core, more with others): that latency is
    /// subtracted, smoothed so its natural ripple doesn't make the bar jitter, so the bar and lyrics follow the sound.
    /// </summary>
    double LivePosition(bool playing)
    {
        var m = _ytMeta;
        double t = m.T;
        if (m.P && playing && _ytMetaAt != 0)
            t += Math.Min(1.5, (Stopwatch.GetTimestamp() - _ytMetaAt) / (double)Stopwatch.Frequency);
        if (m.D > 0) t = Math.Min(t, m.D);
        double lat = LiveLatencyEstimate();
        _liveLatency = _liveLatency <= 0 ? lat : _liveLatency + (lat - _liveLatency) * 0.1;   // ~2 s time constant at 5 Hz
        return Math.Max(0, t - _liveLatency);
    }

    double LiveLatencyEstimate()
    {
        if (_engine.LiveLatency is double l) return l;      // a core that knows its own
        // MIKU core: LiveSource's fill (ring + its own buffer) + the output buffer
        return LiveBus.Fill + Math.Clamp(_s.BufferMs, 30, 1000) / 1000.0;
    }

    const string YtTapScript = @"(() => {
  if (window.top !== window) return;
  const wv = window.chrome && window.chrome.webview;
  if (!wv) return;
  let buf = null, ring = null, hdr = null, cap = 0, ctx = null, node = null, ready = null, lastMsg = 0, gapMax = 0, lastMeta = 0, kind = '';
  const hooked = new WeakSet();
  wv.addEventListener('sharedbufferreceived', e => {
    buf = e.getBuffer();
    hdr = new Uint32Array(buf, 0, 4);
    ring = new Float32Array(buf, 16);
    cap = ring.length / 2;
    hdr[0] = 0;
  });
  function write(l, r) {
    if (!ring) return;
    let w = hdr[0];
    for (let k = 0; k < l.length; k++) { const p = (w % cap) * 2; ring[p] = l[k]; ring[p + 1] = r[k]; w = (w + 1) >>> 0; }
    hdr[0] = w;
  }
  function chunk(l, r) {
    const now = performance.now();
    if (lastMsg) gapMax = Math.max(gapMax, now - lastMsg);
    lastMsg = now;
    write(l, r);
    if (now - lastMeta > 450) meta();
  }
  // the tap runs on the audio thread (AudioWorklet) and hands blocks to this thread by message, so a busy
  // page can only delay the audio (MIKU's buffer absorbs that) but never lose any of it
  const WORKLET = `class MikuTap extends AudioWorkletProcessor {
    constructor() { super(); this.n = 0; this.l = new Float32Array(2048); this.r = new Float32Array(2048); }
    process(inputs) {
      const i = inputs[0];
      if (i && i.length) {
        const L = i[0], R = i[1] || i[0];
        this.l.set(L, this.n); this.r.set(R, this.n); this.n += L.length;
        if (this.n >= 2048) {
          this.port.postMessage([this.l, this.r], [this.l.buffer, this.r.buffer]);
          this.l = new Float32Array(2048); this.r = new Float32Array(2048); this.n = 0;
        }
      }
      return true;
    }
  }
  registerProcessor('miku-tap', MikuTap);`;
  function ensure() {
    if (ready) return ready;
    // render without any output device: the page must never open the DAC itself
    try { ctx = new AudioContext({ sampleRate: 48000, latencyHint: 'playback', sinkId: { type: 'none' } }); }
    catch (e) { ctx = new AudioContext({ sampleRate: 48000, latencyHint: 'playback' }); }
    ready = (async () => {
      try {
        const url = URL.createObjectURL(new Blob([WORKLET], { type: 'application/javascript' }));
        await ctx.audioWorklet.addModule(url);
        node = new AudioWorkletNode(ctx, 'miku-tap', { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [2], channelCount: 2, channelCountMode: 'explicit' });
        node.port.onmessage = e => chunk(e.data[0], e.data[1]);
        kind = 'worklet';
      } catch (err) {
        // fallback: main-thread processor with a large buffer so short stalls don't drop audio
        node = ctx.createScriptProcessor(16384, 2, 2);
        node.onaudioprocess = e => { const ib = e.inputBuffer; chunk(ib.getChannelData(0), ib.numberOfChannels > 1 ? ib.getChannelData(1) : ib.getChannelData(0)); };
        kind = 'script';
      }
      node.connect(ctx.destination);
      wv.postMessage('yt-rate:' + ctx.sampleRate + ':' + (ctx.sinkId && ctx.sinkId.type ? 'none' : 'device') + ':' + kind);
    })();
    return ready;
  }
  async function hook(v) {
    try {
      await ensure();
      if (!hooked.has(v)) { hooked.add(v); ctx.createMediaElementSource(v).connect(node); }
      if (ctx.state !== 'running') await ctx.resume();
    } catch (err) { wv.postMessage('yt-err:' + (err && err.message || err)); }
  }
  // route every media element into the tap *before* it starts playing, so Chromium never opens its own
  // output stream on the DAC (even a muted one blocks WASAPI exclusive mode for MIKU)
  const origPlay = HTMLMediaElement.prototype.play;
  HTMLMediaElement.prototype.play = function () {
    const el = this;
    if (hooked.has(el)) return origPlay.apply(el, arguments);
    return hook(el).then(() => origPlay.call(el));
  };
  // hook any media element that already exists or appears later
  const scan = () => document.querySelectorAll('video, audio').forEach(v => { if (!hooked.has(v) && !v.paused) hook(v); });
  setInterval(scan, 1000);
  document.addEventListener('play', e => {
    const v = e.target;
    if (v && (v.tagName === 'VIDEO' || v.tagName === 'AUDIO')) hook(v);
    wv.postMessage('yt-play');
  }, true);
  document.addEventListener('pause', () => wv.postMessage('yt-pause'), true);
  // F11 = MIKU's full screen, also while this page has the keyboard focus
  document.addEventListener('keydown', e => { if (e.key === 'F11') { e.preventDefault(); e.stopPropagation(); wv.postMessage('miku-f11'); } }, true);
  window.__mikuStop = () => { document.querySelectorAll('video,audio').forEach(v => v.pause()); if (ctx && ctx.state === 'running') ctx.suspend(); };
  function meta() {
    lastMeta = performance.now();
    const v = document.querySelector('video');
    if (!v) return;
    const bar = document.querySelector('ytmusic-player-bar');
    const q = s => bar && bar.querySelector(s);
    const img = q('img.image') || q('img');
    const title = (q('.title') || {}).textContent || '';
    const [t, d] = trackTime(v, q, title);
    wv.postMessage(JSON.stringify({ k: 'meta', t, d, p: !v.paused,
      title, by: (q('.byline') || {}).textContent || '', img: img ? img.src : '', gap: Math.round(gapMax) }));
    gapMax = 0;
  }
  // YouTube Music plays a queue gaplessly as one media stream: the <video> timeline does not restart at 0 for each
  // song (currentTime / duration include the songs before it). The player bar's slider has the song's own position
  // (whole seconds) and length, so use its length, and the song's start in the stream (currentTime - slider value,
  // the smallest one seen for this song) to keep the exact, smooth currentTime.
  let songKey = '', songStart = null;
  function trackTime(v, q, title) {
    const ct = v.currentTime || 0, vd = isFinite(v.duration) ? v.duration : 0;
    const pb = q('#progress-bar');
    const now = pb ? parseFloat(pb.getAttribute('aria-valuenow') ?? pb.value) : NaN;
    const max = pb ? parseFloat(pb.getAttribute('aria-valuemax') ?? pb.max) : NaN;
    if (!(max > 0) || !isFinite(now)) return [ct, vd];
    const key = title + '|' + max;
    if (key !== songKey) { songKey = key; songStart = null; }
    const s = ct - now;   // the slider shows whole seconds: s overestimates the start by up to 1 s
    if (songStart === null || s < songStart || s > songStart + 2) songStart = s;   // > 2 s: the stream jumped (same song again)
    return [Math.min(max, Math.max(0, ct - songStart)), max];
  }
  // Seek to a position in the current song (the time MIKU shows). Use the player's own API, which maps the song time
  // onto the gapless stream itself; setting video.currentTime directly bypasses YouTube Music's player (and it is in
  // stream time, not song time). Fallback: the song's start in the stream + the song time.
  window.__mikuSeek = sec => {
    const p = document.getElementById('movie_player');
    if (p && typeof p.seekTo === 'function') { p.seekTo(sec, true); return 'api'; }
    const v = document.querySelector('video');
    if (!v) return 'none';
    v.currentTime = (songStart ?? 0) + sec;
    return 'video';
  };
  setInterval(() => { if (performance.now() - lastMeta > 450) meta(); }, 500);
})();";

    async Task InitYt()
    {
        _yt = new WebView2 { Visible = false, DefaultBackgroundColor = Color.FromArgb(3, 3, 3) };
        Controls.Add(_yt);
        _yt.BringToFront();
        await _yt.EnsureCoreWebView2Async(_web.CoreWebView2.Environment);
        var core = _yt.CoreWebView2;
        core.Settings.IsStatusBarEnabled = false;
        core.Settings.AreDevToolsEnabled = true;
        // shared memory ring the page writes captured audio into (2 s of 48 kHz stereo float)
        int cap = LiveBus.Rate * 2;
        _ytBuf = core.Environment.CreateSharedBuffer((ulong)(16 + cap * 2 * 4));
        LiveBus.Ptr = _ytBuf.Buffer;
        LiveBus.CapFrames = cap;
        await core.AddScriptToExecuteOnDocumentCreatedAsync(YtTapScript);
        core.DOMContentLoaded += (_, _) =>
        {
            try { core.PostSharedBufferToScript(_ytBuf, CoreWebView2SharedBufferAccess.ReadWrite, null); }
            catch (Exception ex) { Log.Error("YT shared buffer", ex); }
        };
        core.WebMessageReceived += (_, e) =>
        {
            string m = null;
            try { m = e.TryGetWebMessageAsString(); } catch { }
            if (m == "yt-play") _ = OnYtPlay();
            else if (m == "miku-f11") SetFullScreen(!_fullScreen);   // F11 while the YouTube Music page has the focus
            else if (m != null && m.StartsWith("yt-rate:"))
            {
                var parts = m.Split(':');
                if (int.TryParse(parts[1], out int sr) && sr > 8000) LiveBus.SourceRate = sr;
                _ytSink = string.Join("/", parts.Skip(2));
                Log.Info("YouTube capture " + m);
            }
            else if (m != null && m.StartsWith("yt-err:")) { Log.Info("YouTube audio hook: " + m); Post("error", new { message = "無法把 YouTube 的聲音導入 MIKU：" + m[7..] }); }
            // the page paused (its own button, or MIKU paused it because a library song is loading: Loading → PauseYt).
            // Not while a library song loads: the song clicked from YouTube Music stayed paused (the pause took the load's
            // play). A pause on the page while the live track itself opens still counts.
            else if (m == "yt-pause") { if (_engine.Track?.IsLive == true && _engine.IsPlaying && !(_engine.IsLoading && _loadingLibrary)) _engine.Pause(false); PostSoon("state"); }
            else if (m != null && m.StartsWith("{"))
            {
                try
                {
                    var meta = Json.Deserialize<YtMeta>(m);
                    if (meta != null)
                    {
                        meta.Title = meta.Title?.Trim(); meta.By = meta.By?.Trim();
                        bool changed = meta.Title != _ytMeta.Title || meta.By != _ytMeta.By;
                        _ytMeta = meta;
                        _ytMetaAt = Stopwatch.GetTimestamp();
                        if (changed && _engine.Track?.IsLive == true) PostSoon("state");
                    }
                }
                catch { }
            }
        };
        core.NewWindowRequested += (_, e) =>
        {
            // keep YouTube / Google sign-in inside the panel, open anything else in the browser
            var u = new Uri(e.Uri);
            if (u.Host.EndsWith("youtube.com") || u.Host.EndsWith("google.com") || u.Host.EndsWith("gstatic.com")) { e.Handled = true; core.Navigate(e.Uri); }
            else { e.Handled = true; OpenExternal(e.Uri); }
        };
        // the page's own audio output is never used (MIKU plays it); muting also stops Chromium from
        // opening the DAC, which would block exclusive mode
        core.IsMuted = true;
        try { await core.CallDevToolsProtocolMethodAsync("Page.setBypassCSP", "{\"enabled\":true}"); }
        catch (Exception ex) { Log.Error("YT bypass CSP", ex); }
        core.Navigate("https://music.youtube.com/");
    }

    /// <summary>YouTube started playing: route it through MIKU's engine (device, exclusive mode, DSP, volume).</summary>
    async Task OnYtPlay()
    {
        if (_engine.Track?.IsLive == true && _engine.IsLoaded)
        {
            if (!_engine.IsPlaying) _engine.Resume();
            PostSoon("state");
            return;
        }
        if (_ytLoading) return;
        _ytLoading = true;
        try
        {
            if (_engine.Track != null && !_engine.Track.IsLive) { _player.Stopped(); _player.SaveState(); }
            _liveTrack ??= new Track { Id = "yt-live", Title = "YouTube Music", Codec = "YouTube", SampleRate = LiveBus.Rate, Bits = 0, Channels = 2 };
            await _engine.LoadAsync(_liveTrack, 0, true);
            if (!_engine.IsLoaded && _engine.LastFailureWasDevice)
            {
                // the DAC may still be closing the album's stream: try once more before giving up
                await Task.Delay(800);
                if (_engine.Track?.IsLive == true) await _engine.LoadAsync(_liveTrack, 0, true); // unless an album track was picked meanwhile
            }
            // never leave YouTube playing silently: if MIKU couldn't take it, pause the page too
            if (!_engine.IsLoaded && _engine.Track?.IsLive == true) PauseYt();
        }
        finally { _ytLoading = false; }
        PostSoon("state");
    }

    bool LiveActive => _engine.Track?.IsLive == true;

    /// <summary>
    /// YouTube Music's own output (the YouTube bar: 跟隨設定 / WASAPI 共享 / ASIO). While YouTube plays the output mode is
    /// switched to it, and back to the library's as soon as a library track loads. Called as a track starts loading,
    /// before the core reads the output settings (Loading), so every core, a module's too, plays it that way.
    /// True when the output mode changed.
    /// </summary>
    bool YtOutput(Track t)
    {
        if (t == null) return false;
        string want = t.IsLive ? _s.YtOutputMode : null;
        if (want is not ("shared" or "asio") || (want == "asio" && Devices.AsioDrivers().Count == 0)) want = null;
        string mode;
        if (want != null)
        {
            if (_s.OutputMode != want) _s.YtRestoreMode ??= _s.OutputMode;
            mode = want;
        }
        else
        {
            mode = _s.YtRestoreMode ?? _s.OutputMode;
            _s.YtRestoreMode = null;
        }
        if (mode == _s.OutputMode) { SaveSoon(); return false; }
        Log.Info($"Output mode {_s.OutputMode} -> {mode} ({(t.IsLive ? "YouTube Music" : "library")})");
        _s.OutputMode = mode;
        SaveSoon();
        Post("settings", _s);
        return true;
    }
    bool _ytLoading; // switching to YouTube: the album track is still playing until the live stream opens

    async Task YtScript(string js)
    {
        if (_yt?.CoreWebView2 == null) return;
        WakeYt();
        try { await _yt.CoreWebView2.ExecuteScriptAsync(js); } catch { }
    }

    // YouTube Music's view stays once opened (the sign-in, the queue). Hidden and silent for 5 minutes, its page is
    // suspended (TrySuspendAsync: its timers, the audio hook's 0.5 s / 1 s checks and its renderer stop) until it is shown
    // again (that resumes it by itself) or MIKU drives it (WakeYt before every script).
    long _ytIdleSince;
    bool _ytSuspending;

    /// <summary>From the state tick: suspends the hidden, silent YouTube Music page after 5 minutes.</summary>
    void YtIdle()
    {
        var core = _yt?.CoreWebView2;
        if (core == null || _ytSuspending) return;
        bool busy = _yt.Visible || _ytMeta.P || _ytLoading || (LiveActive && _engine.IsPlaying);
        long now = Environment.TickCount64;
        if (busy) { _ytIdleSince = 0; return; }
        if (_ytIdleSince == 0) { _ytIdleSince = now; return; }
        if (now - _ytIdleSince < 300_000) return;
        try { if (core.IsSuspended) return; } catch { return; }
        _ytSuspending = true;
        _ = SuspendYt(core);
    }

    async Task SuspendYt(CoreWebView2 core)
    {
        try { if (await core.TrySuspendAsync()) Log.Info("YouTube Music view suspended (hidden, not playing)"); }
        catch (Exception ex) { Log.Info("YouTube Music suspend: " + ex.Message); }
        finally { _ytSuspending = false; _ytIdleSince = 0; }
    }

    void WakeYt()
    {
        _ytIdleSince = 0;
        try { if (_yt?.CoreWebView2 is { IsSuspended: true } core) core.Resume(); } catch { }
    }

    Task YtClick(string selector) => YtScript($"(document.querySelector('ytmusic-player-bar {selector}') || {{ click(){{}} }}).click()");

    void PauseYt()
    {
        if (_yt == null || !IsHandleCreated) return;
        BeginInvoke(new Action(async () =>
        {
            if (_yt.CoreWebView2 == null) return;
            try { if (_yt.CoreWebView2.IsSuspended) return; } catch { }   // a suspended page plays nothing
            try { await _yt.CoreWebView2.ExecuteScriptAsync("window.__mikuStop ? window.__mikuStop() : document.querySelectorAll('video,audio').forEach(v => v.pause())"); } catch { }
        }));
    }
    bool _autoArtStarted;

    /// <summary>
    /// Developer hook, only active when a "debug" folder exists next to the exe:
    /// runs debug\cmd.js in the page, then saves a screenshot and the result.
    /// </summary>
    async Task DebugTick()
    {
        if (_debugBusy || _web.CoreWebView2 == null) return;
        string cmd = Path.Combine(_debugDir, "cmd.js");
        if (!File.Exists(cmd)) return;
        _debugBusy = true;
        try
        {
            string script = await File.ReadAllTextAsync(cmd);
            File.Delete(cmd);
            string result;
            try { result = await _web.CoreWebView2.ExecuteScriptAsync(script); }
            catch (Exception ex) { result = "EXCEPTION " + ex.Message; }
            int wait = 900;
            var m = System.Text.RegularExpressions.Regex.Match(script, @"//\s*wait\s*(\d+)");
            if (m.Success) wait = int.Parse(m.Groups[1].Value);
            await Task.Delay(wait);
            using (var ms = new MemoryStream())
            {
                var cap = _web.CoreWebView2.CapturePreviewAsync(CoreWebView2CapturePreviewImageFormat.Png, ms);
                if (await Task.WhenAny(cap, Task.Delay(4000)) == cap && ms.Length > 0)
                    await File.WriteAllBytesAsync(Path.Combine(_debugDir, "shot.png"), ms.ToArray());
            }
            string log = "";
            try
            {
                using var lf = new FileStream(AppPaths.LogFile, FileMode.Open, FileAccess.Read, FileShare.ReadWrite);
                using var sr = new StreamReader(lf);
                string all = sr.ReadToEnd();
                log = all.Length > 6000 ? all[^6000..] : all;
            }
            catch { }
            await File.WriteAllTextAsync(Path.Combine(_debugDir, "result.txt"), result + "\n----- log -----\n" + log);
        }
        catch (Exception ex) { Log.Error("Debug", ex); }
        finally { _debugBusy = false; }
    }

    public MainForm()
    {
        _s = Json.Load<Settings>(AppPaths.Settings);
        if (_s.Dsp.Bands.Count == 0) _s.Dsp.Bands = DefaultBands();
        // closed while YouTube played in its own output: the library's output mode again
        if (_s.YtRestoreMode != null) { _s.OutputMode = _s.YtRestoreMode; _s.YtRestoreMode = null; }
        Text = Program.AppName;
        BackColor = Bg;
        AutoScaleDimensions = new SizeF(96, 96);
        AutoScaleMode = AutoScaleMode.Dpi;
        StartPosition = FormStartPosition.Manual;
        try { Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath); } catch { }
        // Create the native handle on the intended monitor before reading its DeviceDpi in Load.
        var wa = WindowScreen().WorkingArea;
        Location = new Point(wa.X + wa.Width / 4, wa.Y + wa.Height / 4);

        _web = new WebView2 { Dock = DockStyle.Fill, DefaultBackgroundColor = Bg };
        Controls.Add(_web);

        _lib = new MusicLibrary(_s);
        _libLoad = Task.Run(() => {
            try { FileMoves.Recover(Path.Combine(AppPaths.Root, "rename-journal")); }
            catch (Exception ex) { Log.Error("Recover renames", ex); }
            try { _lib.Load(); } catch (Exception ex) { Log.Error("Load library", ex); } });
        _cd = new CdService(_s);
        _cd.Changed += () => { var d = _cd.Disc; Post("cd", _cd.Info()); if (d != null) Post("art", new { kind = "a", id = d.Album.Id }); ValidateQueue(); };
        _cd.RipProgress += p => Post("cdRip", p);
        // 遠端音樂庫 (Library/RemoteLibrary.cs): another computer's MIKU library, listed here and played by this engine
        _remoteLib = new RemoteLibrary(_s);
        _remoteLib.Save += SaveSoon;
        _remoteLib.CanGrow = () => _engine?.ReadsGrowingFiles == true;
        _remoteLib.LibraryChanged += () => { ValidateQueue(); Post("library", new { revision = -Environment.TickCount }); };
        _remoteLib.Changed += () => PostRemoteLib();
        _remoteLib.OfflineDone += () => PostRemoteLib();
        _remoteLib.ArtChanged += id =>
        {
            Post("art", new { kind = "album", id });
            foreach (var t in _remoteLib.GetAlbum(id)?.Tracks ?? new List<Track>()) Post("art", new { kind = "track", id = t.Id });
        };
        _art = new ArtworkService(_lib, _s);
        // a remote album's picture as it is there, when its cover is cut here (on a worker thread: may wait on the network)
        _art.RemoteSource = id => _remoteLib.Art("/art/a/" + Uri.EscapeDataString(id), 2000, raw: true).GetAwaiter().GetResult();
        ArtworkService.DropOldThumbs();
        _lyrics = new LyricsService(_s);
        _fp = new FingerprintService(_s);
        _engine = CreateEngine();
        _player = new Player(_engine, _lib, _s);
        _update = new Updater(Application.ProductVersion, () => _s.AutoUpdate, () => Post("update", _update.Info()));
        WireEngine(_engine);
        _player.NowChanged += () => { PostSoon("state"); RaiseExt(library: false); };
        _player.QueueChanged += () => PostSoon("queue");
        _lib.ProgressChanged += p =>
        {
            Post("scan", p);
            if (!p.Scanning && !_autoArtStarted && _s.OnlineArt && _lib.Count > 0)
            {
                _autoArtStarted = true;
                var cts = _artJob = new CancellationTokenSource();
                _ = Task.Run(async () => { try { await _art.FetchAllMissing(null, cts.Token, retryMisses: false); } catch { } });
            }
        };
        _lib.Changed += () => { _player.Validate(); Post("library", new { revision = _lib.Revision }); RaiseExt(library: true); };
        // a library folder went away (an unplugged drive) or came back: its songs are shown greyed out and passed over
        // (LIB-18); the next song opened ahead of time is chosen again
        _lib.OfflineChanged += () => { try { _player.Engine.InvalidateNext(); } catch (Exception ex) { Log.Error("Offline: next", ex); } Post("offline", new { roots = _lib.OfflineRoots }); };
        // (the checks start once the library is loaded: StartOfflineChecks)
        _art.Updated += (kind, id) => Post("art", new { kind, id });

        _tick = new System.Windows.Forms.Timer { Interval = 200 };
        _tick.Tick += (_, _) =>
        {
            if (!_ready) return;
            // Minimized or covered by other windows (CheckShown), and nobody on the phone remote: nothing shows the state.
            // Paused: changes are posted at once (PostSoon), so a slower heartbeat is enough; playing keeps 5×/s for the
            // progress / meters.
            bool shown = WindowState != FormWindowState.Minimized && _uiShown != false, remote = _remote?.HasClients == true;
            int interval = _engine.IsPlaying ? 200 : 1000;
            if (_tick.Interval != interval) _tick.Interval = interval;
            if (shown || remote) Post("state", State(), tick: true);
            YtIdle();
            // a song of the other computer being copied before it plays: its progress (remote-lib.js)
            if (shown && _remoteLib.JobCount > 0 && ++_remoteLibTick % 3 == 0) PostRemoteLib();
        };
        _debugDir = Path.Combine(AppPaths.AppDir, "debug");
        if (Directory.Exists(_debugDir))
        {
            _debugTimer = new System.Windows.Forms.Timer { Interval = 400 };
            _debugTimer.Tick += async (_, _) => await DebugTick();
            _debugTimer.Start();
        }
        _saveTimer = new System.Windows.Forms.Timer { Interval = 1500 };
        _saveTimer.Tick += (_, _) => { _saveTimer.Stop(); SaveSettings(); };

        Load += async (_, _) => { RestoreWindow(); WatchShown(); await InitWebView(); };
        Shown += (_, _) => StartRemote();
        Shown += (_, _) => { if (_remoteLib.Paired) _ = Task.Run(async () => { if (await _remoteLib.Refresh() && _s.RemoteLib.Active) _remoteLib.StartEvents(); }); };
        // the first automatic check (30 s on) may stage a module in ext\.pending: not before StartExtensions has applied what
        // was staged for this start (it waits for library.json, which may take longer than that)
        Shown += async (_, _) => { await _started.Task; if (!_closing && !IsDisposed) _update.Start(); };
    }

    /// <summary>Drops the queue's songs that are gone; not before the library is loaded (every song looks gone then).</summary>
    void ValidateQueue() { if (_libLoad.IsCompleted) _player?.Validate(); }

    static List<EqBand> DefaultBands() => new[] { 32, 64, 125, 250, 500, 1000, 2000, 4000, 8000, 16000 }
        .Select((f, i) => new EqBand { Fc = f, Q = 1.0, Type = i == 0 ? "LSC" : i == 9 ? "HSC" : "PK" }).ToList();

    // ───────────────────────────── window chrome ─────────────────────────────

    [DllImport("dwmapi.dll")] static extern int DwmSetWindowAttribute(IntPtr hwnd, int attr, ref int value, int size);
    [DllImport("user32.dll")] static extern bool RegisterHotKey(IntPtr hWnd, int id, uint mods, uint vk);
    [DllImport("user32.dll")] static extern bool UnregisterHotKey(IntPtr hWnd, int id);

    protected override void OnHandleCreated(EventArgs e)
    {
        base.OnHandleCreated(e);
        try
        {
            int dark = 1;
            DwmSetWindowAttribute(Handle, 20, ref dark, 4);              // immersive dark mode
            int caption = Bg.R | (Bg.G << 8) | (Bg.B << 16);
            DwmSetWindowAttribute(Handle, 35, ref caption, 4);           // caption colour (Win 11)
            int text = 0xE6E2DC;
            DwmSetWindowAttribute(Handle, 36, ref text, 4);              // caption text colour
        }
        catch { }
        // Media keys. RegisterHotKey fails silently when another program (or a browser engine) holds a key first;
        // those keys then never reached MIKU. Every key that could not be registered is read with a low-level
        // keyboard hook instead, so play / pause, next and previous always work.
        var hookVks = new List<uint>();
        for (int i = 0; i < MediaVks.Length; i++)
            if (!RegisterHotKey(Handle, i + 1, 0, MediaVks[i])) hookVks.Add(MediaVks[i]);
        if (hookVks.Count > 0) StartMediaHook(hookVks);
    }

    static readonly uint[] MediaVks = { 0xB3, 0xB0, 0xB1, 0xB2 };   // play/pause, next, previous, stop (ids 1..4)

    int _keyWaiting;   // a media key pressed while MIKU starts (its id; 0: none)

    void MediaKey(int id)
    {
        if (!_started.Task.IsCompleted)
        {
            // the library is still loading (no queue yet): the key is done once it is read, not dropped (AU-6: the keys
            // work right after launch). Pressed again meanwhile: done once, the last key wins
            if (Interlocked.Exchange(ref _keyWaiting, id) == 0) _ = MediaKeyWhenStarted();
            return;
        }
        // while YouTube is the source, media keys drive the YouTube player (like MIKU's own buttons)
        switch (id)
        {
            case 1: _ = LiveActive ? YtClick(".play-pause-button") : _player.Toggle(); break;
            case 2: _ = LiveActive ? YtClick(".next-button") : _player.Next(); break;
            case 3: _ = LiveActive ? YtClick(".previous-button") : _player.Previous(); break;
            case 4: if (LiveActive) PauseYt(); else _engine.Pause(); break;
        }
    }

    async Task MediaKeyWhenStarted()
    {
        await _started.Task;   // back on the UI thread
        int id = Interlocked.Exchange(ref _keyWaiting, 0);
        if (id != 0 && !_closing && !IsDisposed) MediaKey(id);
    }

    delegate IntPtr LowLevelKeyboardProc(int nCode, IntPtr wParam, IntPtr lParam);
    [DllImport("user32.dll", SetLastError = true)] static extern IntPtr SetWindowsHookEx(int idHook, LowLevelKeyboardProc fn, IntPtr hMod, uint threadId);
    [DllImport("user32.dll")] static extern bool UnhookWindowsHookEx(IntPtr hhk);
    [DllImport("user32.dll")] static extern IntPtr CallNextHookEx(IntPtr hhk, int nCode, IntPtr wParam, IntPtr lParam);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] static extern IntPtr GetModuleHandle(string name);
    LowLevelKeyboardProc _mediaHookProc;   // kept so the delegate is not collected while the hook is in place
    IntPtr _mediaHook;
    HashSet<uint> _hookVks = new();

    void StartMediaHook(List<uint> vks)
    {
        _hookVks = new HashSet<uint>(vks);
        _mediaHookProc = (nCode, wParam, lParam) =>
        {
            const int WM_KEYDOWN = 0x0100, WM_SYSKEYDOWN = 0x0104;
            if (nCode >= 0 && (wParam == (IntPtr)WM_KEYDOWN || wParam == (IntPtr)WM_SYSKEYDOWN))
            {
                uint vk = (uint)Marshal.ReadInt32(lParam);
                if (_hookVks.Contains(vk))
                {
                    int id = Array.IndexOf(MediaVks, vk) + 1;
                    try { BeginInvoke(new Action(() => MediaKey(id))); } catch { }
                }
            }
            return CallNextHookEx(_mediaHook, nCode, wParam, lParam);
        };
        _mediaHook = SetWindowsHookEx(13 /* WH_KEYBOARD_LL */, _mediaHookProc, GetModuleHandle(null), 0);
    }

    protected override void WndProc(ref Message m)
    {
        if (m.Msg == 0x0312) // WM_HOTKEY
        {
            MediaKey(m.WParam.ToInt32());
        }
        base.WndProc(ref m);
    }

    bool _windowRestored;

    Screen WindowScreen()
    {
        var screens = Screen.AllScreens;
        int primary = Array.FindIndex(screens, s => s.Primary);
        return screens[WindowPlacement.DisplayIndex(WindowPlacement.ReadSaved(_s.Window),
            screens.Select(s => s.WorkingArea).ToArray(), Math.Max(0, primary))];
    }

    void RestoreWindow()
    {
        var wa = Screen.FromHandle(Handle).WorkingArea;
        MinimumSize = WindowPlacement.Minimum(wa, DeviceDpi);
        Bounds = WindowPlacement.Restore(wa, DeviceDpi, WindowPlacement.ReadSaved(_s.Window), _s.WindowDpi);
        _windowRestored = true;
        Log.Info($"Window: dpi={DeviceDpi}, workArea={wa}, bounds={Bounds}");
        if (_s.Maximized) WindowState = FormWindowState.Maximized;
    }

    /// <summary>
    /// WebView2 keeps rendering a minimized window (animations, the progress loop) unless it is told it's hidden.
    /// Hiding the control sets CoreWebView2Controller.IsVisible = false: Chromium stops drawing and throttles the
    /// page's timers until the window is restored. The YouTube Music view is left alone (it plays the sound).
    /// </summary>
    protected override void OnResize(EventArgs e)
    {
        base.OnResize(e);
        if (_web == null) return;
        bool visible = WindowState != FormWindowState.Minimized;
        if (visible) _shownTimer?.Start();
        if (_web.Visible != visible)
        {
            _web.Visible = visible;
            // minimized: WebView2 may trim the page's memory (caches it can rebuild)
            try { if (_web.CoreWebView2 != null) _web.CoreWebView2.MemoryUsageTargetLevel = visible ? CoreWebView2MemoryUsageTargetLevel.Normal : CoreWebView2MemoryUsageTargetLevel.Low; } catch { }
        }
        CheckShown();   // restored: the page catches up at once (state) instead of on the next tick
    }

    // ───────────────────────────── covered by other windows ─────────────────────────────
    // Chromium's own occlusion check is off (CalculateNativeWinOcclusion in InitWebView), so a page behind other windows
    // counted as seen and kept every theme's animations going. MIKU looks for itself: when nothing of the page shows
    // (another window over all of it, or MIKU on another virtual desktop) the page is told (windowVisibility, win-bridge.js)
    // and stops its decorations and progress loop, as on the Mac (mac-bridge.js); the state ticks pause as when minimized.

    [StructLayout(LayoutKind.Sequential)] struct POINT { public int X, Y; }
    [DllImport("user32.dll")] static extern IntPtr WindowFromPoint(POINT p);
    [DllImport("user32.dll")] static extern IntPtr GetAncestor(IntPtr hwnd, uint flags);
    [DllImport("dwmapi.dll")] static extern int DwmGetWindowAttribute(IntPtr hwnd, int attr, out int value, int size);
    delegate void WinEventProc(IntPtr hook, uint ev, IntPtr hwnd, int idObject, int idChild, uint thread, uint time);
    [DllImport("user32.dll")] static extern IntPtr SetWinEventHook(uint min, uint max, IntPtr hmod, WinEventProc proc, uint pid, uint tid, uint flags);
    [DllImport("user32.dll")] static extern bool UnhookWinEvent(IntPtr hook);

    bool? _uiShown;                  // what the page was last told (null: nothing since it loaded)
    System.Windows.Forms.Timer _shownTimer;
    WinEventProc _winEventProc;      // kept so the delegate is not collected while the hooks are in place
    readonly List<IntPtr> _winEventHooks = new();

    /// <summary>Some of the page shows: the window is on this virtual desktop and MIKU is what is at one of five points of
    /// it (the middle, four inner corners). A point with no window at all (off every screen) counts as shown.</summary>
    bool PageShown()
    {
        if (!IsHandleCreated || !Visible || WindowState == FormWindowState.Minimized) return false;
        try
        {
            if (DwmGetWindowAttribute(Handle, 14 /* DWMWA_CLOAKED */, out int cloaked, 4) == 0 && cloaked != 0) return false;
            var r = RectangleToScreen(ClientRectangle);
            if (r.Width < 4 || r.Height < 4) return true;
            int dx = Math.Min(16, r.Width / 4), dy = Math.Min(16, r.Height / 4);
            foreach (var (x, y) in new[] { (r.Left + r.Width / 2, r.Top + r.Height / 2), (r.Left + dx, r.Top + dy), (r.Right - 1 - dx, r.Top + dy),
                (r.Left + dx, r.Bottom - 1 - dy), (r.Right - 1 - dx, r.Bottom - 1 - dy) })
            {
                IntPtr w = WindowFromPoint(new POINT { X = x, Y = y });
                // MIKU's own popups (dialogs, the page's menus) are owned by it: they count as MIKU
                if (w == IntPtr.Zero || GetAncestor(w, 3 /* GA_ROOTOWNER */) == Handle) return true;
            }
            return false;
        }
        catch { return true; }
    }

    /// <summary>Tells the page when it starts or stops being seen.</summary>
    void CheckShown()
    {
        if (_closing || !_ready) return;
        bool shown = PageShown();
        if (shown == _uiShown) return;
        _uiShown = shown;
        Post("windowVisibility", new { visible = shown });
        if (shown) Post("state", State());   // catch up at once instead of on the next tick
    }

    /// <summary>Checked once a second while not minimized, and at once when any window comes to the front, is moved or
    /// sized, or is minimized / restored, and when MIKU is activated: the page resumes as soon as it is seen again.</summary>
    void WatchShown()
    {
        _shownTimer = new System.Windows.Forms.Timer { Interval = 1000 };
        _shownTimer.Tick += (_, _) => { if (WindowState == FormWindowState.Minimized) _shownTimer.Stop(); else CheckShown(); };
        _shownTimer.Start();
        _winEventProc = (_, _, _, _, _, _, _) => CheckShown();
        // EVENT_SYSTEM_FOREGROUND, EVENT_SYSTEM_MOVESIZEEND, EVENT_SYSTEM_MINIMIZESTART / MINIMIZEEND, from every process
        // (WINEVENT_OUTOFCONTEXT: delivered on this thread by its message loop)
        foreach (uint ev in new uint[] { 0x0003, 0x000B, 0x0016, 0x0017 })
        {
            IntPtr h = SetWinEventHook(ev, ev, IntPtr.Zero, _winEventProc, 0, 0, 0);
            if (h != IntPtr.Zero) _winEventHooks.Add(h);
        }
    }

    protected override void OnActivated(EventArgs e)
    {
        base.OnActivated(e);
        CheckShown();
    }

    protected override void OnDpiChanged(DpiChangedEventArgs e)
    {
        // The old monitor's minimum must not constrain the new monitor's suggested bounds.
        if (_windowRestored) MinimumSize = Size.Empty;
        base.OnDpiChanged(e);
        if (!_windowRestored) return;
        var wa = Screen.FromHandle(Handle).WorkingArea;
        MinimumSize = WindowPlacement.Minimum(wa, e.DeviceDpiNew);
        if (!_fullScreen && WindowState == FormWindowState.Normal)
            Bounds = WindowPlacement.Fit(Bounds, wa, MinimumSize);
    }

    // ───────────────────────────── playback core（Settings.AudioCore）─────────────────────────────

    /// <summary>
    /// The core Settings.AudioCore names: MIKU's own, or one an extension module provides (IAudioCoreProvider). A
    /// module's core is not there yet when MIKU starts (modules start with the page): MIKU's own plays meanwhile and
    /// the setting stays, so StartExtensions switches to it; a core whose module is gone leaves MIKU's own.
    /// </summary>
    IAudioEngine CreateEngine()
    {
        Action<Action> ui = a => { if (IsDisposed) return; if (InvokeRequired) Invoke(a); else a(); };
        if (CoreProvider() is { } p)
        {
            try { return p.CreateEngine(_s, ui); }
            catch (Exception ex) { Log.Error(p.CoreName + " core", ex); }
        }
        return new AudioEngine(_s, ui);
    }

    IAudioCoreProvider CoreProvider() =>
        string.IsNullOrEmpty(_s.AudioCore) || _s.AudioCore == "miku" ? null : _ext.Cores.FirstOrDefault(c => c.CoreId == _s.AudioCore);

    /// <summary>The cores the settings page offers: MIKU's own, then the modules'.</summary>
    object CoresDto() => new[] { new AudioCoreInfo { Id = "miku", Name = "FFmpeg" } }
        .Concat(_ext.Cores.Select(c => { var i = c.Info ?? new AudioCoreInfo(); i.Id = c.CoreId; i.Name = c.CoreName; return i; })).ToList();

    void WireEngine(IAudioEngine engine)
    {
        engine.Changed += () => { if (!ReferenceEquals(engine, _engine)) return; PostSoon("state"); RaiseExt(library: false); if (_engine.IsPlaying && _engine.Track?.IsLive != true && !_ytLoading) PauseYt(); };
        engine.Loading += t => { if (!ReferenceEquals(engine, _engine)) return; _loadingLibrary = t != null && !t.IsLive; YtOutput(t); if (t != null && !t.IsLive && LiveActive) PauseYt(); };
        engine.Failed += msg => { if (ReferenceEquals(engine, _engine)) Post("error", new { message = msg }); };
        // a DAC plugged in / removed or a new system output: the output picker and the settings page refresh
        if (engine is AudioEngine own) own.DevicesChanged += () => { if (ReferenceEquals(engine, _engine)) Post("devicesChanged", new { }); };
    }

    /// <summary>What was playing when the core switch started; the state shows it until the new core has loaded it.</summary>
    sealed record CoreSwitch(Track Track, bool Playing, double Pos, SignalInfo Signal);
    volatile CoreSwitch _switching;
    readonly SemaphoreSlim _coreSwitchGate = new(1, 1);
    int _coreSwitchRequest;

    async Task SwitchCoreAsync(int request)
    {
        await _coreSwitchGate.WaitAsync();
        try
        {
            if (!_closing && request == Volatile.Read(ref _coreSwitchRequest))
                await SwitchCoreOnceAsync();
        }
        catch (Exception ex)
        {
            Log.Error("Switch core", ex);
            if (!_closing) Post("error", new { message = "切換播放內核失敗：" + ex.Message });
        }
        finally { _coreSwitchGate.Release(); }
    }

    /// <summary>
    /// 設定切換了播放內核：短暫停頓後從同一個位置繼續（原本在播就繼續播，YouTube Music 也接著播）。
    /// 1. 先建立新內核、接上 Player 和介面，再停掉舊內核：舊內核在停止過程中發出的事件（例如 Ended）不會再讓 Player 換歌
    /// 2. 舊內核放開 DAC 之後才開新的：回收殘留的 WASAPI / COM 物件，再等一下（獨佔模式、ASIO 都需要時間交接）
    /// 3. 新內核開不到裝置時重試幾次
    /// </summary>
    async Task SwitchCoreOnceAsync()
    {
        var old = _engine;
        var t = old.Track;
        double pos = old.Position;
        bool play = old.IsPlaying;
        bool isLive = t?.IsLive == true;
        // until the new core has loaded the track, the state keeps showing it (otherwise the empty new core makes the
        // UI fall back to the queue's local track for a moment, or show "paused" at 0:00)
        _switching = t == null ? null : new CoreSwitch(t, play, pos, old.Signal);
        try
        {
            var engine = CreateEngine();
            _engine = engine;
            _player.ReplaceEngine(engine);
            WireEngine(engine);
            Log.Info($"Playback core: {(engine is AudioEngine ? "MIKU" : CoreProvider()?.CoreName ?? _s.AudioCore)} (switching at {(isLive ? "YouTube" : t?.Id ?? "-")} {pos:0.00}s, playing={play})");

            try { old.Stop(); } catch (Exception ex) { Log.Error("Stop old core", ex); }
            try { old.Dispose(); } catch (Exception ex) { Log.Error("Dispose old core", ex); }
            GC.Collect();
            GC.WaitForPendingFinalizers();
            GC.Collect();
            await Task.Delay(300);

            if (t != null)
            {
                for (int attempt = 1; !_closing && attempt <= 3; attempt++)
                {
                    await engine.LoadAsync(t, isLive ? 0 : pos, play);
                    if (!play || engine.IsLoaded || !engine.LastFailureWasDevice) break;
                    Log.Info($"Switch core: the DAC is not free yet (attempt {attempt}), retrying");
                    await Task.Delay(500);
                }
            }
        }
        finally { _switching = null; }
        if (!_closing) PostSoon("state");
    }

    // ───────────────────────────── full screen (F11) ─────────────────────────────

    bool _fullScreen;
    FormWindowState _beforeFullScreen;

    /// <summary>
    /// Full screen: no window frame, covering the taskbar. F11 toggles it (in the app and on the YouTube Music page),
    /// Esc leaves it when nothing else is open. Leaving restores the window as it was.
    /// </summary>
    void SetFullScreen(bool on)
    {
        if (on == _fullScreen || IsDisposed) return;
        SuspendLayout();
        if (on)
        {
            _beforeFullScreen = WindowState;
            // a maximized window must be restored first, or the borderless maximize keeps the old work area
            if (WindowState != FormWindowState.Normal) WindowState = FormWindowState.Normal;
            FormBorderStyle = FormBorderStyle.None;
            WindowState = FormWindowState.Maximized;
        }
        else
        {
            WindowState = FormWindowState.Normal;
            FormBorderStyle = FormBorderStyle.Sizable;
            WindowState = _beforeFullScreen == FormWindowState.Minimized ? FormWindowState.Normal : _beforeFullScreen;
        }
        _fullScreen = on;
        ResumeLayout();
        Post("fullscreen", new { on });
    }

    protected override void OnFormClosing(FormClosingEventArgs e)
    {
        Log.Info($"Window closing: {e.CloseReason}");
        _closing = true;
        _ready = false;
        _artSearch?.Cancel();
        _tick.Stop();
        _player.Stopped();
        _player.SaveState();
        // closed in full screen: remember the window as it was before it
        if (_fullScreen) SetFullScreen(false);
        _s.Maximized = WindowState == FormWindowState.Maximized;
        var b = WindowState == FormWindowState.Normal ? Bounds : RestoreBounds;
        _s.Window = new[] { b.X, b.Y, b.Width, b.Height };
        _s.WindowDpi = DeviceDpi;
        SaveSettings();
        for (int i = 1; i <= 4; i++) UnregisterHotKey(Handle, i);
        if (_mediaHook != IntPtr.Zero) { UnhookWindowsHookEx(_mediaHook); _mediaHook = IntPtr.Zero; }
        _shownTimer?.Stop();
        foreach (var h in _winEventHooks) UnhookWinEvent(h);
        _winEventHooks.Clear();
        try { _remote?.Dispose(); } catch { }
        try { _remoteLib.Dispose(); } catch { }
        _update.Stop();
        _offlineTimer?.Dispose();
        _ext.StopAll();
        try { _engine.Dispose(); } catch { }
        base.OnFormClosing(e);
    }

    /// <summary>
    /// Runs a write to a music file, trying again for a moment while the file is still in use: the playback core lets
    /// go of the track it played, or of the next one it opened ahead for gapless playback, a little after it is told to
    /// (Stop / InvalidateNext), sometimes after the 250 ms waited for it. Other failures are not retried.
    /// </summary>
    static void WhenFree(Action write)
    {
        for (int i = 0; ; i++)
        {
            try { write(); return; }
            catch (IOException ex) when (i < 8 && (ex.HResult & 0xFFFF) is 32 or 33)   // ERROR_SHARING_VIOLATION, ERROR_LOCK_VIOLATION
            {
                System.Threading.Thread.Sleep(250);
            }
        }
    }

    // While a DSP setting is only being tried ("hold to hear the original", a band soloed), the stored one is kept here:
    // the file always gets it, so a save in the meantime (or quitting while held) never stores the trial.
    DspConfig _dspKept;

    void SaveSettings()
    {
        try
        {
            lock (_s)
            {
                var kept = _dspKept;
                if (kept == null) { Json.SaveAtomic(AppPaths.Settings, _s); return; }
                var node = JsonSerializer.SerializeToNode(_s, Json.Options)!.AsObject();
                node["dsp"] = JsonSerializer.SerializeToNode(kept, Json.Options);
                Json.SaveAtomic(AppPaths.Settings, node);
            }
        }
        catch (Exception ex) { Log.Error("Save settings", ex); }
    }

    void SaveSoon()
    {
        if (_closing || !IsHandleCreated) return;
        try { BeginInvoke(new Action(() => { if (_closing) return; _saveTimer.Stop(); _saveTimer.Start(); })); }
        catch (InvalidOperationException) { /* the window closed after the handle check */ }
    }

    // ───────────────────────────── WebView2 ─────────────────────────────

    async Task InitWebView()
    {
        try
        {
            var options = new CoreWebView2EnvironmentOptions("--disable-features=msSmartScreenProtection,ElasticOverscroll,CalculateNativeWinOcclusion,HardwareMediaKeyHandling --disable-audio-output --autoplay-policy=no-user-gesture-required");
            var env = await CoreWebView2Environment.CreateAsync(null, AppPaths.WebView, options);
            await _web.EnsureCoreWebView2Async(env);
        }
        catch (Exception ex)
        {
            Log.Error("WebView2", ex);
            MessageBox.Show(this, Tr("需要 Microsoft Edge WebView2 執行階段才能顯示介面。\n請至 https://go.microsoft.com/fwlink/p/?LinkId=2124703 安裝後再開啟。",
                "需要 Microsoft Edge WebView2 运行时才能显示界面。\n请到 https://go.microsoft.com/fwlink/p/?LinkId=2124703 安装后再打开。",
                "MIKU needs the Microsoft Edge WebView2 Runtime to show its interface.\nInstall it from https://go.microsoft.com/fwlink/p/?LinkId=2124703 and open MIKU again.",
                "画面の表示には Microsoft Edge WebView2 ランタイムが必要です。\nhttps://go.microsoft.com/fwlink/p/?LinkId=2124703 からインストールしてから、もう一度開いてください。") + "\n\n" + ex.Message,
                Program.AppName, MessageBoxButtons.OK, MessageBoxIcon.Error);
            Close();
            return;
        }
        var core = _web.CoreWebView2;
        core.Settings.AreDefaultContextMenusEnabled = false;
        core.Settings.IsZoomControlEnabled = false;
        core.Settings.IsStatusBarEnabled = false;
        core.Settings.AreDevToolsEnabled = true;
        core.Settings.AreBrowserAcceleratorKeysEnabled = false;
        core.Settings.IsPinchZoomEnabled = false;
        core.Settings.IsSwipeNavigationEnabled = false;
        core.SetVirtualHostNameToFolderMapping(AppHost, Path.Combine(AppPaths.AppDir, "wwwroot"), CoreWebView2HostResourceAccessKind.Allow);
        // The modules' pages (ext.miku) are mapped before the page is opened: a mapping added later does not reach a page
        // already open, so with a large library (read after Navigate, below) every module's scripts failed to load until a
        // reload. The page asks for them only after init, which waits for the modules (_started), so staged installs are
        // in place by then. No ext\ folder: no module, and nothing is staged (the staging folder is inside it).
        if (Directory.Exists(ExtensionManager.Root))
            core.SetVirtualHostNameToFolderMapping(ExtensionManager.WebHost, ExtensionManager.Root, CoreWebView2HostResourceAccessKind.Allow);
        core.AddWebResourceRequestedFilter($"https://{MediaHost}/*", CoreWebView2WebResourceContext.All);
        core.WebResourceRequested += OnResource;
        core.WebMessageReceived += OnMessage;
        core.ProcessFailed += OnWebProcessFailed;
        core.NewWindowRequested += (_, e) => { e.Handled = true; OpenExternal(e.Uri); };
        core.NavigationStarting += (_, e) =>
        {
            if (!e.Uri.StartsWith($"https://{AppHost}/", StringComparison.OrdinalIgnoreCase)) { e.Cancel = true; OpenExternal(e.Uri); }
        };
        core.Navigate($"https://{AppHost}/index.html");   // the page loads while the library does
        await _libLoad;
        // closed while the library was read: OnFormClosing has stopped the modules already, none is started after it
        if (_closing || IsDisposed) return;
        try { StartExtensions(core); } catch (Exception ex) { Log.Error("[ext] start", ex); }
        StartOfflineChecks();
        _started.TrySetResult();
    }

    /// <summary>
    /// Looks every 3 s whether each library folder is there (LIB-18). Only once library.json is read: a folder that comes
    /// back is read again (RefreshFolders), and read against a library not loaded yet that would keep only that folder's
    /// songs and save them as the whole library.
    /// </summary>
    void StartOfflineChecks()
    {
        _lib.CheckOffline();
        _offlineTimer = new System.Threading.Timer(_ => _lib.CheckOffline(), null, 3000, 3000);
    }

    void OnWebProcessFailed(object sender, CoreWebView2ProcessFailedEventArgs e)
    {
        Log.Info($"WebView2 process failed: kind={e.ProcessFailedKind}, reason={e.Reason}, exit={e.ExitCode}, description={e.ProcessDescription}");
        if (_closing || IsDisposed) return;
        // Chromium recovers GPU/utility failures itself. Reload a crashed main renderer only;
        // an unresponsive renderer may still be doing work, so never repeatedly reload it.
        if (e.ProcessFailedKind == CoreWebView2ProcessFailedKind.RenderProcessExited)
        {
            _ready = false;
            long now = Environment.TickCount64;
            if (_lastWebRecovery != 0 && now - _lastWebRecovery < 60_000) return;
            _lastWebRecovery = now;
            try
            {
                ((CoreWebView2)sender).Reload();
                Log.Info("WebView2 renderer reloaded; audio core retained");
            }
            catch (Exception ex) { Log.Error("WebView2 recovery", ex); }
        }
        else if (e.ProcessFailedKind == CoreWebView2ProcessFailedKind.BrowserProcessExited)
        {
            _ready = false;
            MessageBox.Show(this, Tr("MIKU 的介面程序已停止，請關閉並重新開啟 MIKU。診斷資訊已記錄於 sonora.log。",
                "MIKU 的界面进程已停止，请关闭并重新打开 MIKU。诊断信息已记录于 sonora.log。",
                "MIKU's interface process stopped. Please close and reopen MIKU. Diagnostic details were saved to sonora.log.",
                "MIKU の画面プロセスが停止しました。MIKU を閉じて開き直してください。診断情報は sonora.log に記録されました。"),
                Program.AppName, MessageBoxButtons.OK, MessageBoxIcon.Warning);
        }
    }

    // ───────────────────────────── extension modules ─────────────────────────────

    readonly ExtensionManager _ext = new();
    readonly Updater _update;
    readonly List<ExtensionHost> _extHosts = new();

    /// <summary>
    /// The module that adds a stage to the DSP chain, or none (進階 DSP off): every stream of MIKU's core runs one
    /// (Audio/Dsp.cs), Daphne reads it too; a change to its settings rebuilds the signal path. Again when 進階 DSP is switched.
    /// </summary>
    readonly HashSet<Miku.Extensibility.IDspStageProvider> _stageWired = new();
    void WireDspStage()
    {
        var ds = _ext.DspStage;
        Miku.Audio.DspProcessor.StageProvider = ds;
        if (ds != null && _stageWired.Add(ds))
            ds.SettingsChanged += () => OnUi(() => { if (_ext.DspStage != null) _engine.ApplyDsp(); return Task.CompletedTask; });
    }

    /// <summary>Starts the optional modules in ext\ (Host/Extensions.cs) once the library is loaded, before the page asks for them.</summary>
    void StartExtensions(CoreWebView2 core)
    {
        // what 設定 → 其他 → 更新與擴充套件 staged for this start (Host/Updater.cs)
        try { Updater.ApplyPending(Application.ProductVersion); } catch (Exception ex) { Log.Error("[ext] pending", ex); }
        if (!Directory.Exists(ExtensionManager.Root)) return;   // (ext.miku is mapped before the page opens: InitWebView)
        // 進階 DSP (De-Asspy) is off unless chosen; until it is switched by hand it follows De-Asspy's own switch, so someone
        // who had it on before the choice existed keeps it (its settings say "On" as the Windows module writes them)
        if (!_s.AdvancedDspChosen)
            _s.AdvancedDsp = _s.Ext.TryGetValue("prodsp", out var pd) && pd.TryGetValue("settings", out var ps) && ps.ValueKind == JsonValueKind.Object
                && ps.EnumerateObject().Any(x => string.Equals(x.Name, "on", StringComparison.OrdinalIgnoreCase) && x.Value.ValueKind == JsonValueKind.True);
        _ext.Advanced = _s.AdvancedDsp == true;
        _ext.LoadAll((id, dir) =>
        {
            var host = new ExtensionHost(id, dir,
                tracks: () => _lib.AllTracks.Select(t => new Miku.Extensibility.ExtTrack(t.Id, t.Path, t.Title, t.Artist, t.Album, t.AlbumArtist,
                    t.Genre, t.Duration, t.SampleRate, t.Bits, t.Channels, t.Codec, t.Size, t.Mtime)).ToList(),
                playing: () => _engine.IsPlaying,
                upcoming: n =>
                {
                    var q = _player.Queue;
                    int i = _player.Index;
                    return i < 0 || i >= q.Count ? Array.Empty<string>() : q.Skip(i).Take(Math.Max(0, n)).ToList();
                },
                play: (ids, shuffle, start) => OnUi(() => _player.PlayList(ids.ToList(), start, shuffle)),
                post: (ev, data) => Post(ev, data),
                get: key => { lock (_s) return _s.Ext.TryGetValue(id, out var d) && d.TryGetValue(key, out var v) ? v.Clone() : null; },
                set: (key, value) =>
                {
                    lock (_s)
                    {
                        if (!_s.Ext.TryGetValue(id, out var d)) _s.Ext[id] = d = new();
                        if (value == null) d.Remove(key); else d[key] = JsonSerializer.SerializeToElement(value);
                    }
                    SaveSoon();
                });
            // the page adds to Recent on the UI thread: a copy taken meanwhile may need a second try
            host.Recent = () => { for (int i = 0; i < 3; i++) try { return _s.Recent.ToList(); } catch (InvalidOperationException) { } return Array.Empty<string>(); };
            host.Add = (ids, next) => OnUi(() => { _player.Add(ids.ToList(), next); return Task.CompletedTask; });
            host.Source = () => _player.Source;
            _extHosts.Add(host);
            return host;
        });
        // a module that measures loudness: ReplayGain levels tracks without tags by its measurements (Settings.ReplayGainDb)
        if (_ext.Loudness is var (lp, lid))
        {
            Settings.LoudnessSource = lid;
            Settings.Measured = t =>
            {
                try { return t?.Path != null && lp.TryGetLoudness(t.Path, out var l, out var p) ? (l, p) : null; }
                catch (Exception ex) { Log.Error("[ext] loudness", ex); return null; }
            };
            // a loose folder of singles is no album: each track its own
            Settings.MeasuredAlbum = t => _lib.GetAlbum(t?.AlbumId) is { Loose: false } a ? Settings.AlbumLoudness(a.Tracks.ToArray()) : Settings.Measured(t);
        }
        // a module that adds a stage to the DSP chain: every stream of MIKU's core runs one (Audio/Dsp.cs); a change to its
        // settings rebuilds the signal path (the stages reconfigure themselves)
        WireDspStage();
        // what played, for the modules (TrackPlayed); a module that chooses what plays when the queue runs out
        _player.Played += (t, seconds, skipped, stopped, source, back) =>
        {
            if (t == null || t.IsLive) return;
            var p = new Miku.Extensibility.ExtPlayed(t.Id, seconds, t.Duration, skipped, stopped, source) { Back = back };
            foreach (var h in _extHosts) h.RaiseTrackPlayed(p);
        };
        if (_ext.Continuation is var (cp, cid))
        {
            _player.ContinuationId = cid;
            _player.Continuation = (played, source, chosen) => cp.Continue(new Miku.Extensibility.ExtContinue(played, source, chosen));
        }
        // the chosen core came with a module: switch to it now that it is there (nothing is playing yet)
        if (_engine is AudioEngine && CoreProvider() != null)
            _ = SwitchCoreAsync(Interlocked.Increment(ref _coreSwitchRequest));
    }

    void RaiseExt(bool library)
    {
        foreach (var h in _extHosts)
            if (library) h.RaiseLibraryChanged(); else h.RaisePlaybackChanged();
    }

    /// <summary>Runs <paramref name="f"/> on the UI thread and completes when it does.</summary>
    Task OnUi(Func<Task> f)
    {
        if (!InvokeRequired) return f();
        var done = new TaskCompletionSource();
        BeginInvoke(new Action(async () =>
        {
            try { await f(); done.SetResult(); }
            catch (Exception ex) { done.SetException(ex); }
        }));
        return done.Task;
    }

    static void OpenExternal(string uri)
    {
        if (uri != null && (uri.StartsWith("https://") || uri.StartsWith("http://")))
            try { Process.Start(new ProcessStartInfo(uri) { UseShellExecute = true }); } catch { }
    }

    /// <summary>library.json and artwork, shared by the desktop page and the phone remote.</summary>
    /// <param name="own">this computer's own library and covers whatever the page shows (for the phone remote and other MIKUs)</param>
    async Task<(byte[] data, string type, string cache)> MediaAsync(string path, System.Collections.Specialized.NameValueCollection query, bool own = false)
    {
        int size = int.TryParse(query?["s"], out var sz) ? Math.Clamp(sz, 16, 2000) : 600;
        byte[] data = null; string type = "image/jpeg"; string cache = "max-age=86400";
        if (!_libLoad.IsCompleted) await _libLoad;
        bool raw = query?["raw"] == "1";   // the cover view: the picture whole, without the framing picked for it
        if (path == "/library.json")
        {
            data = !own && _remoteLib.Active ? _remoteLib.LibraryJson() : await Task.Run(() => _lib.ExportJson());
            type = "application/json; charset=utf-8"; cache = "no-store";
        }
        else if (path.StartsWith("/art/a/cd-")) data = _cd.CoverImage(size);
        // covers of the other computer's library come from there (kept on disk)
        else if (!own && path.StartsWith("/art/a/") && RemoteAlbum(Uri.UnescapeDataString(path[7..])))
        {
            string id = Uri.UnescapeDataString(path[7..]);
            // a cover picked or cut on this computer only (設定 → 遠端音樂庫 → 封面與裁切 off)
            data = !SyncArt && _art.HasLocalRemoteArt(id) ? await _art.AlbumAsync(id, size, raw) : await _remoteLib.Art(path, size, raw);
        }
        else if (!own && path.StartsWith("/art/t/") && RemoteTrack(Uri.UnescapeDataString(path[7..]))) data = await _remoteLib.Art(path, size, raw);
        else if (!own && path.StartsWith("/art/r/") && _remoteLib.Active) data = await _remoteLib.Art(path, size) ?? await _art.ArtistAsync(Uri.UnescapeDataString(path[7..]), size);
        else if (path.StartsWith("/art/a/")) data = await _art.AlbumAsync(Uri.UnescapeDataString(path[7..]), size, raw);
        else if (path.StartsWith("/art/t/")) data = await _art.TrackAsync(Uri.UnescapeDataString(path[7..]), size, raw);
        else if (path.StartsWith("/art/r/")) data = await _art.ArtistAsync(Uri.UnescapeDataString(path[7..]), size);
        return (data, type, cache);
    }

    async void OnResource(object sender, CoreWebView2WebResourceRequestedEventArgs e)
    {
        CoreWebView2Deferral deferral = null;
        CoreWebView2Environment environment = null;
        string requestUri = "(unavailable)";
        try
        {
            if (_closing || sender is not CoreWebView2 core) return;
            deferral = e.GetDeferral();
            environment = core.Environment;
            requestUri = e.Request.Uri;
            var uri = new Uri(requestUri);
            var (data, type, cache) = await MediaAsync(uri.AbsolutePath, System.Web.HttpUtility.ParseQueryString(uri.Query));
            if (_closing || IsDisposed) return;
            string headers = $"Content-Type: {type}\r\nCache-Control: {cache}\r\nAccess-Control-Allow-Origin: *";
            e.Response = data != null
                ? environment.CreateWebResourceResponse(new MemoryStream(data), 200, "OK", headers)
                : environment.CreateWebResourceResponse(null, 404, "Not Found", "Access-Control-Allow-Origin: *\r\nCache-Control: no-store");
        }
        catch (Exception ex)
        {
            Log.Error("Resource " + requestUri, ex);
            try { if (!_closing && environment != null) e.Response = environment.CreateWebResourceResponse(null, 500, "Error", "Access-Control-Allow-Origin: *"); } catch { }
        }
        finally
        {
            // A renderer/browser can exit while artwork is loading. COM completion must not
            // escape this async-void event handler during shutdown or renderer recovery.
            try { deferral?.Complete(); } catch (Exception ex) { if (!_closing) Log.Error("Resource completion", ex); }
        }
    }

    // ───────────────────────────── 遠端音樂庫 ─────────────────────────────

    int _remoteLibTick;
    bool RemoteTrack(string id) => !_lib.OwnsTrack(id) && _remoteLib.GetTrack(id) != null;
    bool RemoteAlbum(string id) => !_lib.OwnsAlbum(id) && _remoteLib.GetAlbum(id) != null;
    /// <summary>A song or album of the other computer: its files are there, so tags, covers and files are changed there.</summary>
    void RemoteOnly(string id)
    {
        if (id != null && (RemoteTrack(id) || RemoteAlbum(id))) throw new InvalidOperationException("這首歌在另一台電腦上，請在那台電腦的 MIKU 裡修改。");
    }
    object RemoteLibInfo() => _remoteLib.Info(_player?.Current, _engine?.IsLoaded == true);
    void PostRemoteLib() { try { Post("remoteLib", RemoteLibInfo()); } catch (Exception ex) { Log.Error("Remote library post", ex); } }

    // ───────────────────────────── phone remote ─────────────────────────────

    RemoteServer _remote;
    int _remoteTick;
    static readonly HashSet<string> RemoteEvents = new() { "state", "queue", "error", "library", "favs", "playlists" };
    // desktop RPCs a paired phone may call (nothing that opens dialogs, touches files or changes output settings)
    static readonly HashSet<string> RemoteAllowed = new()
    {
        "state", "queue", "play", "toggle", "next", "prev", "seek", "volume", "shuffle", "repeat",
        "queue.add", "queue.remove", "queue.move", "queue.jump", "queue.clear", "track", "lyrics", "lyricsLive",
        // the phone's 播放清單 and 最近聆聽 are the desktop's own
        "playlists.put", "recent.add", "search.add", "search.remove", "search.clear",
        // another MIKU showing this one's library (遠端音樂庫): an album's cover is changed here
        "art.info", "art.setUrl", "art.setData", "art.clear", "art.confirm", "art.reject", "art.frame",
    };

    /// <summary>設定 → 遠端音樂庫: edits of the other computer's albums go back to it (ui prefs, on unless turned off).</summary>
    bool SyncArt => !_s.Ui.TryGetValue("rlSyncArt", out var v) || v != "0";
    bool SyncFav => !_s.Ui.TryGetValue("rlSyncFav", out var v) || v != "0";

    /// <summary>art.info of a remote album while its cover is kept here: that computer's answer, with what was picked here.</summary>
    async Task<object> LocalRemoteArtInfo(string id, JsonElement a)
    {
        bool ov = _art.SourceOf(id) == "override";
        JsonElement host = default;
        try { host = await _remoteLib.AlbumRpc("art.info", id, a); } catch { if (!ov) throw; }
        string Str(string k) => host.ValueKind == JsonValueKind.Object && host.TryGetProperty(k, out var v) && v.ValueKind == JsonValueKind.String ? v.GetString() : null;
        bool confirmed = host.ValueKind == JsonValueKind.Object && host.TryGetProperty("confirmed", out var c) && c.ValueKind == JsonValueKind.True;
        string dims = ov && B(a, "dims") ? await Task.Run(() => _art.SourceDims(id)) : Str("dims");
        return new { source = ov ? "override" : Str("source") ?? "none", confirmed = ov || confirmed, dims, frame = _art.Frame(id) };
    }

    void StartRemote()
    {
        _remote ??= new RemoteServer(RemoteRpc, (p, q) => OnUi(() => MediaAsync(p, q, own: true)),
            (name, code) => Post("remotePair", new { name, code }),
            name => { Post("remotePaired", new { name }); Post("remoteChanged", RemoteInfo()); });
        // 「在手機上聽」 and other MIKUs: this computer's own files. The server starts when the window is shown, maybe before
        // library.json is read: a song asked for meanwhile waits for it instead of being "not found"
        _remote.TrackResolver ??= async id =>
        {
            if (!_libLoad.IsCompleted) await _libLoad;
            return _lib.OwnsTrack(id) ? _lib.GetTrack(id) : null;
        };
        _remote.Stop();
        if (_s.RemoteEnabled) _remote.Start(Math.Clamp(_s.RemotePort, 1024, 65535));
        Post("remoteChanged", RemoteInfo());
    }

    object RemoteInfo() => new
    {
        enabled = _s.RemoteEnabled,
        port = _s.RemotePort,
        running = _remote?.Running == true,
        error = _remote?.LastError,
        urls = _remote?.Running == true ? _remote.Urls() : new List<string>(),
        devices = _remote?.DeviceList() ?? new List<object>(),
        code = _remote?.PendingCode,
    };

    /// <summary>Runs on the UI thread (where the player, WebViews and settings live) and returns the result.</summary>
    Task<T> OnUi<T>(Func<Task<T>> f)
    {
        var tcs = new TaskCompletionSource<T>(TaskCreationOptions.RunContinuationsAsynchronously);
        try
        {
            BeginInvoke(new Action(async () =>
            {
                try { tcs.SetResult(await f()); } catch (Exception ex) { tcs.SetException(ex); }
            }));
        }
        catch (Exception ex) { tcs.SetException(ex); }
        return tcs.Task;
    }

    Task<object> RemoteRpc(string m, JsonElement a) => OnUi(async () =>
    {
        if (!_started.Task.IsCompleted) await _started.Task;
        switch (m)
        {
            case "hello":
                return (object)new
                {
                    app = "MIKU", version = Application.ProductVersion,
                    state = State(), queue = QueueDto(), favorites = _s.Favorites,
                    playlists = _s.Playlists, recent = _s.Recent, searchHistory = _s.SearchHistory,
                    revision = _lib.Revision, yt = _yt?.CoreWebView2 != null,
                    device = _engine.Caps?.Name,
                };
            case "fav":
                // a favourite changed on the phone (or by another computer's MIKU): this page shows it too
                await HandleRpc(m, a);
                Post("favs", _s.Favorites);
                return null;
            case "yt.toggle":
            case "yt.next":
            case "yt.prev":
                if (_yt?.CoreWebView2 == null) throw new InvalidOperationException("YouTube Music 還沒開啟，請先在電腦上的 MIKU 打開一次 YouTube Music。");
                await YtClick(m == "yt.toggle" ? ".play-pause-button" : m == "yt.next" ? ".next-button" : ".previous-button");
                return null;
        }
        if (!RemoteAllowed.Contains(m)) throw new InvalidOperationException("遙控不支援這個操作：" + m);
        return await HandleRpc(m, a);
    });

    // ───────────────────────────── tag editor ─────────────────────────────

    object TagsDto(string albumId)
    {
        var al = _lib.GetAlbum(albumId) ?? throw new InvalidOperationException("找不到這張專輯");
        return new
        {
            id = al.Id, folder = al.Folder, loose = al.Loose, artSource = _art.SourceOf(al.Id),
            tracks = al.Tracks.Select(t => new
            {
                id = t.Id, file = Path.GetFileName(t.Path), path = t.Path, title = t.Title, artist = t.Artist, albumArtist = t.AlbumArtist,
                album = t.Album, genre = t.Genre, composer = t.Composer, year = t.Year, track = t.TrackNo, disc = t.DiscNo,
                dur = Math.Round(t.Duration, 2), codec = t.Codec, hasPic = t.HasPic, writable = TagWriter.CanWrite(t.Path),
            }).ToList(),
        };
    }

    // files being written now (several albums can be written at once; one file is never written twice at the same
    // time) and how many files are written at once over all of them
    readonly HashSet<string> _tagsBusy = new(StringComparer.OrdinalIgnoreCase);
    static readonly SemaphoreSlim _writeSlots = new(4, 4);

    /// <summary>
    /// tags.save { id, tracks: [{ id, set: { field: value } }], cover: { mode: set | remove, url | data } }: writes the
    /// changed fields (and the cover, into every track) and reads the album again. A track that is playing is stopped
    /// while its file is rewritten and resumed afterwards at the same place.
    /// </summary>
    async Task<object> SaveTags(JsonElement a)
    {
        if (_lib.Progress.Scanning) throw new InvalidOperationException("媒體庫正在掃描，請等掃描完成後再儲存");
        string albumId = S(a, "id"), job = S(a, "job");
        var album = _lib.GetAlbum(albumId) ?? throw new InvalidOperationException("找不到這張專輯");
        var edits = new Dictionary<string, Dictionary<string, string>>();
        if (a.TryGetProperty("tracks", out var arr) && arr.ValueKind == JsonValueKind.Array)
            foreach (var e in arr.EnumerateArray())
            {
                string id = S(e, "id");
                if (id == null || !e.TryGetProperty("set", out var set) || set.ValueKind != JsonValueKind.Object) continue;
                var d = new Dictionary<string, string>();
                foreach (var p in set.EnumerateObject())
                    if (TagWriter.Fields.Contains(p.Name))
                        d[p.Name] = p.Value.ValueKind == JsonValueKind.String ? p.Value.GetString() : p.Value.ValueKind == JsonValueKind.Number ? p.Value.GetRawText() : "";
                if (d.Count > 0) edits[id] = d;
            }
        (byte[] Data, string Mime)? cover = null;
        bool removeCover = false;
        HashSet<string> coverIds = null;   // the cover goes into these tracks only (the editor's selection); null = all
        if (a.TryGetProperty("cover", out var cv) && cv.ValueKind == JsonValueKind.Object)
        {
            string mode = S(cv, "mode");
            var ids = L(cv, "ids");
            if (ids.Count > 0) coverIds = new HashSet<string>(ids);
            if (mode == "remove") removeCover = true;
            else if (mode == "current")
            {
                // the picture the album shows now (MIKU's own, online or the folder's), into the files
                var bytes = await Task.Run(() => _art.CurrentPicture(albumId)) ?? throw new InvalidOperationException("這張專輯沒有封面可以寫入");
                cover = TagWriter.PrepareCover(bytes);
            }
            else if (mode == "set")
            {
                byte[] bytes;
                string url = S(cv, "url"), data = S(cv, "data");
                if (!string.IsNullOrEmpty(data))
                {
                    int comma = data.IndexOf(',');
                    if (comma >= 0 && data.StartsWith("data:")) data = data[(comma + 1)..];
                    bytes = Convert.FromBase64String(data);
                }
                else if (!string.IsNullOrEmpty(url) && Uri.TryCreate(url, UriKind.Absolute, out var u) && (u.Scheme == "https" || u.Scheme == "http"))
                {
                    try { bytes = await Net.Http.GetByteArrayAsync(u); }
                    catch (Exception ex) { throw new InvalidOperationException("封面下載失敗：" + ex.Message); }
                }
                else throw new InvalidOperationException("封面圖片無效");
                cover = TagWriter.PrepareCover(bytes);
            }
        }
        bool coverChanged = cover != null || removeCover;
        // new file names (rename: [{ id, name }]): same folder, same extension
        var renames = new Dictionary<string, string>();
        if (a.TryGetProperty("rename", out var rn) && rn.ValueKind == JsonValueKind.Array)
            foreach (var e in rn.EnumerateArray())
            {
                string id = S(e, "id"), name = S(e, "name")?.Trim();
                var t = id == null ? null : _lib.GetTrack(id);
                if (t == null || t.AlbumId != albumId || string.IsNullOrEmpty(name)) continue;
                if (name.IndexOfAny(Path.GetInvalidFileNameChars()) >= 0 || name is "." or "..") throw new InvalidOperationException("檔名含有不能用的字元：" + name);
                string ext = Path.GetExtension(t.Path);
                if (!name.EndsWith(ext, StringComparison.OrdinalIgnoreCase)) name += ext;
                if (name != Path.GetFileName(t.Path)) renames[t.Id] = name;
            }
        // the tracks to write: the album's own (an id from elsewhere is ignored)
        bool CoverFor(Track t) => coverChanged && (coverIds == null || coverIds.Contains(t.Id));
        var targets = album.Tracks.Where(t => edits.ContainsKey(t.Id) || CoverFor(t) || renames.ContainsKey(t.Id)).ToList();
        bool wholeAlbumCover = coverChanged && album.Tracks.All(CoverFor);
        if (targets.Count == 0) return new { albumId, tracks = album.Tracks.Count, written = 0, failed = Array.Empty<object>() };

        var paths = new HashSet<string>(targets.Select(t => t.Path), StringComparer.OrdinalIgnoreCase);
        lock (_tagsBusy)
        {
            if (paths.Overlaps(_tagsBusy)) throw new InvalidOperationException("這張專輯正在寫入，請等它完成");
            _tagsBusy.UnionWith(paths);
        }
        try
        {
            using var edit = await _lib.BeginEdit();
            var cur = _engine.Track;
            bool touchesCurrent = cur != null && !cur.IsLive && paths.Contains(cur.Path) && _player.Current?.Id == cur.Id;
            bool wasPlaying = false; double pos = 0;
            if (touchesCurrent)
            {
                wasPlaying = _engine.IsPlaying; pos = _engine.Position;
                _engine.Stop();
                await Task.Delay(250);   // let a decoder / ffmpeg reading the file let go of it
            }
            else if (_player.PeekNext() is { } upcoming && paths.Contains(upcoming.Path)) _engine.InvalidateNext();

            try
            {
                var failed = new List<object>();
                int done = 0, written = 0;
                Post("tagsProgress", new { job, albumId, done = 0, total = targets.Count, file = "" });
                // several files at once (each file is its own TagLib object); _writeSlots caps it over all running saves
                await Task.Run(() => Parallel.ForEach(targets, new ParallelOptions { MaxDegreeOfParallelism = 4 }, t =>
                {
                    _writeSlots.Wait();
                    try
                    {
                        bool withCover = CoverFor(t);
                        if (withCover || edits.ContainsKey(t.Id))   // (a track that is only renamed has nothing to write)
                        {
                            WhenFree(() => TagWriter.Write(t.Path, edits.TryGetValue(t.Id, out var set) ? set : new Dictionary<string, string>(), withCover ? cover : null, withCover && removeCover, t));
                            Interlocked.Increment(ref written);
                        }
                    }
                    catch (Exception ex)
                    {
                        string msg = ex is UnauthorizedAccessException ? "沒有寫入權限" : ex is IOException ? "檔案正在被其他程式使用" : ex.Message;
                        lock (failed) failed.Add(new { file = Path.GetFileName(t.Path), error = msg });
                        Log.Error("Write tags " + t.Path, ex);
                    }
                    finally { _writeSlots.Release(); }
                    Post("tagsProgress", new { job, albumId, done = Interlocked.Increment(ref done), total = targets.Count, file = Path.GetFileName(t.Path) });
                }));
                Log.Info($"Tags written: {album.Title} — {written}/{targets.Count} files" + (coverChanged ? (removeCover ? ", cover removed" : ", cover embedded") : ""));
                // file names, after the tags (TagLib needs the old path)
                var moved = renames.Count == 0 ? new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase)
                    : await Task.Run(() => RenameFiles(album.Tracks.Where(t => renames.ContainsKey(t.Id)).Select(t => (t, renames[t.Id])).ToList(), failed));
                if (moved.Count > 0) MoveTrackIds(moved);
                // a cover for the whole album: the pictures MIKU keeps for it would hide the new one
                if (wholeAlbumCover && failed.Count < targets.Count) { _art.DropStoredArt(albumId); _s.ArtConfirmed.Remove(albumId); SaveSoon(); }
                var (newId, count) = await Task.Run(() => edit.RereadAlbum(albumId, moved));
                if (!wholeAlbumCover) _art.MoveStoredArt(albumId, newId);
                return new { albumId = newId, tracks = count, written, renamed = moved.Count, failed };
            }
            finally
            {
                // the track that was playing: on again from where it was (also when writing failed)
                if (touchesCurrent) { try { await _player.Reload(pos, wasPlaying); } catch (Exception ex) { Log.Error("Resume after tags", ex); } }
            }
        }
        finally { lock (_tagsBusy) _tagsBusy.ExceptWith(paths); }
    }

    // ───────────────────────────── 轉換格式 / CUE 分軌 ─────────────────────────────

    CancellationTokenSource _convertJob;

    sealed record ConvertItem(string Id, Track Src, double Start, double Length, Dictionary<string, string> Meta, string Target, string Final);

    static bool IsUnder(string path, string folder)
    {
        if (string.IsNullOrEmpty(path) || string.IsNullOrEmpty(folder)) return false;
        string f = Path.TrimEndingDirectorySeparator(Path.GetFullPath(folder)) + Path.DirectorySeparatorChar;
        return Path.GetFullPath(path).StartsWith(f, StringComparison.OrdinalIgnoreCase);
    }

    /// <summary>
    /// convert.start { ids, opts, mode, dir } / cue.split { id, opts, mode, dir } (<paramref name="cue"/>): converts the
    /// tracks (or cuts the album's big file at its CUE marks) with FFmpeg, several at a time, posting convertProgress.
    /// mode "folder": into dir (a folder per album when asked). mode "replace": next to the originals, which then go to
    /// the Recycle Bin; favourites, plays and the queue follow the new files and the album is read again.
    /// </summary>
    async Task<object> ConvertJob(JsonElement a, CueSheet cue)
    {
        if (_convertJob != null) throw new InvalidOperationException("正在轉換其他檔案，請稍候");
        if (!Ffmpeg.Available) throw new InvalidOperationException("找不到 FFmpeg，無法轉換格式");
        var o = ConvertOptions.From(a.ValueKind == JsonValueKind.Object && a.TryGetProperty("opts", out var oe) ? oe : default);
        string ext = AudioConverter.Ext(o.Format);
        bool replace = S(a, "mode") == "replace";
        if (replace && cue != null && !cue.Complete)
            throw new InvalidOperationException("CUE 有缺少或無效的曲目，請另存到資料夾，保留原檔");
        string dir = S(a, "dir");
        if (!replace && (string.IsNullOrWhiteSpace(dir) || !Directory.Exists(dir))) throw new InvalidOperationException("請先選擇要放檔案的資料夾");
        if (replace && _lib.Progress.Scanning) throw new InvalidOperationException("媒體庫正在掃描，請等掃描完成後再轉換");

        // what to make: (id for the page, source, part of it, tags, file name)
        var jobs = new List<(string Id, Track Src, double Start, double Length, Dictionary<string, string> Meta, string Name)>();
        if (cue == null)
        {
            foreach (var id in L(a, "ids"))
            {
                var t = _lib.GetTrack(id);
                if (t != null && !t.IsLive) jobs.Add((t.Id, t, 0, 0, null, Path.GetFileNameWithoutExtension(t.Path)));
            }
        }
        else
        {
            string Or(string x, string y) => string.IsNullOrWhiteSpace(x) ? y : x;
            foreach (var ct in cue.Tracks)
            {
                var src = ct.Source;
                var meta = new Dictionary<string, string>
                {
                    ["title"] = Or(ct.Title, "Track " + ct.No),
                    ["artist"] = Or(ct.Performer, Or(cue.Performer, src.Artist)),
                    ["album"] = Or(cue.Title, src.Album),
                    ["album_artist"] = Or(cue.Performer, src.AlbumArtist),
                    ["composer"] = Or(ct.Songwriter, cue.Songwriter),
                    ["genre"] = Or(cue.Genre, src.Genre),
                    ["date"] = Or(cue.Date, src.Year > 0 ? src.Year.ToString() : ""),
                    ["track"] = $"{ct.No}/{cue.Tracks.Count}",
                    ["disc"] = src.DiscNo > 0 ? src.DiscNo.ToString() : "",
                };
                jobs.Add(("c" + ct.No, src, ct.Start, ct.Length, meta, $"{ct.No:00} {meta["title"]}"));
            }
        }
        if (jobs.Count == 0) return new { done = 0, failed = Array.Empty<object>(), cancelled = false };

        // where each file goes (never over an existing file)
        var failed = new List<object>();
        var reserved = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var items = new List<ConvertItem>();
        var outFolders = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (var j in jobs)
        {
            string stem = AudioConverter.SafeName(j.Name);
            if (replace)
            {
                string folder = Path.GetDirectoryName(j.Src.Path) ?? "";
                string final = cue != null ? Path.Combine(folder, stem + ext) : Path.ChangeExtension(j.Src.Path, ext);
                bool same = cue == null && string.Equals(final, j.Src.Path, StringComparison.OrdinalIgnoreCase);   // FLAC → FLAC
                if (!same && (File.Exists(final) || !reserved.Add(final)))
                {
                    failed.Add(new { file = Path.GetFileName(final), error = "已經有同名的檔案" });
                    Post("convertProgress", new { id = j.Id, state = "skip", error = "已經有同名的檔案" });
                    continue;
                }
                items.Add(new ConvertItem(j.Id, j.Src, j.Start, j.Length, j.Meta, Path.Combine(folder, "MIKU-" + Guid.NewGuid().ToString("N") + ".miku-new"), final));
            }
            else
            {
                string folder = dir;
                if (o.AlbumFolder)
                {
                    var al = _lib.GetAlbum(j.Src.AlbumId);
                    string name = cue != null && cue.Title.Length > 0 ? cue.Title : al == null ? j.Src.Album : al.Loose ? Path.GetFileName(al.Folder) : al.Title;
                    folder = Path.Combine(dir, AudioConverter.SafeName(string.IsNullOrWhiteSpace(name) ? "未知專輯" : name));
                    outFolders.Add(folder);
                    if (cue == null && al != null && al.Tracks.Select(t => t.Disc).Distinct().Count() > 1) folder = Path.Combine(folder, "Disc " + j.Src.Disc);
                }
                string target = Path.Combine(folder, stem + ext);
                for (int n = 2; File.Exists(target) || !reserved.Add(target); n++) target = Path.Combine(folder, $"{stem} ({n}){ext}");
                items.Add(new ConvertItem(j.Id, j.Src, j.Start, j.Length, j.Meta, target, target));
            }
        }

        // Reserve only the inputs we will replace. Other albums can still be edited during encoding.
        var inputs = replace ? items.Select(i => i.Src.Path).ToHashSet(StringComparer.OrdinalIgnoreCase) : new HashSet<string>();
        lock (_tagsBusy)
        {
            if (inputs.Overlaps(_tagsBusy)) throw new InvalidOperationException("這張專輯正在寫入，請等它完成");
            _tagsBusy.UnionWith(inputs);
        }
        var cts = _convertJob = new CancellationTokenSource();
        try
        {
            var converted = new List<ConvertItem>();
            object gate = new();
            int done = 0;
            using (var slots = new SemaphoreSlim(Math.Clamp(Environment.ProcessorCount / 2, 1, 4)))
            {
                await Task.WhenAll(items.Select(it => Task.Run(async () =>
                {
                    await slots.WaitAsync();
                    try
                    {
                        if (cts.IsCancellationRequested) { Post("convertProgress", new { id = it.Id, state = "skip", error = "已停止" }); return; }
                        Post("convertProgress", new { id = it.Id, state = "run", pct = 0 });
                        byte[] pic = o.Cover ? (TagReader.EmbeddedPicture(it.Src) ?? _art.CurrentPicture(it.Src.AlbumId)) : null;
                        Directory.CreateDirectory(Path.GetDirectoryName(it.Target));
                        int last = 0;
                        await AudioConverter.Convert(it.Src, it.Target, o, _s.DsdPcmRate, pic, x =>
                        {
                            int pct = (int)(x * 100);
                            if (pct != last) { last = pct; Post("convertProgress", new { id = it.Id, state = "run", pct = x }); }
                        }, cts.Token, it.Start, it.Length, it.Meta);
                        lock (gate) converted.Add(it);
                        if (!replace) { Interlocked.Increment(ref done); Post("convertProgress", new { id = it.Id, state = "done" }); }
                    }
                    catch (OperationCanceledException) { Post("convertProgress", new { id = it.Id, state = "skip", error = "已停止" }); }
                    catch (Exception ex)
                    {
                        Log.Error("Convert " + it.Src.Path, ex);
                        lock (gate) failed.Add(new { file = Path.GetFileName(it.Final), error = ex.Message });
                        Post("convertProgress", new { id = it.Id, state = "fail", error = ex.Message });
                    }
                    finally { slots.Release(); }
                })));
            }
            Log.Info($"Converted {converted.Count}/{items.Count} → {o.Format}" + (cue != null ? " (CUE)" : "") + (replace ? " (replace)" : " → " + dir));

            string albumId = null;
            if (replace && converted.Count > 0)
            {
                using var edit = await _lib.BeginEdit(cts.Token);
                cts.Token.ThrowIfCancellationRequested();
                var published = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
                // Publish only completed files. Never index partial outputs during a long conversion.
                foreach (var it in converted.ToArray())
                {
                    if (string.Equals(it.Src.Path, it.Final, StringComparison.OrdinalIgnoreCase)) continue;
                    try
                    {
                        published[it.Final] = FileMoves.Publish(it.Target, it.Final);
                    }
                    catch (Exception ex)
                    {
                        converted.Remove(it);
                        failed.Add(new { file = Path.GetFileName(it.Final), error = ex.Message });
                        Post("convertProgress", new { id = it.Id, state = "fail", error = ex.Message });
                    }
                }
                // the originals go to the Recycle Bin; a track that is playing is stopped first (its file must be let go)
                var leaving = new HashSet<string>(converted.Select(i => i.Src.Path), StringComparer.OrdinalIgnoreCase);
                var cur = _engine.Track;
                bool touches = cur != null && !cur.IsLive && leaving.Contains(cur.Path);
                bool wasPlaying = false; double pos = 0;
                if (touches) { wasPlaying = _engine.IsPlaying; pos = _engine.Position; _engine.Stop(); await Task.Delay(250); }
                else if (_player.PeekNext() is { } upcoming && leaving.Contains(upcoming.Path)) _engine.InvalidateNext();
                var moved = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
                var albums = converted.Select(i => i.Src.AlbumId).Distinct().ToList();
                if (cue != null)
                {
                    // the big file and the sheet go only when every track came out
                    foreach (var it in converted.ToArray())
                    {
                        try
                        {
                            if (published.TryGetValue(it.Final, out var receipt) && FileMoves.StillPublished(it.Final, receipt)) continue;
                            throw new IOException("轉換檔案已變動，保留原檔");
                        }
                        catch (Exception ex)
                        {
                            converted.Remove(it);
                            failed.Add(new { file = Path.GetFileName(it.Final), error = ex.Message });
                            Post("convertProgress", new { id = it.Id, state = "fail", error = ex.Message });
                        }
                    }
                    if (converted.Count == jobs.Count)
                    {
                        // Stop at the first failed source. Its track marks must stay beside it.
                        string recycling = cue.Path;
                        try
                        {
                            foreach (var src in converted.Select(i => i.Src).Distinct())
                            {
                                recycling = src.Path;
                                AudioConverter.Recycle(recycling, Handle);
                            }
                            recycling = cue.Path;
                            AudioConverter.Recycle(recycling, Handle);
                        }
                        catch (Exception ex) { failed.Add(new { file = Path.GetFileName(recycling), error = ex.Message }); }
                    }
                    else failed.Add(new { file = Path.GetFileName(cue.Path), error = "有曲目沒有切出來，原本的檔案保留" });
                    foreach (var it in converted) { done++; Post("convertProgress", new { id = it.Id, state = "done" }); }
                }
                else
                {
                    foreach (var it in converted)
                    {
                        try
                        {
                            if (published.TryGetValue(it.Final, out var expected) && !FileMoves.StillPublished(it.Final, expected))
                                throw new IOException("轉換檔案已變動，保留原檔");
                            AudioConverter.Recycle(it.Src.Path, Handle);
                            if (string.Equals(it.Src.Path, it.Final, StringComparison.OrdinalIgnoreCase)) File.Move(it.Target, it.Final);
                            else moved[it.Src.Path] = it.Final;
                            done++;
                            Post("convertProgress", new { id = it.Id, state = "done" });
                        }
                        catch (Exception ex)
                        {
                            string error = ex.Message;
                            if (published.TryGetValue(it.Final, out var receipt))
                            {
                                // Keep any uncertain copy outside the routine staging cleanup.
                                string undo = it.Target + ".undo";
                                try
                                {
                                    if (!FileMoves.UndoPublish(it.Src.Path, it.Final, undo, receipt))
                                        error += "（請確認轉換檔案 " + it.Final + "）";
                                }
                                catch (Exception rollback)
                                {
                                    error += "（無法撤回 " + (File.Exists(undo) ? undo : it.Final) + "）";
                                    Log.Error("Convert rollback", rollback);
                                }
                            }
                            failed.Add(new { file = Path.GetFileName(it.Src.Path), error });
                            Post("convertProgress", new { id = it.Id, state = "fail", error });
                            Log.Error("Convert replace " + it.Src.Path, ex);
                        }
                    }
                }
                if (moved.Count > 0) MoveTrackIds(moved);
                foreach (var id in albums) await Task.Run(() => edit.RereadAlbum(id, moved));
                albumId = converted.Select(i => _lib.GetTrack(Miku.Text.Hash(i.Final.ToLowerInvariant()))?.AlbumId).FirstOrDefault(x => x != null);
                if (touches && cue == null) { try { await _player.Reload(pos, wasPlaying); } catch (Exception ex) { Log.Error("Resume after convert", ex); } }
            }
            else if (!replace && converted.Count > 0 && _s.Folders.Any(f => IsUnder(dir, f) || string.Equals(Path.GetFullPath(dir), Path.GetFullPath(f), StringComparison.OrdinalIgnoreCase)))
                _lib.StartScan();   // made inside the library: it shows up there too
            return new
            {
                done, failed, cancelled = cts.IsCancellationRequested,
                dir = replace ? null : outFolders.Count == 1 ? outFolders.First() : dir,
                albumId,
            };
        }
        catch (OperationCanceledException) when (cts.IsCancellationRequested)
        {
            foreach (var it in items) Post("convertProgress", new { id = it.Id, state = "skip", error = "已停止" });
            return new { done = 0, failed, cancelled = true, dir = (string)null, albumId = (string)null };
        }
        finally
        {
            if (replace) foreach (var it in items)
                if (File.Exists(it.Src.Path)) try { File.Delete(it.Target); } catch (IOException) { } catch (UnauthorizedAccessException) { }
            lock (_tagsBusy) _tagsBusy.ExceptWith(inputs);
            _convertJob = null;
        }
    }

    /// <summary>
    /// Renames files in their folders: first each to a temporary name, then to the new one, so names can be swapped
    /// ("01 - B" ↔ "02 - B"). A name already used by a file not being renamed is refused. Lyrics next to the file
    /// (.lrc / .txt with the same name) are renamed with it. Returns old path → new path.
    /// </summary>
    static Dictionary<string, string> RenameFiles(List<(Track T, string Name)> list, List<object> failed)
    {
        var moved = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        var plan = list.Select(p => (From: p.T.Path, To: Path.Combine(Path.GetDirectoryName(p.T.Path) ?? "", p.Name))).ToList();
        var files = plan.ToList();
        var sides = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        try
        {
            foreach (var p in plan)
            {
                foreach (var ext in new[] { ".lrc", ".LRC", ".txt" })
                {
                    string side = Path.ChangeExtension(p.From, ext), sideTo = Path.ChangeExtension(p.To, ext);
                    if (File.Exists(side) && sides.Add(side)) files.Add((side, sideTo));
                }
            }
            FileMoves.MoveBatch(files, (from, to) => WhenFree(() => File.Move(from, to)), Path.Combine(AppPaths.Root, "rename-journal"));
            foreach (var p in plan) if (p.From != p.To) moved[p.From] = p.To;
        }
        catch (Exception ex)
        {
            foreach (var p in plan) failed.Add(new { file = Path.GetFileName(p.From), error = "沒有改名：" + ex.Message });
            Log.Error("Rename batch", ex);
        }
        Log.Info($"Renamed {moved.Count}/{list.Count} files");
        return moved;
    }

    /// <summary>A track's id comes from its path: favourites, recent plays, lyric offsets, the lyrics cache and the queue move to the new ids.</summary>
    void MoveTrackIds(Dictionary<string, string> moved)
    {
        var map = moved.ToDictionary(kv => Miku.Text.Hash(kv.Key.ToLowerInvariant()), kv => Miku.Text.Hash(kv.Value.ToLowerInvariant()));
        string Remap(string id) => map.TryGetValue(id, out var to) ? to : id;
        _s.Favorites = _s.Favorites.Select(Remap).ToHashSet();
        foreach (var pl in _s.Playlists) pl.Tracks = pl.Tracks.Select(Remap).ToList();
        _s.Recent = _s.Recent.Select(Remap).ToList();
        var offsets = _s.LyricOffsets.ToArray();
        _s.LyricOffsets = offsets.Where(p => !map.ContainsKey(p.Key)).ToDictionary(p => p.Key, p => p.Value);
        foreach (var (id, off) in offsets) if (map.ContainsKey(id)) _s.LyricOffsets[Remap(id)] = off;
        try
        {
            var files = map.Where(p => p.Key != p.Value).Select(p =>
                (From: Path.Combine(AppPaths.Lyrics, p.Key + ".v2.json"), To: Path.Combine(AppPaths.Lyrics, p.Value + ".v2.json")))
                .Where(p => File.Exists(p.From)).ToList();
            var leaving = new HashSet<string>(files.Select(p => p.From), StringComparer.OrdinalIgnoreCase);
            foreach (var p in files.ToArray()) if (File.Exists(p.To) && !leaving.Contains(p.To))
                files.Add((p.To, p.To + ".miku-previous-" + Guid.NewGuid().ToString("N")));
            FileMoves.MoveBatch(files);
        }
        catch (Exception ex) { Log.Error("Rename lyrics cache", ex); }
        _player.RenameIds(map);
        SaveSoon();
        Post("favs", _s.Favorites);
        Post("playlists", _s.Playlists);
    }

    // ───────────────────────────── messaging ─────────────────────────────

    readonly HashSet<string> _pending = new();
    void PostSoon(string what)
    {
        if (_closing || !IsHandleCreated) return;
        lock (_pending) { if (!_pending.Add(what)) return; }
        try { BeginInvoke(new Action(async () =>
        {
            try
            {
                await Task.Delay(30);
                lock (_pending) _pending.Remove(what);
                if (_closing || IsDisposed) return;
                if (what == "state") Post("state", State());
                else if (what == "queue") Post("queue", QueueDto());
            }
            catch (Exception ex) { Log.Error("Post " + what, ex); }
        })); }
        catch (InvalidOperationException) { lock (_pending) _pending.Remove(what); }
    }

    string _lastTickJson;    // the last periodic state sent to the page
    long _lastTickAt;

    void Post(string ev, object data, bool tick = false)
    {
        if (IsDisposed) return;
        string json = null;
        // phones get state about every 0.6 s (plus immediately on every change) instead of the desktop's 5×/s
        if (_remote != null && RemoteEvents.Contains(ev) && _remote.HasClients && (!tick || ++_remoteTick % 3 == 0))
        {
            try { _remote.Broadcast(json = Json.Serialize(new { ev, d = data })); } catch (Exception ex) { Log.Error("Remote broadcast", ex); }
        }
        if (!_ready) return;
        json ??= Json.Serialize(new { ev, d = data });
        if (tick)
        {
            // paused / stopped: the periodic state is the same every time; don't make the page parse and redraw it
            // 5×/s (a change is posted at once by PostSoon, and the same state still goes out once a second)
            long now = Environment.TickCount64;
            if (json == _lastTickJson && now - _lastTickAt < 1000) return;
            _lastTickJson = json; _lastTickAt = now;
        }
        if (InvokeRequired) { try { BeginInvoke(new Action(() => Send(json))); } catch { } }
        else Send(json);
    }

    void Send(string json)
    {
        try { _web.CoreWebView2?.PostWebMessageAsJson(json); } catch (Exception ex) { Log.Error("Post", ex); }
    }

    async void OnMessage(object sender, CoreWebView2WebMessageReceivedEventArgs e)
    {
        string raw;
        try { raw = e.TryGetWebMessageAsString(); } catch { return; }
        JsonDocument document;
        try { document = JsonDocument.Parse(raw); } catch { return; }
        using var ownedDocument = document;
        var msg = document.RootElement;
        if (msg.ValueKind != JsonValueKind.Object || !msg.TryGetProperty("m", out var methodEl) || methodEl.ValueKind != JsonValueKind.String) return;
        int id = msg.TryGetProperty("id", out var idEl) && idEl.ValueKind == JsonValueKind.Number && idEl.TryGetInt32(out int parsedId) ? parsedId : 0;
        string method = methodEl.GetString();
        JsonElement args = msg.TryGetProperty("a", out var a) ? a : default;
        object result = null; string error = null;
        try { result = method == "playlists.paths" ? DroppedPaths(e) : await HandleRpc(method, args); }
        catch (Exception ex) { error = ex.Message; Log.Error("RPC " + method, ex); }
        if (id != 0) Send(Json.Serialize(new { id, r = result, e = error }));
    }

    /// <summary>匯入播放清單: where the files dropped on the page are (sent along with the message; a web page's File
    /// has no path of its own).</summary>
    static List<string> DroppedPaths(CoreWebView2WebMessageReceivedEventArgs e)
    {
        var list = new List<string>();
        try
        {
            var objs = e.AdditionalObjects;
            if (objs != null) foreach (var o in objs) list.Add((o as CoreWebView2File)?.Path);
        }
        catch (Exception ex) { Log.Error("playlists.paths", ex); }
        return list;
    }

    /// <summary>A track's lyrics for the page: translations cleaned, with the track's saved offset.</summary>
    object LyricsDto(Track t, LyricsResult r)
    {
        var lines = r.Lines.Select(l => new LyricLine { T = l.T, Text = l.Text, Words = l.Words, Trans = Miku.Text.CleanTranslation(l.Trans) }).ToList();
        return new { id = t.Id, r.Source, r.Synced, r.Instrumental, Lines = lines, offset = _s.LyricOffsets.GetValueOrDefault(t.Id) };
    }

    /// <summary>The bytes of a picture from the page: base64, or a data: URL.</summary>
    static byte[] DataBytes(string data)
    {
        data ??= "";
        int comma = data.IndexOf(',');
        if (comma >= 0 && data.StartsWith("data:")) data = data[(comma + 1)..];
        return Convert.FromBase64String(data);
    }

    static string S(JsonElement a, string n) => a.ValueKind == JsonValueKind.Object && a.TryGetProperty(n, out var v) && v.ValueKind == JsonValueKind.String ? v.GetString() : null;
    static double D(JsonElement a, string n, double def = 0) => a.ValueKind == JsonValueKind.Object && a.TryGetProperty(n, out var v) && v.ValueKind == JsonValueKind.Number ? v.GetDouble() : def;
    static int I(JsonElement a, string n, int def = 0) => a.ValueKind == JsonValueKind.Object && a.TryGetProperty(n, out var v) && v.ValueKind == JsonValueKind.Number ? v.GetInt32() : def;
    static bool B(JsonElement a, string n) => a.ValueKind == JsonValueKind.Object && a.TryGetProperty(n, out var v) && v.ValueKind == JsonValueKind.True;
    static List<string> L(JsonElement a, string n) => a.ValueKind == JsonValueKind.Object && a.TryGetProperty(n, out var v) && v.ValueKind == JsonValueKind.Array
        ? v.EnumerateArray().Select(x => x.GetString()).Where(x => x != null).ToList() : new List<string>();

    async Task<object> SearchArt(JsonElement a, bool artist)
    {
        _artSearch?.Cancel();
        var cts = _artSearch = new CancellationTokenSource(TimeSpan.FromSeconds(18));
        string search = _artSearchId = S(a, "search");
        var found = new Dictionary<string, ArtworkService.ArtCandidate>();
        void Results(List<ArtworkService.ArtCandidate> batch)
        {
            if (cts.IsCancellationRequested) return;
            lock (found) foreach (var item in batch) if (item.Url != null && found.Count < 60) found.TryAdd(item.Url, item);
            if (_artSearchId == search) Post("artSearch", new { search, items = batch });
        }
        try
        {
            var items = artist
                ? await _art.ArtistCandidates(S(a, "name"), S(a, "q"), Results, cts.Token)
                : await _art.Candidates(S(a, "id"), S(a, "q"), S(a, "part"), Results, cts.Token);
            return new { items, timedOut = cts.IsCancellationRequested };
        }
        catch (OperationCanceledException)
        {
            lock (found) return new { items = found.Values.ToList(), timedOut = true };
        }
        finally
        {
            if (ReferenceEquals(_artSearch, cts)) { _artSearch = null; _artSearchId = null; }
            cts.Dispose();
        }
    }

    async Task<object> HandleRpc(string m, JsonElement a)
    {
        if (!_started.Task.IsCompleted) await _started.Task;
        if (m.StartsWith("ext.", StringComparison.Ordinal)) return m == "ext.list" ? _ext.List() : await _ext.Rpc(m, a);
        // a remote album's cover: shown and changed on the computer it is on
        if ((m is "art.info" or "art.setUrl" or "art.setData" or "art.clear" or "art.confirm" or "art.reject" or "art.frame") && RemoteAlbum(S(a, "id")))
        {
            // 設定 → 遠端音樂庫 → 封面與裁切 off: a cover picked or cut here stays on this computer (handled below)
            if (!SyncArt && m is "art.setUrl" or "art.setData" or "art.clear" or "art.frame") { }
            else if (!SyncArt && m == "art.info") return await LocalRemoteArtInfo(S(a, "id"), a);
            else return await _remoteLib.AlbumRpc(m, S(a, "id"), a);
        }
        if (m == "fav" && SyncFav && RemoteTrack(S(a, "id")))
        {
            // 設定 → 遠端音樂庫 → 我的最愛: also on the computer the song is on
            string fid = S(a, "id");
            _ = _remoteLib.AlbumRpc("fav", fid, a).ContinueWith(t => Log.Info("remote fav: " + t.Exception?.InnerException?.Message), TaskContinuationOptions.OnlyOnFaulted);
        }
        switch (m)
        {
            case "ready":
                _ready = true;
                _tick.Start();
                _uiShown = null; CheckShown();
                if (!_scanStarted && _s.Folders.Count > 0) { _scanStarted = true; _lib.StartScan(); }
                return Init();
            case "library.files":
            {
                // 匯入 / 匯出播放清單 (playlistio.js): this computer's tracks with their files (ids: only those).
                // No ids (匯入) means every track: L() gives an empty list then, not null, which matched none.
                var want = a.ValueKind == JsonValueKind.Object && a.TryGetProperty("ids", out var ids) && ids.ValueKind == JsonValueKind.Array
                    ? L(a, "ids").ToHashSet() : null;
                return _lib.AllTracks.Where(t => want == null || want.Contains(t.Id))
                    .Select(t => new object[] { t.Id, t.Path ?? "", t.Title ?? "", t.Artist ?? "", Math.Round(t.Duration, 1), t.Album ?? "" }).ToList();
            }
            case "playlists.open":
            {
                // 匯入播放清單: picked here, so the page knows where each file is (relative entries are found from there)
                using var dlg = new OpenFileDialog
                {
                    Title = Tr("匯入播放清單", "导入播放列表", "Import playlists", "プレイリストを読み込む"),
                    Multiselect = true, CheckFileExists = true,
                    Filter = Tr("播放清單", "播放列表", "Playlists", "プレイリスト")
                        + "|*.m3u;*.m3u8;*.pls;*.xspf;*.jspf;*.json;*.wpl;*.zpl;*.asx;*.wax;*.wvx;*.b4s;*.xml;*.nml;*.txt;*.csv;*.tsv;*.cue;*.fpl;*.fplite;*.audpl;*.dpl;*.mpcpl|"
                        + Tr("所有檔案", "所有文件", "All files", "すべてのファイル") + "|*.*",
                };
                if (dlg.ShowDialog(this) != DialogResult.OK) return null;
                var picked = new List<object>();
                foreach (var f in dlg.FileNames)
                {
                    try
                    {
                        var fi = new FileInfo(f);
                        if (fi.Length > 50_000_000) { picked.Add(new { path = f, name = fi.Name, size = fi.Length }); continue; }
                        picked.Add(new { path = f, name = fi.Name, size = fi.Length, data = Convert.ToBase64String(await File.ReadAllBytesAsync(f)) });
                    }
                    catch (Exception ex) { picked.Add(new { path = f, name = Path.GetFileName(f), error = ex.Message }); }
                }
                return picked;
            }
            case "playlists.check":
            {
                // 匯入播放清單: for each path, 0 no such file, 1 a file in one of the library's folders, 2 a file outside them
                var paths = L(a, "paths").Take(20000).ToList();
                var folders = _s.Folders.ToList();
                return await Task.Run(() => paths.Select(p =>
                {
                    try
                    {
                        if (!File.Exists(p)) return 0;
                        var full = Path.GetFullPath(p);
                        return folders.Any(f => IsUnder(full, f)) ? 1 : 2;
                    }
                    catch { return 0; }
                }).ToList());
            }
            case "folder.addPaths":
            {
                // 匯入播放清單: the folders of a playlist's songs that are outside the library; one scan for all of them
                foreach (var p in L(a, "paths"))
                {
                    if (!Directory.Exists(p)) continue;
                    var full = Path.GetFullPath(p).TrimEnd('\\', '/');
                    if (full.Length < 3) full += "\\";
                    if (_s.Folders.Any(f => string.Equals(f.TrimEnd('\\', '/'), full.TrimEnd('\\', '/'), StringComparison.OrdinalIgnoreCase) || IsUnder(full, f))) continue;
                    _s.Folders.Add(full);
                }
                SaveSettings();
                _lib.StartScan();
                return _s.Folders;
            }
            case "playlists.saveFile":
            {
                // 匯出播放清單: .m3u8 is UTF-8 as it is; .m3u gets a BOM, so players that read .m3u in the system's code page
                // still see UTF-8
                string name = string.Concat((S(a, "name") ?? "playlist").Select(c => Path.GetInvalidFileNameChars().Contains(c) ? '_' : c)).Trim();
                using var dlg = new SaveFileDialog
                {
                    Title = Tr("匯出播放清單", "导出播放列表", "Export playlist", "プレイリストを書き出す"),
                    FileName = (name.Length > 0 ? name : "playlist") + ".m3u8",
                    Filter = "M3U8 (UTF-8)|*.m3u8|M3U|*.m3u",
                    DefaultExt = "m3u8", AddExtension = true, OverwritePrompt = true,
                };
                if (dlg.ShowDialog(this) != DialogResult.OK) return null;
                bool bom = dlg.FileName.EndsWith(".m3u", StringComparison.OrdinalIgnoreCase);
                await File.WriteAllTextAsync(dlg.FileName, S(a, "text") ?? "", new System.Text.UTF8Encoding(bom));
                return dlg.FileName;
            }
            case "playlists.put":
            {
                // the page keeps the playlists and sends all of them after each change
                var list = a.ValueKind == JsonValueKind.Object && a.TryGetProperty("list", out var l) && l.ValueKind == JsonValueKind.Array
                    ? JsonSerializer.Deserialize<List<Playlist>>(l.GetRawText(), Json.Options) : null;
                if (list == null) return null;
                _s.Playlists = list.Where(p => !string.IsNullOrWhiteSpace(p?.Id)).Select(p =>
                {
                    p.Name = string.IsNullOrWhiteSpace(p.Name) ? "播放清單" : p.Name.Trim();
                    p.Tracks = (p.Tracks ?? new()).Where(id => !string.IsNullOrEmpty(id)).ToList();
                    return p;
                }).ToList();
                SaveSoon();
                Post("playlists", _s.Playlists);
                return null;
            }
            case "state": return State();
            // audio CD (Library/Cd.cs)
            case "cd.info": return _cd.Info();
            case "cd.lookup": await _cd.RefreshInfo(S(a, "disc")); return _cd.Info();
            case "cd.eject": _cd.Eject(); return null;
            case "cd.release": await _cd.ChooseRelease(S(a, "id"), S(a, "disc")); return _cd.Info();
            case "cd.cancel": _cd.CancelRip(); return null;
            case "cd.rip":
            {
                var r = await _cd.Rip(a, AudioConverter.SafeName);
                string outDir = S(a, "dir");
                if (!string.IsNullOrEmpty(outDir) && _s.Folders.Any(f => outDir.StartsWith(f, StringComparison.OrdinalIgnoreCase))) _lib.StartScan();
                return r;
            }
            case "queue": return QueueDto();

            // transport
            case "play":
            {
                var ids = L(a, "ids");
                bool shuffle = a.TryGetProperty("shuffle", out var sh) ? sh.ValueKind == JsonValueKind.True : _s.Shuffle;
                JsonElement? source = a.TryGetProperty("source", out var so) && so.ValueKind == JsonValueKind.Object ? so.Clone() : null;
                await _player.PlayList(ids, I(a, "start", -1), shuffle, D(a, "at"), source);
                return null;
            }
            case "toggle":
                if (LiveActive) { await YtClick(".play-pause-button"); return null; }
                await _player.Toggle(); return null;
            case "next":
                if (LiveActive) { await YtClick(".next-button"); return null; }
                await _player.Next(); return null;
            case "prev":
                if (LiveActive) { await YtClick(".previous-button"); return null; }
                await _player.Previous(); return null;
            case "seek":
                if (LiveActive)
                {
                    string pos = D(a, "pos").ToString(System.Globalization.CultureInfo.InvariantCulture);
                    // song time (what MIKU shows), through the player's API: see __mikuSeek in the tap script
                    await YtScript("window.__mikuSeek ? window.__mikuSeek(" + pos + ") : (() => { const v = document.querySelector('video'); if (v) v.currentTime = " + pos + "; })()");
                    return null;
                }
                await _player.Seek(D(a, "pos")); return null;
            case "lyricsLive":
            {
                var ym = _ytMeta;
                if (string.IsNullOrWhiteSpace(ym.Title)) return null;
                var parts = (ym.By ?? "").Split('•', StringSplitOptions.TrimEntries | StringSplitOptions.RemoveEmptyEntries);
                string artist = parts.Length > 0 ? parts[0].Replace(" 和 ", " ").Replace(" & ", " ") : "";
                var t = new Track { Id = "yt-" + Miku.Text.Hash(ym.Title + "|" + artist), Title = ym.Title, Artist = artist, Album = parts.Length > 1 ? parts[1] : "", Duration = ym.D, Codec = "YouTube" };
                return LyricsDto(t, await _lyrics.GetAsync(t));
            }

            case "stop": _player.Stopped(); _engine.Stop(); return null;
            // A short sound from the page (the logo's secret) while MIKU holds the DAC (WASAPI exclusive / ASIO), where
            // nothing else in the system can sound on it: MIKU's own core mixes it into its output (Audio/Chain.cs).
            // 48 kHz mono 16-bit, base64. A module's core has no such input: the page plays it the ordinary way.
            case "overlay.can":
                return _s.OutputMode != "shared" && _engine is AudioEngine && _engine.IsPlaying && _engine.Signal != null && !_engine.Signal.Dop;
            case "overlay.play":
            {
                string pcm = S(a, "pcm");
                if (string.IsNullOrEmpty(pcm) || pcm.Length > 8_000_000 || !(_engine is AudioEngine)) return false;
                byte[] raw = Convert.FromBase64String(pcm);
                var data = new float[raw.Length / 2];
                for (int i = 0; i < data.Length; i++) data[i] = BitConverter.ToInt16(raw, 2 * i) / 32768f;
                if (data.Length < 2) return false;
                Miku.Audio.PlaybackChain.Overlay = new Miku.Audio.OverlaySound(data, D(a, "rate", 48000));
                return true;
            }
            case "volume":
                _s.VolumeDb = Math.Clamp(D(a, "db", _s.VolumeDb), -80, 0);
                if (a.TryGetProperty("muted", out var mu)) _s.Muted = mu.ValueKind == JsonValueKind.True;
                _engine.ApplyVolume();
                _engine.RefreshSignal();
                SaveSoon();
                return null;
            case "shuffle": _player.SetShuffle(B(a, "on")); SaveSoon(); return null;
            case "repeat": _player.SetRepeat(S(a, "mode")); SaveSoon(); return null;

            // queue
            case "queue.add": _player.Add(L(a, "ids"), B(a, "next")); return null;
            case "queue.remove":
                // { is: [..] }: several selected rows at once; { i }: one
                if (a.ValueKind == JsonValueKind.Object && a.TryGetProperty("is", out var qis) && qis.ValueKind == JsonValueKind.Array)
                    _player.Remove(qis.EnumerateArray().Where(v => v.ValueKind == JsonValueKind.Number).Select(v => v.GetInt32()).ToList());
                else _player.Remove(I(a, "i"));
                return null;
            case "queue.move": _player.Move(I(a, "from"), I(a, "to")); return null;
            case "queue.jump": await _player.JumpTo(I(a, "i")); return null;
            case "queue.clear": _player.ClearUpcoming(); return null;

            // settings
            case "settings": return ApplySettings(a);
            case "dsp":
            {
                var cfg = a.Deserialize<DspConfig>(Json.Options) ?? _s.Dsp;
                // "hold to hear the original": every effect off for the moment at the same loudness, never saved
                cfg.Compare = a.ValueKind == JsonValueKind.Object && a.TryGetProperty("compare", out var cmp) && cmp.ValueKind == JsonValueKind.True;
                // preview: a setting heard for the moment (a band soloed in the EQ), never saved either
                bool trial = cfg.Compare || (a.ValueKind == JsonValueKind.Object && a.TryGetProperty("preview", out var pv) && pv.ValueKind == JsonValueKind.True);
                lock (_s)
                {
                    if (trial) _dspKept ??= _s.Dsp;
                    else _dspKept = null;
                    _s.Dsp = cfg;
                }
                _engine.ApplyDsp();
                if (!trial) SaveSoon();
                return null;
            }
            case "presets":
                _s.Presets = a.Deserialize<List<EqPreset>>(Json.Options) ?? new();
                SaveSoon();
                return null;
            case "dspSlots":
                _s.DspSlots = a.ValueKind == JsonValueKind.Object ? a.Clone() : null;
                SaveSoon();
                return null;
            case "devices": return await Task.Run(DevicesDto);
            case "asio.rates": return await Task.Run(() => AsioRatesFor(S(a, "driver") ?? _s.AsioDriver ?? Devices.AsioDrivers().FirstOrDefault()));
            case "probe":
                return await Task.Run(() =>
                {
                    Devices.Invalidate(S(a, "id"));
                    var d = Devices.Open(S(a, "id"));
                    try { return CapsDto(Devices.Probe(d)); }
                    finally { Devices.Release(d); }
                });
            case "folder.add":
            {
                using var dlg = new FolderBrowserDialog { Description = Tr("選擇音樂資料夾", "选择音乐文件夹", "Choose a music folder", "音楽フォルダーを選択"), UseDescriptionForTitle = true, ShowNewFolderButton = false };
                if (dlg.ShowDialog(this) != DialogResult.OK) return null;
                if (!_s.Folders.Contains(dlg.SelectedPath, StringComparer.OrdinalIgnoreCase)) _s.Folders.Add(dlg.SelectedPath);
                SaveSettings();
                _lib.StartScan();
                return _s.Folders;
            }
            case "folder.addPath":
            {
                string p = S(a, "path");
                if (p != null && Directory.Exists(p) && !_s.Folders.Contains(p, StringComparer.OrdinalIgnoreCase)) _s.Folders.Add(p);
                SaveSettings();
                _lib.StartScan();
                return _s.Folders;
            }
            case "folder.remove":
                _s.Folders.RemoveAll(f => string.Equals(f, S(a, "path"), StringComparison.OrdinalIgnoreCase));
                SaveSettings();
                _lib.StartScan();
                return _s.Folders;
            case "rescan": _lib.StartScan(B(a, "full")); return null;
            case "album.reread":
            {
                string id = S(a, "id");
                RemoteOnly(id);
                var (newId, count) = await Task.Run(() => _lib.RereadAlbum(id));   // thumbnails: ArtworkService (TracksRead)
                return new { albumId = newId, tracks = count };
            }
            case "suggestFolders":
                return new[] { @"D:\MUSIC", @"D:\Music", @"E:\Music", @"E:\MUSIC", Environment.GetFolderPath(Environment.SpecialFolder.MyMusic) }
                    .Where(Directory.Exists).Distinct(StringComparer.OrdinalIgnoreCase).ToList();

            // content
            case "lyrics":
            {
                var t = _lib.GetTrack(S(a, "id"));
                if (t == null) return null;
                return LyricsDto(t, await _lyrics.GetAsync(t, B(a, "refresh")));
            }
            case "lyrics.candidates":
            {
                var t = _lib.GetTrack(S(a, "id"));
                return t == null ? null : await _lyrics.Candidates(t);
            }
            case "lyrics.apply":
            {
                var t = _lib.GetTrack(S(a, "id"));
                if (t == null) return null;
                var r = await _lyrics.Apply(t, S(a, "key"));
                return r == null ? null : LyricsDto(t, r);
            }
            case "lyrics.import":
            {
                var t = _lib.GetTrack(S(a, "id"));
                if (t == null) return null;
                var r = await _lyrics.Import(t, S(a, "text"));
                return r == null ? null : LyricsDto(t, r);
            }
            case "lyrics.clear":
            {
                var t = _lib.GetTrack(S(a, "id"));
                if (t != null) await _lyrics.Clear(t);
                return null;
            }
            case "lyrics.autoAlign":
            {
                var t = _lib.GetTrack(S(a, "id"));
                if (t == null) return null;
                var ly = await _lyrics.GetAsync(t);
                if (!ly.Synced || ly.Lines.Count < 4) return new { ok = false, reason = "這首歌沒有同步歌詞" };
                var r = await Task.Run(() => LyricAlign.Estimate(t, ly.Lines.Where(l => l.Text.Length > 0).Select(l => l.T).ToList()));
                if (r == null) return new { ok = false, reason = "無法分析這首歌的音訊" };
                if (!r.Ok) return new { ok = false, reason = "分析結果不夠可靠，請手動調整", offset = r.Offset, confidence = r.Confidence };
                _s.LyricOffsets[t.Id] = r.Offset;
                SaveSoon();
                return new { ok = true, offset = r.Offset, confidence = r.Confidence };
            }
            case "lyricsOffset":
                _s.LyricOffsets[S(a, "id")] = D(a, "offset");
                SaveSoon();
                return null;
            case "fav":
            {
                string id = S(a, "id");
                if (B(a, "on")) _s.Favorites.Add(id); else _s.Favorites.Remove(id);
                SaveSoon();
                return null;
            }
            case "recent.add":
            {
                string id = S(a, "id");
                if (string.IsNullOrEmpty(id)) return null;
                _s.Recent.Remove(id);
                _s.Recent.Insert(0, id);
                if (_s.Recent.Count > 200) _s.Recent.RemoveRange(200, _s.Recent.Count - 200);
                SaveSoon();
                return null;
            }
            case "recent.clear": _s.Recent.Clear(); SaveSoon(); return null;
            case "search.add":
            {
                string q = S(a, "q")?.Trim();
                if (string.IsNullOrEmpty(q)) return null;
                _s.SearchHistory.RemoveAll(x => string.Equals(x, q, StringComparison.OrdinalIgnoreCase));
                _s.SearchHistory.Insert(0, q);
                if (_s.SearchHistory.Count > 20) _s.SearchHistory.RemoveRange(20, _s.SearchHistory.Count - 20);
                SaveSoon();
                return null;
            }
            case "search.remove":
            {
                string q = S(a, "q");
                _s.SearchHistory.RemoveAll(x => string.Equals(x, q, StringComparison.OrdinalIgnoreCase));
                SaveSoon();
                return null;
            }
            case "search.clear": _s.SearchHistory.Clear(); SaveSoon(); return null;
            // tag editor (tagedit.js): the album's tags, online album data, writing the files
            case "tags.load": RemoteOnly(S(a, "id")); return TagsDto(S(a, "id"));
            case "tags.search":
            {
                var al = _lib.GetAlbum(S(a, "id"));
                var src = L(a, "sources");
                return await _meta.Search(S(a, "album"), S(a, "artist"), al, src.Count > 0 ? src : null);
            }
            case "tags.release": return await _meta.Get(S(a, "source"), S(a, "id"), S(a, "country"));
            case "tags.save": RemoteOnly(S(a, "id")); return await SaveTags(a);
            // 轉換格式 / CUE 分軌 (Library/Converter.cs, Library/Cue.cs)
            case "convert.info": return await Task.Run(() => AudioConverter.Info("資源回收筒"));
            case "convert.pickFolder":
            {
                using var dlg = new FolderBrowserDialog { Description = Tr("選擇轉換後的檔案要放的資料夾", "选择转换后的文件要放的文件夹", "Choose a folder for the converted files", "変換後のファイルの保存先フォルダーを選択"), UseDescriptionForTitle = true, ShowNewFolderButton = true };
                string start = S(a, "dir");
                if (!string.IsNullOrEmpty(start) && Directory.Exists(start)) dlg.InitialDirectory = start;
                return dlg.ShowDialog(this) == DialogResult.OK ? dlg.SelectedPath : null;
            }
            case "convert.start": foreach (var rlId in L(a, "ids")) RemoteOnly(rlId); return await ConvertJob(a, null);
            case "convert.cancel": _convertJob?.Cancel(); return null;
            case "convert.open":
            {
                string p = S(a, "path");
                if (!string.IsNullOrEmpty(p) && Directory.Exists(p)) Process.Start(new ProcessStartInfo("explorer.exe", $"\"{p}\"") { UseShellExecute = true });
                return null;
            }
            case "cue.info":
            {
                var cue = await Task.Run(() => Cue.ForAlbum(_lib.GetAlbum(S(a, "id"))));
                if (cue == null) return null;
                return new
                {
                    cue = cue.Path, cueName = Path.GetFileName(cue.Path),
                    tracks = cue.Tracks.Select(t => new { no = t.No, title = t.Title, performer = t.Performer, dur = Math.Round(t.Length, 2) }).ToList(),
                };
            }
            case "cue.split":
            {
                var al = _lib.GetAlbum(S(a, "id")) ?? throw new InvalidOperationException("找不到這張專輯");
                var cue = await Task.Run(() => Cue.ForAlbum(al)) ?? throw new InvalidOperationException("找不到這張專輯的 CUE 標記");
                return await ConvertJob(a, cue);
            }
            // 聲紋辨識: AcoustID
            case "acoustid.info": return new { hasKey = _fp.HasKey, hasTool = FingerprintService.FpcalcPath != null };
            case "acoustid.key":
                _s.AcoustIdKey = (S(a, "key") ?? "").Trim();
                SaveSettings();
                return new { hasKey = _fp.HasKey };
            case "tags.identify":
            {
                var al = _lib.GetAlbum(S(a, "id")) ?? throw new InvalidOperationException("找不到這張專輯");
                var ids = new HashSet<string>(L(a, "ids"));
                var list = al.Tracks.Where(t => ids.Count == 0 || ids.Contains(t.Id)).ToList();
                _fpJob?.Cancel();
                var cts = _fpJob = new CancellationTokenSource();
                try { return await Task.Run(() => _fp.Identify(list, p => Post("fpProgress", p), cts.Token)); }
                catch (OperationCanceledException) { return null; }
            }
            case "tags.identifyCancel": _fpJob?.Cancel(); return null;
            case "art.info":
            {
                string id = S(a, "id");
                string dims = B(a, "dims") ? await Task.Run(() => _art.SourceDims(id)) : null;
                return new { source = _art.SourceOf(id), confirmed = _s.ArtConfirmed.Contains(id), dims, frame = _art.Frame(id) };
            }
            case "art.candidates": return S(a, "search") != null ? await SearchArt(a, false) : await _art.Candidates(S(a, "id"), S(a, "q"), S(a, "part"));
            case "art.searchCancel": if (_artSearchId == S(a, "search")) _artSearch?.Cancel(); return null;
            case "art.dims": return await _art.Dimensions(L(a, "urls"));
            case "art.frame": _art.SetFrame(S(a, "id"), S(a, "frame")); SaveSoon(); return null;
            case "art.setUrl":
                _art.SetFrame(S(a, "id"), null, notify: false);   // a new picture starts uncut
                await _art.SetOverrideFromUrl(S(a, "id"), S(a, "url"));
                _s.ArtConfirmed.Add(S(a, "id")); SaveSoon();
                return true;
            case "art.setData":
                _art.SetFrame(S(a, "id"), null, notify: false);
                _art.SetOverride(S(a, "id"), DataBytes(S(a, "data")));
                _s.ArtConfirmed.Add(S(a, "id")); SaveSoon();
                return true;
            case "art.clear": _art.SetFrame(S(a, "id"), null, notify: false); _art.ClearOverride(S(a, "id")); _s.ArtConfirmed.Remove(S(a, "id")); SaveSoon(); return null;
            case "art.confirm": _s.ArtConfirmed.Add(S(a, "id")); SaveSoon(); return null;
            case "art.reject": _art.RejectOnline(S(a, "id")); _s.ArtConfirmed.Remove(S(a, "id")); SaveSoon(); return null;
            case "art.fetchMissing":
            {
                _artJob?.Cancel();
                var cts = _artJob = new CancellationTokenSource();
                var progress = new Progress<(int done, int total, int found)>(p => Post("artJob", new { p.done, p.total, p.found }));
                _ = Task.Run(async () =>
                {
                    try { await _art.FetchAllMissing(progress, cts.Token); } catch { }
                    Post("artJob", new { done = -1 });
                });
                return null;
            }
            case "art.cancel": _artJob?.Cancel(); return null;
            case "lyrics.fetchAll":
            {
                _lyricsJob?.Cancel();
                var cts = _lyricsJob = new CancellationTokenSource();
                var progress = new Progress<(int done, int total, int found)>(p => Post("lyricsJob", new { p.done, p.total, p.found }));
                _ = Task.Run(async () =>
                {
                    try { await _lyrics.FetchAll(_lib.AllTracks, progress, cts.Token); } catch (Exception ex) { Log.Info("Lyrics job: " + ex.Message); }
                    Post("lyricsJob", new { done = -1 });
                });
                return null;
            }
            case "lyrics.cancel": _lyricsJob?.Cancel(); return null;
            case "artistArt.info": return new { source = _art.ArtistSourceOf(S(a, "name")) };
            case "artistArt.candidates": return S(a, "search") != null ? await SearchArt(a, true) : await _art.ArtistCandidates(S(a, "name"), S(a, "q"));
            case "artistArt.setUrl": return await _art.SetArtistOverrideFromUrl(S(a, "name"), S(a, "url"));
            case "artistArt.setData": return _art.SetArtistOverride(S(a, "name"), DataBytes(S(a, "data")));
            case "artistArt.clear": _art.ClearArtistOverride(S(a, "name")); return null;
            case "track":
            {
                var t = _lib.GetTrack(S(a, "id"));
                return t == null ? null : new { t.Id, t.Path, t.Title, t.Artist, t.AlbumArtist, t.Album, t.Genre, t.Composer, t.Year, t.TrackNo, t.DiscNo, t.Duration, t.SampleRate, t.Bits, t.Channels, t.Bitrate, t.Codec, t.Size, t.RgTrack, t.RgAlbum };
            }
            case "reveal":
            {
                var t = _lib.GetTrack(S(a, "id"));
                if (t != null && _remoteLib.IsRemote(t))
                {
                    if (File.Exists(t.Path)) Process.Start("explorer.exe", $"/select,\"{t.Path}\"");
                    else throw new InvalidOperationException("這首歌的檔案在另一台電腦上。");
                    return null;
                }
                // 音樂庫 → 資料夾: open a folder of the library itself (only one holding that track)
                string dir = S(a, "dir");
                if (t != null && !string.IsNullOrEmpty(dir) && Directory.Exists(dir)
                    && t.Path.StartsWith(dir.TrimEnd('\\', '/') + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase))
                {
                    Process.Start("explorer.exe", $"\"{dir}\"");
                    return null;
                }
                if (t != null) Process.Start("explorer.exe", $"/select,\"{t.Path}\"");
                return null;
            }
            case "yt.show":
            {
                await EnsureYt();
                double dpr = D(a, "dpr", 1);
                var r = new Rectangle((int)Math.Round(D(a, "x") * dpr), (int)Math.Round(D(a, "y") * dpr), (int)Math.Round(D(a, "w") * dpr), (int)Math.Round(D(a, "h") * dpr));
                _yt.Bounds = r;
                WakeYt();
                _yt.Visible = true;
                _yt.BringToFront();
                return null;
            }
            case "yt.hide": if (_yt != null) _yt.Visible = false; return null;
            case "yt.nav":
                if (_yt?.CoreWebView2 != null)
                {
                    WakeYt();
                    switch (S(a, "to"))
                    {
                        case "back": if (_yt.CoreWebView2.CanGoBack) _yt.CoreWebView2.GoBack(); break;
                        case "forward": if (_yt.CoreWebView2.CanGoForward) _yt.CoreWebView2.GoForward(); break;
                        case "reload": _yt.CoreWebView2.Reload(); break;
                        case "liked": _yt.CoreWebView2.Navigate("https://music.youtube.com/playlist?list=LM"); break;
                        case "library": _yt.CoreWebView2.Navigate("https://music.youtube.com/library"); break;
                        default: _yt.CoreWebView2.Navigate("https://music.youtube.com/"); break;
                    }
                }
                return null;
            case "devtools": _web.CoreWebView2.OpenDevToolsWindow(); return null;
            case "fullscreen":
                // { on: true | false }, or toggle without it
                SetFullScreen(a.ValueKind == JsonValueKind.Object && a.TryGetProperty("on", out var fsOn) ? fsOn.ValueKind == JsonValueKind.True : !_fullScreen);
                return _fullScreen;
            case "remote.info": return RemoteInfo();
            // 遠端音樂庫 (remote-lib.js)
            case "remoteLib.info": return RemoteLibInfo();
            case "remoteLib.pair": await _remoteLib.PairStart(S(a, "url")); return RemoteLibInfo();
            case "remoteLib.confirm": await _remoteLib.PairConfirm(S(a, "code")); return RemoteLibInfo();
            case "remoteLib.unpair": _remoteLib.Unpair(S(a, "key")); return RemoteLibInfo();
            case "remoteLib.cancelPair": _remoteLib.CancelPairing(); return RemoteLibInfo();
            case "remoteLib.only": _remoteLib.SetOnly(S(a, "key")); return RemoteLibInfo();
            case "remoteLib.active": _remoteLib.SetActive(B(a, "on")); return RemoteLibInfo();
            case "remoteLib.refresh": await _remoteLib.Refresh(); return RemoteLibInfo();
            case "remoteLib.set":
                if (S(a, "quality") is string rlQuality) _remoteLib.SetQuality(rlQuality);
                if (a.TryGetProperty("cacheGB", out var rlGb) && rlGb.ValueKind == JsonValueKind.Number) _remoteLib.SetCacheGB(rlGb.GetDouble());
                return RemoteLibInfo();
            case "remoteLib.clearCache": _remoteLib.ClearCache(); return RemoteLibInfo();
            case "remoteLib.offlineDir":
            {
                // 離線下載 → 位置: a folder chosen here, or MIKU's own again (reset)
                if (B(a, "reset")) { await _remoteLib.SetOfflineDir(""); return RemoteLibInfo(); }
                string chosen;
                using (var dlg = new FolderBrowserDialog { Description = Tr("選擇離線下載要放的資料夾", "选择离线下载要放的文件夹", "Choose a folder for offline downloads", "オフライン保存先フォルダーを選択"), UseDescriptionForTitle = true, ShowNewFolderButton = true })
                {
                    if (Directory.Exists(_remoteLib.OfflineRoot)) dlg.InitialDirectory = _remoteLib.OfflineRoot;
                    chosen = dlg.ShowDialog(this) == DialogResult.OK ? dlg.SelectedPath : null;
                }
                if (chosen != null) await _remoteLib.SetOfflineDir(chosen);
                return RemoteLibInfo();
            }
            case "remoteLib.openOffline":
                try { Directory.CreateDirectory(_remoteLib.OfflineRoot); System.Diagnostics.Process.Start(new System.Diagnostics.ProcessStartInfo("explorer.exe", "\"" + _remoteLib.OfflineRoot + "\"") { UseShellExecute = true }); } catch { }
                return null;
            case "remoteLib.download": return new { queued = _remoteLib.DownloadAlbum(S(a, "id")) };
            case "remoteLib.removeOffline": _remoteLib.RemoveAlbum(S(a, "id")); return RemoteLibInfo();
            case "remote.revoke": _remote?.Revoke(S(a, "id")); return RemoteInfo();
            case "quit": BeginInvoke(new Action(Close)); return null;
            // MIKU's updates and extension modules (Host/Updater.cs)
            case "update.info": return _update.Info();
            case "update.check": return await _update.Check();
            case "update.install": return await _update.Install(S(a, "lang"), () => BeginInvoke(new Action(Close)));
            case "update.addModule": return await _update.AddModule(S(a, "id"));
            case "update.removeModule": return _update.RemoveModule(S(a, "id"));
            case "update.undo": return _update.Undo(S(a, "id"));
            case "update.restart": Updater.RelaunchAfterExit(); BeginInvoke(new Action(Close)); return null;
            case "openUrl": OpenExternal(S(a, "url")); return null;
            case "ui":
                _s.Ui[S(a, "key")] = S(a, "value");
                SaveSoon();
                return null;
        }
        throw new InvalidOperationException("Unknown method " + m);
    }

    object Init() => new
    {
        settings = _s,
        version = Application.ProductVersion,
        installLang = InstallLang(),                       // the language picked in the installer (i18n.js)
        sysLang = CultureInfo.CurrentUICulture.Name,
        ffmpeg = Ffmpeg.Available,
        cores = CoresDto(),
        asio = Devices.AsioDrivers(),
        scan = _lib.Progress,
        offline = _lib.OfflineRoots,                       // library folders not there now (LIB-18)
        state = State(),
        queue = QueueDto(),
        extensions = _ext.List(),
        loudness = _ext.Loudness?.Provider.LoudnessName,   // ReplayGain's "source" option names it (settings.js)
        continuation = _ext.Continuation?.Provider.ContinueName,   // 「佇列播完後」 offers "similar" by it (settings.js)
    };

    // ───────────────────────────── interface language ─────────────────────────────

    static readonly string[] Langs = { "zh-Hant", "zh-Hans", "en", "ja" };

    /// <summary>The language chosen in the installer: language.txt next to MIKU.exe (installer.iss), or null.</summary>
    static string InstallLang()
    {
        try
        {
            var f = Path.Combine(AppPaths.AppDir, "language.txt");
            if (!File.Exists(f)) return null;
            var l = File.ReadAllText(f).Trim();
            return Array.IndexOf(Langs, l) >= 0 ? l : null;
        }
        catch { return null; }
    }

    /// <summary>The interface language (Settings → 其他 → 語言; else the installer's choice; else Windows').</summary>
    string UiLang()
    {
        if (_s.Ui.TryGetValue("lang", out var l) && Array.IndexOf(Langs, l) >= 0) return l;
        var inst = InstallLang();
        if (inst != null) return inst;
        var c = CultureInfo.CurrentUICulture.Name.ToLowerInvariant();
        return c.StartsWith("ja") ? "ja" : c.StartsWith("zh") ? (c.Contains("hans") || c.EndsWith("-cn") || c.EndsWith("-sg") ? "zh-Hans" : "zh-Hant") : "en";
    }

    /// <summary>A text Windows draws itself (dialogs), in the interface language.</summary>
    string Tr(string zhHant, string zhHans, string en, string ja) => UiLang() switch { "zh-Hans" => zhHans, "en" => en, "ja" => ja, _ => zhHant };

    object State()
    {
        var meter = _engine.Meter();
        var resampling = _engine.ResamplingMeter();
        var sw = _switching;
        var current = _engine.Track ?? sw?.Track;
        bool playing = _engine.PlayIntended || sw?.Playing == true;   // a load that will play shows as playing (Player.Toggle pauses it)
        bool loaded = _engine.IsLoaded || sw != null;
        var signal = _engine.Signal ?? sw?.Signal;
        if (current?.IsLive == true)
        {
            var m = _ytMeta;
            var parts = (m.By ?? "").Split('•', StringSplitOptions.TrimEntries | StringSplitOptions.RemoveEmptyEntries);
            return new
            {
                trackId = "yt-live",
                playing,
                loaded,
                pos = LivePosition(playing),
                dur = m.D,
                index = _player.Index,
                volumeDb = _s.VolumeDb,
                muted = _s.Muted,
                volumeMode = _s.VolumeMode,
                repeat = _s.Repeat,
                shuffle = _s.Shuffle,
                signal,
                live = new { title = m.Title, artist = parts.Length > 0 ? parts[0] : "", album = parts.Length > 1 ? parts[1] : "", img = m.Img },
                liveStats = new { fill = Math.Round(LiveBus.Fill, 3), adj = Math.Round(LiveBus.Adj * 1000, 2), resyncs = LiveBus.Resyncs, starves = LiveBus.Starves, rate = LiveBus.SourceRate, sink = _ytSink, gap = m.Gap },
                meter = new { l = meter.l, r = meter.r, clips = meter.clips, underruns = meter.underruns, resampleOverloads = resampling.overloads, resamplePeak = _engine.ResamplingMeterAvailable ? (double?)resampling.peak : null, resampleMeterAvailable = _engine.ResamplingMeterAvailable },
            };
        }
        var t = current ?? _player.Current;
        return new
        {

            trackId = t?.Id,
            playing,
            loaded,
            pos = sw != null && !_engine.IsLoaded ? sw.Pos : _engine.IsLoaded ? _engine.Position : (_engine.Track == null ? _s.ResumePosition : _engine.Position),
            dur = t?.Duration ?? 0,
            index = _player.Index,
            volumeDb = _s.VolumeDb,
            muted = _s.Muted,
            volumeMode = _s.VolumeMode,
            repeat = _s.Repeat,
            shuffle = _s.Shuffle,
            signal,
            meter = new { l = meter.l, r = meter.r, clips = meter.clips, underruns = meter.underruns, resampleOverloads = resampling.overloads, resamplePeak = _engine.ResamplingMeterAvailable ? (double?)resampling.peak : null, resampleMeterAvailable = _engine.ResamplingMeterAvailable },
        };
    }

    object QueueDto() => new
    {
        ids = _player.Queue, index = _player.Index, shuffle = _s.Shuffle, repeat = _s.Repeat, source = _player.Source,
        // where the queue goes on with a module's Smart Playlist (「佇列播完後」 handed to it): from that index on
        continued = _player.ContinuedFrom >= 0 && _player.ContinuationId != null ? new { from = _player.ContinuedFrom, ext = _player.ContinuationId } : null,
    };

    /// <summary>
    /// PCM sample rates an ASIO driver accepts, for the settings page's fixed rate. A driver that the playing core has
    /// open is not opened again (ASIO drivers often allow one client): a module's core reports what its output probed,
    /// the MIKU core its cached probe. Only a driver nobody here has open is probed directly.
    /// </summary>
    List<int> AsioRatesFor(string driver)
    {
        if (string.IsNullOrEmpty(driver)) return new List<int>();
        if (_engine is AudioEngine e) return e.AsioRates(driver);
        // a module's core: just switched to ASIO, it is reopening its output; wait for it rather than open the driver too
        for (int i = 0; i < 30 && _s.OutputMode == "asio" && _engine.AsioRates(driver) == null; i++) Thread.Sleep(100);
        if (_engine.AsioRates(driver) is { } rr) return rr;
        var list = new List<int>();
        Invoke(new Action(() =>
        {
            try
            {
                using var asio = new NAudio.Wave.AsioOut(driver);
                foreach (int rate in Formats.ProbeRates) { try { if (asio.IsSampleRateSupported(rate)) list.Add(rate); } catch { } }
            }
            catch (Exception ex) { Log.Info("ASIO rate probe: " + ex.Message); }
        }));
        return list;
    }

    object DevicesDto()
    {
        var list = Devices.List();
        // which devices take exclusive streams (probed once per device, then cached by Devices.Probe)
        foreach (var x in list)
        {
            NAudio.CoreAudioApi.MMDevice dev = null;
            try { dev = Devices.Open(x.Id); if (dev.ID == x.Id) x.Exclusive = Devices.Probe(dev).Rates.Any(); }
            catch { }
            finally { Devices.Release(dev); }
        }
        object caps = null;
        NAudio.CoreAudioApi.MMDevice d = null;
        try
        {
            d = Devices.Open(_s.DeviceId);
            caps = CapsDto(Devices.Probe(d));
        }
        catch { }
        finally { Devices.Release(d); }
        return new { devices = list, caps, asio = Devices.AsioDrivers() };
    }

    static object CapsDto(DeviceCaps c) => new
    {
        c.Id, c.Name, c.MixRate, c.MixChannels, c.HardwareVolume, summary = c.Summary(),
        rates = c.Rates.ToList(),
        formats = c.Exclusive.ToDictionary(kv => kv.Key.ToString(), kv => kv.Value.Select(Formats.Describe).ToList()),
    };

    static readonly HashSet<string> OutputKeys = new(StringComparer.OrdinalIgnoreCase) { "outputMode", "deviceId", "asioDriver", "bufferMs", "upsampling", "fixedRate", "dop", "dsdMode", "dsdPcmRate", "maxDsd", "replayGain", "replayGainPreamp", "replayGainNoInfoPreamp" };

    object ApplySettings(JsonElement patch)
    {
        bool reconfigure = false, volume = false, remote = false, core = false, yt = false;
        foreach (var prop in patch.EnumerateObject())
        {
            var pi = typeof(Settings).GetProperty(prop.Name, BindingFlags.Public | BindingFlags.Instance | BindingFlags.IgnoreCase);
            if (pi == null || !pi.CanWrite || pi.Name is nameof(Settings.RemoteLib) or nameof(Settings.Queue) or nameof(Settings.QueueContinuedFrom) or nameof(Settings.Folders) or nameof(Settings.Favorites) or nameof(Settings.Playlists) or nameof(Settings.Recent) or nameof(Settings.SearchHistory)) continue;
            var value = prop.Value.Deserialize(pi.PropertyType, Json.Options);
            var old = pi.GetValue(_s);
            if (Equals(old, value)) continue;
            pi.SetValue(_s, value);
            if (OutputKeys.Contains(prop.Name)) reconfigure = true;
            if (pi.Name == nameof(Settings.AudioCore)) core = true;
            if (pi.Name == nameof(Settings.VolumeMode)) { volume = true; reconfigure = true; }
            if (pi.Name is nameof(Settings.RemoteEnabled) or nameof(Settings.RemotePort)) remote = true;
            if (pi.Name == nameof(Settings.WatchFolders)) _lib.Watch();   // start / stop watching the library folders
            if (pi.Name == nameof(Settings.AutoContinue) && _engine.IsPlaying) _player.EnsureAutoNext();
            if (pi.Name == nameof(Settings.YtOutputMode)) yt = true;
            if (pi.Name == nameof(Settings.Gapless) && !_s.Gapless) _engine.InvalidateNext();   // a next already pre-loaded no longer joins gaplessly
            // 進階 DSP: De-Asspy is loaded (once) or left out of the chain, and the stream is made again with or without it
            if (pi.Name == nameof(Settings.AdvancedDsp))
            {
                _s.AdvancedDspChosen = true;
                _ext.Advanced = _s.AdvancedDsp == true;
                if (_ext.Advanced) _ext.LoadAdvanced();
                WireDspStage();
                reconfigure = true;
            }
            // the output mode picked by hand (also while YouTube plays in its own): that is the library's from now on
            if (pi.Name == nameof(Settings.OutputMode)) _s.YtRestoreMode = null;
        }
        // YouTube's output changed while YouTube plays: switch now
        if (yt && LiveActive && YtOutput(_engine.Track)) reconfigure = true;
        SaveSoon();
        if (remote) StartRemote();
        if (core)
        {
            int request = Interlocked.Increment(ref _coreSwitchRequest);
            _ = Task.Run(() => SwitchCoreAsync(request));
        }
        else if (reconfigure)
        {
            // a device that failed in exclusive mode gets another try after the user changes the output settings
            if (_engine is AudioEngine own) own.ForgetExclusiveFailures();
            _ = Task.Run(async () => { await _engine.ReconfigureAsync(); PostSoon("state"); });
        }
        else if (volume) _engine.ApplyVolume();
        return _s;
    }
}
