using Miku;

namespace Miku
{
    public static class Log
    {
        public static void Error(string s, Exception e)
        {
        }

        public static void Info(string s)
        {
        }
    }

    public static class AppPaths
    {
        public static string Root => Lyrics;
        public static string Lyrics = Path.Combine(Path.GetTempPath(), "miku-probe-cache-" + Guid.NewGuid());
    }

    public static class Text
    {
        public static string DecodeUnknown(byte[] bytes) => System.Text.Encoding.UTF8.GetString(bytes);
        public static string Hash(string s) => Convert.ToHexString(System.Security.Cryptography.SHA256.HashData(System.Text.Encoding.UTF8.GetBytes(s)));
    }
}

namespace Miku.Audio
{
    public class SignalInfo
    {
    }

    public class DeviceCaps
    {
    }
}

namespace Miku.Library
{
    public class MusicLibrary
    {
        public Dictionary<string, Track> Tracks = new();
        public Track GetTrack(string id) => Tracks.GetValueOrDefault(id);
        public List<Album> Albums = new();
        // songs whose library folder is offline (an unplugged drive), by id (LIB-18)
        public HashSet<string> Offline = new();
        public IReadOnlyList<string> OfflineRoots => Offline.Count > 0 ? new[] { "X:\\" } : Array.Empty<string>();
        public string OfflineRootOf(Track t) => t != null && Offline.Contains(t.Id) ? "X:\\" : null;
    }

    public class CdService
    {
        public static CdService Instance;
        public Func<Track, Task> Handler;
        public Task Prepare(Track t) => Handler(t);
        public bool IsReady(Track t) => true;
    }

    public class RemoteLibrary
    {
        public static RemoteLibrary Instance;
        public bool IsRemote(Track t) => false;
        public bool IsReady(Track t) => true;
        public Task Prepare(Track t, List<Track> next) => Task.CompletedTask;
    }
}
