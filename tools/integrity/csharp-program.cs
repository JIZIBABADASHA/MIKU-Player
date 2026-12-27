using Miku;
using Miku.Audio;
using Miku.Library;
using System.Text.Json;

int failures = 0, passed = 0;
void Check(bool condition, string message)
{
    if (!condition)
        throw new Exception(message);
}

async Task Run(string name, Func<Task> test)
{
    if (Environment.GetEnvironmentVariable("MIKU_CASE_FILTER") is string filter && !name.Contains(filter))
        return;
    try
    {
        await test();
        passed++;
        Console.WriteLine("PASS " + name);
    }
    catch (Exception e)
    {
        failures++;
        Console.WriteLine("FAIL " + name + ": " + e.Message);
    }
    finally
    {
        CdService.Instance = null;
    }
}

(Player p, MusicLibrary lib, Settings s, FakeEngine e) Make()
{
    var s = new Settings
    {
        AutoContinue = "off",
        Repeat = "off"
    };
    var lib = new MusicLibrary();
    foreach (var id in "ABCDXY")
        lib.Tracks[id.ToString()] = new Track
        {
            Id = id.ToString(),
            Title = id.ToString(),
            Codec = "FLAC",
            Duration = 120
        };
    var e = new FakeEngine();
    return (new Player(e, lib, s), lib, s, e);
}

async Task Until(Func<bool> condition)
{
    for (int i = 0; i < 200; i++)
    {
        if (condition())
            return;
        await Task.Delay(5);
    }

    throw new Exception("timed out");
}

await Run("Windows recycle requests a permanent-delete warning and rejects ambiguous paths", () =>
{
    string file = Path.GetTempFileName();
    try
    {
        foreach (string path in new[] { Path.GetFileName(file), file + "*", Path.GetDirectoryName(file), file })
        {
            try { RecycleProbe.Recycle(path, (IntPtr)42); throw new Exception("accepted invalid path or aborted operation"); }
            catch (IOException ex) { if (path == file) Check(ex.Message == "回收已取消，保留原檔", ex.Message); }
        }
        var op = RecycleProbe.Last;
        Check(RecycleProbe.Calls == 1 && op.pFrom == file + "\0\0" && op.hwnd == (IntPtr)42, "unsafe shell arguments");
        Check((op.fFlags & 0x4040) == 0x4040 && op.wFunc == 3, "missing recycle or permanent-delete warning");
        Check(File.Exists(file), "cancel lost the original");
    }
    finally { File.Delete(file); }
    return Task.CompletedTask;
});

await Run("refresh unrelated to the queue keeps gapless preload", async () =>
{
    var (p, l, s, e) = Make();
    await p.PlayList(new[] { "A", "B", "C" }, 0, false);
    int n = e.Invalidations;
    var snapshot = s.Queue;
    l.Tracks.Remove("D");
    p.Validate();
    Check(n == e.Invalidations && ReferenceEquals(snapshot, s.Queue), "unrelated edit discarded preload");
    l.Tracks.Remove("B");
    p.Validate();
    Check(e.Invalidations == n + 1 && e.PeekNext().Id == "C", "removed next was retained");
});
await Run("refresh only invalidates changed next-track metadata", async () =>
{
    var (p, l, s, e) = Make();
    await p.PlayList(new[] { "A", "B", "C" }, 0, false);
    var next = e.PeekNext();
    int n = e.Invalidations;
    var snapshot = s.Queue;
    l.Tracks["C"].Title = "new title";
    p.Validate();
    Check(e.Invalidations == n, "unrelated edit");
    next.RgTrack = -3;
    p.Validate();
    p.Validate();
    Check(e.Invalidations == n + 1 && ReferenceEquals(snapshot, s.Queue), "in-place ReplayGain update");
    e.PeekNext();
    l.Tracks["B"] = new Track { Id = "B", Mtime = 17, Title = "new file" };
    p.Validate();
    Check(e.Invalidations == n + 2 && e.PeekNext().Mtime == 17, "same-path replacement");
});
await Run("waiting conversion can cancel while the library is busy", async () =>
{
    var library = new Gates.MusicLibrary();
    using var holder = await library.BeginEdit();
    using var cts = new CancellationTokenSource();
    var wait = library.BeginEdit(cts.Token);
    cts.Cancel();
    try { using var entered = await wait.WaitAsync(TimeSpan.FromSeconds(2)); throw new Exception("not cancelled"); }
    catch (OperationCanceledException) { }
    Check(!library.CanRefresh(), "cancel released another edit's lock");
});
await Run("CUE with an unresolved file or invalid index cannot replace the album", () =>
{
    var dir = Directory.CreateTempSubdirectory("miku-cue-").FullName;
    try
    {
        var album = new Album();
        album.Tracks.Add(new Track { Path = Path.Combine(dir, "disc.flac"), Duration = 120 });
        var sheet = Path.Combine(dir, "disc.cue");
        const string valid = "FILE disc.flac WAVE\nTRACK 01 AUDIO\nINDEX 01 00:00:00\nTRACK 02 AUDIO\nINDEX 01 01:00:00\n";
        File.WriteAllText(sheet, valid);
        Check(Cue.ForAlbum(album).Complete, "valid sheet rejected");
        foreach (string more in new[] { "FILE missing.flac WAVE\nTRACK 03 AUDIO\nINDEX 01 00:00:00", "TRACK 03 AUDIO", "TRACK 03 AUDIO\nINDEX 01 04:00:00" })
        {
            File.WriteAllText(sheet, valid + more);
            Check(!Cue.ForAlbum(album).Complete, "incomplete sheet accepted");
        }
    }
    finally { Directory.Delete(dir, true); }
    return Task.CompletedTask;
});
await Run("bounded rename fingerprint reads at most 192 KiB and checks the middle and tail", () =>
{
    const int size = 8 * 1024 * 1024;
    var data = new byte[size];
    using var file = new CountingStream(data);
    var id = FileMoves.RenameFingerprint(file, 77);
    Check(file.BytesRead == 3 * 65536, "unexpected I/O: " + file.BytesRead);
    Console.WriteLine($"rename fingerprint: {file.BytesRead} bytes read of {size}");
    data[size / 2]++;
    Check(FileMoves.RenameFingerprint(file, 77) != id, "middle not checked");
    data[size / 2]--; data[^1]++;
    Check(FileMoves.RenameFingerprint(file, 77) != id, "tail not checked");
    data[^1]--;
    Check(FileMoves.RenameFingerprint(file, 78) != id, "modification time dropped");
    return Task.CompletedTask;
});
await Run("legacy full-hash journals still restore", () =>
{
    var dir = Directory.CreateTempSubdirectory("miku-old-journal-").FullName;
    try
    {
        string from = Path.Combine(dir, "a.flac"), to = Path.Combine(dir, "b.flac");
        var temp = Path.Combine(dir, "MIKU.miku-rename-old.flac");
        File.WriteAllText(temp, "legacy track");
        var hash = Convert.ToHexString(System.Security.Cryptography.SHA256.HashData(File.ReadAllBytes(temp)));
        File.WriteAllText(Path.Combine(dir, "rename-legacy.json"), JsonSerializer.Serialize(new[] { new { From = from, To = to, Temp = temp, Id = hash } }));
        FileMoves.Recover(dir);
        Check(File.ReadAllText(from) == "legacy track" && Directory.GetFiles(dir).Length == 1, "legacy identity changed");
    }
    finally { Directory.Delete(dir, true); }
    return Task.CompletedTask;
});
await Run("NTFS swap identity ignores only the two creation time fields", () =>
{
    var id = FileMoves.NormalizeIdentity("7/1/2/3/4/5/6/1024");
    Check(id == "7/1/2/5/6/1024" && id == FileMoves.NormalizeIdentity("7/1/2/90/91/5/6/1024"), "creation time leaked");
    Check(id != FileMoves.NormalizeIdentity("7/1/3/3/4/5/6/1024") &&
          id != FileMoves.NormalizeIdentity("7/1/2/3/4/5/7/1024"), "index or modification lost");
    return Task.CompletedTask;
});
await Run("failed recycling rolls back only untouched published output with source intact", () =>
{
    var dir = Directory.CreateTempSubdirectory("miku-publish-").FullName;
    try
    {
        string src = Path.Combine(dir, "a.flac"), stage = Path.Combine(dir, "a.miku-new"), dst = Path.Combine(dir, "a.wav");
        File.WriteAllText(src, "original");
        File.WriteAllText(stage, "result");
        var receipt = FileMoves.Publish(stage, dst);
        Check(FileMoves.UndoPublish(src, dst, stage, receipt) && !File.Exists(dst) && !File.Exists(stage), "published copy remained");
        File.WriteAllText(stage, "new result");
        receipt = FileMoves.Publish(stage, dst);
        File.Delete(src);
        Check(!FileMoves.UndoPublish(src, dst, stage, receipt) && File.Exists(dst), "lost only copy");
        File.WriteAllText(src, "original"); File.WriteAllText(dst, "external");
        Check(!FileMoves.StillPublished(dst, receipt) && !FileMoves.UndoPublish(src, dst, stage, receipt) && File.ReadAllText(dst) == "external", "external change lost");
    }
    finally { Directory.Delete(dir, true); }
    return Task.CompletedTask;
});
await Run("recover an interrupted swap without overwriting an unrelated file", () =>
{
    var dir = Directory.CreateTempSubdirectory("miku-restore-").FullName;
    try
    {
        string a = Path.Combine(dir, "A.flac"), b = Path.Combine(dir, "B.flac");
        File.WriteAllText(a, "first"); File.WriteAllText(b, "second");
        int steps = 0;
        try
        {
            FileMoves.MoveBatch(new[] { (a, b), (b, a) }, (from, to) =>
            {
                if (++steps > 3) throw new IOException("interruption, including rollback");
                File.Move(from, to);
            }, dir);
            throw new Exception("missing interruption");
        }
        catch (IOException) { }
        File.WriteAllText(a, "external");
        FileMoves.Recover(dir);
        Check(File.ReadAllText(a) == "external", "overwrote unrelated file");
        File.Delete(a);
        FileMoves.Recover(dir);
        FileMoves.Recover(dir);
        Check(File.ReadAllText(a) == "first" && File.ReadAllText(b) == "second" && Directory.GetFiles(dir).Length == 2, "restart did not recover");
    }
    finally { Directory.Delete(dir, true); }
    return Task.CompletedTask;
});
await Run("scan and watcher wait for edit, reread can run inside it", async () =>
{
    var library = new Gates.MusicLibrary();
    using (var edit = await library.BeginEdit())
    {
        library.StartScan();
        Check(!library.CanRefresh(), "watcher entered during edit");
        Check(edit.RereadAlbum("A", null).AlbumId == "A", "editor cannot reread");
        await Task.Delay(50);
        Check(!library.Scanned.Task.IsCompleted, "scan entered during edit");
    }
    await library.Scanned.Task.WaitAsync(TimeSpan.FromSeconds(3));
    await Until(library.CanRefresh);
});
await Run("remove second duplicate while shuffled", async () =>
{
    var (p, _, _, _) = Make();
    await p.PlayList(new[] { "A", "B", "A", "C" }, 3, false);
    p.SetShuffle(true);
    p.Remove(2);
    p.SetShuffle(false);
    Check(string.Join(',', p.Queue) == "A,B,C" && p.Index == 2, "wrong duplicate removed");
});
await Run("duplicate rescan occurrence", async () =>
{
    var(p, l, s, e) = Make();
    await p.PlayList(new[] { "B", "A", "D", "A", "C" }, 3, false);
    l.Tracks.Remove("B");
    p.Validate();
    Check(p.Index == 2, "index " + p.Index);
    await p.Next();
    Check(e.Track.Id == "C", "wrong next");
});
await Run("shuffle deletion cannot revive", async () =>
{
    var(p, l, s, e) = Make();
    await p.PlayList(new[] { "A", "B", "C", "D" }, 0, false);
    p.SetShuffle(true);
    l.Tracks.Remove("B");
    p.Validate();
    p.SetShuffle(false);
    Check(string.Join(',', p.Queue) == "A,C,D", "revived B");
    await p.Next();
    Check(e.Track.Id == "C", "wrong next");
});
foreach (bool fail in new[]
{
    false,
    true
}

)
    foreach (bool stop in new[]
    {
        false,
        true
    }

    )
        await Run($"old CD fail={fail} stop={stop}", async () =>
        {
            var(p, l, s, e) = Make();
            l.Tracks["A"].Codec = "CD";
            var d = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            CdService.Instance = new()
            {
                Handler = t => d.Task
            };
            int errors = 0;
            p.Error += m => errors++;
            var waiting = p.PlayList(new[] { "A" }, 0, false);
            if (stop)
            {
                p.Stopped();
                e.Stop();
            }
            else
                await p.PlayList(new[] { "B" }, 0, false);
            if (fail)
                d.SetException(new IOException("old disc"));
            else
                d.SetResult();
            await waiting;
            Check(e.Track?.Id == (stop ? null : "B"), "stale engine load");
            Check(e.IsPlaying == !stop, "play state");
            Check(errors == 0, "stale error");
        });
await Run("same CD separate requests", async () =>
{
    var(p, l, s, e) = Make();
    l.Tracks["A"].Codec = "CD";
    var old = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
    var recent = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
    int n = 0, errors = 0;
    p.Error += m => errors++;
    CdService.Instance = new()
    {
        Handler = t => (++n == 1 ? old : recent).Task
    };
    var a = p.PlayList(new[] { "A" }, 0, false);
    var b = p.PlayList(new[] { "A" }, 0, false);
    recent.SetResult();
    await b;
    old.SetException(new IOException("old request"));
    await a;
    Check(e.IsPlaying && e.Track?.Id == "A" && errors == 0 && e.Loads == 1, "old same-id completion interfered");
});
await Run("old radio discarded; new radio works before old answers", async () =>
{
    var(p, _, _, _) = Make();
    var old = new TaskCompletionSource<IReadOnlyList<string>>(TaskCreationOptions.RunContinuationsAsynchronously);
    var recent = new TaskCompletionSource<IReadOnlyList<string>>(TaskCreationOptions.RunContinuationsAsynchronously);
    int n = 0;
    p.ContinuationId = "radio";
    p.Continuation = (a, b, c) => Interlocked.Increment(ref n) == 1 ? old.Task : recent.Task;
    var src = JsonSerializer.SerializeToElement(new { ext = "radio" });
    await p.PlayList(new[] { "A" }, 0, false, 0, src);
    await Until(() => Volatile.Read(ref n) == 1);
    await p.PlayList(new[] { "B" }, 0, false, 0, src);
    await Until(() => Volatile.Read(ref n) == 2);
    old.SetResult(new[] { "X" });
    recent.SetResult(new[] { "Y" });
    await Until(() => p.Queue.Count == 2);
    Check(string.Join(',', p.Queue) == "B,Y", "stale radio accepted or new radio blocked");
});
await Run("large queue index persist allocation and snapshot", async () =>
{
    var(p, l, s, e) = Make();
    await p.PlayList(Enumerable.Repeat("A", 100000).ToList(), 0, false);
    var snapshot = s.Queue;
    long before = GC.GetAllocatedBytesForCurrentThread();
    for (int i = 0; i < 100; i++)
        await p.Next();
    long bytes = GC.GetAllocatedBytesForCurrentThread() - before;
    Console.WriteLine($"  100 Next: {bytes / 1048576.0:F3} MiB");
    Check(bytes < 1048576, "full snapshot allocated for every skip");
    Check(ReferenceEquals(s.Queue, snapshot) && s.QueueIndex == 100, "index persist lost");
    p.Add(new[] { "B" }, false);
    Check(!ReferenceEquals(s.Queue, snapshot) && snapshot.Count == 100000 && s.Queue.Count == 100001, "snapshot mutated");
});
await Run("host swap audio, sidecars, caches and IDs", () =>
{
    var(p, l, s, e) = Make();
    var dir = Directory.CreateTempSubdirectory("miku-csharp-rename-").FullName;
    Directory.CreateDirectory(AppPaths.Lyrics);
    try
    {
        string F(string n) => Path.Combine(dir, n);
        foreach (var n in new[]
        {
            "A",
            "B"
        }

        )
        {
            l.Tracks[n].Path = F(n + ".flac");
            foreach (var ext in new[]
            {
                ".flac",
                ".lrc",
                ".txt"
            }

            )
                File.WriteAllText(F(n + ext), n + ext);
        }

        var a = Text.Hash(F("A.flac").ToLowerInvariant());
        var b = Text.Hash(F("B.flac").ToLowerInvariant());
        File.WriteAllText(Path.Combine(AppPaths.Lyrics, a + ".v2.json"), "A cache");
        File.WriteAllText(Path.Combine(AppPaths.Lyrics, b + ".v2.json"), "B cache");
        s.Favorites.Add(a);
        s.Playlists.Add(new Playlist { Tracks = new() { a, b, a } });
        s.Recent = new()
        {
            a,
            b
        };
        s.LyricOffsets = new()
        {
            {
                a,
                1
            },
            {
                b,
                2
            }
        };
        var failed = new List<object>();
        var moved = HostProbe.RenameFiles(new() { (l.Tracks["A"], "B.flac"), (l.Tracks["B"], "A.flac") }, failed);
        new HostProbe
        {
            _s = s,
            _player = p
        }.MoveTrackIds(moved);
        Check(failed.Count == 0, "rename failed");
        foreach (var ext in new[]
        {
            ".flac",
            ".lrc",
            ".txt"
        }

        )
            Check(File.ReadAllText(F("A" + ext)) == "B" + ext && File.ReadAllText(F("B" + ext)) == "A" + ext, "sidecar did not follow");
        Check(s.Favorites.SetEquals(new[] { b }) && s.Playlists[0].Tracks.SequenceEqual(new[] { b, a, b }) && s.Recent.SequenceEqual(new[] { b, a }) && s.LyricOffsets[a] == 2 && s.LyricOffsets[b] == 1, "chained ID mapping");
        Check(File.ReadAllText(Path.Combine(AppPaths.Lyrics, a + ".v2.json")) == "B cache", "cache swap");
    }
    finally
    {
        Directory.Delete(dir, true);
        Directory.Delete(AppPaths.Lyrics, true);
    }

    return Task.CompletedTask;
});
await Run("blocked dependency and parking/commit/rollback failure preserve payloads", () =>
{
    foreach (string mode in new[]
    {
        "blocked",
        "park",
        "commit",
        "rollback"
    }

    )
    {
        var dir = Directory.CreateTempSubdirectory("miku-csharp-failure-").FullName;
        try
        {
            string F(string n) => Path.Combine(dir, n + ".flac");
            foreach (var n in new[]
            {
                "A",
                "B",
                "C"
            }

            )
                File.WriteAllText(F(n), n);
            int hits = 0;
            try
            {
                FileMoves.MoveBatch(new[] { (F("A"), F("B")), (F("B"), F(mode == "blocked" ? "C" : "A")) }, (from, to) =>
                {
                    bool temp = from.Contains(".miku-rename-");
                    if (temp) Check(Path.GetExtension(from) == ".flac", "parked audio lost extension");
                    if (mode == "park" && from == F("B"))
                        throw new IOException("parking failed");
                    if ((mode == "commit" || mode == "rollback") && temp && to == F("A") && (mode == "rollback" || hits++ == 0))
                        throw new IOException("commit/rollback failed");
                    File.Move(from, to);
                });
                throw new Exception("failure not injected");
            }
            catch (IOException)
            {
            }

            var payloads = Directory.GetFiles(dir).Select(File.ReadAllText).ToList();
            Check(new[] { "A", "B", "C" }.All(payloads.Contains), "payload lost in " + mode);
        }
        finally
        {
            Directory.Delete(dir, true);
        }
    }

    return Task.CompletedTask;
});
await Run("CD preallocation requires completion receipt", () =>
{
    var dir = Directory.CreateTempSubdirectory("miku-csharp-cd-").FullName;
    try
    {
        var file = Path.Combine(dir, "t.wav");
        using (var f = File.Create(file))
            f.SetLength(44 + 600 * 2352);
        long frames = 600 * 588;
        Check(!CdCacheProbe.IsComplete(file, frames), "incomplete accepted");
        File.WriteAllText(file + ".complete", frames.ToString(System.Globalization.CultureInfo.InvariantCulture));
        Check(CdCacheProbe.IsComplete(file, frames), "complete rejected");
        using (var f = File.OpenWrite(file))
            f.SetLength(100);
        Check(!CdCacheProbe.IsComplete(file, frames), "truncated accepted");
    }
    finally
    {
        Directory.Delete(dir, true);
    }

    return Task.CompletedTask;
});
await Run("songs on an unplugged drive are passed over and not played (LIB-18)", async () =>
{
    var (p, lib, s, e) = Make();
    lib.Offline.UnionWith(new[] { "B", "C" });
    var errors = new List<string>();
    p.Error += m => errors.Add(m);
    await p.PlayList(new[] { "A", "B", "C", "D" }, 1, false);
    Check(e.Loads == 0 && errors.Count == 1 && p.Queue.Count == 0, "an offline song chosen was played or the queue changed");
    await p.PlayList(new[] { "A", "B", "C", "D" }, 0, false);
    Check(e.PeekNext()?.Id == "D", "next opened ahead is not D: " + e.PeekNext()?.Id);
    await p.Next();
    Check(p.Current?.Id == "D", "Next did not pass over B and C: " + p.Current?.Id);
    await p.Previous();
    Check(p.Current?.Id == "A", "Previous did not pass over C and B: " + p.Current?.Id);
    await p.JumpTo(2);
    Check(p.Current?.Id == "A" && errors.Count == 2, "a click on an offline row in the queue moved the queue");
    int loads = e.Loads;
    await p.PlayList(new[] { "B", "C" }, -1, false);
    Check(e.Loads == loads && errors.Count == 3, "a list all offline was played");
    lib.Offline.Clear();
    await p.PlayList(new[] { "A", "B", "C", "D" }, 1, false);
    Check(p.Current?.Id == "B", "a song back online is not played");
});
Console.WriteLine($"{passed} passed, {failures} failed");
Environment.ExitCode = failures == 0 ? 0 : 1;
#pragma warning disable CS0067
class FakeEngine : IAudioEngine
{
    public Func<Track> PeekNext { get; set; }
    public Func<Task> ReleaseOthers { get; set; }

    public event Action<Track> TrackStarted;
    public event Action Ended;
    public event Action<string> Failed;
    public event Action Changed;
    public event Action<Track> Loading;
    public SignalInfo Signal => null;
    public bool LastFailureWasDevice => false;
    public Track Track { get; private set; }
    public bool IsPlaying { get; private set; }
    public bool IsLoaded => Track != null;
    public DeviceCaps Caps => null;
    public double Position => 0;

    public int Loads;
    public Task LoadAsync(Track t, double pos, bool play)
    {
        Loads++;
        Track = t;
        IsPlaying = play;
        return Task.CompletedTask;
    }

    public void Pause() => IsPlaying = false;
    public void Resume() => IsPlaying = true;
    public Task SeekAsync(double pos) => Task.CompletedTask;
    public void Stop()
    {
        Track = null;
        IsPlaying = false;
    }

    public Task ReconfigureAsync() => Task.CompletedTask;
    public int Invalidations;
    public void InvalidateNext() => Invalidations++;

    public void ApplyVolume()
    {
    }

    public void ApplyDsp()
    {
    }

    public (double l, double r, long clips, long underruns) Meter() => default;
    public void RefreshSignal()
    {
    }

    public void Dispose()
    {
    }
}

sealed class CountingStream(byte[] data) : MemoryStream(data)
{
    public int BytesRead;
    public override int Read(Span<byte> buffer)
    {
        int n = base.Read(buffer);
        BytesRead += n;
        return n;
    }
}
