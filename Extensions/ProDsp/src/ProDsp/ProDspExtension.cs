using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Text.Json;
using System.Threading;
using System.Threading.Tasks;
using Miku.Extensibility;

namespace Miku.ProDsp;

/// <summary>
/// MIKU 專業 DSP: EQ bands on one channel or mid / side, MIKU's EQ as a linear-phase FIR, convolution with an impulse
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
    public string DspName => "MIKU 專業 DSP";
    public string NativeLibrary { get; private set; }
    public string NativeSettings => JsonSerializer.Serialize(_settings, Json);
    public event Action SettingsChanged;
    public bool TakesHostEq => _ok && _settings.On && _settings.LinearPhase;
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
