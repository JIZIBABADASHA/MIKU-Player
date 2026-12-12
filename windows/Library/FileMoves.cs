using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;

namespace Miku.Library;

/// <summary>Park a complete batch before filling destinations, with no replacement even during rollback.</summary>
internal static class FileMoves
{
    sealed class Entry
    {
        public string From, To, Temp, At;
    }

    public static void MoveBatch(IEnumerable<(string From, string To)> files, Action<string, string> move = null)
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
        }
        catch (Exception ex)
        {
            foreach (var p in plan.Where(p => p.At == p.To))
                try { Move(p, p.Temp); } catch { }
            foreach (var p in plan.Where(p => p.At == p.Temp))
                try { Move(p, p.From); } catch { }
            string retained = string.Join(Environment.NewLine, plan.Where(p => p.At != p.From).Select(p => p.At));
            throw new IOException(ex.Message + (retained.Length > 0 ? Environment.NewLine + retained : ""), ex);
        }
    }
}
