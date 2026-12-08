using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Net.Http;
using System.Net.Http.Headers;
using System.Text;
using System.Text.Json;
using System.Threading;
using System.Threading.Tasks;
using Miku.Audio;

namespace Miku.Library;

/// <summary>
/// 遠端音樂庫 (port of mac/app/main/remote-library.js): the library of MIKU on another computer (home network or
/// Tailscale). This MIKU pairs with that MIKU's phone-remote server once (a 4-digit code shown there), lists its library
/// and covers, and plays its songs with this computer's own engine: a song not in the cache is read by FFmpeg straight
/// from there (it seeks with HTTP ranges), while the next songs of the queue are copied into a cache. DSD, and every
/// song when a module's playback core is chosen, is copied whole first. Whole albums can be kept here (離線下載).
/// </summary>
public sealed class RemoteLibrary : IDisposable
{
    public static RemoteLibrary Instance { get; private set; }

    sealed class FileEntry
    {
        public string File { get; set; }
        public long Size { get; set; }
        public string Q { get; set; }
        public long Used { get; set; }
        public bool Pin { get; set; }
    }

    sealed class Job
    {
        public Task<FileEntry> Task;
        public long Got, Total;
        public volatile string File;   // where it is written (known once the other computer answered)
        public readonly CancellationTokenSource Cts = new();
    }

    record BaseFormat(string Codec, int Rate, int Bits);

    static readonly string Dir = Path.Combine(AppPaths.Root, "Remote");
    static readonly string OfflineDir = Path.Combine(Dir, "Offline");
    static readonly string CacheDir = Path.Combine(Dir, "Cache");
    static readonly string ArtDir = Path.Combine(CacheDir, "Art");
    static readonly string IndexFile = Path.Combine(Dir, "files.json");
    static readonly HashSet<string> Lossy = new() { "MP3", "AAC", "OGG", "OPUS", "WMA" };
    const string Caps = "mp3,aac,alac,flac,wav,ogg,opus";
    static readonly Dictionary<string, string> ExtOfType = new()
    {
        ["audio/mpeg"] = ".mp3", ["audio/aac"] = ".aac", ["audio/mp4"] = ".m4a", ["audio/flac"] = ".flac", ["audio/wav"] = ".wav", ["audio/ogg"] = ".ogg",
    };
    static readonly HttpClient Http = new(new SocketsHttpHandler { AutomaticDecompression = System.Net.DecompressionMethods.All, PooledConnectionLifetime = TimeSpan.FromMinutes(5) })
    { Timeout = Timeout.InfiniteTimeSpan };

    /// <summary>One paired computer's state: its library (kept on disk), whether it can be reached, its event stream.</summary>
    sealed class RemoteState
    {
        public byte[] Raw;
        public bool Online;
        public string Error = "";
        public CancellationTokenSource Events;
        public int Albums, Tracks;
    }

    readonly Settings _s;
    readonly object _lock = new();
    byte[] _merged;
    Dictionary<string, Track> _tracks = new();
    Dictionary<string, Album> _albums = new();
    readonly Dictionary<string, BaseFormat> _base = new();
    readonly Dictionary<string, RemoteState> _state = new();
    Dictionary<string, FileEntry> _files;
    readonly Dictionary<string, Job> _jobs = new();
    readonly Dictionary<string, DateTime> _failed = new();
    readonly Dictionary<string, DateTime> _artMiss = new();
    readonly List<Track> _pre = new();
    /// <summary>Songs of an offline download not yet pinned: Trim leaves them.</summary>
    readonly HashSet<string> _keep = new();
    bool _preBusy;
    readonly List<Track> _offlineQueue = new();
    bool _offlineBusy;
    int _offlineDone, _offlineTotal;
    RemoteEntry _pairing;
    Timer _saveTimer;

    public string LastError { get; private set; } = "";
    public string PlayingId { get; set; }

    /// <summary>Something shown in the settings changed (status, cache, downloads).</summary>
    public event Action Changed;
    /// <summary>The library the page lists changed (another library fetched, or shown / no longer shown).</summary>
    public event Action LibraryChanged;
    /// <summary>Settings.RemoteLib changed and should be saved.</summary>
    public event Action Save;
    /// <summary>A whole album finished downloading (or stopped).</summary>
    public event Action OfflineDone;

    public RemoteLibrary(Settings s)
    {
        _s = s;
        _s.RemoteLib ??= new RemoteLibSettings();
        var c = _s.RemoteLib;
        c.Remotes ??= new List<RemoteEntry>();
        // one computer, as the first version kept it
        if (!string.IsNullOrEmpty(c.Url) && !string.IsNullOrEmpty(c.Token) && c.Remotes.Count == 0) c.Remotes.Add(new RemoteEntry { Url = c.Url, Token = c.Token });
        c.Url = null; c.Token = null;
        Instance = this;
        try { Directory.CreateDirectory(OfflineDir); Directory.CreateDirectory(ArtDir); } catch { }
        // covers kept under older picture rules (ArtworkService.Rules 4: wide covers were blurry) are fetched again
        try
        {
            string mark = Path.Combine(ArtDir, ".rules");
            if (!File.Exists(mark) || File.ReadAllText(mark).Trim() != "4")
            {
                foreach (var f in Directory.GetFiles(ArtDir, "*.jpg")) { try { File.Delete(f); } catch { } }
                File.WriteAllText(mark, "4");
            }
        }
        catch { }
        _files = Miku.Json.Load<Dictionary<string, FileEntry>>(IndexFile);
        foreach (var id in _files.Keys.ToList())
            if (_files[id]?.File == null || !File.Exists(_files[id].File)) _files.Remove(id);
        foreach (var r in c.Remotes.ToList())
            try { if (File.Exists(LibFile(r))) St(r).Raw = File.ReadAllBytes(LibFile(r)); } catch (Exception ex) { Log.Error("Remote library load", ex); }
        Rebuild();
    }

    RemoteLibSettings Cfg => _s.RemoteLib;
    List<RemoteEntry> Remotes { get { lock (_lock) return Cfg.Remotes.ToList(); } }
    public bool Paired => Remotes.Count > 0;
    public bool Active { get { lock (_lock) return Cfg.Remotes.Count > 0 && Cfg.Active && _merged != null; } }
    public bool Online { get { lock (_lock) return Cfg.Remotes.Any(r => St(r).Online); } }
    public int JobCount { get { lock (_lock) return _jobs.Count; } }

    // Several computers can be paired; their songs are shown together under 遠端. Ids are "<key>~<id there>" (two
    // computers can have the same file path, so the same id); key: a short hash of the computer's address.
    static string KeyOf(string url) => Miku.Text.Hash(url)[..6];
    static (string key, string id) Split(string id) { int i = id?.IndexOf('~') ?? -1; return i > 0 ? (id[..i], id[(i + 1)..]) : (null, id); }
    RemoteState St(RemoteEntry r) { lock (_lock) { string k = KeyOf(r.Url); if (!_state.TryGetValue(k, out var st)) _state[k] = st = new RemoteState(); return st; } }
    RemoteEntry RemoteOf(string id) { var (k, _) = Split(id); if (k == null) return null; lock (_lock) return Cfg.Remotes.FirstOrDefault(r => KeyOf(r.Url) == k); }
    static string LibFile(RemoteEntry r) => Path.Combine(Dir, "lib-" + KeyOf(r.Url) + ".json");
    static string Label(RemoteEntry r) => !string.IsNullOrEmpty(r.Name) ? r.Name : r.Url.Replace("http://", "").Replace("https://", "");

    // ───────────────────────────── the library ─────────────────────────────

    static string Str(JsonElement a, int i) => a.GetArrayLength() > i && a[i].ValueKind == JsonValueKind.String ? a[i].GetString() ?? "" : "";
    static double Num(JsonElement a, int i) => a.GetArrayLength() > i && a[i].ValueKind == JsonValueKind.Number ? a[i].GetDouble() : 0;

    /// <summary>All the computers' libraries (or only the one chosen) as one library.json: ids prefixed, folders numbered on.</summary>
    void Rebuild()
    {
        var albums = new Dictionary<string, Album>();
        var tracks = new Dictionary<string, Track>();
        var outAlbums = new List<object>(); var outTracks = new List<object>(); var outFolders = new List<string>();
        bool any = false;
        foreach (var r in Remotes)
        {
            var st = St(r);
            if (st.Raw == null) continue;
            string k = KeyOf(r.Url);
            bool shown = string.IsNullOrEmpty(Cfg.Only) || Cfg.Only == k;
            try
            {
                using var doc = JsonDocument.Parse(st.Raw);
                var root = doc.RootElement;
                any = true;
                int fo = outFolders.Count;
                if (shown && root.TryGetProperty("folders", out var fl)) foreach (var f in fl.EnumerateArray()) outFolders.Add(f.GetString() ?? "");
                int na = 0, nt = 0;
                if (root.TryGetProperty("albums", out var al))
                    foreach (var a in al.EnumerateArray())
                    {
                        // [id, title, artist, year, genre, added, hasLocalArt, loose, versionGroup, folderName]
                        string id = k + "~" + Str(a, 0);
                        albums[id] = new Album { Id = id, Title = Str(a, 1), Artist = Str(a, 2), Year = (int)Num(a, 3), Genre = Str(a, 4), Folder = Str(a, 9) };
                        na++;
                        if (!shown) continue;
                        var row = a.EnumerateArray().Select(x => (object)x.Clone()).ToList();
                        row[0] = id;
                        outAlbums.Add(row);
                    }
                if (root.TryGetProperty("tracks", out var tr))
                    foreach (var x in tr.EnumerateArray())
                    {
                        // [id, title, artist, albumId, disc, no, duration, codec, rate, bits, year, composer, added, folder]
                        string id = k + "~" + Str(x, 0), albumId = k + "~" + Str(x, 3);
                        albums.TryGetValue(albumId, out var album);
                        Track t; lock (_lock) _tracks.TryGetValue(id, out t);   // one the player holds keeps its object
                        t ??= new Track { Id = id };
                        t.Title = Str(x, 1); t.Artist = Str(x, 2); t.AlbumId = albumId; t.DiscNo = Math.Max(1, (int)Num(x, 4)); t.TrackNo = (int)Num(x, 5);
                        t.Duration = Num(x, 6); t.Year = (int)Num(x, 10); t.Composer = Str(x, 11);
                        t.Album = album?.Title ?? ""; t.AlbumArtist = album?.Artist ?? ""; t.Genre = album?.Genre ?? "";
                        var b = new BaseFormat(Str(x, 7), (int)Num(x, 8), (int)Num(x, 9));
                        lock (_lock) _base[id] = b;
                        if (string.IsNullOrEmpty(t.Path)) { t.Codec = b.Codec; t.SampleRate = b.Rate; t.Bits = b.Bits; t.Channels = 2; }
                        tracks[id] = t;
                        album?.Tracks.Add(t);
                        nt++;
                        if (!shown) continue;
                        var row = x.EnumerateArray().Select(v => (object)v.Clone()).ToList();
                        row[0] = id; row[3] = albumId;
                        if (row.Count > 13 && x[13].ValueKind == JsonValueKind.Number) row[13] = x[13].GetInt32() + fo;
                        outTracks.Add(row);
                    }
                st.Albums = na; st.Tracks = nt;
            }
            catch (Exception ex) { Log.Error("Remote library " + r.Url, ex); }
        }
        byte[] merged = any ? JsonSerializer.SerializeToUtf8Bytes(new { revision = Environment.TickCount64, albums = outAlbums, tracks = outTracks, folders = outFolders }) : null;
        lock (_lock) { _merged = merged; _albums = albums; _tracks = tracks; }
    }

    public Track GetTrack(string id) { if (id == null) return null; lock (_lock) return _tracks.TryGetValue(id, out var t) ? t : null; }
    public Album GetAlbum(string id) { if (id == null) return null; lock (_lock) return _albums.TryGetValue(id, out var a) ? a : null; }
    public bool IsRemote(Track t) { if (t?.Id == null) return false; lock (_lock) return _tracks.TryGetValue(t.Id, out var x) && ReferenceEquals(x, t); }

    /// <summary>The library.json the page reads while 遠端 is shown (the last one fetched, also without a connection).</summary>
    public byte[] LibraryJson() { lock (_lock) return _merged; }

    // ───────────────────────────── talking to the other computers ─────────────────────────────

    async Task<HttpResponseMessage> Req(RemoteEntry r, string p, HttpMethod method = null, object body = null, int ms = 15000, CancellationToken ct = default, bool headersOnly = false)
    {
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(ct);
        timeout.CancelAfter(ms);
        var req = new HttpRequestMessage(method ?? HttpMethod.Get, r.Url + p);
        if (!string.IsNullOrEmpty(r.Token)) req.Headers.Add("X-Miku-Token", r.Token);
        if (body != null) req.Content = new StringContent(JsonSerializer.Serialize(body), Encoding.UTF8, "application/json");
        try
        {
            var res = await Http.SendAsync(req, headersOnly ? HttpCompletionOption.ResponseHeadersRead : HttpCompletionOption.ResponseContentRead, timeout.Token);
            if ((int)res.StatusCode == 401 && !string.IsNullOrEmpty(r.Token) && !p.StartsWith("/api/pair")) Unauthorized(r);
            return res;
        }
        catch (OperationCanceledException) when (!ct.IsCancellationRequested) { throw new IOException($"連不上「{Label(r)}」（逾時）"); }
        catch (HttpRequestException ex) { throw new IOException($"連不上「{Label(r)}」：" + (ex.InnerException?.Message ?? ex.Message)); }
    }

    void Unauthorized(RemoteEntry r)
    {
        // the other computer forgot this one (取消配對 there): pair again
        LastError = $"「{Label(r)}」已取消這台電腦的配對，請重新配對。";
        Unpair(KeyOf(r.Url));
    }

    static string Normalize(string u)
    {
        u = (u ?? "").Trim();
        if (u == "") throw new InvalidOperationException("請輸入另一台 MIKU 的網址");
        if (!u.StartsWith("http://", StringComparison.OrdinalIgnoreCase) && !u.StartsWith("https://", StringComparison.OrdinalIgnoreCase)) u = "http://" + u;
        if (!Uri.TryCreate(u, UriKind.Absolute, out var x)) throw new InvalidOperationException("網址格式不正確");
        int port = x.IsDefaultPort && !u.Contains(":" + x.Port) ? 8765 : x.Port;
        return $"{x.Scheme}://{x.Host}:{port}";
    }

    static string DeviceName() => (Environment.MachineName.Length > 30 ? Environment.MachineName[..30] : Environment.MachineName) + " 的 MIKU";

    static async Task<string> ErrorOf(HttpResponseMessage r, string fallback)
    {
        try { using var d = JsonDocument.Parse(await r.Content.ReadAsStringAsync()); if (d.RootElement.TryGetProperty("e", out var e) && e.GetString() is { Length: > 0 } s) return s; } catch { }
        return fallback;
    }

    static async Task<string> NameOf(HttpResponseMessage ping)
    {
        try { using var d = JsonDocument.Parse(await ping.Content.ReadAsStringAsync()); return d.RootElement.TryGetProperty("app", out var a) && a.GetString() == "MIKU" ? (d.RootElement.TryGetProperty("name", out var n) ? n.GetString() ?? "" : "") : null; }
        catch { return null; }
    }

    /// <summary>Step 1: the other MIKU shows a pairing code.</summary>
    public async Task PairStart(string u)
    {
        string url = Normalize(u);
        if (Remotes.Any(r => r.Url == url)) throw new InvalidOperationException("已經和這台電腦配對了");
        var r = new RemoteEntry { Url = url };
        using (var ping = await Req(r, "/api/ping", ms: 8000))
        {
            string name = await NameOf(ping) ?? throw new InvalidOperationException("這個網址不是 MIKU，請確認網址和連接埠");
            r.Name = name.Length > 40 ? name[..40] : name;
        }
        using var res = await Req(r, "/api/pair/request", HttpMethod.Post, new { name = DeviceName() }, 8000);
        if (!res.IsSuccessStatusCode) throw new InvalidOperationException(await ErrorOf(res, $"配對要求失敗（{(int)res.StatusCode}）"));
        _pairing = r; LastError = "";
        Changed?.Invoke();
    }

    /// <summary>Step 2: the code read off the other computer's screen.</summary>
    public async Task PairConfirm(string code)
    {
        var r = _pairing ?? throw new InvalidOperationException("請先取得配對碼");
        string token = null;
        using (var res = await Req(r, "/api/pair/confirm", HttpMethod.Post, new { code = (code ?? "").Trim(), name = DeviceName() }, 8000))
        {
            if (!res.IsSuccessStatusCode) throw new InvalidOperationException(await ErrorOf(res, "配對失敗"));
            try { using var d = JsonDocument.Parse(await res.Content.ReadAsStringAsync()); token = d.RootElement.GetProperty("token").GetString(); } catch { }
        }
        if (string.IsNullOrEmpty(token)) throw new InvalidOperationException("配對失敗");
        r.Token = token;
        lock (_lock) { Cfg.Remotes.Add(r); Cfg.Active = true; }
        _pairing = null; LastError = "";
        Save?.Invoke();
        await Refresh(r);
        LibraryChanged?.Invoke();
    }

    public void CancelPairing() { _pairing = null; Changed?.Invoke(); }

    public void Unpair(string key)
    {
        RemoteEntry r;
        lock (_lock) r = Cfg.Remotes.FirstOrDefault(x => KeyOf(x.Url) == key);
        if (r == null) return;
        StopEvents(St(r));
        lock (_lock)
        {
            Cfg.Remotes.Remove(r);
            if (Cfg.Only == key) Cfg.Only = "";
            if (Cfg.Remotes.Count == 0) Cfg.Active = false;
            _state.Remove(key);
        }
        try { File.Delete(LibFile(r)); } catch { }
        Rebuild();
        Save?.Invoke(); Changed?.Invoke(); LibraryChanged?.Invoke();
    }

    public void SetActive(bool on)
    {
        Cfg.Active = on && Paired;
        Save?.Invoke(); LibraryChanged?.Invoke(); Changed?.Invoke();
        if (Cfg.Active) { _ = Refresh(); StartEvents(); } else StopEvents();
    }

    /// <summary>Shows one computer's songs only ("" all of them).</summary>
    public void SetOnly(string key)
    {
        Cfg.Only = !string.IsNullOrEmpty(key) && Remotes.Any(r => KeyOf(r.Url) == key) ? key : "";
        Rebuild();
        Save?.Invoke(); LibraryChanged?.Invoke(); Changed?.Invoke();
    }

    /// <summary>Fetches the library.json of one computer (or all), kept on disk: listed without a connection too.</summary>
    public async Task<bool> Refresh(RemoteEntry only = null)
    {
        var list = only != null ? new List<RemoteEntry> { only } : Remotes;
        var results = await Task.WhenAll(list.Select(async r =>
        {
            var st = St(r);
            try
            {
                byte[] buf;
                using (var res = await Req(r, "/media/library.json", ms: 60000))
                {
                    if (!res.IsSuccessStatusCode) throw new IOException($"讀取音樂庫失敗（{(int)res.StatusCode}）");
                    buf = await res.Content.ReadAsByteArrayAsync();
                }
                bool same = st.Raw != null && st.Raw.AsSpan().SequenceEqual(buf);
                if (!same)
                {
                    st.Raw = buf;
                    Directory.CreateDirectory(Dir);
                    File.WriteAllBytes(LibFile(r) + ".tmp", buf);
                    File.Move(LibFile(r) + ".tmp", LibFile(r), true);
                }
                st.Online = true; st.Error = "";
                // paired by the first version (no name kept): ask its name
                if (string.IsNullOrEmpty(r.Name))
                    try { using var ping = await Req(r, "/api/ping", ms: 5000); if (await NameOf(ping) is { Length: > 0 } n) { r.Name = n.Length > 40 ? n[..40] : n; Save?.Invoke(); } } catch { }
                return !same;
            }
            catch (Exception ex)
            {
                st.Online = false; st.Error = ex.Message;
                Log.Error("Remote library refresh " + r.Url, ex);
                return false;
            }
        }));
        bool changed = results.Any(x => x);
        if (changed) Rebuild();
        Changed?.Invoke();
        if (changed && Cfg.Active) LibraryChanged?.Invoke();
        if (Cfg.Active) StartEvents();
        return results.Length > 0;
    }

    /// <summary>Each computer's events: its library changed (fetch it again), and whether it can be reached.</summary>
    public void StartEvents()
    {
        foreach (var r in Remotes)
        {
            var st = St(r);
            CancellationTokenSource cts;
            lock (_lock) { if (st.Events != null) continue; cts = st.Events = new CancellationTokenSource(); }
            _ = Task.Run(async () =>
            {
                int wait = 3000;
                while (!cts.IsCancellationRequested && Remotes.Any(x => x.Url == r.Url))
                {
                    try
                    {
                        var req = new HttpRequestMessage(HttpMethod.Get, r.Url + "/api/events");
                        req.Headers.Add("X-Miku-Token", r.Token);
                        req.Headers.Accept.Add(new MediaTypeWithQualityHeaderValue("text/event-stream"));
                        using var res = await Http.SendAsync(req, HttpCompletionOption.ResponseHeadersRead, cts.Token);
                        if ((int)res.StatusCode == 401) { Unauthorized(r); break; }
                        res.EnsureSuccessStatusCode();
                        if (!st.Online) { st.Online = true; st.Error = ""; Changed?.Invoke(); _ = Refresh(r); }
                        wait = 3000;
                        using var stream = await res.Content.ReadAsStreamAsync(cts.Token);
                        using var reader = new StreamReader(stream, Encoding.UTF8);
                        CancellationTokenSource debounce = null;
                        while (!cts.IsCancellationRequested)
                        {
                            // the server sends a keep-alive every 15 s: nothing for a minute means the connection is gone
                            var lineTask = reader.ReadLineAsync(cts.Token).AsTask();
                            if (await Task.WhenAny(lineTask, Task.Delay(60000, cts.Token)) != lineTask) break;
                            string line = await lineTask;
                            if (line == null) break;
                            if (!line.StartsWith("data: ") || !line.Contains("\"ev\":\"library\"")) continue;
                            debounce?.Cancel();
                            var d = debounce = new CancellationTokenSource();
                            _ = Task.Delay(2500, d.Token).ContinueWith(x => { if (!x.IsCanceled) _ = Refresh(r); }, TaskScheduler.Default);
                        }
                    }
                    catch { }
                    if (cts.IsCancellationRequested) break;
                    if (st.Online) { st.Online = false; Changed?.Invoke(); }
                    try { await Task.Delay(wait, cts.Token); } catch { break; }
                    wait = Math.Min(wait * 2, 60000);
                }
            });
        }
    }

    void StopEvents(RemoteState one = null)
    {
        lock (_lock)
            foreach (var st in one != null ? new[] { one } : _state.Values.ToArray())
            {
                try { st.Events?.Cancel(); } catch { }
                st.Events = null;
            }
    }

    // ───────────────────────────── covers ─────────────────────────────

    readonly Dictionary<string, int> _artVer = new();

    /// <summary>
    /// The cover of a remote album is changed on the computer it is on (封面… → 更換封面 / 還原), so that one, this
    /// one and the phones all show the same picture: the call goes to that MIKU (its /api/rpc) with its own id.
    /// </summary>
    public async Task<JsonElement> AlbumRpc(string m, string id, JsonElement a)
    {
        var r = RemoteOf(id) ?? throw new InvalidOperationException("這張專輯所在的電腦已經取消配對");
        var args = new Dictionary<string, object>();
        if (a.ValueKind == JsonValueKind.Object) foreach (var p in a.EnumerateObject()) args[p.Name] = p.Value;
        args["id"] = Split(id).id;
        using var res = await Req(r, "/api/rpc", HttpMethod.Post, new { m, a = args }, m == "art.setUrl" ? 60000 : 20000);
        if ((int)res.StatusCode == 401) throw new InvalidOperationException($"「{Label(r)}」已取消這台電腦的配對，請重新配對。");
        if (!res.IsSuccessStatusCode) throw new IOException($"「{Label(r)}」回應錯誤（{(int)res.StatusCode}）");
        using var doc = JsonDocument.Parse(await res.Content.ReadAsStringAsync());
        var root = doc.RootElement;
        if (root.TryGetProperty("e", out var e) && e.ValueKind == JsonValueKind.String)
            throw new InvalidOperationException(e.GetString().StartsWith("遙控不支援") ? $"「{Label(r)}」的 MIKU 版本太舊，請先更新那台的 MIKU" : e.GetString());
        if (m is "art.setUrl" or "art.setData" or "art.clear" or "art.reject" or "art.retry" or "art.frame")
        {
            lock (_lock) _artVer[KeyOf(r.Url)] = (_artVer.TryGetValue(KeyOf(r.Url), out var v) ? v : 0) + 1;
            // and this album's kept copies go, so a restart (which forgets _artVer) doesn't bring the old picture back
            string mine = Miku.Text.Hash(r.Url + "/art/a/" + Uri.EscapeDataString(Split(id).id)) + "_";
            try { foreach (var f in Directory.EnumerateFiles(ArtDir, mine + "*.jpg").ToList()) File.Delete(f); } catch { }
            ArtChanged?.Invoke(id);
        }
        return root.TryGetProperty("r", out var rv) ? rv.Clone() : default;
    }

    /// <summary>A remote album's cover changed (from here): the page shows it again.</summary>
    public event Action<string> ArtChanged;

    /// <summary>A cover (/art/a/&lt;key~id&gt;, /art/t/&lt;key~id&gt;, /art/r/&lt;name&gt;), cached on disk; null when none or out of reach.</summary>
    /// <param name="raw">the picture whole, without the framing picked for the album there (the cover view)</param>
    public async Task<byte[]> Art(string p, int size, bool raw = false)
    {
        string kind = p[..7], rest = Uri.UnescapeDataString(p[7..]);
        var list = new List<(RemoteEntry r, string there)>();
        if (kind == "/art/r/") list.AddRange(Remotes.Where(r => string.IsNullOrEmpty(Cfg.Only) || KeyOf(r.Url) == Cfg.Only).Select(r => (r, p)));
        else if (RemoteOf(rest) is RemoteEntry owner) list.Add((owner, kind + Uri.EscapeDataString(Split(rest).id)));
        foreach (var (r, there) in list)
        {
            int ver; lock (_lock) _artVer.TryGetValue(KeyOf(r.Url), out ver);   // a cover changed there: asked for again
            string file = Path.Combine(ArtDir, $"{Miku.Text.Hash(r.Url + there)}_{size}{(raw ? "r" : "")}{(ver > 0 ? "_" + ver : "")}.jpg");
            try { if (File.Exists(file)) return await File.ReadAllBytesAsync(file); } catch { }
            lock (_lock) if (_artMiss.TryGetValue(file, out var miss) && DateTime.UtcNow - miss < TimeSpan.FromMinutes(10)) continue;
            try
            {
                using var res = await Req(r, "/media" + there + "?s=" + size + (ver > 0 ? "&v=" + ver : "") + (raw ? "&raw=1" : ""), ms: 20000);
                if (!res.IsSuccessStatusCode) { lock (_lock) _artMiss[file] = DateTime.UtcNow; continue; }
                var buf = await res.Content.ReadAsByteArrayAsync();
                try { Directory.CreateDirectory(ArtDir); await File.WriteAllBytesAsync(file, buf); } catch { }
                return buf;
            }
            catch { lock (_lock) _artMiss[file] = DateTime.UtcNow; }
        }
        return null;
    }

    // ───────────────────────────── songs ─────────────────────────────

    BaseFormat Base(Track t) { lock (_lock) return _base.TryGetValue(t.Id, out var b) ? b : new BaseFormat(t.Codec, t.SampleRate, t.Bits); }

    /// <summary>The quality a track is fetched in: lossy files always as they are.</summary>
    string Quality(Track t) { string q = string.IsNullOrEmpty(Cfg.Quality) ? "orig" : Cfg.Quality; return q == "orig" || Lossy.Contains(Base(t).Codec) ? "orig" : q; }

    FileEntry Cached(Track t)
    {
        lock (_lock)
        {
            if (!_files.TryGetValue(t.Id, out var f)) return null;
            if (!File.Exists(f.File)) { _files.Remove(t.Id); return null; }
            return f.Q == "orig" || f.Pin || f.Q == Quality(t) ? f : null;
        }
    }

    void Bind(Track t, FileEntry f)
    {
        t.Path = f.File;
        var b = Base(t);
        if (f.Q == "orig") { t.Codec = b.Codec; t.SampleRate = b.Rate; t.Bits = b.Bits; }
        else { t.Codec = f.File.EndsWith(".aac", StringComparison.OrdinalIgnoreCase) ? "AAC" : "MP3"; t.Bits = 0; t.SampleRate = Formats.Family(b.Rate > 0 ? b.Rate : 44100); }
        t.Channels = 2;
        f.Used = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
    }

    string StreamUrl(Track t)
    {
        string q = Quality(t);
        var r = RemoteOf(t.Id);
        return r.Url + "/stream/" + Uri.EscapeDataString(Split(t.Id).id) + "?" + (q == "orig" ? "raw=1" : $"q={q}&c={Caps}") + "&t=" + Uri.EscapeDataString(r.Token);
    }

    /// <summary>
    /// The playing core reads a file still being copied here (IAudioEngine.ReadsGrowingFiles): MainForm asks the core
    /// that runs now. A module's core that can't (or MIKU's own while the module's is not there yet) gets the whole file.
    /// </summary>
    public Func<bool> CanGrow { get; set; }

    /// <summary>Streamed straight from the other computer: MIKU's own core, a PCM format (DSD is read from a file).</summary>
    bool CanStream(Track t) => (_s.AudioCore ?? "miku") == "miku" && (Quality(t) != "orig" || !(Base(t).Codec is "DSF" or "DFF"));

    void BindStream(Track t)
    {
        t.Path = StreamUrl(t);
        var b = Base(t);
        if (Quality(t) == "orig") { t.Codec = b.Codec; t.SampleRate = b.Rate; t.Bits = b.Bits; }
        else { t.Codec = "MP3"; t.Bits = 0; t.SampleRate = Formats.Family(b.Rate > 0 ? b.Rate : 44100); }
        t.Channels = 2;
    }

    /// <summary>Ready to play now (also gapless): in the cache, or streamed while the other computer can be reached.</summary>
    public bool IsReady(Track t)
    {
        var f = Cached(t);
        if (f != null) { Bind(t, f); return true; }
        var r = RemoteOf(t.Id);
        if (r == null) return false;
        if (St(r).Online && CanStream(t)) { BindStream(t); Prefetch(new[] { t }); return true; }
        Prefetch(new[] { t });
        return false;
    }

    /// <summary>
    /// Before a song of the other computer plays: from the cache, streamed (MIKU's own core), or played from the cache's
    /// copy as it comes (DSD on MIKU's own core; a module's core that reads growing files, PCM only), or copied first.
    /// </summary>
    public async Task Prepare(Track t, IEnumerable<Track> next)
    {
        PlayingId = t.Id;
        var f = Cached(t);
        if (f != null) Bind(t, f);
        else
        {
            var r = RemoteOf(t.Id) ?? throw new InvalidOperationException("這首歌所在的電腦已經取消配對");
            var st = St(r);
            if (!st.Online)
            {
                try { using var res = await Req(r, "/api/ping", ms: 4000); if (!res.IsSuccessStatusCode) throw new IOException(); st.Online = true; Changed?.Invoke(); }
                catch { throw new InvalidOperationException("連不上遠端電腦，這首歌還沒下載到這台電腦"); }
            }
            if (CanStream(t)) BindStream(t);
            else if ((_s.AudioCore ?? "miku") == "miku") await PlayWhileCopying(t);
            // a module's core reads the file itself: from the copy as it grows when it can (Daphne's FileBytes reads
            // PCM formats that way; its DSD reader needs the whole file), else the whole file first
            else if (CanGrow?.Invoke() == true && !(Quality(t) == "orig" && Base(t).Codec is "DSF" or "DFF")) await PlayWhileCopying(t);
            else Bind(t, await Fetch(t, true));
        }
        SaveIndex();
        if (NoCache) Trim();   // 不暫存: the song played before (a DSD file copied to play it) goes now
        Prefetch(next.Where(n => n != null && IsRemote(n)));
    }

    /// <summary>
    /// Copied into the cache, and played from that file as it grows once its first part is there: DSD on MIKU's own
    /// core (its header and DoP data are read from a file, through GrowingFiles), or any PCM song on a module's core that
    /// reads growing files (&lt;file&gt;.growing).
    /// </summary>
    async Task PlayWhileCopying(Track t)
    {
        Job job;
        string q = Quality(t);
        var task = Fetch(t, true, q);
        lock (_lock) _jobs.TryGetValue(t.Id + "|" + q, out job);
        var until = DateTime.UtcNow.AddSeconds(60);
        while (!task.IsCompleted)
        {
            if (job != null && job.File != null && job.Total > 0 && Interlocked.Read(ref job.Got) >= Math.Min(job.Total, 1 << 20)) break;
            // coming, but of unknown size (a converted copy): no <file>.growing, so the whole file first (the copy has
            // its own 30 s stall limit)
            if (job != null && job.File != null && job.Total == 0) { await Task.Delay(50); continue; }
            if (DateTime.UtcNow > until) throw new IOException("遠端電腦回應太慢");
            await Task.Delay(50);
        }
        if (task.IsCompleted) { Bind(t, await task); return; }
        Bind(t, new FileEntry { File = job.File, Q = q });   // the cache's index gets the copy once it is complete
    }

    /// <summary>Copies the given songs into the cache one after another (the song playing keeps most of the connection).</summary>
    public void Prefetch(IEnumerable<Track> list)
    {
        if (NoCache) return;   // 不暫存: songs are only streamed, nothing is kept
        lock (_lock)
        {
            var add = list.Where(n => !_pre.Contains(n)).ToList();
            _pre.InsertRange(0, add);
            if (_pre.Count > 4) _pre.RemoveRange(4, _pre.Count - 4);
            if (_preBusy) return;
            _preBusy = true;
        }
        _ = Task.Run(async () =>
        {
            try
            {
                while (true)
                {
                    Track n;
                    lock (_lock) { if (_pre.Count == 0) break; n = _pre[0]; _pre.RemoveAt(0); }
                    if (Cached(n) == null) { try { await Fetch(n, false); } catch { } }
                }
            }
            finally { lock (_lock) _preBusy = false; }
        });
    }

    /// <summary>Copies one track into the cache; several asks for the same track share one copy. q: orig or the kbps.</summary>
    Task<FileEntry> Fetch(Track t, bool now, string q = null)
    {
        q ??= Quality(t);
        string key = t.Id + "|" + q;
        lock (_lock)
        {
            if (_jobs.TryGetValue(key, out var running)) return running.Task;
            if (RemoteOf(t.Id) == null) return Task.FromException<FileEntry>(new InvalidOperationException("這首歌所在的電腦已經取消配對"));
            // a song that just failed (no connection) is not asked for again at once by the look-ahead
            if (!now && _failed.TryGetValue(key, out var at) && DateTime.UtcNow - at < TimeSpan.FromMinutes(1))
                return Task.FromException<FileEntry>(new IOException("稍後再試"));
            var job = new Job();
            job.Task = Task.Run(() => Download(t, q, now, job));
            _jobs[key] = job;
            job.Task.ContinueWith(x =>
            {
                lock (_lock) { _jobs.Remove(key); if (x.IsFaulted) _failed[key] = DateTime.UtcNow; }
                if (x.IsFaulted) Log.Error("Remote fetch " + t.Id, x.Exception?.InnerException ?? x.Exception);
                Changed?.Invoke();
            }, TaskScheduler.Default);
            return job.Task;
        }
    }

    async Task<FileEntry> Download(Track t, string q, bool now, Job job)
    {
        Directory.CreateDirectory(CacheDir);
        string qs = q == "orig" ? "raw=1" : $"q={q}&c={Caps}";
        HttpResponseMessage res = null;
        for (int attempt = 0; ; attempt++)
        {
            res?.Dispose();
            res = await Req(RemoteOf(t.Id) ?? throw new InvalidOperationException("這首歌所在的電腦已經取消配對"), "/stream/" + Uri.EscapeDataString(Split(t.Id).id) + "?" + qs, ms: now ? 20000 : 60000, ct: job.Cts.Token, headersOnly: true);
            if ((int)res.StatusCode == 503 && attempt < 5) { await Task.Delay(2000, job.Cts.Token); continue; }   // the other computer is encoding several songs
            break;
        }
        using (res)
        {
            if ((int)res.StatusCode == 404) throw new FileNotFoundException("遠端電腦上找不到這首歌（檔案可能已移動或刪除）");
            if ((int)res.StatusCode == 415) throw new IOException(await res.Content.ReadAsStringAsync());
            if (!res.IsSuccessStatusCode) throw new IOException($"下載失敗（{(int)res.StatusCode}）");
            string ext = res.Headers.TryGetValues("X-Miku-Ext", out var xe) ? xe.FirstOrDefault() : null;
            if (string.IsNullOrEmpty(ext)) ExtOfType.TryGetValue(res.Content.Headers.ContentType?.MediaType ?? "", out ext);
            ext = new string((ext ?? ".bin").Where(c => c == '.' || char.IsLetterOrDigit(c)).ToArray());
            job.Total = res.Content.Headers.ContentLength ?? 0;
            string safe = new string(t.Id.Where(c => char.IsLetterOrDigit(c) || c == '-').ToArray());
            string file = Path.Combine(CacheDir, safe + (q == "orig" ? "" : "-" + q) + ext);
            // written in place, readable meanwhile: a song can play from it while it comes (PlayWhileCopying); it is
            // in the cache's index only once complete
            if (job.Total > 0) GrowingFiles.Start(file, job.Total);
            job.File = file;
            try
            {
                using var src = await res.Content.ReadAsStreamAsync(job.Cts.Token);
                using (var dst = new FileStream(file, FileMode.Create, FileAccess.Write, FileShare.ReadWrite | FileShare.Delete, 1 << 16, true))
                {
                    var buf = new byte[1 << 16];
                    while (true)
                    {
                        // a stalled connection (the other computer went to sleep) must not hang forever
                        using var stall = CancellationTokenSource.CreateLinkedTokenSource(job.Cts.Token);
                        stall.CancelAfter(30000);
                        int n;
                        try { n = await src.ReadAsync(buf, stall.Token); }
                        catch (OperationCanceledException) when (!job.Cts.IsCancellationRequested) { throw new IOException("下載中斷：遠端電腦沒有回應"); }
                        if (n <= 0) break;
                        await dst.WriteAsync(buf.AsMemory(0, n), job.Cts.Token);
                        await dst.FlushAsync(job.Cts.Token);
                        GrowingFiles.Progress(file, Interlocked.Add(ref job.Got, n));
                    }
                }
                if (job.Total > 0 && job.Got < job.Total) throw new IOException("下載不完整，請再試一次");
            }
            catch { GrowingFiles.End(file); try { File.Delete(file); } catch { } throw; }
            GrowingFiles.End(file);
            FileEntry f;
            lock (_lock)
            {
                _files.TryGetValue(t.Id, out var old);
                // a song kept offline stays as it is (the copy just made is not needed)
                if (old != null && old.Pin && old.File != file) { try { File.Delete(file); } catch { } return old; }
                if (old != null && old.File != file) { try { File.Delete(old.File); } catch { } }
                f = _files[t.Id] = new FileEntry { File = file, Size = job.Got, Q = q, Used = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() };
            }
            SaveIndex();
            Trim();
            return f;
        }
    }

    /// <summary>How far a song being copied has come.</summary>
    public (long got, long total)? Progress(string id)
    {
        lock (_lock)
            foreach (var (k, j) in _jobs)
                if (k.StartsWith(id + "|")) return (Interlocked.Read(ref j.Got), j.Total);
        return null;
    }

    void SaveIndex()
    {
        lock (_lock)
        {
            _saveTimer?.Dispose();
            _saveTimer = new Timer(_ => { try { Dictionary<string, FileEntry> copy; lock (_lock) copy = new(_files); Directory.CreateDirectory(Dir); Miku.Json.SaveAtomic(IndexFile, copy); } catch (Exception ex) { Log.Error("Remote index", ex); } }, null, 1000, Timeout.Infinite);
        }
    }

    /// <summary>Keeps the cache of played songs under its size (oldest first; offline albums and the playing song stay).</summary>
    /// <summary>暫存空間 set to 不暫存: songs are streamed and not kept (offline albums still are).</summary>
    bool NoCache => Cfg.CacheGB <= 0;

    public void Trim()
    {
        long limit = NoCache ? 0 : (long)(Math.Max(0.5, Cfg.CacheGB) * 1024 * 1024 * 1024);
        lock (_lock)
        {
            var list = _files.Where(x => !x.Value.Pin && !_keep.Contains(x.Key)).OrderBy(x => x.Value.Used).ToList();
            long total = list.Sum(x => x.Value.Size);
            foreach (var (id, f) in list)
            {
                if (total <= limit) break;
                if (id == PlayingId) continue;
                try { File.Delete(f.File); } catch { }
                total -= f.Size;
                _files.Remove(id);
            }
        }
        SaveIndex();
    }

    public void ClearCache()
    {
        lock (_lock)
            foreach (var (id, f) in _files.ToList())
            {
                if (f.Pin || id == PlayingId) continue;
                try { File.Delete(f.File); } catch { }
                _files.Remove(id);
            }
        try { foreach (var f in Directory.GetFiles(ArtDir)) File.Delete(f); } catch { }
        SaveIndex(); Changed?.Invoke();
    }

    // ───────────────────────────── offline albums ─────────────────────────────

    void Pin(string id)
    {
        FileEntry f;
        lock (_lock) if (!_files.TryGetValue(id, out f) || f.Pin) return;
        string dest = OfflinePath(id, f.File);
        if (MoveFile(f.File, dest)) lock (_lock) { f.File = dest; f.Pin = true; }
        SaveIndex();
    }

    /// <summary>The folder offline albums go to: the one chosen in 設定, else MIKU's own.</summary>
    public string OfflineRoot => !string.IsNullOrEmpty(Cfg.OfflineDir) && Path.IsPathFullyQualified(Cfg.OfflineDir) ? Cfg.OfflineDir : OfflineDir;
    public bool Moving { get; private set; }

    /// <summary>A file or folder name made from a title.</summary>
    static string SafeName(string s)
    {
        var bad = Path.GetInvalidFileNameChars();
        var b = new StringBuilder();
        foreach (char c in s ?? "") b.Append(bad.Contains(c) || c < ' ' ? '_' : c);
        string r = System.Text.RegularExpressions.Regex.Replace(b.ToString(), @"\s+", " ").Trim();
        if (r.Length > 100) r = r[..100];
        r = r.TrimEnd('.', ' ');
        return r.Length == 0 ? "_" : r;
    }

    /// <summary>Where a song kept offline goes: folder\Artist - Album\01 Title.ext, under a name not taken yet.</summary>
    string OfflinePath(string id, string from)
    {
        var t = GetTrack(id);
        string ext = Path.GetExtension(from);
        if (t == null) return Path.Combine(OfflineRoot, Path.GetFileName(from));
        string artist = string.IsNullOrEmpty(t.AlbumArtist) ? t.Artist : t.AlbumArtist;
        string dir = Path.Combine(OfflineRoot, SafeName($"{artist} - {(string.IsNullOrEmpty(t.Album) ? t.Title : t.Album)}"));
        string name = SafeName((t.DiscNo > 1 ? t.DiscNo + "-" : "") + (t.TrackNo > 0 ? t.TrackNo.ToString("00") + " " : "") + t.Title);
        string p = Path.Combine(dir, name + ext);
        for (int i = 2; File.Exists(p) && !string.Equals(Path.GetFullPath(p), Path.GetFullPath(from), StringComparison.OrdinalIgnoreCase); i++)
            p = Path.Combine(dir, $"{name} ({i}){ext}");
        return p;
    }

    /// <summary>Moves a file (also to another drive); true when it is there.</summary>
    static bool MoveFile(string from, string dest)
    {
        if (string.Equals(Path.GetFullPath(from), Path.GetFullPath(dest), StringComparison.OrdinalIgnoreCase)) return true;
        try { Directory.CreateDirectory(Path.GetDirectoryName(dest)); File.Move(from, dest, true); return true; }
        catch (Exception ex) { Log.Error("Remote move", ex); return false; }
    }

    /// <summary>Removes the folder an offline album was in once it is empty (never the offline folder itself).</summary>
    void DropEmpty(string dir)
    {
        try
        {
            string d = Path.GetFullPath(dir).TrimEnd('\\');
            if (d.Equals(Path.GetFullPath(OfflineDir).TrimEnd('\\'), StringComparison.OrdinalIgnoreCase) || d.Equals(Path.GetFullPath(OfflineRoot).TrimEnd('\\'), StringComparison.OrdinalIgnoreCase)) return;
            if (Directory.Exists(d) && !Directory.EnumerateFileSystemEntries(d).Any(x => !Path.GetFileName(x).Equals("desktop.ini", StringComparison.OrdinalIgnoreCase))) Directory.Delete(d, true);
        }
        catch { }
    }

    /// <summary>離線下載 → 位置: the albums kept so far move along to the new folder ("" = MIKU's own).</summary>
    public async Task SetOfflineDir(string dir)
    {
        dir = !string.IsNullOrEmpty(dir) && Path.IsPathFullyQualified(dir) ? dir : "";
        if ((Cfg.OfflineDir ?? "") == dir) return;
        Cfg.OfflineDir = dir;
        Save?.Invoke();
        try { Directory.CreateDirectory(OfflineRoot); } catch { }
        Moving = true; Changed?.Invoke();
        try
        {
            await Task.Run(() =>
            {
                List<KeyValuePair<string, FileEntry>> list;
                lock (_lock) list = _files.Where(x => x.Value.Pin && x.Key != PlayingId).ToList();
                foreach (var (id, f) in list)
                {
                    string old = f.File, dest = OfflinePath(id, old);
                    if (string.Equals(Path.GetFullPath(dest), Path.GetFullPath(old), StringComparison.OrdinalIgnoreCase)) continue;
                    if (MoveFile(old, dest)) { lock (_lock) f.File = dest; DropEmpty(Path.GetDirectoryName(old)); }
                }
            });
        }
        finally { Moving = false; SaveIndex(); Changed?.Invoke(); }
    }

    /// <summary>Keeps a whole album on this computer (originals), one song at a time in the background.</summary>
    public int DownloadAlbum(string id)
    {
        var al = GetAlbum(id) ?? throw new InvalidOperationException("找不到這張專輯");
        var todo = new List<Track>();
        foreach (var t in al.Tracks)
        {
            FileEntry f; lock (_lock) _files.TryGetValue(t.Id, out f);
            if (f != null && f.Pin) continue;
            // a song already cached as the original moves to the offline folder instead of being copied again
            if (f != null && f.Q == "orig" && File.Exists(f.File)) { Pin(t.Id); continue; }
            lock (_lock) if (!_offlineQueue.Contains(t)) todo.Add(t);
        }
        lock (_lock) { _offlineQueue.AddRange(todo); _offlineTotal += todo.Count; }
        SaveIndex();
        RunOffline();
        Changed?.Invoke();
        return todo.Count;
    }

    void RunOffline()
    {
        lock (_lock) { if (_offlineBusy) return; _offlineBusy = true; }
        _ = Task.Run(async () =>
        {
            try
            {
                while (true)
                {
                    Track t;
                    lock (_lock) { if (_offlineQueue.Count == 0) break; t = _offlineQueue[0]; }
                    lock (_lock) _keep.Add(t.Id);   // not cleared by Trim before it is pinned
                    try { await Fetch(t, true, "orig"); Pin(t.Id); lock (_lock) _offlineDone++; }
                    catch (Exception ex)
                    {
                        LastError = $"「{t.Title}」下載失敗：{ex.Message}";
                        // that computer can't be reached: its other songs are left out (the others go on)
                        if (ex is IOException && ex.Message.StartsWith("連不上")) { var r = RemoteOf(t.Id); lock (_lock) _offlineQueue.RemoveAll(x => RemoteOf(x.Id) == r); continue; }
                    }
                    finally { lock (_lock) _keep.Remove(t.Id); }
                    lock (_lock) if (_offlineQueue.Count > 0 && _offlineQueue[0] == t) _offlineQueue.RemoveAt(0);
                    Changed?.Invoke();
                }
            }
            finally
            {
                lock (_lock) { _offlineBusy = false; _offlineDone = 0; _offlineTotal = 0; }
                Changed?.Invoke(); OfflineDone?.Invoke();
            }
        });
    }

    public void RemoveAlbum(string id)
    {
        var al = GetAlbum(id);
        var ids = new HashSet<string>(al?.Tracks.Select(t => t.Id) ?? Enumerable.Empty<string>());
        lock (_lock)
        {
            _offlineQueue.RemoveAll(t => ids.Contains(t.Id));
            foreach (var tid in ids)
            {
                if (!_files.TryGetValue(tid, out var f) || !f.Pin) continue;
                if (tid == PlayingId) { f.Pin = false; continue; }
                try { File.Delete(f.File); } catch { }
                DropEmpty(Path.GetDirectoryName(f.File));
                _files.Remove(tid);
            }
        }
        SaveIndex(); Changed?.Invoke();
    }

    // ───────────────────────────── for the page ─────────────────────────────

    public object Info(Track current, bool currentLoaded)
    {
        lock (_lock)
        {
            long cache = 0, offline = 0;
            var offAlbums = new Dictionary<string, (string title, string artist, int have, long bytes)>();
            foreach (var (id, f) in _files)
            {
                if (!f.Pin) { cache += f.Size; continue; }
                offline += f.Size;
                if (_tracks.TryGetValue(id, out var t) && t.AlbumId != null)
                {
                    offAlbums.TryGetValue(t.AlbumId, out var a);
                    offAlbums[t.AlbumId] = (t.Album, t.AlbumArtist, a.have + 1, a.bytes + f.Size);
                }
            }
            object loading = null;
            if (current != null && !currentLoaded && _tracks.ContainsKey(current.Id))
                foreach (var (k, j) in _jobs)
                    if (k.StartsWith(current.Id + "|")) { loading = new { id = current.Id, title = current.Title, got = Interlocked.Read(ref j.Got), total = j.Total }; break; }
            return new
            {
                paired = Cfg.Remotes.Count > 0, pairing = _pairing == null ? null : new { url = _pairing.Url, name = _pairing.Name },
                active = Cfg.Remotes.Count > 0 && Cfg.Active && _merged != null, online = Cfg.Remotes.Any(r => St(r).Online), error = LastError,
                only = Cfg.Only ?? "",
                remotes = Cfg.Remotes.Select(r => { var st = St(r); return new { key = KeyOf(r.Url), url = r.Url, name = Label(r), online = st.Online, error = st.Error, albums = st.Albums, tracks = st.Tracks }; }).ToList(),
                albums = _albums.Count, tracks = _tracks.Count, quality = string.IsNullOrEmpty(Cfg.Quality) ? "orig" : Cfg.Quality, cacheGB = Cfg.CacheGB,
                cacheBytes = cache, offlineBytes = offline, offlineDir = OfflineRoot, offlineCustom = !string.IsNullOrEmpty(Cfg.OfflineDir), moving = Moving,
                offline = offAlbums.Select(x => new { id = x.Key, title = x.Value.title, artist = x.Value.artist, have = x.Value.have, bytes = x.Value.bytes,
                    count = _albums.TryGetValue(x.Key, out var al) ? al.Tracks.Count : x.Value.have }).OrderBy(x => x.title, StringComparer.CurrentCulture).ToList(),
                offlineIds = _files.Where(x => x.Value.Pin).Select(x => x.Key).ToList(),
                downloading = _offlineQueue.Count > 0 ? new { done = _offlineDone, total = _offlineTotal, title = _offlineQueue[0].Title } : null,
                loading,
            };
        }
    }

    public void SetQuality(string q) { if (q is "orig" or "320" or "192" or "128") Cfg.Quality = q; Save?.Invoke(); Changed?.Invoke(); }
    public void SetCacheGB(double gb) { Cfg.CacheGB = gb <= 0 ? 0 : Math.Clamp(gb, 1, 500); Save?.Invoke(); Trim(); Changed?.Invoke(); }

    public void Dispose()
    {
        StopEvents(null);
        lock (_lock) foreach (var j in _jobs.Values) try { j.Cts.Cancel(); } catch { }
        try { Dictionary<string, FileEntry> copy; lock (_lock) copy = new(_files); Miku.Json.SaveAtomic(IndexFile, copy); } catch { }
    }
}
