using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Runtime.InteropServices;
using System.Text.Json;
using System.Security.Cryptography;
using Microsoft.Win32.SafeHandles;

namespace Miku.Library;

/// <summary>Park a complete batch before filling destinations, with no replacement even during rollback.</summary>
internal static class FileMoves
{
    sealed class Entry
    {
        public string From, To, Temp, At;
    }

    sealed record Record(string From, string To, string Temp, string Id);

    [StructLayout(LayoutKind.Sequential)]
    struct FileIdentity
    {
        public uint Attributes, CreatedLow, CreatedHigh, AccessLow, AccessHigh, WriteLow, WriteHigh;
        public uint Volume, SizeHigh, SizeLow, Links, IndexHigh, IndexLow;
    }

    [DllImport("kernel32.dll")]
    static extern bool GetFileInformationByHandle(SafeFileHandle file, out FileIdentity info);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
    static extern bool GetVolumeInformationByHandleW(SafeFileHandle file, IntPtr volumeName, uint volumeNameSize,
        IntPtr serial, IntPtr maxComponent, IntPtr flags, System.Text.StringBuilder fileSystem, uint fileSystemSize);

    static bool StableIndex(SafeFileHandle handle)
    {
        var name = new System.Text.StringBuilder(64);
        return GetVolumeInformationByHandleW(handle, IntPtr.Zero, 0, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero,
            name, (uint)name.Capacity) && name.ToString().Equals("NTFS", StringComparison.OrdinalIgnoreCase);
    }

    // NTFS may transfer the former name's creation time during a swap.
    // Also accept the first journal format, ignoring only those two fields.
    internal static string NormalizeIdentity(string id)
    {
        var fields = id.Split('/');
        return fields.Length == 8 ? string.Join("/", fields[0], fields[1], fields[2], fields[5], fields[6], fields[7]) : id;
    }

    // No stable file number on FAT. A rename must not stream an entire DSD album over USB.
    // This fingerprint only locates rename candidates. It is never used to authorize deletion.
    internal static string RenameFingerprint(Stream file, long writeTime)
    {
        const int block = 64 * 1024;
        long length = file.Length;
        using var sha = IncrementalHash.CreateHash(HashAlgorithmName.SHA256);
        var buffer = System.Buffers.ArrayPool<byte>.Shared.Rent(block);
        try
        {
            void Sample(long at, int size)
            {
                file.Position = at;
                file.ReadExactly(buffer, 0, size);
                sha.AppendData(buffer, 0, size);
            }
            if (length <= 3 * block)
            {
                for (long p = 0; p < length; p += block) Sample(p, (int)Math.Min(block, length - p));
            }
            else
            {
                Sample(0, block);
                Sample((length - block) / 2, block);
                Sample(length - block, block);
            }
            return $"sample1/{length}/{writeTime}/{Convert.ToHexString(sha.GetHashAndReset())}";
        }
        finally { System.Buffers.ArrayPool<byte>.Shared.Return(buffer); }
    }

    static string Identity(FileStream file, bool journal)
    {
        if (OperatingSystem.IsWindows() && (!journal || StableIndex(file.SafeFileHandle)) &&
            GetFileInformationByHandle(file.SafeFileHandle, out var i) && (i.IndexHigh != 0 || i.IndexLow != 0))
            return $"{i.Volume}/{i.IndexHigh}/{i.IndexLow}/{i.WriteHigh}/{i.WriteLow}/{file.Length}";
        if (journal) return RenameFingerprint(file, File.GetLastWriteTimeUtc(file.SafeFileHandle).Ticks);
        file.Position = 0;
        return Convert.ToHexString(SHA256.HashData(file));
    }

    static string Identity(string path, bool journal = true, bool legacyHash = false)
    {
        if (!File.Exists(path)) return null;
        using var file = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete);
        return legacyHash ? Convert.ToHexString(SHA256.HashData(file)) : Identity(file, journal);
    }

    // Capture the file through its open handle across the move. Never assume a path still belongs to us.
    internal static string Publish(string staging, string final)
    {
        using var file = new FileStream(staging, FileMode.Open, FileAccess.Read, FileShare.Read | FileShare.Delete);
        File.Move(staging, final);
        return Identity(file, false);
    }

    internal static bool StillPublished(string final, string expected) =>
        expected != null && Identity(final, false) == expected;

    internal static bool UndoPublish(string source, string final, string staging, string expected)
    {
        if (expected == null || !File.Exists(source) || !File.Exists(final)) return false;
        using var file = new FileStream(final, FileMode.Open, FileAccess.Read, FileShare.Read | FileShare.Delete);
        if (Identity(file, false) != expected) return false;
        File.Move(final, staging);
        // On FAT the directory entry can change again during rollback. Compare with the live handle.
        if (Identity(staging, false) == Identity(file, false) && File.Exists(source))
        {
            File.Delete(staging);
            return true;
        }
        File.Move(staging, final);
        return false;
    }

    // A crash can leave any mix of source, parked and final names. Locate
    // every payload before moving one, and never replace an external file.
    public static void Recover(string directory)
    {
        if (!Directory.Exists(directory)) return;
        foreach (var journal in Directory.GetFiles(directory, "rename-*.json"))
        {
            try
            {
                var records = JsonSerializer.Deserialize<Record[]>(File.ReadAllBytes(journal));
                var plan = new List<Entry>();
                var claimed = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
                foreach (var r in records)
                {
                    if (string.IsNullOrEmpty(r.Id) || !Path.IsPathFullyQualified(r.From)
                        || Path.GetDirectoryName(r.From) != Path.GetDirectoryName(r.Temp)
                        || Path.GetDirectoryName(r.From) != Path.GetDirectoryName(r.To)
                        || !Path.GetFileName(r.Temp).StartsWith("MIKU.miku-rename-", StringComparison.Ordinal))
                        throw new InvalidDataException(journal);
                    var expected = NormalizeIdentity(r.Id);
                    bool legacyHash = expected.Length == 64 && !expected.Contains('/');
                    var at = new[] { r.From, r.Temp, r.To }.Distinct(StringComparer.OrdinalIgnoreCase)
                        .SingleOrDefault(f => Identity(f, legacyHash: legacyHash) == expected);
                    if (at == null || !claimed.Add(at)) throw new IOException("Missing or ambiguous file: " + r.From);
                    plan.Add(new Entry { From = r.From, To = r.To, Temp = r.Temp, At = at });
                }
                foreach (var p in plan)
                    if (File.Exists(p.From) && !claimed.Contains(p.From)) throw new IOException("Occupied: " + p.From);
                foreach (var p in plan.Where(p => p.At == p.To)) { File.Move(p.At, p.Temp); p.At = p.Temp; }
                foreach (var p in plan.Where(p => p.At == p.Temp)) File.Move(p.Temp, p.From);
                File.Delete(journal);
            }
            catch (Exception ex) { Log.Error("Recover rename " + journal, ex); }
        }
    }

    public static void MoveBatch(IEnumerable<(string From, string To)> files, Action<string, string> move = null, string directory = null)
    {
        move ??= (from, to) => File.Move(from, to);
        var plan = files.Where(p => p.From != p.To).Select(p => new Entry
        {
            From = p.From, To = p.To, At = p.From,
            // A parked track is still discoverable after a power loss.
            Temp = Path.Combine(Path.GetDirectoryName(p.From) ?? "", "MIKU.miku-rename-" + Guid.NewGuid().ToString("N") + Path.GetExtension(p.From))
        }).ToList();
        var sources = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var destinations = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (var p in plan)
            if (!sources.Add(p.From) || !destinations.Add(p.To)) throw new IOException("和另一首的新檔名相同");
        foreach (var p in plan)
        {
            if (!File.Exists(p.From)) throw new FileNotFoundException(null, p.From);
            if ((File.Exists(p.To) || Directory.Exists(p.To)) && !sources.Contains(p.To))
                throw new IOException("已經有同名的檔案：" + Path.GetFileName(p.To));
        }
        string journal = null;
        if (directory != null && plan.Count > 0)
        {
            Directory.CreateDirectory(directory);
            journal = Path.Combine(directory, "rename-" + Guid.NewGuid().ToString("N") + ".json");
            var data = plan.Select(p => new Record(p.From, p.To, p.Temp, Identity(p.From) ?? throw new FileNotFoundException(null, p.From))).ToArray();
            using var file = new FileStream(journal, FileMode.CreateNew, FileAccess.Write);
            JsonSerializer.Serialize(file, data);
            file.Flush(true);
        }
        void Move(Entry p, string to)
        {
            string from = p.At;
            try { move(from, to); p.At = to; }
            catch
            {
                if (!File.Exists(from) && File.Exists(to)) p.At = to; // an uncertain I/O result must still retain its recovery path
                throw;
            }
        }
        try
        {
            foreach (var p in plan) Move(p, p.Temp);
            foreach (var p in plan) Move(p, p.To);
            if (journal != null) File.Delete(journal);
        }
        catch (Exception ex)
        {
            foreach (var p in plan.Where(p => p.At == p.To))
                try { Move(p, p.Temp); } catch { }
            foreach (var p in plan.Where(p => p.At == p.Temp))
                try { Move(p, p.From); } catch { }
            string retained = string.Join(Environment.NewLine, plan.Where(p => p.At != p.From).Select(p => p.At));
            if (journal != null && retained.Length == 0) try { File.Delete(journal); } catch (Exception e) { Log.Error("Rename log", e); }
            throw new IOException(ex.Message + (retained.Length > 0 ? Environment.NewLine + retained : ""), ex);
        }
    }
}
