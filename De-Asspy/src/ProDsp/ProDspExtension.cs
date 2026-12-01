using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Threading;
using System.Threading.Tasks;
using Miku.Extensibility;

namespace Miku.ProDsp;

/// <summary>
/// De-Asspy: EQ bands on one channel or mid / side, MIKU's EQ as a linear-phase FIR, convolution with an impulse
/// response, a three-band compressor. A stage in MIKU's DSP chain (IDspStageProvider); every core runs the same
/// native engine (prodsp.dll).
/// </summary>
public sealed class ProDspExtension : IMikuExtension, IDspStageProvider
{
    static readonly JsonSerializerOptions Json = new() { PropertyNamingPolicy = JsonNamingPolicy.CamelCase, PropertyNameCaseInsensitive = true };
    IExtensionHost _host;
    readonly List<Stage> _stages = new();
    volatile ProSettings _settings = new();
    bool _ok;

    public string Id => "prodsp";
    public string DspName => "De-Asspy";
    public string NativeLibrary { get; private set; }
    /// <summary>The settings for the cores (Daphne's stage): the head's file resolved.</summary>
    public string NativeSettings
    {
        get
        {
            var s = _settings;
            var sp = s.Space ?? new SpaceSettings();
            var copy = new SpaceSettings { On = sp.On, Head = sp.Head, Angle = sp.Angle, Room = sp.Room, Amount = sp.Amount, Size = sp.Size, Timbre = sp.Timbre,
                                           Path = s.On && sp.On ? HeadPath(sp.Head) ?? "" : "" };
            var o = JsonSerializer.SerializeToNode(s, Json)!.AsObject();
            o["space"] = JsonSerializer.SerializeToNode(copy, Json);
            if (!s.BandsOn) o["bands"] = new System.Text.Json.Nodes.JsonArray();
            return o.ToJsonString();
        }
    }

    /// <summary>The built-in heads (hrtf\&lt;id&gt;.dahrtf beside the module); imported ones are in the data folder.</summary>
    static readonly (string Id, string Name)[] Heads =
    {
        ("sadie-d1", "Neumann KU100（SADIE II）"), ("sadie-d2", "KEMAR（SADIE II）"), ("mit-kemar", "KEMAR（MIT）"),
    };
    static readonly System.Text.RegularExpressions.Regex UserHead = new(@"^user:[\w\u4e00-\u9fff .()-]{1,64}$");
    string HrtfDir => Path.Combine(_host.DataDir, "hrtf");
    /// <summary>A head's file, or null when the id is not one.</summary>
    internal string HeadPath(string id)
    {
        if (string.IsNullOrEmpty(id)) return null;
        if (id.StartsWith("user:")) return UserHead.IsMatch(id) ? Path.Combine(HrtfDir, id[5..] + ".dahrtf") : null;
        return Heads.Any(h => h.Id == id) ? Path.Combine(_host.ExtensionDir, "hrtf", id + ".dahrtf") : null;
    }
    object HeadList()
    {
        var list = Heads.Select(h => new { id = h.Id, name = h.Name, builtIn = true }).ToList();
        try
        {
            if (Directory.Exists(HrtfDir))
                foreach (var f in Directory.GetFiles(HrtfDir, "*.dahrtf"))
                {
                    string n = Path.GetFileNameWithoutExtension(f);
                    list.Add(new { id = "user:" + n, name = n, builtIn = false });
                }
        }
        catch (Exception e) { _host.Log("prodsp: heads: " + e.Message); }
        return list;
    }
    public event Action SettingsChanged;
    public bool TakesHostEq => _ok && _settings.On && _settings.LinearPhase;
    public string DspSummary
    {
        get
        {
            var s = _settings;
            if (!_ok || !s.On) return null;
            var parts = new List<string>();
            int n = !s.BandsOn ? 0 : s.Bands.Count(b => b.On && Native.ChannelOf(b.Ch) >= 0 && Native.Shapes(b));
            if (n > 0) parts.Add($"EQ · {n} 段");
            if (s.LinearPhase) parts.Add("線性相位 EQ");
            if (s.Ir.On && !string.IsNullOrEmpty(s.Ir.Path)) parts.Add("IR · " + Path.GetFileName(s.Ir.Path));
            if (s.Comp.On) parts.Add("多頻段壓縮");
            if (s.Space?.On == true)
            {
                string id = s.Space.Head ?? "";
                var h = Heads.FirstOrDefault(x => x.Id == id);
                parts.Add("虛擬喇叭 · " + (h.Name ?? (id.StartsWith("user:") ? id[5..] : id)));
            }
            return parts.Count == 0 ? null : string.Join(" · ", parts);
        }
    }
    internal ProSettings Current => _settings;

    public void Start(IExtensionHost host)
    {
        _host = host;
        NativeLibrary = Path.Combine(host.ExtensionDir, OperatingSystem.IsWindows() ? "prodsp.dll" : OperatingSystem.IsMacOS() ? "libprodsp.dylib" : "libprodsp.so");
        System.Runtime.InteropServices.NativeLibrary.SetDllImportResolver(typeof(Native).Assembly, (name, _, _) =>
            name == "prodsp" ? System.Runtime.InteropServices.NativeLibrary.Load(NativeLibrary) : IntPtr.Zero);
        try
        {
            int abi = Native.prodsp_abi();
            _ok = abi == Native.Abi;
            if (!_ok) host.Log($"prodsp: the engine's ABI is {abi}, this module needs {Native.Abi}; the stage is left out");
        }
        catch (Exception e) { host.Log("prodsp: the engine could not be loaded: " + e.Message); }
        try
        {
            if (host.GetSetting("settings") is JsonElement j) _settings = j.Deserialize<ProSettings>(Json) ?? new ProSettings();
        }
        catch (Exception e) { host.Log("prodsp: settings ignored: " + e.Message); }
    }

    public IDspStage CreateStage(double rate, int maxFrames)
    {
        if (!_ok) return null;
        var s = new Stage(this, rate, maxFrames);
        lock (_stages) _stages.Add(s);
        return s;
    }

    internal void Forget(Stage s) { lock (_stages) _stages.Remove(s); }

    public async Task<object> HandleRpc(string method, JsonElement args)
    {
        switch (method)
        {
            case "get":
                return new { settings = _settings, ready = _ok, status = Status() };
            case "set":
            {
                var s = args.GetProperty("settings").Deserialize<ProSettings>(Json) ?? new ProSettings();
                _settings = s;
                _host.SetSetting("settings", s);
                await Task.Run(() => { foreach (var st in Live()) st.Configure(); });
                SettingsChanged?.Invoke();
                return new { status = Status() };
            }
            case "status":
                return Status();
            case "pickIr":
            {
                string path = await Pick("脈衝響應 (*.wav)|*.wav|所有檔案 (*.*)|*.*");
                return new { path };
            }
            case "preview":   // a candidate (「幫我挑」): applied, never saved; the page sends "set" to keep or put back
            {
                _settings = args.GetProperty("settings").Deserialize<ProSettings>(Json) ?? new ProSettings();
                await Task.Run(() => { foreach (var st in Live()) st.Configure(); });
                SettingsChanged?.Invoke();
                return new { status = Status() };
            }
            case "heads":
                return new { heads = HeadList() };
            case "importHead":   // an HRTF set the page converted from SOFA (web/prodsp-hrtf.js): { name, data: base64 .dahrtf }
            {
                string name = System.Text.RegularExpressions.Regex.Replace(args.GetProperty("name").GetString() ?? "", @"[^\w\u4e00-\u9fff .()-]", "").Trim();
                if (name.Length > 64) name = name[..64];
                byte[] bytes = Convert.FromBase64String(args.GetProperty("data").GetString() ?? "");
                if (name.Length == 0) throw new InvalidOperationException("no name");
                if (bytes.Length < 32 || bytes.Length > 32 << 20 || Encoding.ASCII.GetString(bytes, 0, 7) != "DAHRTF1") throw new InvalidOperationException("not an HRTF set");
                Directory.CreateDirectory(HrtfDir);
                await File.WriteAllBytesAsync(Path.Combine(HrtfDir, name + ".dahrtf"), bytes);
                return new { id = "user:" + name, heads = HeadList() };
            }
            case "deleteHead":
            {
                string id = args.GetProperty("id").GetString() ?? "";
                if (!id.StartsWith("user:") || HeadPath(id) is not { } file) throw new InvalidOperationException("not an imported head");
                try { File.Delete(file); } catch (Exception e) { _host.Log("prodsp: delete head: " + e.Message); }
                if (_settings.Space?.Head == id)
                {
                    var s = JsonSerializer.Deserialize<ProSettings>(JsonSerializer.Serialize(_settings, Json), Json);
                    s.Space.Head = new SpaceSettings().Head;
                    _settings = s; _host.SetSetting("settings", s);
                    await Task.Run(() => { foreach (var st in Live()) st.Configure(); });
                    SettingsChanged?.Invoke();
                }
                return new { heads = HeadList(), settings = _settings };
            }
            case "pickSofa":   // the page converts it (web/prodsp-hrtf.js)
            {
                string path = await Pick("SOFA HRTF (*.sofa)|*.sofa|所有檔案 (*.*)|*.*");
                if (path == null) return new { path = (string)null };
                var info = new FileInfo(path);
                if (info.Length > 256L << 20) throw new InvalidOperationException("file larger than 256 MB");
                return new { path, name = Path.GetFileNameWithoutExtension(path), data = Convert.ToBase64String(await File.ReadAllBytesAsync(path)) };
            }
            case "pickText":   // a REW / Equalizer APO filter file: the page parses it
            {
                string path = await Pick("濾波器設定 (*.txt)|*.txt|所有檔案 (*.*)|*.*");
                if (path == null) return new { path = (string)null };
                var info = new FileInfo(path);
                if (info.Length > 1 << 20) throw new InvalidOperationException("file larger than 1 MB");
                return new { path, text = await File.ReadAllTextAsync(path) };
            }
        }
        throw new InvalidOperationException("unknown method " + method);
    }

    Stage[] Live() { lock (_stages) return _stages.ToArray(); }

    object Status() => Live().Select(s => new { latency = s.Latency, maxGainDb = s.MaxGainDb, active = s.Active, error = s.Error }).ToArray();

    // the system's open-file dialog (comdlg32), on its own STA thread
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct OpenFileName
    {
        public int lStructSize; public IntPtr hwndOwner, hInstance; public string lpstrFilter; public IntPtr lpstrCustomFilter;
        public int nMaxCustFilter, nFilterIndex; public IntPtr lpstrFile; public int nMaxFile; public IntPtr lpstrFileTitle;
        public int nMaxFileTitle; public string lpstrInitialDir, lpstrTitle; public int Flags; public short nFileOffset, nFileExtension;
        public string lpstrDefExt; public IntPtr lCustData, lpfnHook; public string lpTemplateName; public IntPtr pvReserved;
        public int dwReserved, FlagsEx;
    }
    [DllImport("comdlg32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern bool GetOpenFileNameW(ref OpenFileName ofn);

    static Task<string> Pick(string filter)
    {
        var done = new TaskCompletionSource<string>();
        if (!OperatingSystem.IsWindows()) { done.SetResult(null); return done.Task; }
        var t = new Thread(() =>
        {
            IntPtr buf = Marshal.AllocHGlobal(4096 * 2);
            try
            {
                Marshal.WriteInt16(buf, 0);
                var o = new OpenFileName
                {
                    lStructSize = Marshal.SizeOf<OpenFileName>(), lpstrFilter = filter.Replace('|', '\0') + "\0\0",
                    lpstrFile = buf, nMaxFile = 4096, Flags = 0x00001000 | 0x00000800 | 0x00080000 | 0x00000008,   // file / path must exist, explorer, no change dir
                };
                done.SetResult(GetOpenFileNameW(ref o) ? Marshal.PtrToStringUni(buf) : null);
            }
            catch (Exception e) { done.SetException(e); }
            finally { Marshal.FreeHGlobal(buf); }
        });
        t.SetApartmentState(ApartmentState.STA);
        t.Start();
        return done.Task;
    }

    public void Stop()
    {
        foreach (var s in Live()) s.Dispose();
    }
}
