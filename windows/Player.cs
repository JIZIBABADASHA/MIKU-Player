using System;
using System.Collections.Generic;
using System.Linq;
using System.Text.Json;
using System.Threading;
using System.Threading.Tasks;
using Miku.Audio;
using Miku.Library;

namespace Miku;

/// <summary>Queue, shuffle and repeat on top of the audio engine.</summary>
public sealed class Player
{
    readonly MusicLibrary _lib;
    readonly Settings _s;
    public IAudioEngine Engine { get; private set; }
    readonly object _lock = new();
    List<string> _queue = new();
    List<string> _unshuffled;
    int _index = -1;
    int _failures;
    long _loadVersion;
    long _queueVersion, _savedQueueVersion = -1;

    public event Action QueueChanged;
    public event Action NowChanged;
    public event Action<string> Error;

    /// <summary>
    /// A track stopped playing (extension modules' TrackPlayed): the track, the seconds it played, whether the listener
    /// moved on (skipped) or stopped playback, the queue's source while it played, and whether the listener went back to
    /// the previous track (back: not skipped). Once per track that started.
    /// </summary>
    public event Action<Track, double, bool, bool, JsonElement?, bool> Played;

    /// <summary>
    /// A module that chooses what plays when the queue runs out (Miku.Extensibility.IQueueContinuation): its id, and
    /// how to ask it (the queue's tracks up to the one playing, the queue's source, whether 「佇列播完後」 chose it).
    /// </summary>
    public string ContinuationId;
    public Func<IReadOnlyList<string>, JsonElement?, bool, Task<IReadOnlyList<string>>> Continuation;

    /// <summary>
    /// Where the queue goes on with what a module chose (「佇列播完後」 handed to it: its Smart Playlist): the index of the
    /// first track it added, -1 while there is none. The bar shows the module's slot from there on (QueueDto).
    /// </summary>
    public int ContinuedFrom { get { lock (_lock) return _continuedFrom; } }
    int _continuedFrom = -1;

    Track _playing;                 // the track playing now, reported (Played) once it is left
    JsonElement? _playingSource;
    long _asking = -1;              // version of the queue whose continuation is being asked
    int _advanceWhenAdded;          // the last track could not be opened: play what the module adds next (1)
    int _emptyAsks;                 // the module had nothing to add, in a row (asked again a little later, a few times)

    public Player(IAudioEngine engine, MusicLibrary lib, Settings s)
    {
        _lib = lib; _s = s;
        _queue = s.Queue?.ToList() ?? new();
        _index = Math.Clamp(s.QueueIndex, -1, _queue.Count - 1);
        _continuedFrom = s.QueueContinuedFrom >= 0 && s.QueueContinuedFrom < _queue.Count ? s.QueueContinuedFrom : -1;   // kept with the queue
        Attach(engine);
    }

    void Attach(IAudioEngine engine)
    {
        Engine = engine;
        _preload = null;
        engine.PeekNext = () =>
        {
            lock (_lock)
            {
                var next = PeekNext();
                if (_preload?.Id != next?.Id) _preload = PreloadInfo.From(next);
                return next;
            }
        };
        engine.TrackStarted += OnGaplessStart;
        engine.Ended += OnEnded;
        engine.Failed += OnFailed;
    }

    /// <summary>Switch to another playback core (Settings.AudioCore). The old engine must be stopped by the caller.</summary>
    public void ReplaceEngine(IAudioEngine engine)
    {
        Interlocked.Increment(ref _loadVersion);
        var old = Engine;
        if (old != null)
        {
            old.PeekNext = null;
            old.TrackStarted -= OnGaplessStart;
            old.Ended -= OnEnded;
            old.Failed -= OnFailed;
        }
        Attach(engine);
    }

    public List<string> Queue { get { lock (_lock) return _queue.ToList(); } }
    /// <summary>Who made the queue (an extension module's source object), kept while the queue is the same list.</summary>
    public System.Text.Json.JsonElement? Source { get { lock (_lock) return _s.QueueSource; } }
    public int Index { get { lock (_lock) return _index; } }
    public Track Current { get { lock (_lock) return _index >= 0 && _index < _queue.Count ? _lib.GetTrack(_queue[_index]) : null; } }

    void Persist(bool queueChanged = false)
    {
        lock (_lock)
        {
            if (queueChanged) _queueVersion++;
            lock (_s) // SaveSettings serializes under the same lock: queue and position form one snapshot
            {
                if (_savedQueueVersion != _queueVersion) { _s.Queue = _queue.ToList(); _savedQueueVersion = _queueVersion; }
                _s.QueueIndex = _index; _s.QueueContinuedFrom = _continuedFrom;
            }
        }
    }

    // A snapshot, not a Track reference: tag changes may update fields in place.
    sealed record PreloadInfo(string Id, string Path, long Mtime, long Size, string Title, string Artist,
        string Album, string AlbumId, string Codec, double Duration, int Rate, int Channels, int Bits,
        double? TrackGain, double? AlbumGain, double? TrackPeak, double? AlbumPeak)
    {
        public static PreloadInfo From(Track t) => t == null ? null : new(t.Id, t.Path, t.Mtime, t.Size, t.Title,
            t.Artist, t.Album, t.AlbumId, t.Codec, t.Duration, t.SampleRate, t.Channels, t.Bits,
            t.RgTrack, t.RgAlbum, t.RgTrackPeak, t.RgAlbumPeak);
    }
    PreloadInfo _preload;

    /// <summary>
    /// The queue position after <paramref name="i"/> in <paramref name="dir"/> (+1 / −1) whose song can be played: songs
    /// in a library folder that is offline (an unplugged drive) are passed over (LIB-18). −1 when there is none; with
    /// <paramref name="wrap"/> the queue goes round (and may come back to <paramref name="i"/>). Call under _lock.
    /// </summary>
    int Step(int i, int dir, bool wrap)
    {
        int n = _queue.Count;
        for (int k = 0; k < n; k++)
        {
            i += dir;
            if (i < 0 || i >= n) { if (!wrap) return -1; i = (i % n + n) % n; }
            if (_lib.OfflineRootOf(_lib.GetTrack(_queue[i])) == null) return i;
        }
        return -1;
    }

    static string OfflineMessage(Track t, string root) => $"「{t.Title}」所在的資料夾（{root}）目前不在，外接裝置可能沒有接上";

    internal Track PeekNext()
    {
        lock (_lock)
        {
            if (_queue.Count == 0) return null;
            if (_s.Repeat == "one") return Current;
            int n = Step(_index, 1, _s.Repeat == "all");   // songs on an unplugged drive are passed over (LIB-18)
            if (n < 0) return null;
            var t = _lib.GetTrack(_queue[n]);
            // a CD track not yet all in the cache isn't opened ahead of time: it starts when it is its turn (Load waits for it)
            if (t != null && t.Codec == "CD" && CdService.Instance?.IsReady(t) != true) return null;
            // a song of the other computer's library: from the cache, or streamed while that computer can be reached
            if (t != null && RemoteLibrary.Instance?.IsRemote(t) == true && !RemoteLibrary.Instance.IsReady(t)) return null;
            return t;
        }
    }

    void OnGaplessStart(Track t)
    {
        Left(_playing?.Duration ?? 0, false, false);
        Started(t);
        lock (_lock)
        {
            _preload = null;
            if (_s.Repeat == "one" && Current?.Id == t.Id) { }
            else
            {
                int n = _index + 1 < _queue.Count ? _index + 1 : 0;
                if (n < _queue.Count && _queue[n] == t.Id) _index = n;
                else { int i = _queue.IndexOf(t.Id); if (i >= 0) _index = i; }
            }
        }
        _failures = 0;
        Persist();
        NowChanged?.Invoke();
        QueueChanged?.Invoke();
        EnsureAutoNext();
    }

    void OnEnded()
    {
        Left(_playing?.Duration ?? Engine.Position, false, false);
        EnsureAutoNext();
        Track next = null;
        lock (_lock)
        {
            if (_queue.Count > 0)
            {
                if (_s.Repeat == "one") next = Current;
                else if (Step(_index, 1, _s.Repeat == "all") is int n and >= 0) { _index = n; next = Current; }
            }
        }
        Persist();
        if (next != null) _ = Load(next, 0, true);
        else
        {
            _s.ResumePosition = 0;
            Task.Run(() => { Engine.Stop(); NowChanged?.Invoke(); });
        }
        QueueChanged?.Invoke();
        NowChanged?.Invoke();
    }

    void OnFailed(string message)
    {
        Error?.Invoke(message);
    }

    /// <param name="back">the listener went back to this track (Previous): the one playing is left, not skipped.</param>
    async Task Load(Track t, double pos, bool play, bool back = false)
    {
        if (t == null) return;
        if (_lib.OfflineRootOf(t) is string root) { Error?.Invoke(OfflineMessage(t, root)); NowChanged?.Invoke(); return; }
        long version = Interlocked.Increment(ref _loadVersion);
        var engine = Engine;
        bool Active() => Volatile.Read(ref _loadVersion) == version && ReferenceEquals(Engine, engine) && Current?.Id == t.Id;
        // another track replaces the one playing: the listener moved on (the same one again: a reload, not a leave)
        if (_playing != null && _playing.Id != t.Id) Left(Engine.Position, !back, false, back);
        NowChanged?.Invoke();
        if (t.Codec == "CD" && CdService.Instance != null)
        {
            // an audio CD: the track is read into the cache first (playback starts once enough of it is there)
            try { await CdService.Instance.Prepare(t); }
            catch (Exception ex) { if (!Active()) return; Error?.Invoke(ex.Message); NowChanged?.Invoke(); return; }
            if (!Active()) return;
        }
        if (RemoteLibrary.Instance?.IsRemote(t) == true)
        {
            // a song of the other computer's library (遠端音樂庫): streamed or from the cache; the next two are copied meanwhile
            var next = new List<Track>();
            lock (_lock) for (int k = 1; k <= 2; k++) if (_index + k < _queue.Count) next.Add(_lib.GetTrack(_queue[_index + k]));
            try { await RemoteLibrary.Instance.Prepare(t, next); }
            catch (Exception ex) { if (!Active()) return; Error?.Invoke($"無法播放「{t.Title}」：{ex.Message}"); NowChanged?.Invoke(); return; }
            if (!Active()) return;
        }
        Task loading;
        lock (_lock) { if (!Active()) return; loading = engine.LoadAsync(t, pos, play); }
        await loading;
        if (!Active()) return;
        bool failed = Engine.LastLoadFailed;
        if (!failed) _failures = 0;
        // it plays, or a load still running for it will (Play pressed while a paused load ran, or the engine reopening it
        // to play): decided from the engine, not from how it was asked, so Space during the load counts too. Not when the
        // listener chose another track meanwhile (that load reports its own)
        if (!failed && Engine.PlayIntended && Engine.Track?.Id == t.Id && Current?.Id == t.Id) { Started(t); EnsureAutoNext(); }
        // only skip ahead for an unreadable file; if the DAC couldn't be opened every track would fail the same way,
        // so stay on the chosen one (the error is shown) instead of jumping to the next song. A load that ended paused
        // (Pause pressed while it ran) is not a failure: before, it skipped to the next song and played it
        else if (failed && play && !Engine.LastFailureWasDevice && ++_failures < 3 && Engine.Track == t && Current?.Id == t.Id)
        {
            // unreadable file: move on rather than stalling the queue
            Track next = null;
            lock (_lock) if (_index + 1 < _queue.Count) { _index++; next = Current; }
            if (next != null) { Persist(); QueueChanged?.Invoke(); await Load(next, 0, true); }
            else if (Continuation != null)
            {
                // the queue's last track (e.g. a Smart Playlist pick the DAC can't play): the module is asked for
                // the next one and it plays, instead of the queue stopping there for good
                Interlocked.Exchange(ref _advanceWhenAdded, 1);
                EnsureAutoNext(false);
            }
        }
        // loaded paused (previous / next while paused, Pause pressed while it loaded), or not opened for another reason
        // (the DAC refused this track's format …): a module going on with the queue is still asked if this is its last
        // track, so the next track is there; no random songs until it plays (Toggle: StartedOnPlay)
        else EnsureAutoNext(false);
        NowChanged?.Invoke();
    }

    // ───────────────────────────── commands ─────────────────────────────

    /// <param name="at">Where the first track starts, in seconds.</param>
    /// <param name="source">Who made the list (shown by the player bar); a list without one clears it.</param>
    public Task PlayList(IList<string> ids, int start, bool shuffle, double at = 0, System.Text.Json.JsonElement? source = null)
    {
        var list = ids.Where(id => _lib.GetTrack(id) != null).ToList();
        if (list.Count == 0) return Task.CompletedTask;
        bool startExplicit = start >= 0;
        start = Math.Clamp(start, 0, list.Count - 1);
        // a song on an unplugged drive is not played (LIB-18): the queue stays as it was
        if (startExplicit && _lib.GetTrack(list[start]) is Track chosen && _lib.OfflineRootOf(chosen) is string root)
        {
            Error?.Invoke(OfflineMessage(chosen, root));
            return Task.CompletedTask;
        }
        if (list.All(id => _lib.OfflineRootOf(_lib.GetTrack(id)) != null))
        {
            Error?.Invoke($"這些歌所在的資料夾目前不在（{string.Join("、", _lib.OfflineRoots)}），外接裝置可能沒有接上");
            return Task.CompletedTask;
        }
        lock (_lock)
        {
            _s.QueueSource = source;
            _s.Shuffle = shuffle;
            _continuedFrom = -1;
            _emptyAsks = 0;
            _advanceWhenAdded = 0;
            if (shuffle)
            {
                _unshuffled = list.ToList();
                // start < 0 means "shuffle everything"; otherwise the chosen track plays first
                string first = list[start];
                var order = list;
                ShuffleRange(order, 0);
                if (startExplicit)
                {
                    order.Remove(first);
                    order.Insert(0, first);
                }
                _queue = order;
                _index = 0;
            }
            else
            {
                _unshuffled = null;
                _queue = list;
                _index = start;
            }
            // not chosen (the list from its top, or shuffled): the first song that can be played
            if (_lib.OfflineRootOf(Current) != null) _index = Step(_index, 1, true);
            Persist(true);
        }
        Engine.InvalidateNext();
        QueueChanged?.Invoke();
        return Load(Current, Math.Max(0, at), true);
    }

    public Task JumpTo(int i)
    {
        lock (_lock)
        {
            if (i < 0 || i >= _queue.Count) return Task.CompletedTask;
            if (_lib.GetTrack(_queue[i]) is Track t && _lib.OfflineRootOf(t) is string root) { Error?.Invoke(OfflineMessage(t, root)); return Task.CompletedTask; }
            _index = i;
        }
        Engine.InvalidateNext();
        Persist();
        QueueChanged?.Invoke();
        return Load(Current, 0, true);
    }

    /// <summary>Tracks whose files were renamed (their ids come from the path): the queue keeps them under the new ids.</summary>
    public void RenameIds(IReadOnlyDictionary<string, string> map)
    {
        lock (_lock)
        {
            _queue = _queue.Select(id => map.TryGetValue(id, out var n) ? n : id).ToList();
            if (_unshuffled != null) _unshuffled = _unshuffled.Select(id => map.TryGetValue(id, out var n) ? n : id).ToList();
            Persist(true);
        }
    }

    /// <summary>Loads the current track again at <paramref name="pos"/> (after its file was rewritten, e.g. new tags).</summary>
    public Task Reload(double pos, bool play)
    {
        Engine.InvalidateNext();
        return Load(Current, pos, play);
    }

    public Task Next()
    {
        lock (_lock)
        {
            if (_queue.Count == 0) return Task.CompletedTask;
            int n = Step(_index, 1, _s.Repeat != "off");
            if (n < 0) return Task.CompletedTask;
            _index = n;
        }
        Engine.InvalidateNext();
        Persist();
        QueueChanged?.Invoke();
        // PlayIntended: a Next while the last one still loads (IsPlaying is false then) keeps playing
        return Load(Current, 0, Engine.PlayIntended || Engine.Track == null);
    }

    public Task Previous()
    {
        // back to the start of the song playing; while another one loads, Position is still the old song's
        if (Engine.Position > 3 && Engine.Track != null && Engine.Track.Id == Current?.Id) return Engine.SeekAsync(0);
        lock (_lock)
        {
            if (_queue.Count == 0) return Task.CompletedTask;
            int n = Step(_index, -1, _s.Repeat == "all");
            if (n < 0) return Engine.SeekAsync(0);
            _index = n;
        }
        Engine.InvalidateNext();
        Persist();
        QueueChanged?.Invoke();
        return Load(Current, 0, Engine.PlayIntended || Engine.Track == null, back: true);
    }

    public Task Toggle()
    {
        // while a load runs, Pause / Resume set how it ends: the track it loads, at its place (the engine's track and
        // the saved resume position are still the old song's then)
        if (Engine.IsLoaded || Engine.IsLoading)
        {
            if (Engine.PlayIntended) Engine.Pause();
            else
            {
                // a load running: Load reports the start once it is done
                bool loading = Engine.IsLoading;
                Engine.Resume();
                if (!loading) StartedOnPlay();
            }
            return Task.CompletedTask;
        }
        var t = Current;
        if (t == null) return Task.CompletedTask;
        double pos = Engine.Track?.Id == t.Id ? Engine.Position : _s.ResumePosition;
        return Load(t, pos, true);
    }

    public Task Seek(double pos)
    {
        // a load running (the output not open yet: first song, a new sample rate in exclusive mode): the engine seeks the
        // track it loads once it is done. Before, a load of its own here replaced the listener's and it ended paused
        if (Engine.IsLoaded || Engine.IsLoading) return Engine.SeekAsync(pos);
        _s.ResumePosition = pos;
        var t = Current;
        return t == null ? Task.CompletedTask : Load(t, pos, false);
    }

    public void Add(IList<string> ids, bool playNext)
    {
        lock (_lock)
        {
            var valid = ids.Where(id => _lib.GetTrack(id) != null).ToList();
            if (playNext && _index >= 0)
            {
                _queue.InsertRange(_index + 1, valid);
                if (_continuedFrom > _index) _continuedFrom += valid.Count;   // played next, before the Smart Playlist's part
            }
            else _queue.AddRange(valid);
            if (_index < 0 && _queue.Count > 0) _index = 0;
            _unshuffled?.AddRange(valid);
            Persist(true);
        }
        Engine.InvalidateNext();
        QueueChanged?.Invoke();
    }

    public void Remove(int i) => Remove(new[] { i });

    /// <summary>Takes several songs out of the queue at once (the queue's selected rows), told and saved once.</summary>
    public void Remove(IEnumerable<int> indices)
    {
        bool wasCurrent = false;
        lock (_lock)
        {
            var at = indices.Where(i => i >= 0 && i < _queue.Count).Distinct().OrderByDescending(i => i).ToList();
            if (at.Count == 0) return;
            foreach (int i in at)   // from the end, so the indices still to go stay where they were
            {
                wasCurrent |= i == _index;
                string id = _queue[i];
                if (_unshuffled != null)
                {
                    int occurrence = _queue.Take(i + 1).Count(x => x == id);
                    int u = _unshuffled.FindIndex(x => x == id && --occurrence == 0);
                    if (u >= 0) _unshuffled.RemoveAt(u);
                }
                _queue.RemoveAt(i);
                if (i < _index) _index--;
                if (i < _continuedFrom) _continuedFrom--;
                if (_continuedFrom >= _queue.Count) _continuedFrom = -1;
                if (_index >= _queue.Count) _index = _queue.Count - 1;
            }
            Persist(true);
        }
        Engine.InvalidateNext();
        QueueChanged?.Invoke();
        if (wasCurrent)
        {
            var t = Current;
            if (t != null) _ = Load(t, 0, Engine.PlayIntended);
            else { Left(Engine.Position, true, false); Engine.Stop(); }
        }
        // the queue may now end with the track playing: a module going on with it is asked at once (a track it had
        // picked taken out, e.g. after a 👎: the next pick knows it), not only when the track is over; paused too
        else if (Engine.IsLoaded) EnsureAutoNext(false);
    }

    public void Move(int from, int to)
    {
        lock (_lock)
        {
            if (from < 0 || from >= _queue.Count || to < 0 || to >= _queue.Count || from == to) return;
            string id = _queue[from];
            _queue.RemoveAt(from);
            _queue.Insert(to, id);
            if (_index == from) _index = to;
            else if (from < _index && to >= _index) _index--;
            else if (from > _index && to <= _index) _index++;
            if (_continuedFrom >= 0)
            {
                if (from < _continuedFrom && to >= _continuedFrom) _continuedFrom--;
                else if (from >= _continuedFrom && to < _continuedFrom) _continuedFrom++;
            }
            Persist(true);
        }
        Engine.InvalidateNext();
        QueueChanged?.Invoke();
    }

    public void ClearUpcoming()
    {
        lock (_lock)
        {
            if (_index >= 0 && _index < _queue.Count) _queue = _queue.Take(_index + 1).ToList();
            else _queue.Clear();
            _unshuffled = null;
            if (_continuedFrom > _index) _continuedFrom = -1;
            Persist(true);
        }
        Engine.InvalidateNext();
        QueueChanged?.Invoke();
    }

    public void SetShuffle(bool on)
    {
        lock (_lock)
        {
            if (on == _s.Shuffle) return;
            _s.Shuffle = on;
            string cur = _index >= 0 && _index < _queue.Count ? _queue[_index] : null;
            int occurrence = cur == null ? 0 : _queue.Take(_index + 1).Count(id => id == cur);
            if (on)
            {
                _unshuffled = _queue.ToList();
                ShuffleRange(_queue, _index + 1);
            }
            else if (_unshuffled != null)
            {
                _queue = _unshuffled;
                _unshuffled = null;
                int seen = 0;
                _index = cur == null ? -1 : _queue.FindIndex(id => id == cur && ++seen == occurrence);
            }
            Persist(true);
        }
        Engine.InvalidateNext();
        QueueChanged?.Invoke();
    }

    // Fisher-Yates: linear time, without sorting keys or allocating a second queue.
    static void ShuffleRange<T>(List<T> items, int start)
    {
        for (int i = items.Count - 1; i > start; i--)
        {
            int j = Random.Shared.Next(start, i + 1);
            (items[i], items[j]) = (items[j], items[i]);
        }
    }

    public void SetRepeat(string mode)
    {
        _s.Repeat = mode is "all" or "one" ? mode : "off";
        Engine.InvalidateNext();
        QueueChanged?.Invoke();
        if (Engine.IsPlaying) EnsureAutoNext();
    }

    /// <summary>
    /// Auto continue: when the last song in the queue is playing, add more so playback never stops: what a module
    /// chooses (「佇列播完後」 = similar, or the queue is the module's own list, e.g. its radio), or a random album or a
    /// few random songs from the library (albums / songs played recently are avoided while there are others left).
    /// </summary>
    public void EnsureAutoNext() => EnsureAutoNext(true);

    /// <param name="random">false: only a module going on with the queue is asked (its end changed while a track plays or is paused); no random songs yet.</param>
    void EnsureAutoNext(bool random)
    {
        if (_s.Repeat != "off") return;
        string mode = _s.AutoContinue;
        string ext = null;
        var src = Source;
        if (src is { ValueKind: JsonValueKind.Object } o && o.TryGetProperty("ext", out var e) && e.ValueKind == JsonValueKind.String) ext = e.GetString();
        bool chosen = mode == "similar" && Continuation != null;
        if (chosen || Continuation != null && ext != null && ext == ContinuationId) { AskContinuation(chosen, src); return; }
        if (random) AddRandom(mode == "similar" ? "tracks" : mode);   // similar without its module: random songs
    }

    /// <summary>Asks the module what comes after the last track (in the background) and adds it; random songs when it has none and 「佇列播完後」 chose it.</summary>
    void AskContinuation(bool chosen, JsonElement? src)
    {
        List<string> played;
        int count;
        long version;
        Func<IReadOnlyList<string>, JsonElement?, bool, Task<IReadOnlyList<string>>> ask;
        lock (_lock)
        {
            if (_queue.Count == 0 || _index < _queue.Count - 1 || _asking == _queueVersion) return;
            played = _queue.Take(_index + 1).Skip(Math.Max(0, _index + 1 - 50)).ToList();
            count = _queue.Count;
            version = _queueVersion; _asking = version; ask = Continuation;
        }
        _ = Task.Run(async () =>
        {
            IReadOnlyList<string> add = null;
            try { add = await ask(played, src, chosen).WaitAsync(TimeSpan.FromSeconds(10)); }
            catch (Exception ex) { Log.Error("[ext] continue", ex); }
            bool added = false, again;
            lock (_lock)
            {
                if (_asking != version) return; // a newer radio request owns the gate
                _asking = -1;
                // the queue changed meanwhile (a pick taken out after a vote): asked again if it still ends at the track playing
                bool changed = _queueVersion != version || _queue.Count != count || _index != count - 1
                    || Continuation != ask || _s.Repeat != "off" || (chosen && _s.AutoContinue != "similar");
                again = changed && _queue.Count > 0 && _index == _queue.Count - 1;
                if (changed && !again) return;
                var valid = changed ? new List<string>() : (add ?? Array.Empty<string>()).Where(id => _lib.GetTrack(id) != null).ToList();
                if (valid.Count > 0)
                {
                    if (chosen && _continuedFrom < 0) _continuedFrom = _queue.Count;   // the module's own list (a radio) is all its own already
                    _queue.AddRange(valid);
                    _unshuffled?.AddRange(valid);
                    Persist(true);
                    added = true;
                }
            }
            if (again) { if (Engine.IsLoaded || Volatile.Read(ref _advanceWhenAdded) == 1) EnsureAutoNext(false); }
            else if (added)
            {
                Interlocked.Exchange(ref _emptyAsks, 0);
                Engine.InvalidateNext();
                QueueChanged?.Invoke();
                // the track before could not be opened: go on with what was just added
                if (Interlocked.Exchange(ref _advanceWhenAdded, 0) == 1 && !Engine.IsLoaded)
                {
                    int at;
                    lock (_lock) at = _index + 1 < _queue.Count ? _index + 1 : -1;
                    if (at >= 0) _ = JumpTo(at);
                }
            }
            else if (chosen) AddRandom("tracks");
            else RetryContinuation(src);
        });
    }

    /// <summary>
    /// The module had nothing to add for its own list (a radio): asked again a little later, a few times, while the
    /// queue still ends at the track playing. Before, one empty answer (e.g. while it was busy) left the queue stuck.
    /// </summary>
    void RetryContinuation(JsonElement? src)
    {
        int n = Interlocked.Increment(ref _emptyAsks);
        Log.Info($"[ext] continue: nothing added ({n})");
        if (n > 3) { Interlocked.Exchange(ref _advanceWhenAdded, 0); return; }
        int count; long version;
        lock (_lock) { count = _queue.Count; version = _queueVersion; }
        _ = Task.Delay(TimeSpan.FromSeconds(5 * n)).ContinueWith(_ =>
        {
            bool still;
            lock (_lock) still = _queueVersion == version && _queue.Count == count && _index == count - 1;
            if (still && (Engine.IsLoaded || Volatile.Read(ref _advanceWhenAdded) == 1)) EnsureAutoNext(false);
        });
    }

    void AddRandom(string mode)
    {
        if (mode != "albums" && mode != "tracks") return;
        List<string> add = null;
        lock (_lock)
        {
            if (_queue.Count == 0 || _index < _queue.Count - 1) return;
            var cur = Current;
            var recent = new HashSet<string>(_s.Recent.Take(150));
            recent.UnionWith(_queue.Skip(Math.Max(0, _queue.Count - 300)));
            var albums = _lib.Albums.Where(a => a.Tracks.Count > 0).ToList();
            if (albums.Count == 0) return;
            if (mode == "albums")
            {
                var others = albums.Where(a => cur == null || a.Id != cur.AlbumId).ToList();
                if (others.Count == 0) others = albums;
                var fresh = others.Where(a => !a.Tracks.Any(t => recent.Contains(t.Id))).ToList();
                var pool = fresh.Count > 0 ? fresh : others;
                add = pool[Random.Shared.Next(pool.Count)].Tracks.Select(t => t.Id).ToList();
            }
            else
            {
                var all = albums.SelectMany(a => a.Tracks).Where(t => cur == null || t.Id != cur.Id).ToList();
                if (all.Count == 0) return;
                var fresh = all.Where(t => !recent.Contains(t.Id)).ToList();
                var pool = fresh.Count > 0 ? fresh : all;
                // a few songs at a time, so the queue shows what's coming up
                int take = Math.Min(5, pool.Count);
                add = new List<string>(take);
                for (int i = 0; i < take; i++)
                {
                    int j = Random.Shared.Next(i, pool.Count);
                    (pool[i], pool[j]) = (pool[j], pool[i]);
                    add.Add(pool[i].Id);
                }
            }
            _queue.AddRange(add);
            _unshuffled?.AddRange(add);
            Persist(true);
        }
        Engine.InvalidateNext();
        QueueChanged?.Invoke();
    }

    void Started(Track t)
    {
        lock (_lock) { _playing = t; _playingSource = _s.QueueSource; }
    }

    /// <summary>
    /// Play pressed on a track that was loaded paused and never started (Pause pressed while it loaded, or a core that
    /// keeps a paused load open): it starts now, once (modules get its TrackPlayed, the queue goes on past it).
    /// </summary>
    void StartedOnPlay()
    {
        var t = Engine.Track;
        if (t == null || t.IsLive) return;
        lock (_lock)
        {
            if (_playing != null || Current?.Id != t.Id) return;
            _playing = t; _playingSource = _s.QueueSource;
        }
        EnsureAutoNext();
    }

    /// <summary>The track playing is left: reported once (Played).</summary>
    void Left(double seconds, bool skipped, bool stopped, bool back = false)
    {
        Track t;
        JsonElement? src;
        lock (_lock)
        {
            (t, src) = (_playing, _playingSource);
            _playing = null;
        }
        if (t == null) return;
        try { Played?.Invoke(t, Math.Max(0, seconds), skipped, stopped, src, back); }
        catch (Exception ex) { Log.Error("[player] played", ex); }
    }

    /// <summary>Playback was stopped (the stop button, a live stream taking over, MIKU closing): the track playing is reported as stopped.</summary>
    public void Stopped()
    {
        lock (_lock) { Interlocked.Increment(ref _loadVersion); _queueVersion++; }
        Left(Engine.Position, false, true);
    }

    /// <summary>Drop queue entries whose files disappeared after a rescan.</summary>
    public void Validate()
    {
        bool changed;
        lock (_lock)
        {
            if (_queue.TrueForAll(id => _lib.GetTrack(id) != null) &&
                (_unshuffled == null || _unshuffled.TrueForAll(id => _lib.GetTrack(id) != null)))
            {
                // Same IDs can refer to a file reread by the watcher. Keep the radio request and queue snapshot.
                if (_preload == null || _preload == PreloadInfo.From(PeekNext())) return;
                changed = false;
            }
            else
            {
                changed = true;
                string cur = _index >= 0 && _index < _queue.Count ? _queue[_index] : null;
                int beforeCurrent = _queue.Take(Math.Max(0, _index)).Count(id => _lib.GetTrack(id) != null);
                if (cur != null && _lib.GetTrack(cur) == null) Interlocked.Increment(ref _loadVersion);
                // the Smart Playlist's part starts where it did, less the entries dropped before it (a tag edit or a rescan
                // changes the library and so comes here: the boundary must not go with it)
                if (_continuedFrom >= 0)
                {
                    int before = _queue.Take(_continuedFrom).Count(id => _lib.GetTrack(id) != null);
                    bool any = _queue.Skip(_continuedFrom).Any(id => _lib.GetTrack(id) != null);
                    _continuedFrom = any ? before : -1;
                }
                _queue = _queue.Where(id => _lib.GetTrack(id) != null).ToList();
                if (_unshuffled != null) _unshuffled = _unshuffled.Where(id => _lib.GetTrack(id) != null).ToList();
                _index = _queue.Count > 0 ? Math.Min(beforeCurrent, _queue.Count - 1) : -1;
                Persist(true);
            }
            _preload = null;
        }
        Engine.InvalidateNext();
        if (changed) QueueChanged?.Invoke();
    }

    public void SaveState()
    {
        Persist();
        if (Engine.Track != null) _s.ResumePosition = Engine.Position;
    }
}
