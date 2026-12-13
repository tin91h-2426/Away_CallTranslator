// Nghe dịch: lúc bật thì hạ âm lượng các app khác (Teams, trình duyệt…) trong bộ trộn âm thanh Windows
// để tiếng đọc bản dịch nổi lên; tắt thì trả về đúng mức cũ. Chạy một tiến trình PowerShell nền
// (Windows Core Audio: IAudioSessionManager2 → ISimpleAudioVolume của từng phiên âm thanh).
// Tiến trình nền tự trả âm lượng khi stdin đóng, kể cả khi app bị tắt ngang.
const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');

const CS = String.raw`
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Runtime.InteropServices;
namespace BstDuck {
[ComImport, Guid("BCDE0395-E52F-467C-8E3D-C4579291692E")] class MMDeviceEnumeratorCom {}
[ComImport, Guid("A95664D2-9614-4F35-A746-DE8DB63617E6"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IMMDeviceEnumerator { [PreserveSig] int EnumAudioEndpoints(int flow, int mask, out IMMDeviceCollection devs); }
[ComImport, Guid("0BD7A1BE-7A1A-44DB-8397-CC5392387B5E"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IMMDeviceCollection { [PreserveSig] int GetCount(out uint n); [PreserveSig] int Item(uint i, out IMMDevice d); }
[ComImport, Guid("D666063F-1587-4E43-81F1-B948E807363F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IMMDevice { [PreserveSig] int Activate(ref Guid iid, int ctx, IntPtr p, [MarshalAs(UnmanagedType.IUnknown)] out object o); }
[ComImport, Guid("77AA99A0-1BD6-484F-8BC7-2C654C9A9B6F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IAudioSessionManager2 { [PreserveSig] int GetAudioSessionControl(IntPtr a, int f, out IntPtr c); [PreserveSig] int GetSimpleAudioVolume(IntPtr a, int f, out IntPtr v); [PreserveSig] int GetSessionEnumerator(out IAudioSessionEnumerator e); }
[ComImport, Guid("E2F5BB11-0570-40CA-ACDD-3AA01277DEE8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IAudioSessionEnumerator { [PreserveSig] int GetCount(out int n); [PreserveSig] int GetSession(int i, out IAudioSessionControl2 s); }
[ComImport, Guid("bfb7ff88-7239-4fc9-8fa2-07c950be9c6d"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IAudioSessionControl2 {
  [PreserveSig] int GetState(out int s); [PreserveSig] int GetDisplayName(out IntPtr n); [PreserveSig] int SetDisplayName(IntPtr a, IntPtr g);
  [PreserveSig] int GetIconPath(out IntPtr p); [PreserveSig] int SetIconPath(IntPtr a, IntPtr g); [PreserveSig] int GetGroupingParam(out Guid g);
  [PreserveSig] int SetGroupingParam(IntPtr a, IntPtr b); [PreserveSig] int RegisterAudioSessionNotification(IntPtr c); [PreserveSig] int UnregisterAudioSessionNotification(IntPtr c);
  [PreserveSig] int GetSessionIdentifier([MarshalAs(UnmanagedType.LPWStr)] out string s); [PreserveSig] int GetSessionInstanceIdentifier([MarshalAs(UnmanagedType.LPWStr)] out string s);
  [PreserveSig] int GetProcessId(out uint pid);
}
[ComImport, Guid("87CE5498-68D6-44E5-9215-6DA47EF883D8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface ISimpleAudioVolume { [PreserveSig] int SetMasterVolume(float l, IntPtr g); [PreserveSig] int GetMasterVolume(out float l); }
public static class Ducker {
  class Sess { public string Key, Ident, Name; public ISimpleAudioVolume Vol; }
  // mức cũ theo phiên đang chạy (thiết bị|phiên) và theo app (mã phiên ổn định, Windows nhớ âm lượng theo mã này)
  static Dictionary<string, float> orig = new Dictionary<string, float>();
  static Dictionary<string, float> saved = new Dictionary<string, float>();
  static string stateFile = Environment.GetEnvironmentVariable("BST_DUCK_STATE");
  static List<Sess> Sessions(string[] skip) {
    var list = new List<Sess>();
    var en = (IMMDeviceEnumerator)new MMDeviceEnumeratorCom();
    IMMDeviceCollection devs; if (en.EnumAudioEndpoints(0, 1, out devs) != 0) return list;
    uint n; devs.GetCount(out n);
    Guid iid = typeof(IAudioSessionManager2).GUID;
    for (uint i = 0; i < n; i++) {
      try {
        IMMDevice d; devs.Item(i, out d); object o; if (d.Activate(ref iid, 23, IntPtr.Zero, out o) != 0) continue;
        IAudioSessionEnumerator se; if (((IAudioSessionManager2)o).GetSessionEnumerator(out se) != 0) continue;
        int c; se.GetCount(out c);
        for (int k = 0; k < c; k++) {
          try {
            IAudioSessionControl2 s; se.GetSession(k, out s);
            uint pid; s.GetProcessId(out pid);
            if (pid == 0) continue; // âm báo hệ thống: để yên
            string name = ""; try { name = Process.GetProcessById((int)pid).ProcessName; } catch {}
            if (Array.IndexOf(skip, name.ToLowerInvariant()) >= 0) continue; // chính app này: giữ tiếng đọc
            string inst, ident; s.GetSessionInstanceIdentifier(out inst); s.GetSessionIdentifier(out ident);
            list.Add(new Sess { Key = i + "|" + inst, Ident = i + "|" + ident, Name = name, Vol = (ISimpleAudioVolume)s });
          } catch {}
        }
      } catch {}
    }
    return list;
  }
  static void Save() {
    if (string.IsNullOrEmpty(stateFile)) return;
    try {
      if (saved.Count == 0) { System.IO.File.Delete(stateFile); return; }
      var sb = new System.Text.StringBuilder();
      foreach (var kv in saved) sb.Append(kv.Key).Append('\t').Append(kv.Value.ToString(System.Globalization.CultureInfo.InvariantCulture)).Append('\n');
      System.IO.File.WriteAllText(stateFile, sb.ToString());
    } catch {}
  }
  static void Load() {
    if (string.IsNullOrEmpty(stateFile) || !System.IO.File.Exists(stateFile)) return;
    try {
      foreach (var line in System.IO.File.ReadAllLines(stateFile)) {
        int t = line.LastIndexOf('\t'); float v;
        if (t > 0 && float.TryParse(line.Substring(t + 1), System.Globalization.NumberStyles.Float, System.Globalization.CultureInfo.InvariantCulture, out v)) saved[line.Substring(0, t)] = v;
      }
    } catch {}
  }
  public static string Duck(float level, string skipCsv) {
    var skip = skipCsv.ToLowerInvariant().Split(',');
    int n = 0; bool changed = false;
    foreach (var s in Sessions(skip)) {
      float cur; s.Vol.GetMasterVolume(out cur);
      if (!orig.ContainsKey(s.Key)) orig[s.Key] = cur;
      if (!saved.ContainsKey(s.Ident)) { saved[s.Ident] = orig[s.Key]; changed = true; }
      float want = Math.Min(1f, orig[s.Key] * level);
      if (Math.Abs(cur - want) > 0.005f) s.Vol.SetMasterVolume(want, IntPtr.Zero);
      n++;
    }
    if (changed) Save(); // ghi ra đĩa trước: app bị tắt ngang thì lần mở sau vẫn trả lại được
    return "ducked " + n;
  }
  // Vòng nhận lệnh: đọc stdin ở luồng riêng, mỗi giây kiểm app (tiến trình cha) còn chạy không.
  // App tắt bình thường hay chết mà tiến trình này còn sống: trả âm lượng rồi thoát.
  // App bị tắt cả cây tiến trình (Task Manager): file trạng thái còn lại, lần mở app sau trả lại.
  public static void Run(string skipCsv, int parentPid) {
    Load();
    if (saved.Count > 0) Restore(skipCsv);
    var q = new System.Collections.Concurrent.BlockingCollection<string>();
    var rd = new System.Threading.Thread(() => { try { string x; while ((x = Console.In.ReadLine()) != null) q.Add(x); } catch {} q.Add(null); });
    rd.IsBackground = true; rd.Start();
    try {
      while (true) {
        string l;
        if (!q.TryTake(out l, 1000)) {
          bool alive = false; try { alive = !Process.GetProcessById(parentPid).HasExited; } catch {}
          if (!alive) break;
          continue;
        }
        if (l == null) break;
        string r = "";
        try {
          if (l.StartsWith("duck ")) r = Duck(float.Parse(l.Substring(5), System.Globalization.CultureInfo.InvariantCulture), skipCsv);
          else if (l == "list") r = List(skipCsv);
          else if (l == "restore") r = Restore(skipCsv);
        } catch (Exception e) { r = "err " + e.Message; }
        try { Console.Out.WriteLine(r); Console.Out.Flush(); } catch { break; }
      }
    } finally { try { Restore(skipCsv); } catch {} }
  }
  public static string List(string skipCsv) {
    var sb = new System.Text.StringBuilder();
    foreach (var s in Sessions(skipCsv.ToLowerInvariant().Split(','))) { float v; s.Vol.GetMasterVolume(out v); sb.Append(s.Name).Append('=').Append(v.ToString("0.00")).Append(' '); }
    return "list " + sb.ToString().Trim();
  }
  public static string Restore(string skipCsv) {
    var skip = skipCsv.ToLowerInvariant().Split(',');
    int n = 0;
    foreach (var s in Sessions(skip)) {
      float v;
      if (orig.TryGetValue(s.Key, out v) || saved.TryGetValue(s.Ident, out v)) { s.Vol.SetMasterVolume(Math.Min(1f, v), IntPtr.Zero); n++; }
    }
    orig.Clear(); saved.Clear(); Save();
    return "restored " + n;
  }
}
}`;

class Ducker {
  // stateFile: nơi ghi mức âm lượng cũ (trong thư mục dữ liệu của app)
  constructor(stateFile = '') {
    this.stateFile = stateFile;
    this.ps = null;
    this.level = 1;
    this.timer = null;
    // tiến trình của chính app (tiếng đọc bản dịch phát từ đây) không bị hạ
    this.skip = [path.basename(process.execPath, '.exe'), 'electron'].join(',');
  }

  // lần trước app bị tắt ngang lúc đang hạ tiếng thì còn file này: mở tiến trình nền để trả lại
  needsRestore() {
    try {
      return !!this.stateFile && fs.existsSync(this.stateFile);
    } catch {
      return false;
    }
  }

  start() {
    if (this.ps || process.platform !== 'win32') return;
    const script =
      "$ErrorActionPreference='Stop'\n" +
      "Add-Type -TypeDefinition @'\n" + CS + "\n'@\n" +
      '[BstDuck.Ducker]::Run($env:BST_DUCK_SKIP, [int]$env:BST_DUCK_PARENT)\n';
    this.ps = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], {
      windowsHide: true,
      env: { ...process.env, BST_DUCK_SKIP: this.skip, BST_DUCK_PARENT: String(process.pid), BST_DUCK_STATE: this.stateFile },
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    this.ps.stdout.setEncoding('utf8');
    this.ps.stdout.on('data', (d) => {
      if (process.env.CT_DUCK_LOG) console.log('[duck]', d.trim());
    });
    this.ps.on('exit', () => {
      this.ps = null;
    });
  }

  send(line) {
    try {
      this.ps?.stdin.write(line + '\n');
    } catch {}
  }

  // level 0..1: mức tiếng các app khác so với mức hiện tại của chúng (1 = trả về như cũ)
  set(level) {
    level = Math.max(0.05, Math.min(1, Number(level) || 1));
    this.level = level;
    clearInterval(this.timer);
    this.timer = null;
    if (level >= 1) {
      this.send('restore');
      return;
    }
    this.start();
    this.send('duck ' + level.toFixed(2));
    // app mở tiếng sau (vào cuộc gọi Teams sau khi bật) cũng được hạ
    this.timer = setInterval(() => this.send('duck ' + this.level.toFixed(2)), 2000);
  }

  stop() {
    clearInterval(this.timer);
    this.timer = null;
    if (!this.ps) return;
    this.send('restore');
    try {
      this.ps.stdin.end(); // tiến trình nền trả âm lượng rồi tự thoát
    } catch {}
  }
}

module.exports = { Ducker };
