using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;
using Miku.Audio;

namespace Miku.Library;

public sealed class LibraryCache
{
    public int Version { get; set; } = 1;
    public List<Track> Tracks { get; set; } = new();
    public Dictionary<string, string> FolderArt { get; set; } = new();
}

public sealed class ScanProgress
{
    public bool Scanning { get; set; }
    public int Found { get; set; }
    public int Done { get; set; }
    public int Failed { get; set; }
    public string Current { get; set; }
    [System.Text.Json.Serialization.JsonIgnore] public int FailedRef;
}

public sealed class MusicLibrary
{
    public static readonly HashSet<string> Extensions = new(StringComparer.OrdinalIgnoreCase)
    {
        ".flac", ".wav", ".mp3", ".m4a", ".aac", ".alac", ".aif", ".aiff", ".aifc", ".ogg", ".oga", ".opus",
        ".wma", ".ape", ".wv", ".dsf", ".dff", ".tak", ".tta", ".mka", ".mp2", ".caf",
    };
    static readonly string[] ArtNames = { "cover", "folder", "front", "albumart", "album", "artwork", "jacket", "albumartsmall" };
    static readonly Regex DiscFolder = new(@"^(cd|disc|disk|dvd)\s*[-_.]?\s*\d+\b.*$", RegexOptions.IgnoreCase | RegexOptions.Compiled);
    static readonly Regex DiscFolderNo = new(@"^(?:cd|disc|disk|dvd)\s*[-_.]?\s*([0-9]{1,2})\b", RegexOptions.IgnoreCase | RegexOptions.Compiled);
    // "さざめきの街角 [Disc 2]", "Album (CD1)", "Album 【DISC 2】", "Album - Disc 2", "Album CD 2", "Album Disc 1 of 2"
    static readonly Regex DiscSuffix = new(@"^(?<t>.*?\S)\s*(?:[\[(（【〔［<]\s*(?:disc|disk|cd|dvd)\s*[-_.#]?\s*(?<n>[0-9]{1,2})(?:\s*(?:of|/)\s*[0-9]{1,2})?\s*[\])）】〕］>]|[-–—:~～／/,]?\s+(?:disc|disk|cd)\s*[-_.#]?\s*(?<n>[0-9]{1,2})(?:\s*(?:of|/)\s*[0-9]{1,2})?)\s*$", RegexOptions.IgnoreCase | RegexOptions.Compiled);

    readonly Settings _settings;
    readonly object _lock = new();
    Dictionary<string, Track> _byId = new();
    Dictionary<string, Album> _albums = new();
    Dictionary<string, string> _folderArt = new(StringComparer.OrdinalIgnoreCase);
    CancellationTokenSource _scanCts;

    public ScanProgress Progress { get; private set; } = new();
    public event Action Changed;
    /// <summary>Tracks whose tags were read again (changed files in a scan, a re-read album): their pictures may differ now.</summary>
    public event Action<List<Track>> TracksRead;
    public event Action<ScanProgress> ProgressChanged;
    public int Revision { get; private set; }

    public MusicLibrary(Settings settings) { _settings = settings; }

    // an audio CD's tracks and album are not in the library: CdService knows them (Library/Cd.cs)
    // and the other computer's library (遠端音樂庫) is RemoteLibrary's (Library/RemoteLibrary.cs)
    public Track GetTrack(string id) { lock (_lock) if (id != null && _byId.TryGetValue(id, out var t)) return t; return id != null && id.StartsWith("cd-") ? CdService.Instance?.GetTrack(id) : RemoteLibrary.Instance?.GetTrack(id); }
    public Album GetAlbum(string id) { lock (_lock) if (id != null && _albums.TryGetValue(id, out var a)) return a; return id != null && id.StartsWith("cd-") ? CdService.Instance?.GetAlbum(id) : RemoteLibrary.Instance?.GetAlbum(id); }
    /// <summary>The track / album is this computer's own (not a CD's, not the other computer's).</summary>
    public bool OwnsTrack(string id) { lock (_lock) return id != null && _byId.ContainsKey(id); }
    public bool OwnsAlbum(string id) { lock (_lock) return id != null && _albums.ContainsKey(id); }
    public List<Album> Albums { get { lock (_lock) return _albums.Values.ToList(); } }
    public int Count { get { lock (_lock) return _byId.Count; } }
    public List<Track> AllTracks { get { lock (_lock) return _byId.Values.ToList(); } }

    public void Load()
    {
        var cache = Json.LoadLarge<LibraryCache>(AppPaths.Library);
        // Older caches only recorded file modification times. Keep their historical order once,
        // then persist it so later tag edits cannot make existing music look newly imported.
        long migrationTime = DateTime.UtcNow.Ticks;
        bool migrated = false;
        foreach (var t in cache.Tracks)
            if (t != null && t.Added <= 0)
            {
                t.Added = t.Mtime > 0 ? Math.Min(t.Mtime, migrationTime) : migrationTime;
                migrated = true;
            }
        Build(cache.Tracks, cache.FolderArt);
        if (migrated) Save(cache.Tracks);
    }

    void Save(List<Track> tracks)
    {
        try { Json.SaveAtomic(AppPaths.Library, new LibraryCache { Tracks = tracks, FolderArt = new Dictionary<string, string>(_folderArt) }); }
        catch (Exception ex) { Log.Error("Save library", ex); }
    }

    // ───────────────────────────── grouping ─────────────────────────────

    /// <summary>An album title without its "[Disc 2]" (each disc of a set tagged as an album of its own), and that disc's number; 0 when it names no disc.</summary>
    public static (string Title, int Disc) SplitDisc(string album)
    {
        var r = SplitDiscKey(album);
        return (r.Title, r.Disc);
    }

    // Every track of an album asks for the same title three or four times in one library build (and a build runs at
    // every start, scan and tag edit): the answer for a title is worked out once. Key: Text.Norm(Title).
    // (library.js on the Mac keeps the same answers: splitDisc / SplitCache.)
    static readonly ConcurrentDictionary<string, (string Title, int Disc, string Key)> SplitCache = new(StringComparer.Ordinal);

    static (string Title, int Disc, string Key) SplitDiscKey(string album)
    {
        string s = album?.Trim() ?? "";
        if (SplitCache.TryGetValue(s, out var r)) return r;
        var m = DiscSuffix.Match(s);
        (string title, int disc) = m.Success && int.TryParse(m.Groups["n"].Value, out int n) && n > 0 ? (m.Groups["t"].Value.TrimEnd(' ', '-', '–', '—', ':', '~', '～', '／', '/', ','), n) : (s, 0);
        r = (title, disc, Text.Norm(title));
        if (SplitCache.Count >= 20000) SplitCache.Clear();
        SplitCache[s] = r;
        return r;
    }

    static string AlbumFolder(string path)
    {
        string dir = Path.GetDirectoryName(path) ?? "";
        string name = Path.GetFileName(dir);
        if (DiscFolder.IsMatch(name)) dir = Path.GetDirectoryName(dir) ?? dir;
        return dir;
    }

    // a disc of instrumentals / karaoke that comes with an album ("初回限定盤 オフボーカル", "Off Vocal")
    static readonly Regex OffVocal = new(@"instrumental|\binst\b|off[\s_-]*vocal|オフ[・\s]*ボーカル|オフヴォーカル|カラオケ|karaoke|伴奏|backing\s*track", RegexOptions.IgnoreCase | RegexOptions.Compiled);

    /// <summary>Folders near each other: at most two levels below a common folder, which isn't a drive root.</summary>
    static bool Near(string x, string y)
    {
        var p = x.Split(Path.DirectorySeparatorChar, StringSplitOptions.RemoveEmptyEntries);
        var q = y.Split(Path.DirectorySeparatorChar, StringSplitOptions.RemoveEmptyEntries);
        int c = 0;
        while (c < p.Length && c < q.Length && string.Equals(p[c], q[c], StringComparison.OrdinalIgnoreCase)) c++;
        return c >= 2 && p.Length - c <= 2 && q.Length - c <= 2;
    }

    static string CommonFolder(IEnumerable<string> dirs)
    {
        string[] common = null;
        foreach (var d in dirs)
        {
            var parts = d.Split(Path.DirectorySeparatorChar);
            if (common == null) { common = parts; continue; }
            int c = 0;
            while (c < common.Length && c < parts.Length && string.Equals(common[c], parts[c], StringComparison.OrdinalIgnoreCase)) c++;
            common = common[..c];
        }
        return common == null ? "" : string.Join(Path.DirectorySeparatorChar, common);
    }

    static string DiscKey(string folder, string album) => folder.ToLowerInvariant() + "|" + SplitDiscKey(album).Key;

    /// <summary>
    /// Discs of one album in folders of their own whose names don't say "Disc 2" ("Selection Story Disc" and
    /// "Secret Story Disc", "潜潜話" and "初回限定盤 オフボーカル"): the same album title in folders near each other
    /// (siblings, or at most two levels below a common folder), and either each with its own disc numbers (none
    /// shared, so the same album twice, in FLAC and DSD, stays two versions), or one of them a disc of instrumentals
    /// ("(Instrumental)", "オフボーカル") of at most as many songs as the other. The album artist may be written otherwise
    /// ("ずっと真夜中でいいのに。" / "ZUTOMAYO"). A disc whose number another one already has is numbered after them,
    /// the instrumentals last. Returns folder|title → the folder to group them under.
    /// </summary>
    static Dictionary<string, string> DiscSiblings(List<Track> tracks)
    {
        var merge = new Dictionary<string, string>(StringComparer.Ordinal);
        var units = tracks
            .Where(t => t?.Path != null && !string.IsNullOrWhiteSpace(t.Album))
            .GroupBy(t => DiscKey(AlbumFolder(t.Path), t.Album))
            .Select(g => (key: g.Key, folder: AlbumFolder(g.First().Path), title: SplitDiscKey(g.First().Album).Key, tracks: g.ToList()))
            .ToList();
        foreach (var bucket in units.GroupBy(u => u.title).Where(b => b.Count() > 1))
        {
            var list = bucket.ToList();
            var discs = list.Select(u => u.tracks.Select(t => t.Disc).ToHashSet()).ToList();
            var inst = list.Select(u => OffVocal.IsMatch(Path.GetFileName(u.folder)) || u.tracks.All(t => OffVocal.IsMatch(t.Title ?? ""))).ToList();
            var vocal = list.Select(u => !u.tracks.Any(t => OffVocal.IsMatch(t.Title ?? ""))).ToList();
            var parent = Enumerable.Range(0, list.Count).ToArray();
            int Find(int i) { while (parent[i] != i) i = parent[i] = parent[parent[i]]; return i; }
            for (int i = 0; i < list.Count; i++)
                for (int j = i + 1; j < list.Count; j++)
                {
                    if (!Near(list[i].folder, list[j].folder)) continue;
                    bool ownDiscs = !discs[i].Overlaps(discs[j]);
                    bool offVocal = (inst[i] && vocal[j] && list[i].tracks.Count <= list[j].tracks.Count) || (inst[j] && vocal[i] && list[j].tracks.Count <= list[i].tracks.Count);
                    if (ownDiscs || offVocal) parent[Find(i)] = Find(j);
                }
            foreach (var set in Enumerable.Range(0, list.Count).GroupBy(Find).Where(g => g.Count() > 1))
            {
                // the vocal discs first, by their disc numbers, then the folder name
                var order = set.OrderBy(i => inst[i] ? 1 : 0).ThenBy(i => discs[i].Min()).ThenBy(i => list[i].folder, StringComparer.OrdinalIgnoreCase).ToList();
                var used = new HashSet<int>();
                foreach (int i in order)
                {
                    if (used.Overlaps(discs[i]))
                    {
                        int shift = used.Max() + 1 - discs[i].Min();
                        foreach (var t in list[i].tracks) t.Disc += shift;
                        discs[i] = list[i].tracks.Select(t => t.Disc).ToHashSet();
                    }
                    used.UnionWith(discs[i]);
                }
                string common = CommonFolder(set.Select(i => list[i].folder));
                if (string.IsNullOrEmpty(common)) continue;
                foreach (int i in set) merge[list[i].key] = common;
            }
        }
        return merge;
    }

    /// <summary>
    /// The same album in several folders, e.g. in several formats ("OST" FLAC 24/96 and a DSD128 folder,
    /// "CD_RIP" and "24_48 HR\Roman [Re：Master Production]"): albums with the same title whose album artist is the
    /// same, or whose folders are near each other (at most two levels below a common folder, which isn't a drive root):
    /// the album artist is often written differently ("kensuke ushio" / "牛尾憲輔"). For a compilation's "Various
    /// Artists" only near folders count. And the same music: track lengths that match (SameMusic). They are kept as
    /// albums of their own and marked with a common VersionGroup.
    /// </summary>
    static void GroupVersions(IEnumerable<Album> all)
    {
        foreach (var bucket in all.Where(a => !a.Loose).GroupBy(a => Text.Norm(a.Title)))
        {
            var list = bucket.ToList();
            foreach (var a in list) a.VersionGroup = null;
            if (list.Count < 2) continue;
            var parent = list.ToDictionary(a => a, a => a);
            Album Find(Album a) { while (parent[a] != a) a = parent[a] = parent[parent[a]]; return a; }
            static bool Compilation(string artist) => artist is "Various Artists" or "未知演出者" || string.IsNullOrWhiteSpace(artist);
            // the same recordings: at least half of the smaller one's tracks have a counterpart in the other, each used
            // once: the same (or containing) title and a length within 2 s (remasters here differ by up to 2.0 s; two
            // different "TOKYO" 2.5 s apart must not match), or a
            // length within 0.5 s whatever the title (titles written differently). Keeps apart same-title releases with
            // other songs (the 2009 and 2010 "イメージソング": lengths 1–2 s apart by chance, other titles; a
            // soundtrack's singles by different singers)
            static bool SameMusic(Album x, Album y)
            {
                var (small, large) = x.Tracks.Count <= y.Tracks.Count ? (x, y) : (y, x);
                var pool = large.Tracks.Where(t => t.Duration > 0).ToList();
                static bool SameTitle(string a, string b)
                {
                    string p = Text.Norm(a, true), q = Text.Norm(b, true);
                    return p.Length > 0 && q.Length > 0 && (p == q || (Math.Min(p.Length, q.Length) >= 2 && (p.Contains(q) || q.Contains(p))));
                }
                int hits = 0;
                foreach (var t in small.Tracks.Where(t => t.Duration > 0))
                {
                    double d = t.Duration;
                    int k = pool.FindIndex(p => Math.Abs(p.Duration - d) <= 0.5);
                    if (k < 0) k = pool.FindIndex(p => Math.Abs(p.Duration - d) <= 2.0 && SameTitle(p.Title, t.Title));
                    if (k >= 0) { hits++; pool.RemoveAt(k); }
                }
                return hits > 0 && hits * 2 >= small.Tracks.Count;
            }
            for (int i = 0; i < list.Count; i++)
                for (int j = i + 1; j < list.Count; j++)
                {
                    Album x = list[i], y = list[j];
                    bool sameArtist = !Compilation(x.Artist) && Text.Norm(x.Artist) == Text.Norm(y.Artist);
                    if ((sameArtist || Near(x.Folder, y.Folder)) && SameMusic(x, y)) parent[Find(x)] = Find(y);
                }
            foreach (var g in list.GroupBy(Find).Where(g => g.Count() > 1))
            {
                string id = Text.Hash("versions|" + string.Join("|", g.Select(a => a.Id).OrderBy(s => s, StringComparer.Ordinal)));
                foreach (var a in g) a.VersionGroup = id;
            }
        }
    }

    void Build(List<Track> tracks, Dictionary<string, string> folderArt)
    {
        var albums = new Dictionary<string, Album>();
        var byId = new Dictionary<string, Track>();
        // each disc of a set tagged as its own album ("さざめきの街角 [Disc 1]", "[Disc 2]"): one album, its discs told
        // apart by the title when the disc number tags don't (both 1, or none)
        foreach (var t in tracks)
            if (t != null)
            {
                int d = SplitDisc(t.Album).Disc;
                // or by the folder: "CD2", "Disc 2"
                if (d == 0 && t.Path != null)
                {
                    var m = DiscFolderNo.Match(Path.GetFileName(Path.GetDirectoryName(t.Path) ?? ""));
                    if (m.Success) int.TryParse(m.Groups[1].Value, out d);
                }
                t.Disc = d > 0 && t.DiscNo <= 1 ? d : 0;
            }
        var discSiblings = DiscSiblings(tracks);
        foreach (var t in tracks)
        {
            if (t?.Path == null) continue;
            t.Id ??= Text.Hash(t.Path.ToLowerInvariant());
            byId[t.Id] = t;
            string folder = AlbumFolder(t.Path);
            if (!string.IsNullOrWhiteSpace(t.Album) && discSiblings.TryGetValue(DiscKey(folder, t.Album), out var parentFolder)) folder = parentFolder;
            bool loose = string.IsNullOrWhiteSpace(t.Album);
            string title = loose ? Path.GetFileName(folder) : SplitDisc(t.Album).Title;
            string key = folder.ToLowerInvariant() + "|" + (loose ? Text.Norm(title) : SplitDiscKey(t.Album).Key);
            string id = Text.Hash(key);
            if (!albums.TryGetValue(id, out var a))
            {
                a = new Album { Id = id, Title = string.IsNullOrWhiteSpace(title) ? "未知專輯" : title, Folder = folder, Loose = loose };
                albums[id] = a;
            }
            t.AlbumId = id;
            a.Tracks.Add(t);
        }
        // album level fields
        var albumsPerFolder = albums.Values.GroupBy(a => a.Folder, StringComparer.OrdinalIgnoreCase).ToDictionary(g => g.Key, g => g.Count(), StringComparer.OrdinalIgnoreCase);
        foreach (var a in albums.Values)
        {
            a.Tracks.Sort((x, y) =>
            {
                int c = x.Disc.CompareTo(y.Disc);
                if (c != 0) return c;
                c = x.TrackNo.CompareTo(y.TrackNo);
                return c != 0 ? c : string.Compare(Path.GetFileName(x.Path), Path.GetFileName(y.Path), StringComparison.OrdinalIgnoreCase);
            });
            var albumArtists = a.Tracks.Select(t => t.AlbumArtist).Where(s => !string.IsNullOrWhiteSpace(s)).GroupBy(s => s).OrderByDescending(g => g.Count()).FirstOrDefault()?.Key;
            if (albumArtists == null)
            {
                var artists = a.Tracks.Select(t => t.Artist).Where(s => !string.IsNullOrWhiteSpace(s)).Distinct(StringComparer.OrdinalIgnoreCase).ToList();
                albumArtists = artists.Count == 1 ? artists[0] : artists.Count == 0 ? "未知演出者" : (a.Loose ? artists.GroupBy(s => s).OrderByDescending(g => g.Count()).First().Key : "Various Artists");
            }
            a.Artist = albumArtists;
            a.Year = a.Tracks.Select(t => t.Year).Where(y => y > 0).DefaultIfEmpty(0).Min();
            a.Genre = a.Tracks.Select(t => t.Genre).FirstOrDefault(g => !string.IsNullOrWhiteSpace(g)) ?? "";
            a.Added = a.Tracks.Max(t => t.Added);
            // A folder image only belongs to the album if the folder holds just one album.
            if (albumsPerFolder.TryGetValue(a.Folder, out int n) && n == 1 && folderArt.TryGetValue(a.Folder, out var art)) a.ArtPath = art;
            else if (folderArt.TryGetValue(Path.GetDirectoryName(a.Tracks[0].Path) ?? "", out var art2) && albumsPerFolder.GetValueOrDefault(a.Folder) == 1) a.ArtPath = art2;
        }
        GroupVersions(albums.Values);
        lock (_lock)
        {
            _byId = byId;
            _albums = albums;
            _folderArt = new Dictionary<string, string>(folderArt, StringComparer.OrdinalIgnoreCase);
            Revision++;
        }
    }

    // ───────────────────────────── scanning ─────────────────────────────

    public void StartScan(bool full = false)
    {
        Watch();   // the library folders may have changed (added / removed in Settings)
        _scanCts?.Cancel();
        var cts = _scanCts = new CancellationTokenSource();
        Task.Run(async () =>
        {
            try { await _refreshGate.WaitAsync(cts.Token); }
            catch (OperationCanceledException) { return; }
            try { if (!cts.IsCancellationRequested) Scan(full, cts.Token); }
            finally { _refreshGate.Release(); }
        });
    }

    void Report(ScanProgress p) { Progress = p; ProgressChanged?.Invoke(p); }

    void Scan(bool full, CancellationToken ct)
    {
        var p = new ScanProgress { Scanning = true };
        Report(p);
        try
        {
            Dictionary<string, Track> existing;
            lock (_lock) existing = _byId.Values.ToDictionary(t => t.Path, StringComparer.OrdinalIgnoreCase);
            long addedAt = DateTime.UtcNow.Ticks;
            var files = new List<FileInfo>();
            var folderArt = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
            var offlineRoots = new List<string>();
            foreach (var root in _settings.Folders.ToList())
            {
                if (string.IsNullOrEmpty(root)) continue;
                if (!Directory.Exists(root)) { offlineRoots.Add(root); continue; }
                Walk(new DirectoryInfo(root), files, folderArt, ct, p);
            }
            p.Found = files.Count;
            Report(p);

            var result = new ConcurrentBag<Track>();
            var todo = new List<FileInfo>();
            foreach (var f in files)
            {
                if (!full && existing.TryGetValue(f.FullName, out var old) && old.Size == f.Length && old.Mtime == f.LastWriteTimeUtc.Ticks
                    && !TagReader.NeedsReread(old))
                    result.Add(old);
                else todo.Add(f);
            }
            // keep tracks from folders that are temporarily offline (e.g. unplugged drive)
            foreach (var t in existing.Values)
                if (offlineRoots.Any(r => IsUnder(t.Path, r))) result.Add(t);

            p.Done = result.Count;
            Report(p);
            int done = 0, lastReport = Environment.TickCount;
            long lastPublish = Environment.TickCount64;
            object publishLock = new();
            Parallel.ForEach(todo, new ParallelOptions { MaxDegreeOfParallelism = Math.Clamp(Environment.ProcessorCount / 2, 2, 6), CancellationToken = ct }, f =>
            {
                var t = TagReader.Read(f);
                if (t != null)
                {
                    t.Added = existing.TryGetValue(f.FullName, out var old) ? old.Added : addedAt;
                    result.Add(t);
                }
                else Interlocked.Increment(ref p.FailedRef);
                int d = Interlocked.Increment(ref done);
                // publish partial results so a huge first scan shows up progressively and survives a restart
                if (Environment.TickCount64 - lastPublish > 15000 && Monitor.TryEnter(publishLock))
                {
                    try
                    {
                        if (Environment.TickCount64 - lastPublish > 15000)
                        {
                            lastPublish = Environment.TickCount64;
                            var partial = result.ToList();
                            Build(partial, folderArt);
                            Save(partial);
                            Changed?.Invoke();
                        }
                    }
                    finally { Monitor.Exit(publishLock); }
                }
                if (Environment.TickCount - lastReport > 250)
                {
                    lastReport = Environment.TickCount;
                    p.Done = result.Count; p.Current = f.Name; p.Failed = p.FailedRef;
                    Report(p);
                }
            });
            var list = result.ToList();
            bool changed = todo.Count > 0 || list.Count != existing.Count;
            if (changed || full)
            {
                Build(list, folderArt);
                Save(list);
                Changed?.Invoke();
                // files read again that were already known: thumbnails made from their old pictures are stale
                var again = new HashSet<string>(todo.Where(f => existing.ContainsKey(f.FullName)).Select(f => f.FullName), StringComparer.OrdinalIgnoreCase);
                if (again.Count > 0) TracksRead?.Invoke(list.Where(t => again.Contains(t.Path)).ToList());
            }
            else if (!folderArt.SequenceEqual(_folderArt))
            {
                Build(list, folderArt);
                Save(list);
                Changed?.Invoke();
            }
            p.Done = list.Count; p.Failed = p.FailedRef;
        }
        catch (OperationCanceledException) { }
        catch (Exception ex) { Log.Error("Scan", ex); }
        finally
        {
            p.Scanning = false; p.Current = null;
            Report(p);
        }
    }

    // File changes and the resulting ID remap/reread form one operation.
    // Watcher ticks requeue themselves while this gate is held. A full scan waits.
    internal sealed class Edit : IDisposable
    {
        MusicLibrary _library;
        internal Edit(MusicLibrary library) { _library = library; }
        internal (string AlbumId, int Tracks) RereadAlbum(string id, IReadOnlyDictionary<string, string> moved)
            => _library.RereadAlbumNow(id, moved);
        public void Dispose() => Interlocked.Exchange(ref _library, null)?._refreshGate.Release();
    }

    internal async Task<Edit> BeginEdit(CancellationToken ct = default)
    {
        await _refreshGate.WaitAsync(ct).ConfigureAwait(false);
        return new Edit(this);
    }

    /// <summary>
    /// Read the tags of one album again (album page menu), even when the files didn't change: every audio file in the
    /// folders holding its tracks (so other albums sharing those folders, added and removed files are updated too), and
    /// the folder pictures. Returns the album's id afterwards (it changes with the album title) and the track count.
    /// </summary>
    public (string AlbumId, int Tracks) RereadAlbum(string albumId, IReadOnlyDictionary<string, string> moved = null)
    {
        // one at a time, and not during a folder refresh: each builds the library from a snapshot of it, so two at once
        // (several albums' covers written together) would put back the tracks the other one had just read again
        if (Progress.Scanning) throw new InvalidOperationException("媒體庫正在掃描，請等掃描完成後再試");
        _refreshGate.Wait();
        try { return RereadAlbumNow(albumId, moved); }
        finally { _refreshGate.Release(); }
    }

    (string AlbumId, int Tracks) RereadAlbumNow(string albumId, IReadOnlyDictionary<string, string> moved)
    {
        if (Progress.Scanning) throw new InvalidOperationException("媒體庫正在掃描，請等掃描完成後再試");
        Album album = GetAlbum(albumId) ?? throw new InvalidOperationException("找不到這張專輯");
        List<string> paths;
        Dictionary<string, Track> existing;
        lock (_lock)
        {
            paths = album.Tracks.Select(t => t.Path).ToList();
            existing = _byId.Values.ToDictionary(t => t.Path, StringComparer.OrdinalIgnoreCase);
        }
        // Renamed/replaced files are the same library entries, with their original import time.
        if (moved != null)
        {
            var original = new Dictionary<string, Track>(existing, StringComparer.OrdinalIgnoreCase);
            foreach (var (oldPath, newPath) in moved)
                if (original.TryGetValue(oldPath, out var old)) existing[newPath] = old;
        }
        long addedAt = DateTime.UtcNow.Ticks;
        var dirs = new HashSet<string>(paths.Select(p => Path.GetDirectoryName(p) ?? ""), StringComparer.OrdinalIgnoreCase);
        var files = new List<FileInfo>();
        var art = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        foreach (var d in dirs)
        {
            if (Directory.Exists(d)) ScanFolder(new DirectoryInfo(d), files, art);
        }
        var fresh = new ConcurrentBag<Track>();
        Parallel.ForEach(files.DistinctBy(f => f.FullName, StringComparer.OrdinalIgnoreCase), new ParallelOptions { MaxDegreeOfParallelism = 4 }, f =>
        {
            var t = TagReader.Read(f);
            if (t != null)
            {
                t.Added = existing.TryGetValue(f.FullName, out var old) ? old.Added : addedAt;
                fresh.Add(t);
            }
        });
        List<Track> list;
        Dictionary<string, string> folderArt;
        lock (_lock)
        {
            list = _byId.Values.Where(t => !dirs.Contains(Path.GetDirectoryName(t.Path) ?? "")).Concat(fresh).ToList();
            folderArt = new Dictionary<string, string>(_folderArt, StringComparer.OrdinalIgnoreCase);
        }
        foreach (var d in dirs) folderArt.Remove(d);
        foreach (var (d, a) in art) folderArt[d] = a;
        Build(list, folderArt);
        Save(list);
        Changed?.Invoke();
        TracksRead?.Invoke(fresh.ToList());
        // the same album afterwards: the one holding most of its former tracks
        // (files renamed by the tag editor: <paramref name="moved"/> old path → new path)
        string newId = paths.Select(p => moved != null && moved.TryGetValue(p, out var np) ? np : p)
            .Select(p => GetTrack(Text.Hash(p.ToLowerInvariant()))?.AlbumId).Where(id => id != null)
            .GroupBy(id => id).OrderByDescending(g => g.Count()).FirstOrDefault()?.Key;
        return (newId, newId == null ? 0 : GetAlbum(newId)?.Tracks.Count ?? 0);
    }

    // ───────────────────────────── watching the folders ─────────────────────────────
    // Music added, replaced, renamed or deleted in the library folders shows up by itself, without 重新掃描: a watcher
    // per library folder notes which folders changed, and once nothing has changed for 3 s (a copy has finished; a long
    // one is still read every 20 s) just those folders are read again (RefreshFolders). Too many changes at once (the
    // watcher's buffer ran over) fall back to an ordinary scan.

    static readonly HashSet<string> WatchExt = new(Extensions.Concat(new[] { ".jpg", ".jpeg", ".png", ".webp", ".cue" }), StringComparer.OrdinalIgnoreCase);
    readonly object _watchLock = new();
    readonly List<FileSystemWatcher> _watchers = new();
    string _watchKey = "";
    readonly HashSet<string> _shallow = new(StringComparer.OrdinalIgnoreCase);   // folders whose own files changed
    readonly HashSet<string> _deep = new(StringComparer.OrdinalIgnoreCase);      // folders made, renamed or deleted
    bool _overflow;
    DateTime _firstDirty;
    Timer _settle;
    readonly SemaphoreSlim _refreshGate = new(1, 1);

    // ───────────────────────────── offline folders ─────────────────────────────

    string[] _offline = Array.Empty<string>();
    int _offlineChecking;

    /// <summary>The library folders that are not there now (an unplugged drive, a share that can't be reached), as set.</summary>
    public IReadOnlyList<string> OfflineRoots => Volatile.Read(ref _offline);

    /// <summary>Raised (on a pool thread) when a library folder goes away or comes back.</summary>
    public event Action OfflineChanged;

    /// <summary>The library folder a track is in when that folder is offline; null when it can be played (LIB-18).</summary>
    public string OfflineRootOf(Track t)
    {
        var off = Volatile.Read(ref _offline);
        if (off.Length == 0 || t == null || string.IsNullOrEmpty(t.Path)) return null;
        // the other computer's songs (their paths are its own) and CD tracks are not in a library folder here
        if (t.Codec == "CD" || RemoteLibrary.Instance?.IsRemote(t) == true) return null;
        foreach (var r in off) if (IsUnder(t.Path, r)) return r;
        return null;
    }

    /// <summary>
    /// Look whether each library folder is there (every few seconds, off the UI thread: a share that can't be reached may
    /// take a while to answer). A folder that comes back is watched again and the folders changed meanwhile are read.
    /// </summary>
    public void CheckOffline()
    {
        if (Interlocked.Exchange(ref _offlineChecking, 1) == 1) return;
        try
        {
            var now = _settings.Folders.Where(r => !string.IsNullOrWhiteSpace(r)).Distinct(StringComparer.OrdinalIgnoreCase)
                .Where(r => !Directory.Exists(r)).OrderBy(r => r, StringComparer.OrdinalIgnoreCase).ToArray();
            var before = Volatile.Read(ref _offline);
            if (now.SequenceEqual(before, StringComparer.OrdinalIgnoreCase)) return;
            Volatile.Write(ref _offline, now);
            var back = before.Where(r => !now.Contains(r, StringComparer.OrdinalIgnoreCase)).ToList();
            Log.Info($"Library folders offline: [{string.Join(", ", now)}]" + (back.Count > 0 ? $", back: [{string.Join(", ", back)}]" : ""));
            Watch();
            foreach (var r in back) Touched(r, false, false);   // whatever changed on it while it was away
            OfflineChanged?.Invoke();
        }
        catch (Exception ex) { Log.Error("Offline check", ex); }
        finally { Volatile.Write(ref _offlineChecking, 0); }
    }

    /// <summary>Watch the library folders (again, when they changed).</summary>
    public void Watch()
    {
        // Settings → 曲庫 → 自動偵測新歌曲 off: no watchers at all
        var roots = !_settings.WatchFolders ? new List<string>() : _settings.Folders.Where(r => !string.IsNullOrWhiteSpace(r) && Directory.Exists(r)).Distinct(StringComparer.OrdinalIgnoreCase).ToList();
        string key = string.Join("|", roots.Select(r => r.ToLowerInvariant()).OrderBy(r => r, StringComparer.Ordinal));
        lock (_watchers)
        {
            if (key == _watchKey) return;
            _watchKey = key;
            foreach (var w in _watchers) w.Dispose();
            _watchers.Clear();
            foreach (var root in roots)
            {
                try
                {
                    var w = new FileSystemWatcher(root)
                    {
                        IncludeSubdirectories = true,
                        InternalBufferSize = 64 * 1024,
                        NotifyFilter = NotifyFilters.FileName | NotifyFilters.DirectoryName | NotifyFilters.LastWrite | NotifyFilters.Size,
                    };
                    w.Created += (s, e) => Touched(e.FullPath, false, false);
                    w.Changed += (s, e) => Touched(e.FullPath, false, true);
                    w.Deleted += (s, e) => Touched(e.FullPath, true, false);
                    w.Renamed += (s, e) => { Touched(e.OldFullPath, true, false); Touched(e.FullPath, false, false); };
                    w.Error += (s, e) => { lock (_watchLock) { _overflow = true; if (_firstDirty == default) _firstDirty = DateTime.UtcNow; } Arm(); };
                    w.EnableRaisingEvents = true;
                    _watchers.Add(w);
                }
                catch (Exception ex) { Log.Error("Watch " + root, ex); }
            }
        }
    }

    void Touched(string path, bool gone, bool changedEvent)
    {
        if (string.IsNullOrEmpty(path)) return;
        bool media = WatchExt.Contains(Path.GetExtension(path));
        lock (_watchLock)
        {
            if (media) _shallow.Add(Path.GetDirectoryName(path) ?? "");
            else if (changedEvent) return;                               // a folder's own time stamp: its files report themselves
            else if (gone || Directory.Exists(path)) _deep.Add(path);    // a folder made, renamed or deleted (or some other file: harmless)
            else return;
            if (_firstDirty == default) _firstDirty = DateTime.UtcNow;
        }
        Arm();
    }

    void Arm()
    {
        lock (_watchLock)
        {
            _settle ??= new Timer(_ => Settle());
            int due = DateTime.UtcNow - _firstDirty > TimeSpan.FromSeconds(20) ? 0 : 3000;
            _settle.Change(due, Timeout.Infinite);
        }
    }

    void Settle()
    {
        List<string> shallow, deep;
        bool overflow;
        lock (_watchLock)
        {
            if (Progress.Scanning) { _settle.Change(5000, Timeout.Infinite); return; }   // after the scan that is running
            shallow = _shallow.ToList(); deep = _deep.ToList(); overflow = _overflow;
            _shallow.Clear(); _deep.Clear(); _overflow = false; _firstDirty = default;
        }
        if (overflow) { StartScan(); return; }
        if (!_refreshGate.Wait(0))
        {
            // the previous round is still reading: this one follows it
            lock (_watchLock) { _shallow.UnionWith(shallow); _deep.UnionWith(deep); _firstDirty = DateTime.UtcNow; }
            Arm();
            return;
        }
        try { RefreshFolders(shallow, deep); }
        catch (Exception ex) { Log.Error("Refresh folders", ex); }
        finally { _refreshGate.Release(); }
    }

    static string TrimDir(string d) => d.Length > 3 ? d.TrimEnd('\\', '/') : d;
    static bool IsUnder(string path, string root)
    {
        path = path.Replace('/', '\\');
        root = TrimDir(root.Replace('/', '\\'));
        return path.Equals(root, StringComparison.OrdinalIgnoreCase) || path.StartsWith(root.EndsWith("\\") ? root : root + "\\", StringComparison.OrdinalIgnoreCase);
    }

    /// <summary>
    /// The watcher's part of a scan: read again only the folders that changed on disk. <paramref name="shallow"/>: folders
    /// whose own files changed; <paramref name="deep"/>: folders made, renamed or deleted, with everything below them.
    /// Unchanged files keep their entries (and import time), new ones are read, files that are gone leave the library.
    /// False when nothing changed.
    /// </summary>
    public bool RefreshFolders(IEnumerable<string> shallow, IEnumerable<string> deep)
    {
        // a folder whose drive is unplugged is not read: its files are not "gone" (LIB-10, LIB-18)
        var roots = _settings.Folders.Where(r => !string.IsNullOrWhiteSpace(r) && Directory.Exists(r)).ToList();
        bool inLibrary(string d) => roots.Any(r => IsUnder(d, r));
        var deepL = deep.Select(TrimDir).Where(inLibrary).Distinct(StringComparer.OrdinalIgnoreCase).ToList();
        deepL = deepL.Where(d => !deepL.Any(o => !o.Equals(d, StringComparison.OrdinalIgnoreCase) && IsUnder(d, o))).ToList();
        var shallowL = shallow.Select(TrimDir).Where(inLibrary).Where(d => !deepL.Any(o => IsUnder(d, o))).Distinct(StringComparer.OrdinalIgnoreCase).ToList();
        if (deepL.Count == 0 && shallowL.Count == 0) return false;

        Dictionary<string, Track> existing;
        Dictionary<string, string> folderArt;
        lock (_lock)
        {
            existing = _byId.Values.ToDictionary(t => t.Path, StringComparer.OrdinalIgnoreCase);
            folderArt = new Dictionary<string, string>(_folderArt, StringComparer.OrdinalIgnoreCase);
        }
        var files = new List<FileInfo>();
        var art = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        var progress = new ScanProgress();
        foreach (var d in deepL)
            if (Directory.Exists(d)) Walk(new DirectoryInfo(d), files, art, CancellationToken.None, progress);
        foreach (var d in shallowL)
            if (Directory.Exists(d)) ScanFolder(new DirectoryInfo(d), files, art);

        var shallowSet = new HashSet<string>(shallowL, StringComparer.OrdinalIgnoreCase);
        bool covered(string trackPath)
        {
            string dir = Path.GetDirectoryName(trackPath) ?? "";
            return shallowSet.Contains(dir) || deepL.Any(d => IsUnder(dir, d));
        }
        var keep = existing.Values.Where(t => !covered(t.Path)).ToList();
        int before = existing.Count - keep.Count, unchanged = 0;
        long addedAt = DateTime.UtcNow.Ticks;
        var fresh = new ConcurrentBag<Track>();
        var reread = new ConcurrentBag<Track>();
        Parallel.ForEach(files.DistinctBy(f => f.FullName, StringComparer.OrdinalIgnoreCase), new ParallelOptions { MaxDegreeOfParallelism = 4 }, f =>
        {
            existing.TryGetValue(f.FullName, out var old);
            if (old != null && old.Size == f.Length && old.Mtime == f.LastWriteTimeUtc.Ticks && !TagReader.NeedsReread(old))
            {
                fresh.Add(old);
                Interlocked.Increment(ref unchanged);
                return;
            }
            var t = TagReader.Read(f);
            if (t == null) return;
            t.Added = old != null ? old.Added : addedAt;
            fresh.Add(t);
            if (old != null) reread.Add(t);
        });
        foreach (var d in deepL)
            foreach (var key in folderArt.Keys.Where(k => IsUnder(k, d)).ToList()) folderArt.Remove(key);
        foreach (var d in shallowL) folderArt.Remove(d);
        foreach (var (d, a) in art) folderArt[d] = a;
        bool sameArt;
        lock (_lock) sameArt = folderArt.Count == _folderArt.Count && folderArt.All(kv => _folderArt.TryGetValue(kv.Key, out var v) && v == kv.Value);
        if (fresh.Count == unchanged && before == unchanged && sameArt) return false;

        var list = keep.Concat(fresh).ToList();
        Build(list, folderArt);
        Save(list);
        Changed?.Invoke();
        if (!reread.IsEmpty) TracksRead?.Invoke(reread.ToList());
        return true;
    }

    static void Walk(DirectoryInfo dir, List<FileInfo> files, Dictionary<string, string> folderArt, CancellationToken ct, ScanProgress p)
    {
        ct.ThrowIfCancellationRequested();
        if (!ScanFolder(dir, files, folderArt)) return;
        if (files.Count - p.Found > 500) { p.Found = files.Count; }
        DirectoryInfo[] subs;
        try { subs = dir.GetDirectories(); } catch { return; }
        foreach (var s in subs)
        {
            if ((s.Attributes & (FileAttributes.Hidden | FileAttributes.System | FileAttributes.ReparsePoint)) != 0) continue;
            Walk(s, files, folderArt, ct, p);
        }
    }

    /// <summary>The audio files of one folder (not its subfolders) and its album picture. False when it can't be read.</summary>
    static bool ScanFolder(DirectoryInfo dir, List<FileInfo> files, Dictionary<string, string> folderArt)
    {
        FileInfo[] entries;
        try { entries = dir.GetFiles(); } catch { return false; }
        FileInfo bestArt = null; int bestRank = int.MaxValue;
        var images = new List<FileInfo>();
        foreach (var f in entries)
        {
            if ((f.Attributes & (FileAttributes.Hidden | FileAttributes.System)) != 0) continue;
            string ext = f.Extension;
            if (Extensions.Contains(ext)) { files.Add(f); continue; }
            if (ext.Equals(".jpg", StringComparison.OrdinalIgnoreCase) || ext.Equals(".jpeg", StringComparison.OrdinalIgnoreCase) || ext.Equals(".png", StringComparison.OrdinalIgnoreCase) || ext.Equals(".webp", StringComparison.OrdinalIgnoreCase))
            {
                images.Add(f);
                string stem = Path.GetFileNameWithoutExtension(f.Name).ToLowerInvariant();
                int rank = Array.FindIndex(ArtNames, n => stem == n || stem.StartsWith(n + " ") || stem.StartsWith(n + "_") || stem.StartsWith(n + "-") || stem.StartsWith(n + "."));
                if (rank < 0 && stem.Contains("cover")) rank = 20;
                if (rank >= 0 && (rank < bestRank || (rank == bestRank && f.Length > bestArt.Length))) { bestRank = rank; bestArt = f; }
            }
        }
        if (bestArt == null && images.Count == 1 && images[0].Length > 15_000) bestArt = images[0];
        if (bestArt != null) folderArt[dir.FullName] = bestArt.FullName;
        return true;
    }

    // ───────────────────────────── export for the UI ─────────────────────────────

    /// <summary>Compact JSON payload: arrays instead of objects keep 30k+ tracks small and fast to parse.</summary>
    public byte[] ExportJson()
    {
        List<Album> albums;
        int revision;
        lock (_lock)
        {
            // the library only changes in Build (which raises Revision): the same revision is the same JSON
            if (_export != null && _exportRevision == Revision) return _export;
            albums = _albums.Values.ToList();
            revision = Revision;
        }
        byte[] json = WriteExport(albums, revision);
        lock (_lock) if (revision == Revision) { _export = json; _exportRevision = revision; }
        return json;
    }

    byte[] _export;
    int _exportRevision;

    static byte[] WriteExport(List<Album> albums, int revision)
    {
        using var ms = new MemoryStream();
        using (var w = new Utf8JsonWriter(ms, new JsonWriterOptions { Encoder = System.Text.Encodings.Web.JavaScriptEncoder.UnsafeRelaxedJsonEscaping }))
        {
            w.WriteStartObject();
            w.WriteNumber("revision", revision);
            w.WriteStartArray("albums");
            foreach (var a in albums)
            {
                // [id, title, artist, year, genre, added, hasLocalArt, loose, versionGroup, folderName]
                w.WriteStartArray();
                w.WriteStringValue(a.Id); w.WriteStringValue(a.Title); w.WriteStringValue(a.Artist);
                w.WriteNumberValue(a.Year); w.WriteStringValue(a.Genre); w.WriteNumberValue(a.Added / (double)TimeSpan.TicksPerSecond);
                w.WriteNumberValue(a.ArtPath != null || a.Tracks.Any(t => t.HasPic) ? 1 : 0);
                w.WriteNumberValue(a.Loose ? 1 : 0);
                w.WriteStringValue(a.VersionGroup ?? "");
                w.WriteStringValue(Path.GetFileName(a.Folder ?? ""));
                w.WriteEndArray();
            }
            w.WriteEndArray();
            w.WriteStartArray("tracks");
            // the folders the files are in, each written once ("folders" below); a track names its folder by index
            var folders = new List<string>();
            var folderIx = new Dictionary<string, int>(StringComparer.OrdinalIgnoreCase);
            foreach (var a in albums)
            {
                foreach (var t in a.Tracks)
                {
                    // [id, title, artist, albumId, disc, no, duration, codec, rate, bits, year, composer, added, folder]
                    w.WriteStartArray();
                    w.WriteStringValue(t.Id); w.WriteStringValue(t.Title); w.WriteStringValue(t.Artist); w.WriteStringValue(a.Id);
                    w.WriteNumberValue(t.Disc); w.WriteNumberValue(t.TrackNo); w.WriteNumberValue(Math.Round(t.Duration, 2));
                    w.WriteStringValue(t.Codec); w.WriteNumberValue(t.SampleRate); w.WriteNumberValue(t.Bits); w.WriteNumberValue(t.Year);
                    w.WriteStringValue(t.Composer ?? "");
                    w.WriteNumberValue(t.Added / (double)TimeSpan.TicksPerSecond);
                    string dir = "";
                    try { dir = Path.GetDirectoryName(t.Path ?? "") ?? ""; } catch (ArgumentException) { }
                    if (!folderIx.TryGetValue(dir, out int fi)) { fi = folders.Count; folders.Add(dir); folderIx[dir] = fi; }
                    w.WriteNumberValue(fi);
                    w.WriteEndArray();
                }
            }
            w.WriteEndArray();
            // 音樂庫 → 資料夾: browse the library by the folders on disk
            w.WriteStartArray("folders");
            foreach (var f in folders) w.WriteStringValue(f);
            w.WriteEndArray();
            w.WriteEndObject();
        }
        return ms.ToArray();
    }
}

public static class TagReader
{
    static readonly Regex LeadingNumber = new(@"^\s*(\d{1,3})\s*[-_. ]\s*(.+)$", RegexOptions.Compiled);

    public static Track Read(FileInfo f)
    {
        var t = new Track
        {
            Path = f.FullName,
            Id = Text.Hash(f.FullName.ToLowerInvariant()),
            Size = f.Length,
            Mtime = f.LastWriteTimeUtc.Ticks,
            Codec = CodecFromExt(f.Extension),
            ReadVer = Version,
        };
        string ext = f.Extension.ToLowerInvariant();
        bool ok = false, probeCodec = false;
        if (ext == ".dsf" || ext == ".dff") ok = ReadDsd(f, t);
        if (!ok)
        {
            try
            {
                using var file = TagLib.File.Create(f.FullName, TagLib.ReadStyle.Average);
                ApplyTag(t, file.Tag);
                if (file is TagLib.Riff.File riff) { FixRiffInfo(t, riff); RestoreLost(t, riff.GetTag(TagLib.TagTypes.Id3v2, false), true); }
                else RestoreLost(t, null, false);
                var props = file.Properties;
                if (props != null)
                {
                    t.Duration = props.Duration.TotalSeconds;
                    t.SampleRate = props.AudioSampleRate;
                    // Opus is always decoded at 48 kHz; TagLib gives the rate the file was made from (often 44.1 kHz)
                    if (ext == ".opus" || props.Codecs.Any(c => c is TagLib.Ogg.Codecs.Opus)) t.SampleRate = 48000;
                    t.Bits = props.BitsPerSample;
                    t.Channels = props.AudioChannels > 0 ? props.AudioChannels : 2;
                    t.Bitrate = props.AudioBitrate;
                    if (ext == ".m4a" || ext == ".mp4")
                    {
                        // TagLib names the sample entry: "MPEG-4 Audio (alac)", "(mp4a)", "(fLaC)"…
                        string desc = string.Join(" ", props.Codecs.Where(c => c != null).Select(c => c.Description ?? ""));
                        if (desc.Contains("ALAC", StringComparison.OrdinalIgnoreCase) || desc.Contains("Lossless", StringComparison.OrdinalIgnoreCase) || t.Bits > 0) t.Codec = "ALAC";
                        else if (desc.Contains("mp4a", StringComparison.OrdinalIgnoreCase)) t.Codec = "AAC";
                        else probeCodec = true;   // another codec in MP4 (FLAC, Opus, MP3…): ffprobe names it
                    }
                }
                ok = true;
            }
            catch (Exception ex)
            {
                if (ext != ".dsf" && ext != ".dff") Log.Info($"TagLib failed {f.FullName}: {ex.Message}");
            }
        }
        if (!ok || t.Duration <= 0 || probeCodec) ProbeFallback(t);
        if (string.IsNullOrWhiteSpace(t.Title))
        {
            string stem = Path.GetFileNameWithoutExtension(f.Name);
            var m = LeadingNumber.Match(stem);
            if (m.Success) { t.Title = m.Groups[2].Value.Trim(); if (t.TrackNo == 0) t.TrackNo = int.Parse(m.Groups[1].Value); }
            else t.Title = stem;
        }
        if (t.TrackNo == 0)
        {
            var m = LeadingNumber.Match(Path.GetFileNameWithoutExtension(f.Name));
            if (m.Success) t.TrackNo = int.Parse(m.Groups[1].Value);
        }
        if (string.IsNullOrWhiteSpace(t.Artist)) t.Artist = string.IsNullOrWhiteSpace(t.AlbumArtist) ? "" : t.AlbumArtist;
        if (t.DiscNo == 0) t.DiscNo = 1;
        return t;
    }

    static void ApplyTag(Track t, TagLib.Tag tag)
    {
        if (tag == null) return;
        t.Title = Clean(tag.Title);
        t.Artist = Clean(tag.JoinedPerformers);
        t.AlbumArtist = Clean(tag.JoinedAlbumArtists);
        t.Album = Clean(tag.Album);
        t.Genre = Clean(tag.JoinedGenres);
        t.Composer = Clean(tag.JoinedComposers);
        t.Year = (int)tag.Year;
        t.TrackNo = (int)tag.Track;
        t.DiscNo = (int)tag.Disc;
        try { t.HasPic = tag.Pictures != null && tag.Pictures.Length > 0; } catch { }
        try
        {
            if (!double.IsNaN(tag.ReplayGainTrackGain) && tag.ReplayGainTrackGain != 0) t.RgTrack = tag.ReplayGainTrackGain;
            if (!double.IsNaN(tag.ReplayGainAlbumGain) && tag.ReplayGainAlbumGain != 0) t.RgAlbum = tag.ReplayGainAlbumGain;
            if (!double.IsNaN(tag.ReplayGainTrackPeak) && tag.ReplayGainTrackPeak > 0) t.RgTrackPeak = tag.ReplayGainTrackPeak;
            if (!double.IsNaN(tag.ReplayGainAlbumPeak) && tag.ReplayGainAlbumPeak > 0) t.RgAlbumPeak = tag.ReplayGainAlbumPeak;
        }
        catch { }
    }

    static string Clean(string s) => string.IsNullOrWhiteSpace(s) ? "" : s.Replace('\0', ' ').Trim();

    // ───────────────────────────── WAV (RIFF INFO) ─────────────────────────────

    static TagReader() { Encoding.RegisterProvider(CodePagesEncodingProvider.Instance); }

    /// <summary>Version of the reading rules; raise it when a change should reach tracks already in the library.</summary>
    public const int Version = 4;   // 2: ReplayGain peaks; 3: Opus at 48 kHz; 4: the codec in MP4 files

    /// <summary>
    /// Tracks read with older rules whose tags may read differently now: read them again on the next scan even though
    /// the file itself didn't change, once (<see cref="Track.ReadVer"/>). Garbled (U+FFFD) WAV INFO; '?' for
    /// characters a tagging program couldn't encode (<see cref="RestoreLost"/>); tags from the ffprobe fallback read
    /// before it was decoded as UTF-8 (UTF-8 read as Big5 gives private-use characters, "未来古代楽団" → "?芣?支誨璆賢";
    /// real tags hardly ever have them). Not for a missing album: most WAVs without one simply have no tags.
    /// Version 2: tracks with a ReplayGain gain read before the peaks were (their peaks).
    /// Version 3: Opus tracks (.opus, or Opus in .ogg) read with the rate the file was made from (now 48 kHz).
    /// Version 4: MP4 files taken for AAC (the extension's guess) when TagLib didn't know the codec: FLAC, Opus or MP3
    /// in MP4.
    /// </summary>
    public static bool NeedsReread(Track t)
    {
        if (t.ReadVer >= Version) return false;
        // version 4 asks ffprobe which codec an MP4 file holds when TagLib can't tell
        if (t.Codec == "AAC" && (t.Ext == ".m4a" || t.Ext == ".mp4")) return true;
        if (t.ReadVer >= 3) return false;
        // version 3: Opus (.opus, or inside .ogg) read with the rate it was made from instead of its 48 kHz
        if (t.Codec is "OPUS" or "OGG" && t.SampleRate != 48000) return true;
        if (t.ReadVer >= 2) return false;
        // version 2 reads the ReplayGain peaks: tracks with a gain but no peak yet
        if ((t.RgTrack != null && t.RgTrackPeak == null) || (t.RgAlbum != null && t.RgAlbumPeak == null)) return true;
        string all = $"{t.Title}{t.Artist}{t.AlbumArtist}{t.Album}{t.Genre}{t.Composer}";
        return all.AsSpan().IndexOfAny('\uFFFD', '?') >= 0 || all.Any(c => c >= '\uE000' && c <= '\uF8FF');
    }

    /// <summary>
    /// RIFF INFO text is usually written in the system ANSI code page (Big5, Shift-JIS, GBK…), but TagLib decodes it as
    /// UTF-8, so CJK text from INFO comes out as U+FFFD (e.g. album artist "vip店長" → "vip����"; TagLib maps INFO IART
    /// to the album artist). ID3 values are fine and are kept; a value that was filled from INFO and came out garbled is
    /// decoded again from the raw bytes. TagLib doesn't read the album from INFO at all (IPRD): use it when there is no
    /// other album.
    /// Characters the code page couldn't hold, stored as '?', are handled afterwards by <see cref="RestoreLost"/>.
    /// </summary>
    static void FixRiffInfo(Track t, TagLib.Riff.File riff)
    {
        if (riff.GetTag(TagLib.TagTypes.RiffInfo, false) is not TagLib.Riff.InfoTag info) return;
        string Info(string id)
        {
            foreach (TagLib.ByteVector v in info.GetValues(TagLib.ByteVector.FromString(id, TagLib.StringType.Latin1)))
            {
                string s = Clean(DecodeInfo(v.Data));
                if (s != "") return s;
            }
            return "";
        }
        static bool Garbled(string s) => s.Contains('\uFFFD');
        if (Garbled(t.Title)) t.Title = Info("INAM");
        if (Garbled(t.Artist)) t.Artist = Info("ISTR");
        if (Garbled(t.AlbumArtist)) t.AlbumArtist = Info("IART");
        if (Garbled(t.Genre)) t.Genre = Info("IGNR");
        if (Garbled(t.Composer)) t.Composer = Info("IWRI");
        if (t.Album == "") t.Album = Info("IPRD");

    }

    static readonly Regex NameSeparators = new(@"\s*(?:[;/、,&＆×]|\bfeat\.?(?=\s)|\bft\.|[()（）])\s*", RegexOptions.IgnoreCase | RegexOptions.Compiled);

    /// <summary>
    /// Text whose tagging program stored characters it couldn't encode as '?' ("初音ミク" → "初音??", Big5 RIFF INFO
    /// "獅子神レオナ" → "獅子神???"): replace it with a value of the same file that fits it, one non-ASCII character per
    /// '?' (the artist, title…, a part of them such as the "初音ミク" of "黒うさP feat. 初音ミク", or a folder / file name;
    /// names in a list are matched one by one). Only non-ASCII characters get lost this way, so a real '?' ("Why?")
    /// never fits. <paramref name="unicode"/>: a tag stored as Unicode (a WAV's ID3); a value equal to its value is kept.
    /// With <paramref name="dropLost"/> (RIFF INFO), a value that is mostly '?' and fits nothing is dropped (the artist,
    /// album artist and title then fall back to each other / the file name), except the album, which groups the tracks.
    /// </summary>
    static void RestoreLost(Track t, TagLib.Tag unicode, bool dropLost)
    {
        if (!$"{t.Title}{t.Artist}{t.AlbumArtist}{t.Album}{t.Genre}{t.Composer}".Contains('?')) return;
        static string Uni(TagLib.Tag tag, Func<TagLib.Tag, string> get) => tag == null ? null : Clean(get(tag));
        var dirs = Path.GetDirectoryName(t.Path)?.Split(Path.DirectorySeparatorChar) ?? Array.Empty<string>();
        var known = new[] { t.Artist, t.AlbumArtist, t.Title, t.Album, t.Composer, Path.GetFileNameWithoutExtension(t.Path) }
            .Concat(dirs.Reverse().Take(4)).Where(s => s != "" && !s.Contains('?')).ToList();
        var knownParts = known.SelectMany(k => NameSeparators.Split(k)).Select(p => p.Trim()).Where(p => p != "").Distinct().ToList();
        static string Fit(string s, List<string> candidates)
        {
            if (s.All(c => c == '?' || char.IsWhiteSpace(c)) && s.Count(c => c == '?') < 2) return null;
            var fit = new Regex("^" + string.Concat(s.Select(c => c == '?' ? @"[^\x00-\x7F]" : Regex.Escape(c.ToString()))) + "$");
            return candidates.FirstOrDefault(fit.IsMatch);
        }
        string Fix(string s, string fromUnicode, bool drop)
        {
            if (!s.Contains('?') || s == fromUnicode) return s;
            if ((Fit(s, known) ?? Fit(s, knownParts)) is string whole) return whole;
            // several names whose separators differ between INFO and ID3 ("和氣??未/高野麻里佳" vs "和氣あず未; 高野麻里佳")
            var parts = Regex.Split(s, @"(\s*[;/]\s*)");
            if (parts.Length > 1)
            {
                for (int i = 0; i < parts.Length; i += 2)
                    if (parts[i].Contains('?') && Fit(parts[i], knownParts) is string p) parts[i] = p;
                if (parts.Where((_, i) => i % 2 == 0).All(p => !p.Contains('?'))) return string.Concat(parts);
            }
            return drop && Lost(s) ? "" : s;
        }
        t.Title = Fix(t.Title, Uni(unicode, g => g.Title), dropLost);
        t.Artist = Fix(t.Artist, Uni(unicode, g => g.JoinedPerformers), dropLost);
        t.AlbumArtist = Fix(t.AlbumArtist, Uni(unicode, g => g.JoinedAlbumArtists), dropLost);
        t.Album = Fix(t.Album, Uni(unicode, g => g.Album), false);
        t.Genre = Fix(t.Genre, Uni(unicode, g => g.JoinedGenres), dropLost);
        t.Composer = Fix(t.Composer, Uni(unicode, g => g.JoinedComposers), dropLost);
    }

    /// <summary>Mostly '?': two or more making up at least half of the text, or a run of three.</summary>
    static bool Lost(string s)
    {
        int q = s.Count(c => c == '?');
        return q >= 2 && (q * 2 >= s.Count(c => !char.IsWhiteSpace(c)) || s.Contains("???"));
    }

    /// <summary>Text from a RIFF INFO chunk: UTF-8 when it is valid UTF-8, otherwise the system ANSI code page.</summary>
    static string DecodeInfo(byte[] raw)
    {
        int n = Array.IndexOf(raw, (byte)0);
        if (n < 0) n = raw.Length;
        try { return new UTF8Encoding(false, throwOnInvalidBytes: true).GetString(raw, 0, n); }
        catch (DecoderFallbackException) { }
        try { return Encoding.GetEncoding(System.Globalization.CultureInfo.CurrentCulture.TextInfo.ANSICodePage).GetString(raw, 0, n); }
        catch { return Encoding.Latin1.GetString(raw, 0, n); }
    }

    static bool ReadDsd(FileInfo f, Track t)
    {
        try
        {
            var info = DsdInfo.Read(f.FullName);
            t.SampleRate = info.Rate;
            t.Bits = 1;
            t.Channels = info.Channels;
            t.Duration = info.Duration;
            if (info.Id3Offset > 0 && info.Id3Length > 10)
            {
                using var fs = new FileStream(f.FullName, FileMode.Open, FileAccess.Read, FileShare.ReadWrite);
                fs.Position = info.Id3Offset;
                var buf = new byte[Math.Min(info.Id3Length, 64 * 1024 * 1024)];
                int n = fs.Read(buf, 0, buf.Length);
                if (n > 10 && buf[0] == 'I' && buf[1] == 'D' && buf[2] == '3')
                {
                    var tag = new TagLib.Id3v2.Tag(new TagLib.ByteVector(buf, n));
                    ApplyTag(t, tag);
                }
            }
            return t.Duration > 0;
        }
        catch (Exception ex)
        {
            Log.Info($"DSD header failed {f.FullName}: {ex.Message}");
            return false;
        }
    }

    static void ProbeFallback(Track t)
    {
        try
        {
            using var p = Ffmpeg.Start(new[] { "-v", "error", "-show_entries", "format=duration:stream=codec_name,sample_rate,channels,bits_per_raw_sample:format_tags=title,artist,album,album_artist,track,disc,date,genre",
                "-select_streams", "a:0", "-of", "json", t.Path }, Ffmpeg.ProbePath);
            string json = p.StandardOutput.ReadToEnd();
            p.WaitForExit(5000);
            using var doc = JsonDocument.Parse(json);
            var root = doc.RootElement;
            if (root.TryGetProperty("format", out var fmt))
            {
                if (fmt.TryGetProperty("duration", out var d) && double.TryParse(d.GetString(), System.Globalization.NumberStyles.Float, System.Globalization.CultureInfo.InvariantCulture, out var dur)) t.Duration = dur;
                if (fmt.TryGetProperty("tags", out var tags))
                {
                    foreach (var prop in tags.EnumerateObject())
                    {
                        string v = prop.Value.GetString() ?? "";
                        switch (prop.Name.ToLowerInvariant())
                        {
                            case "title": if (t.Title == "" || t.Title.Contains('\uFFFD')) t.Title = v; break;
                            case "artist": if (t.Artist == "" || t.Artist.Contains('\uFFFD')) t.Artist = v; break;
                            case "album": if (t.Album == "" || t.Album.Contains('\uFFFD')) t.Album = v; break;
                            case "album_artist": if (t.AlbumArtist == "" || t.AlbumArtist.Contains('\uFFFD')) t.AlbumArtist = v; break;
                            case "genre": if (t.Genre == "" || t.Genre.Contains('\uFFFD')) t.Genre = v; break;
                            case "track": if (t.TrackNo == 0 && int.TryParse(v.Split('/')[0], out var tn)) t.TrackNo = tn; break;
                            case "disc": if (t.DiscNo == 0 && int.TryParse(v.Split('/')[0], out var dn)) t.DiscNo = dn; break;
                            case "date": if (t.Year == 0 && v.Length >= 4 && int.TryParse(v[..4], out var y)) t.Year = y; break;
                        }
                    }
                }
            }
            if (root.TryGetProperty("streams", out var streams) && streams.GetArrayLength() > 0)
            {
                var s = streams[0];
                if (t.SampleRate == 0 && s.TryGetProperty("sample_rate", out var sr) && int.TryParse(sr.GetString(), out var r)) t.SampleRate = r;
                if (s.TryGetProperty("channels", out var ch) && ch.TryGetInt32(out var c)) t.Channels = c;
                if (t.Bits == 0 && s.TryGetProperty("bits_per_raw_sample", out var b) && int.TryParse(b.GetString(), out var bits)) t.Bits = bits;
                // MP4 holds more than AAC and ALAC: the file's extension says nothing about the codec
                string ext = System.IO.Path.GetExtension(t.Path).ToLowerInvariant();
                if ((ext == ".m4a" || ext == ".mp4") && s.TryGetProperty("codec_name", out var cn) && Mp4Codec(cn.GetString()) is string codec)
                {
                    t.Codec = codec;
                    if (codec is "AAC" or "MP3" or "OPUS") t.Bits = 0;
                }
            }
        }
        catch (Exception ex) { Log.Info($"ffprobe failed {t.Path}: {ex.Message}"); }
    }

    /// <summary>MIKU's name for a codec ffprobe found in an MP4 file; null: one MIKU has no name for (the extension's guess stays).</summary>
    static string Mp4Codec(string ffprobeName) => ffprobeName switch
    {
        "aac" => "AAC",
        "alac" => "ALAC",
        "flac" => "FLAC",
        "mp3" => "MP3",
        "opus" => "OPUS",
        _ => null,
    };

    public static string CodecFromExt(string ext) => ext.ToLowerInvariant() switch
    {
        ".flac" => "FLAC",
        ".wav" => "WAV",
        ".mp3" => "MP3",
        ".m4a" => "AAC",
        ".aac" => "AAC",
        ".alac" => "ALAC",
        ".aif" or ".aiff" or ".aifc" => "AIFF",
        ".ogg" or ".oga" => "OGG",
        ".opus" => "OPUS",
        ".wma" => "WMA",
        ".ape" => "APE",
        ".wv" => "WavPack",
        ".dsf" => "DSF",
        ".dff" => "DFF",
        ".tak" => "TAK",
        ".tta" => "TTA",
        _ => ext.TrimStart('.').ToUpperInvariant(),
    };

    /// <summary>Embedded front cover (or first picture) bytes.</summary>
    public static byte[] EmbeddedPicture(Track t)
    {
        try
        {
            if (t.IsDsd)
            {
                var info = DsdInfo.Read(t.Path);
                if (info.Id3Offset <= 0) return null;
                using var fs = new FileStream(t.Path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite);
                fs.Position = info.Id3Offset;
                var buf = new byte[Math.Min(info.Id3Length, 64 * 1024 * 1024)];
                int n = fs.Read(buf, 0, buf.Length);
                var tag = new TagLib.Id3v2.Tag(new TagLib.ByteVector(buf, n));
                return Pick(tag.Pictures);
            }
            using var file = TagLib.File.Create(t.Path, TagLib.ReadStyle.None);
            return Pick(file.Tag.Pictures);
        }
        catch { return null; }
    }

    static byte[] Pick(TagLib.IPicture[] pics)
    {
        if (pics == null || pics.Length == 0) return null;
        var p = pics.FirstOrDefault(x => x.Type == TagLib.PictureType.FrontCover) ?? pics.OrderByDescending(x => x.Data.Count).First();
        return p.Data?.Data;
    }

    public static string EmbeddedLyrics(Track t)
    {
        try
        {
            if (t.IsDsd) return null;
            using var file = TagLib.File.Create(t.Path, TagLib.ReadStyle.None);
            return string.IsNullOrWhiteSpace(file.Tag.Lyrics) ? null : file.Tag.Lyrics;
        }
        catch { return null; }
    }
}
