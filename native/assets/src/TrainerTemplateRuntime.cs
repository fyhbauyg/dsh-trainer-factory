// TrainerTemplateRuntime.cs — 运行时配置版 CE 训练器模板（方案 A）
//
// 设计要点（对应 docs/NATIVE-SPEC.md 的 EXE 分支）：
//   * 这个 exe **不含任何 spec 字符串**：启动时读同目录同名 `<stem>.tfcfg`
//     （JSON，内容 = normalizeSpec() 的输出），按其中的 features 干活。
//   * 运行期零编译、零外部进程：只用 kernel32 的 ReadProcessMemory /
//     WriteProcessMemory / VirtualProtectEx / Toolhelp32 / RegisterHotKey。
//   * 只做一遍写入时立即退出（e2e 可控）；有 lock=true 或热键时才常驻。
//
// 仅构建期编译一次（见 ../build-template.ps1），产物入库为
// `native/assets/trainer-template.exe`，生成期只做「拷贝 + 写 tfcfg」。

using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Drawing;
using System.Windows.Forms;
using System.Threading;

namespace TrainerFactory.Runtime
{
    // ------------------------------------------------------------------
    // 极简 JSON（.NET Framework 4.0 没有 System.Text.Json，也不想引第三方）
    // ------------------------------------------------------------------
    internal static class Json
    {
        public static object Parse(string text)
        {
            int i = 0;
            object value = ParseValue(text, ref i);
            SkipWs(text, ref i);
            return value;
        }

        private static void SkipWs(string s, ref int i)
        {
            while (i < s.Length && (s[i] == ' ' || s[i] == '\t' || s[i] == '\r' || s[i] == '\n')) i++;
        }

        private static object ParseValue(string s, ref int i)
        {
            SkipWs(s, ref i);
            if (i >= s.Length) throw new FormatException("tfcfg: 意外的输入结束");
            char c = s[i];
            if (c == '{') return ParseObject(s, ref i);
            if (c == '[') return ParseArray(s, ref i);
            if (c == '"') return ParseString(s, ref i);
            if (c == 't') { Expect(s, ref i, "true"); return true; }
            if (c == 'f') { Expect(s, ref i, "false"); return false; }
            if (c == 'n') { Expect(s, ref i, "null"); return null; }
            return ParseNumber(s, ref i);
        }

        private static void Expect(string s, ref int i, string token)
        {
            if (i + token.Length > s.Length || s.Substring(i, token.Length) != token)
                throw new FormatException("tfcfg: 期望 " + token);
            i += token.Length;
        }

        private static Dictionary<string, object> ParseObject(string s, ref int i)
        {
            var map = new Dictionary<string, object>(StringComparer.Ordinal);
            i++; // {
            SkipWs(s, ref i);
            if (i < s.Length && s[i] == '}') { i++; return map; }
            while (true)
            {
                SkipWs(s, ref i);
                string key = ParseString(s, ref i);
                SkipWs(s, ref i);
                if (s[i] != ':') throw new FormatException("tfcfg: 期望 ':'");
                i++;
                map[key] = ParseValue(s, ref i);
                SkipWs(s, ref i);
                if (i < s.Length && s[i] == ',') { i++; continue; }
                if (i < s.Length && s[i] == '}') { i++; return map; }
                throw new FormatException("tfcfg: 对象未闭合");
            }
        }

        private static List<object> ParseArray(string s, ref int i)
        {
            var list = new List<object>();
            i++; // [
            SkipWs(s, ref i);
            if (i < s.Length && s[i] == ']') { i++; return list; }
            while (true)
            {
                list.Add(ParseValue(s, ref i));
                SkipWs(s, ref i);
                if (i < s.Length && s[i] == ',') { i++; continue; }
                if (i < s.Length && s[i] == ']') { i++; return list; }
                throw new FormatException("tfcfg: 数组未闭合");
            }
        }

        private static string ParseString(string s, ref int i)
        {
            if (s[i] != '"') throw new FormatException("tfcfg: 期望字符串");
            i++;
            var sb = new StringBuilder();
            while (i < s.Length)
            {
                char c = s[i++];
                if (c == '"') return sb.ToString();
                if (c != '\\') { sb.Append(c); continue; }
                if (i >= s.Length) break;
                char e = s[i++];
                switch (e)
                {
                    case '"': sb.Append('"'); break;
                    case '\\': sb.Append('\\'); break;
                    case '/': sb.Append('/'); break;
                    case 'b': sb.Append('\b'); break;
                    case 'f': sb.Append('\f'); break;
                    case 'n': sb.Append('\n'); break;
                    case 'r': sb.Append('\r'); break;
                    case 't': sb.Append('\t'); break;
                    case 'u':
                        sb.Append((char)Convert.ToInt32(s.Substring(i, 4), 16));
                        i += 4;
                        break;
                    default: throw new FormatException("tfcfg: 未知转义 " + e);
                }
            }
            throw new FormatException("tfcfg: 字符串未闭合");
        }

        private static object ParseNumber(string s, ref int i)
        {
            int start = i;
            while (i < s.Length && "+-0123456789.eE".IndexOf(s[i]) >= 0) i++;
            string text = s.Substring(start, i - start);
            double d;
            if (double.TryParse(text, NumberStyles.Float, CultureInfo.InvariantCulture, out d))
            {
                long l;
                if (text.IndexOf('.') < 0 && text.IndexOf('e') < 0 && text.IndexOf('E') < 0
                    && long.TryParse(text, NumberStyles.Integer, CultureInfo.InvariantCulture, out l))
                    return l;
                return d;
            }
            throw new FormatException("tfcfg: 非法数字 " + text);
        }

        // ---- 取值助手 ----------------------------------------------------
        public static Dictionary<string, object> Obj(object o)
        {
            return o as Dictionary<string, object> ?? new Dictionary<string, object>(StringComparer.Ordinal);
        }

        public static List<object> Arr(object o)
        {
            return o as List<object> ?? new List<object>();
        }

        public static string Str(Dictionary<string, object> o, string key, string fallback)
        {
            object v;
            if (o != null && o.TryGetValue(key, out v) && v != null) return v as string ?? Convert.ToString(v);
            return fallback;
        }

        public static bool Bool(Dictionary<string, object> o, string key, bool fallback)
        {
            object v;
            if (o != null && o.TryGetValue(key, out v) && v is bool) return (bool)v;
            return fallback;
        }

        public static long Int(Dictionary<string, object> o, string key, long fallback)
        {
            object v;
            if (o != null && o.TryGetValue(key, out v) && v != null)
            {
                if (v is long) return (long)v;
                if (v is double) return (long)(double)v;
                if (v is bool) return (bool)v ? 1 : 0;
                long parsed;
                if (long.TryParse(Convert.ToString(v), out parsed)) return parsed;
            }
            return fallback;
        }

        public static double Num(Dictionary<string, object> o, string key, double fallback)
        {
            object v;
            if (o != null && o.TryGetValue(key, out v) && v != null)
            {
                if (v is long) return (long)v;
                if (v is double) return (double)v;
                double parsed;
                if (double.TryParse(Convert.ToString(v), NumberStyles.Float,
                        CultureInfo.InvariantCulture, out parsed)) return parsed;
            }
            return fallback;
        }
    }

    // ------------------------------------------------------------------
    // Win32 绑定
    // ------------------------------------------------------------------
    internal static class Native
    {
        // 只要 VM_READ|VM_WRITE|VM_OPERATION|QUERY_INFORMATION。
        // 原来的 0x1F0FFF 含 PROCESS_CREATE_PROCESS / PROCESS_SUSPEND_RESUME 等高权位，
        // 普通令牌下 OpenProcess 直接 ERROR_ACCESS_DENIED(5)。
        public const int PROCESS_ALL_ACCESS = 0x0438;
        public const uint MEM_COMMIT = 0x1000;
        public const uint PAGE_GUARD = 0x100;
        public const uint PAGE_NOACCESS = 0x01;
        public const uint PAGE_EXECUTE_READWRITE = 0x40;
        public const uint PAGE_EXECUTE_READ = 0x20;
        public const uint PAGE_READWRITE = 0x04;
        public const uint PAGE_READONLY = 0x02;
        public const uint TH32CS_SNAPPROCESS = 0x00000002;
        public const uint TH32CS_SNAPMODULE = 0x00000008;
        public const uint TH32CS_SNAPMODULE32 = 0x00000010;

        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        public struct PROCESSENTRY32W
        {
            public uint dwSize;
            public uint cntUsage;
            public uint th32ProcessID;
            public IntPtr th32DefaultHeapID;
            public uint th32ModuleID;
            public uint cntThreads;
            public uint th32ParentProcessID;
            public int pcPriClassBase;
            public uint dwFlags;
            [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)]
            public string szExeFile;
        }

        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        public struct MODULEENTRY32W
        {
            public uint dwSize;
            public uint th32ModuleID;
            public uint th32ProcessID;
            public uint GlblcntUsage;
            public uint ProccntUsage;
            public IntPtr modBaseAddr;
            public uint modBaseSize;
            public IntPtr hModule;
            [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 256)]
            public string szModule;
            [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)]
            public string szExePath;
        }

        [StructLayout(LayoutKind.Sequential)]
        public struct MEMORY_BASIC_INFORMATION
        {
            public IntPtr BaseAddress;
            public IntPtr AllocationBase;
            public uint AllocationProtect;
            public IntPtr RegionSize;
            public uint State;
            public uint Protect;
            public uint Type;
        }

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern IntPtr OpenProcess(int access, bool inherit, uint pid);

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern bool CloseHandle(IntPtr handle);

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern bool ReadProcessMemory(IntPtr h, IntPtr addr, byte[] buf, IntPtr size, out IntPtr read);

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern bool WriteProcessMemory(IntPtr h, IntPtr addr, byte[] buf, IntPtr size, out IntPtr written);

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern bool VirtualProtectEx(IntPtr h, IntPtr addr, IntPtr size, uint newProtect, out uint oldProtect);

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern IntPtr CreateToolhelp32Snapshot(uint flags, uint pid);

        [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
        public static extern bool Process32FirstW(IntPtr snap, ref PROCESSENTRY32W entry);

        [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
        public static extern bool Process32NextW(IntPtr snap, ref PROCESSENTRY32W entry);

        [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
        public static extern bool Module32FirstW(IntPtr snap, ref MODULEENTRY32W entry);

        [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
        public static extern bool Module32NextW(IntPtr snap, ref MODULEENTRY32W entry);

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern IntPtr VirtualQueryEx(IntPtr h, IntPtr addr,
            out MEMORY_BASIC_INFORMATION info, IntPtr length);

        [DllImport("user32.dll", SetLastError = true)]
        public static extern bool RegisterHotKey(IntPtr hwnd, int id, uint modifiers, uint vk);

        [DllImport("user32.dll")]
        public static extern int GetMessage(out MSG msg, IntPtr hwnd, uint min, uint max);

        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        public static extern bool PeekMessageW(out MSG msg, IntPtr hwnd, uint min, uint max, uint remove);

        [DllImport("user32.dll")]
        public static extern bool UnregisterHotKey(IntPtr hwnd, int id);

        public const uint WM_HOTKEY = 0x0312;
        public const uint PM_REMOVE = 0x0001;

        [StructLayout(LayoutKind.Sequential)]
        public struct MSG
        {
            public IntPtr hwnd;
            public uint message;
            public IntPtr wParam;
            public IntPtr lParam;
            public uint time;
            public int ptX;
            public int ptY;
        }
    }

    // ------------------------------------------------------------------
    // 目标进程
    // ------------------------------------------------------------------
    internal sealed class Target : IDisposable
    {
        public IntPtr Handle;
        public uint Pid;
        public string ProcessName;
        internal static int LastManagedHits = -1;
        internal static string LastManagedErr = "";
        internal static int LastSnapCount = -1;
        internal static bool LastSnapFirst = false;
        internal static int LastAllCount = -1;
        internal static string LastAllSample = "";

        public static Target OpenPid(uint pid, string processName)
        {
            if (pid == 0) throw new InvalidOperationException("pid 不能为 0");
            IntPtr hh = Native.OpenProcess(Native.PROCESS_ALL_ACCESS, false, pid);
            if (hh == IntPtr.Zero) throw new InvalidOperationException("OpenProcess(pid=" + pid + ") 失败: " + Marshal.GetLastWin32Error());
            return new Target { Handle = hh, Pid = pid, ProcessName = processName };
        }

        public static Target Open(string processName)
        {
            uint pid = FindPid(processName);
            if (pid == 0)
                throw new InvalidOperationException("未找到进程 " + processName
                    + "（bitness=" + (IntPtr.Size * 8)
                    + " managedHits=" + LastManagedHits
                    + (LastManagedErr.Length > 0 ? " managedErr=" + LastManagedErr : "")
                    + " allCount=" + LastAllCount + " sample=[" + LastAllSample + "]"
                    + " snapFirst=" + LastSnapFirst + " snapCount=" + LastSnapCount + "）");
            IntPtr h = Native.OpenProcess(Native.PROCESS_ALL_ACCESS, false, pid);
            if (h == IntPtr.Zero) throw new InvalidOperationException("OpenProcess 失败: " + Marshal.GetLastWin32Error());
            return new Target { Handle = h, Pid = pid, ProcessName = processName };
        }

        /// <summary>
        /// 先用 System.Diagnostics.Process 找一个同名进程（不依赖手写结构体 marshalling），
        /// 找不到再退到 Toolhelp32 快照。tk-EXE-1：模板早期只走 Toolhelp32，
        /// 实测连 explorer.exe 都报“未找到进程”，故把托管 API 放在主路径。
        /// </summary>
        private static uint FindPid(string name)
        {
            string stem = name;
            if (stem.EndsWith(".exe", StringComparison.OrdinalIgnoreCase) && stem.Length > 4)
                stem = stem.Substring(0, stem.Length - 4);
            LastManagedHits = -1;
            LastManagedErr = "";
            try
            {
                var procs = System.Diagnostics.Process.GetProcessesByName(stem);
                LastManagedHits = procs == null ? 0 : procs.Length;
                if (procs != null)
                {
                    foreach (var p in procs)
                    {
                        if (p.Id > 0) return (uint)p.Id;
                    }
                }
            }
            catch (Exception ex) { LastManagedErr = ex.GetType().Name + ": " + ex.Message; }
            try
            {
                var all = System.Diagnostics.Process.GetProcesses();
                LastAllCount = all == null ? 0 : all.Length;
                int shown = 0;
                foreach (var q in all)
                {
                    if (shown >= 5) break;
                    LastAllSample += q.ProcessName + ",";
                    shown += 1;
                }
            }
            catch (Exception ex) { LastAllSample = "ERR " + ex.GetType().Name; }

            IntPtr snap = Native.CreateToolhelp32Snapshot(Native.TH32CS_SNAPPROCESS, 0);
            if (snap == new IntPtr(-1)) return 0;
            try
            {
                var entry = new Native.PROCESSENTRY32W();
                entry.dwSize = (uint)Marshal.SizeOf(typeof(Native.PROCESSENTRY32W));
                LastSnapFirst = Native.Process32FirstW(snap, ref entry);
                if (!LastSnapFirst) return 0;
                LastSnapCount = 0;
                do
                {
                    LastSnapCount += 1;
                    if (string.Equals(entry.szExeFile, name, StringComparison.OrdinalIgnoreCase))
                        return entry.th32ProcessID;
                } while (Native.Process32NextW(snap, ref entry));
            }
            finally
            {
                Native.CloseHandle(snap);
            }
            return 0;
        }

        public ulong ModuleBase(string moduleName)
        {
            // 主模块优先用托管 API（BaseAddress 直接可用），非主模块再扫模块快照
            try
            {
                var proc = System.Diagnostics.Process.GetProcessById((int)Pid);
                if (proc != null && proc.MainModule != null &&
                    string.Equals(proc.MainModule.ModuleName, moduleName, StringComparison.OrdinalIgnoreCase))
                    return (ulong)proc.MainModule.BaseAddress.ToInt64();
            }
            catch { /* 落到模块快照 */ }

            IntPtr snap = Native.CreateToolhelp32Snapshot(
                Native.TH32CS_SNAPMODULE | Native.TH32CS_SNAPMODULE32, Pid);
            if (snap == new IntPtr(-1)) throw new InvalidOperationException("模块快照失败");
            try
            {
                var entry = new Native.MODULEENTRY32W();
                entry.dwSize = (uint)Marshal.SizeOf(typeof(Native.MODULEENTRY32W));
                if (!Native.Module32FirstW(snap, ref entry)) throw new InvalidOperationException("Module32First 失败");
                do
                {
                    if (string.Equals(entry.szModule, moduleName, StringComparison.OrdinalIgnoreCase))
                        return (ulong)entry.modBaseAddr.ToInt64();
                } while (Native.Module32NextW(snap, ref entry));
            }
            finally
            {
                Native.CloseHandle(snap);
            }
            throw new InvalidOperationException("模块未找到: " + moduleName);
        }

        public byte[] Read(ulong address, int size)
        {
            var buf = new byte[size];
            IntPtr got;
            if (!Native.ReadProcessMemory(Handle, new IntPtr((long)address), buf, new IntPtr(size), out got))
                throw new InvalidOperationException("ReadProcessMemory 失败 @0x" + address.ToString("X"));
            return buf;
        }

        public ulong ReadPointer(ulong address)
        {
            return BitConverter.ToUInt64(Read(address, 8), 0);
        }

        /// <summary>读不到就返回 null（不抛），用于"写之前先确认这里真的是那个字段"。</summary>
        public byte[] TryRead(ulong address, int size)
        {
            if (address == 0) return null;
            var buf = new byte[size];
            IntPtr got;
            if (!Native.ReadProcessMemory(Handle, new IntPtr((long)address), buf, new IntPtr(size), out got))
                return null;
            if (got.ToInt64() != size) return null;
            return buf;
        }

        /// <summary>
        /// 写之前先读一遍同样宽度：读不到就跳过。
        /// 这条是"链正在被重建"时的刹车 —— 中间某一级可能还是非零垃圾值，
        /// 盲目写会把数据写到别的结构里去（实测能把游戏写崩）。
        /// </summary>
        public bool SafeWrite(ulong address, byte[] data)
        {
            if (TryRead(address, data.Length) == null) return false;
            Write(address, data);
            return true;
        }

        public void Write(ulong address, byte[] data)
        {
            uint old;
            Native.VirtualProtectEx(Handle, new IntPtr((long)address), new IntPtr(data.Length),
                Native.PAGE_EXECUTE_READWRITE, out old);
            IntPtr written;
            bool ok = Native.WriteProcessMemory(Handle, new IntPtr((long)address), data,
                new IntPtr(data.Length), out written);
            uint restore;
            Native.VirtualProtectEx(Handle, new IntPtr((long)address), new IntPtr(data.Length), old, out restore);
            if (!ok) throw new InvalidOperationException("WriteProcessMemory 失败 @0x" + address.ToString("X"));
        }

        public List<KeyValuePair<ulong, uint>> Regions()
        {
            var list = new List<KeyValuePair<ulong, uint>>();
            ulong address = 0x10000;
            long max = Environment.Is64BitProcess ? 0x7FFFFFFEFFFF : 0x7FFFFFFF;
            while (address < (ulong)max)
            {
                Native.MEMORY_BASIC_INFORMATION info;
                IntPtr got = Native.VirtualQueryEx(Handle, new IntPtr((long)address), out info,
                    new IntPtr(Marshal.SizeOf(typeof(Native.MEMORY_BASIC_INFORMATION))));
                if (got == IntPtr.Zero) break;
                ulong baseAddr = (ulong)info.BaseAddress.ToInt64();
                ulong size = (ulong)info.RegionSize.ToInt64();
                if (info.State == Native.MEM_COMMIT && (info.Protect & Native.PAGE_GUARD) == 0
                    && (info.Protect & Native.PAGE_NOACCESS) == 0)
                    list.Add(new KeyValuePair<ulong, uint>(baseAddr, (uint)size));
                if (size == 0) break;
                address = baseAddr + size;
            }
            return list;
        }

        public void Dispose()
        {
            if (Handle != IntPtr.Zero)
            {
                Native.CloseHandle(Handle);
                Handle = IntPtr.Zero;
            }
        }
    }

    // ------------------------------------------------------------------
    // 配置模型
    // ------------------------------------------------------------------
    internal sealed class FeatureConfig
    {
        public string Id;
        public string Name;
        public string SourceType;
        public string Aob;
        public int AobOffset;
        public string AobResult = "address";
        public int Ilen;
        public string Base;
        public List<long> Pointer = new List<long>();
        public long FieldOffset;
        public string GateWindow;
        public string PatchAddress;   // 代码补丁：'Module+0x…'
        public string PatchBytes;     // 替换成的 hex
        public string PatchOriginal;  // 原始 hex（用于还原/校验）
        public string PatchAob;       // AOB 模式（补丁地址每次进关会变时用）
        public int PatchAobOffset;
        public string Address;
        public string ValueType = "4bytes";
        public double Value;
        public bool Lock;
        public string HotkeyAction = "toggle";
        public List<long> HotkeyKeys = new List<long>();
        public bool Enabled = true;
        public int HotkeyId;
    }

    internal sealed class Config
    {
        public string ProcessName;
        public int LockPollMs = 200;
        public List<FeatureConfig> Features = new List<FeatureConfig>();

        public static Config Load(string path)
        {
            var root = Json.Obj(Json.Parse(File.ReadAllText(path, Encoding.UTF8)));
            var cfg = new Config { ProcessName = Json.Str(root, "processName", "Game.exe") };
            var settings = Json.Obj(root.ContainsKey("settings") ? root["settings"] : null);
            cfg.LockPollMs = (int)Json.Int(settings, "lockPollMs", 200);
            foreach (object raw in Json.Arr(root.ContainsKey("features") ? root["features"] : null))
            {
                var f = Json.Obj(raw);
                var src = Json.Obj(f.ContainsKey("source") ? f["source"] : null);
                var item = new FeatureConfig
                {
                    Id = Json.Str(f, "id", "feature"),
                    Name = Json.Str(f, "name", "feature"),
                    SourceType = Json.Str(src, "type", "absolute"),
                    Aob = Json.Str(src, "aob", null),
                    AobOffset = (int)Json.Int(src, "aobOffset", 0),
                    AobResult = Json.Str(src, "aobResult", "address"),
                    Ilen = (int)Json.Int(src, "ilen", 0),
                    ValueType = Json.Str(f, "valueType", "4bytes"),
                    Value = Json.Num(f, "value", 0),
                    Lock = Json.Bool(f, "lock", false),
                    HotkeyAction = Json.Str(f, "hotkeyAction", "toggle"),
                };
                if (src.ContainsKey("base")) item.Base = Json.Str(src, "base", null);
                if (src.ContainsKey("address")) item.Address = Json.Str(src, "address", null);
                if (src.ContainsKey("pointer"))
                    foreach (object off in Json.Arr(src["pointer"])) item.Pointer.Add(Convert.ToInt64(off));
                item.GateWindow = Json.Str(f, "gateWindow", null);
                item.PatchAddress = Json.Str(f, "patchAddress", null);
                item.PatchBytes = Json.Str(f, "patchBytes", null);
                item.PatchOriginal = Json.Str(f, "patchOriginal", null);
                item.PatchAob = Json.Str(f, "patchAob", null);
                item.PatchAobOffset = (int)Json.Int(f, "patchAobOffset", 0);
                if (src.ContainsKey("fieldOffset"))
                    item.FieldOffset = Convert.ToInt64(Json.Int(src, "fieldOffset", 0));
                foreach (object vk in Json.Arr(f.ContainsKey("hotkeyKeys") ? f["hotkeyKeys"] : null))
                    item.HotkeyKeys.Add(Convert.ToInt64(vk));
                cfg.Features.Add(item);
            }
            return cfg;
        }
    }

    // ------------------------------------------------------------------
    // 主程序
    // ------------------------------------------------------------------
    
    // ==================================================================
    // 关卡闸门：按「步骤 N」窗口是否存在判断当前在哪一关
    // ==================================================================
    internal static class WindowProbe
    {
        private delegate bool EnumProc(IntPtr hWnd, IntPtr lParam);

        [DllImport("user32.dll")]
        private static extern bool EnumWindows(EnumProc cb, IntPtr lParam);

        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        private static extern int GetWindowTextW(IntPtr h, StringBuilder sb, int max);

        [DllImport("user32.dll")]
        private static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);

        [DllImport("user32.dll")]
        private static extern bool IsWindowVisible(IntPtr h);

        /// <summary>目标进程里是否存在标题包含 sub 的可见顶层窗口。</summary>
        public static bool HasTitle(uint pid, string sub)
        {
            if (string.IsNullOrEmpty(sub)) return true;
            bool found = false;
            EnumProc cb = delegate(IntPtr h, IntPtr l)
            {
                uint p;
                GetWindowThreadProcessId(h, out p);
                if (p != pid || !IsWindowVisible(h)) return true;
                var sb = new StringBuilder(256);
                GetWindowTextW(h, sb, 256);
                string t = sb.ToString();
                if (t.Length > 0 && t.IndexOf(sub, StringComparison.OrdinalIgnoreCase) >= 0)
                {
                    found = true;
                    return false;
                }
                return true;
            };
            EnumWindows(cb, IntPtr.Zero);
            return found;
        }
    }

    // ==================================================================
    // 值编解码 + 指针链解析（基址 + 偏移）
    // ==================================================================
    internal static class Engine
    {
        public static byte[] Encode(string valueType, double value)
        {
            switch (valueType)
            {
                case "byte":
                case "1byte": return new byte[] { (byte)(long)value };
                case "2bytes": return BitConverter.GetBytes((short)(long)value);
                case "8bytes": return BitConverter.GetBytes((long)value);
                case "float": return BitConverter.GetBytes((float)value);
                case "double": return BitConverter.GetBytes(value);
                default: return BitConverter.GetBytes((int)(long)value);
            }
        }

        public static int SizeOf(string valueType)
        {
            switch (valueType)
            {
                case "byte":
                case "1byte": return 1;
                case "2bytes": return 2;
                case "8bytes":
                case "double": return 8;
                default: return 4;
            }
        }

        /// <summary>
        /// 解析一个 feature 的最终地址：
        ///   aob 命中 → 可选 rip-relative；
        ///   pointer → "模块+0x…"/绝对地址 起，逐级 *(a+off)，最后 +fieldOffset。
        /// </summary>
        public static ulong Resolve(Target target, FeatureConfig f, ref ulong moduleBase)
        {
            if (f.Aob != null)
            {
                if (moduleBase == 0) moduleBase = target.ModuleBase(target.ProcessName);
                ulong hit = ScanAob(target, moduleBase, f.Aob);
                ulong instr = hit + (ulong)f.AobOffset;
                if (f.AobResult == "rip-relative" || f.AobResult == "call-target")
                {
                    if (f.Ilen <= 0) throw new InvalidOperationException("aobResult=" + f.AobResult + " 需要 ilen");
                    byte[] dispBuf = target.TryRead(instr + (ulong)f.Ilen - 4, 4);
                    if (dispBuf == null) throw new InvalidOperationException("disp32 不可读");
                    int disp = BitConverter.ToInt32(dispBuf, 0);
                    return (ulong)((long)instr + f.Ilen + disp);
                }
                return instr;
            }
            ulong address = ParseBase(target, f.SourceType == "absolute" ? f.Address : f.Base);
            if (address == 0) throw new InvalidOperationException("feature " + f.Id + " 缺少 source.base/address");
            if (f.SourceType == "absolute") return address;
            foreach (long off in f.Pointer)
            {
                ulong p = target.ReadPointer(address + (ulong)off);
                if (p == 0) throw new InvalidOperationException("链中断 @" + Hex(address + (ulong)off));
                address = p;
            }
            if (f.FieldOffset != 0) address = (ulong)((long)address + f.FieldOffset);
            return address;
        }

        public static string Hex(ulong v) { return "0x" + v.ToString("X"); }

        public static ulong ParseBase(Target target, string text)
        {
            if (string.IsNullOrEmpty(text)) return 0;
            int plus = text.LastIndexOf('+');
            if (plus > 0)
            {
                string mod = text.Substring(0, plus);
                ulong off = ParseNumber(text.Substring(plus + 1));
                return target.ModuleBase(mod) + off;
            }
            return ParseNumber(text);
        }

        public static ulong ParseNumber(string text)
        {
            string t = text.Trim();
            if (t.StartsWith("0x", StringComparison.OrdinalIgnoreCase))
                return ulong.Parse(t.Substring(2), NumberStyles.HexNumber, CultureInfo.InvariantCulture);
            ulong dec;
            if (ulong.TryParse(t, NumberStyles.Integer, CultureInfo.InvariantCulture, out dec)) return dec;
            throw new InvalidOperationException("无法解析地址/偏移: " + text);
        }

        public static ulong ScanAob(Target target, ulong moduleBase, string pattern)
        {
            string[] tokens = pattern.Trim().Split(new char[] { ' ' }, StringSplitOptions.RemoveEmptyEntries);
            int[] want = new int[tokens.Length];
            for (int i = 0; i < tokens.Length; i += 1)
                want[i] = tokens[i] == "?" || tokens[i] == "??" ? -1 : int.Parse(tokens[i], NumberStyles.HexNumber, CultureInfo.InvariantCulture);
            const int chunk = 1 << 20;
            ulong end = moduleBase + 0x10000000UL;
            ulong addr = moduleBase;
            while (addr < end)
            {
                byte[] buf = target.TryRead(addr, chunk);
                if (buf == null) { addr += (ulong)chunk; continue; }
                for (int i = 0; i + want.Length <= buf.Length; i += 1)
                {
                    bool okAll = true;
                    for (int k = 0; k < want.Length; k += 1)
                    {
                        if (want[k] >= 0 && buf[i + k] != want[k]) { okAll = false; break; }
                    }
                    if (okAll) return addr + (ulong)i;
                }
                addr += (ulong)(chunk - want.Length);
            }
            throw new InvalidOperationException("AOB 未命中: " + pattern);
        }
    }

    // ==================================================================
    // 主程序：加载 <stem>.tfcfg，打开窗口
    // ==================================================================
    internal static class Program
    {
        internal static string LogPath = null;

        internal static void Log(string line)
        {
            try
            {
                if (LogPath == null) return;
                File.AppendAllText(LogPath, DateTime.Now.ToString("HH:mm:ss.fff") + " " + line + Environment.NewLine, Encoding.UTF8);
            }
            catch { }
        }

        [STAThread]
        private static int Main(string[] args)
        {
            string exePath = System.Reflection.Assembly.GetExecutingAssembly().Location;
            string cfgPath = Path.ChangeExtension(exePath, ".tfcfg");
            LogPath = Path.ChangeExtension(exePath, ".log");

            uint forcedPid = 0;
            bool headless = false;
            for (int i = 0; i < args.Length; i += 1)
            {
                if (args[i] == "--pid" && i + 1 < args.Length) uint.TryParse(args[i + 1], out forcedPid);
                else if (args[i] == "--headless") headless = true;
                else if (args[i] == "--print-config-path") { Log("cfg=" + cfgPath); return 0; }
            }

            if (!File.Exists(cfgPath)) { Log("tfcfg 缺失: " + cfgPath); return 2; }
            Config cfg;
            try { cfg = Config.Load(cfgPath); }
            catch (Exception ex) { Log("tfcfg 解析失败: " + ex.Message); return 2; }
            Log("start cfg=" + cfgPath + " features=" + cfg.Features.Count + (forcedPid != 0 ? " pid=" + forcedPid : ""));

            bool resident = false;
            foreach (FeatureConfig f in cfg.Features)
            {
                if (f.Lock || f.HotkeyKeys.Count > 0) { resident = true; break; }
            }
            if (headless || !resident)
            {
                Program.Log("mode=once (no lock / no hotkey)");
                return Headless.Run(cfg, forcedPid);
            }

            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);
            Application.Run(new TrainerForm(cfg, forcedPid));
            return 0;
        }
    }

    // ==================================================================
    // 无界面模式（--headless）：给脚本/自动化用，输出 JSON
    // ==================================================================
    internal static class Headless
    {
        public static int Run(Config cfg, uint forcedPid)
        {
            try
            {
                using (Target target = forcedPid != 0 ? Target.OpenPid(forcedPid, cfg.ProcessName) : Target.Open(cfg.ProcessName))
                {
                    ulong moduleBase = 0;
                    var applied = new List<string>();
                    foreach (FeatureConfig f in cfg.Features)
                    {
                        ulong address = Engine.Resolve(target, f, ref moduleBase);
                        byte[] data = Engine.Encode(f.ValueType, f.Value);
                        bool ok = target.SafeWrite(address, data);
                        applied.Add("{\"id\":\"" + f.Id + "\",\"address\":\"" + Engine.Hex(address) + "\",\"written\":" + (ok ? "true" : "false") + "}");
                        Program.Log("headless " + f.Id + " @ " + Engine.Hex(address) + " write=" + ok);
                    }
                    Console.WriteLine("{\"ok\":true,\"applied\":[" + string.Join(",", applied.ToArray()) + "]}");
                    return 0;
                }
            }
            catch (Exception ex)
            {
                Program.Log("headless fatal " + ex.Message);
                Console.Error.WriteLine("{\"ok\":false,\"error\":\"" + ex.Message.Replace("\"", "'") + "\"}");
                return 3;
            }
        }
    }

    // ==================================================================
    // 训练器窗口：快捷键 | 功能列表，进程信息，状态栏（风灵月影式布局）
    // ==================================================================
    internal sealed class TrainerForm : Form
    {
        private const int WM_HOTKEY = 0x0312;
        private const int VK_END = 0x23;
        private const int HOTKEY_CANCEL_ALL = 9001;

        private sealed class Row
        {
            public FeatureConfig F;
            public Label Hot;
            public Label Dot;
            public Label Name;
        }

        private readonly Config cfg;
        private readonly uint forcedPid;
        private Target target;
        private readonly System.Windows.Forms.Timer poll = new System.Windows.Forms.Timer();
        private readonly List<Row> rows = new List<Row>();
        private readonly Dictionary<string, ulong> stableAddr = new Dictionary<string, ulong>();
        private readonly Dictionary<string, int> stableCount = new Dictionary<string, int>();
        private readonly List<int> registered = new List<int>();
        private Label lblTitle;
        private Label lblStatus;
        private Label lblPid;
        private Label lblHint;
        private Label lblZh;
        private Label lblTw;
        private Label lblEn;
        private bool english;
        private string hotkeyState = "游戏没有运行，修改器待机中";
        private int lastAttachLogAt;

        public TrainerForm(Config cfg, uint forcedPid)
        {
            this.cfg = cfg;
            this.forcedPid = forcedPid;

            string game = cfg.ProcessName;
            if (game.EndsWith(".exe", StringComparison.OrdinalIgnoreCase)) game = game.Substring(0, game.Length - 4);

            Text = "《" + game + "》 " + cfg.Features.Count + " 项修改器 —— trainer-factory";
            FormBorderStyle = FormBorderStyle.FixedSingle;
            MaximizeBox = false;
            StartPosition = FormStartPosition.CenterScreen;
            BackColor = Color.FromArgb(24, 24, 24);
            ForeColor = Color.FromArgb(232, 232, 232);
            Font = new Font("Microsoft YaHei UI", 9f);
            int height = 150 + cfg.Features.Count * 26 + 96;
            ClientSize = new Size(640, height);

            BuildHeader(game);
            BuildList();
            BuildFooter();

            poll.Interval = Math.Max(50, cfg.LockPollMs);
            poll.Tick += delegate { OnTick(); };
            Shown += delegate { TryAttach(); poll.Start(); };
            FormClosed += delegate { poll.Stop(); RestorePatches(); ReleaseAll(); };
        }

        // ---------------- UI ----------------
        private void BuildHeader(string game)
        {
            var bar = new Panel();
            bar.SetBounds(0, 0, ClientSize.Width, 52);
            bar.BackColor = Color.FromArgb(34, 34, 36);
            Controls.Add(bar);

            lblTitle = new Label();
            lblTitle.Text = "《" + game + "》 " + cfg.Features.Count + " 项修改器";
            lblTitle.Font = new Font("Microsoft YaHei UI", 12f, FontStyle.Bold);
            lblTitle.ForeColor = Color.FromArgb(230, 193, 90);
            lblTitle.SetBounds(14, 14, 380, 26);
            bar.Controls.Add(lblTitle);

            lblZh = LangLabel(bar, "简体", 430);
            lblTw = LangLabel(bar, "繁体", 476);
            lblEn = LangLabel(bar, "English", 522);
            lblZh.ForeColor = Color.FromArgb(230, 193, 90);

            var close = new Label();
            close.Text = "✕";
            close.ForeColor = Color.FromArgb(200, 200, 200);
            close.SetBounds(598, 14, 24, 24);
            close.Cursor = Cursors.Hand;
            close.Click += delegate { Close(); };
            bar.Controls.Add(close);

            lblZh.Click += delegate { SetLang(false); };
            lblTw.Click += delegate { SetLang(false); };
            lblEn.Click += delegate { SetLang(true); };
        }

        private Label LangLabel(Control parent, string text, int x)
        {
            var l = new Label();
            l.Text = text;
            l.AutoSize = true;
            l.ForeColor = Color.FromArgb(170, 170, 170);
            l.Cursor = Cursors.Hand;
            l.Location = new Point(x, 17);
            parent.Controls.Add(l);
            return l;
        }

        private void BuildList()
        {
            var hk = new Label();
            hk.Text = "快捷键";
            hk.SetBounds(18, 66, 90, 20);
            hk.ForeColor = Color.FromArgb(160, 160, 160);
            Controls.Add(hk);

            var fn = new Label();
            fn.Text = "功能列表";
            fn.SetBounds(170, 66, 200, 20);
            fn.ForeColor = Color.FromArgb(160, 160, 160);
            Controls.Add(fn);

            var line = new Panel();
            line.SetBounds(14, 88, ClientSize.Width - 28, 1);
            line.BackColor = Color.FromArgb(56, 56, 60);
            Controls.Add(line);

            int y = 96;
            int idx = 0;
            foreach (FeatureConfig f in cfg.Features)
            {
                var row = new Row();
                row.F = f;

                row.Hot = new Label();
                row.Hot.Text = HotkeyText(f, idx);
                row.Hot.SetBounds(18, y, 130, 22);
                row.Hot.ForeColor = Color.FromArgb(120, 190, 240);
                Controls.Add(row.Hot);

                row.Dot = new Label();
                row.Dot.Text = f.Enabled ? "●" : "○";
                row.Dot.SetBounds(152, y - 1, 18, 22);
                row.Dot.ForeColor = f.Enabled ? Color.FromArgb(76, 175, 80) : Color.FromArgb(110, 110, 110);
                Controls.Add(row.Dot);

                row.Name = new Label();
                row.Name.Text = f.Name;
                row.Name.SetBounds(172, y, ClientSize.Width - 200, 22);
                row.Name.ForeColor = f.Enabled ? Color.FromArgb(235, 235, 235) : Color.FromArgb(150, 150, 150);
                Controls.Add(row.Name);

                rows.Add(row);
                y += 26;
                idx += 1;
            }
        }

        private void BuildFooter()
        {
            int y = ClientSize.Height - 84;

            var line = new Panel();
            line.SetBounds(14, y - 8, ClientSize.Width - 28, 1);
            line.BackColor = Color.FromArgb(56, 56, 60);
            Controls.Add(line);

            lblPid = new Label();
            lblPid.SetBounds(16, y, 460, 20);
            lblPid.ForeColor = Color.FromArgb(190, 190, 190);
            lblPid.Text = "游戏进程名: " + cfg.ProcessName + "    进程ID: -";
            Controls.Add(lblPid);

            var cancel = new Label();
            cancel.Text = "END  取消全部";
            cancel.SetBounds(490, y, 140, 20);
            cancel.ForeColor = Color.FromArgb(230, 193, 90);
            cancel.Cursor = Cursors.Hand;
            cancel.Click += delegate { CancelAll(); };
            Controls.Add(cancel);

            lblStatus = new Label();
            lblStatus.SetBounds(16, y + 26, ClientSize.Width - 32, 20);
            lblStatus.ForeColor = Color.FromArgb(200, 200, 120);
            lblStatus.Text = "★ " + hotkeyState;
            Controls.Add(lblStatus);

            lblHint = new Label();
            lblHint.SetBounds(16, y + 48, ClientSize.Width - 32, 20);
            lblHint.ForeColor = Color.FromArgb(120, 120, 120);
            lblHint.Text = "本程序由 dsh-trainer-factory 生成 · 修改器窗口需保持运行 · 详细日志见同名 .log";
            Controls.Add(lblHint);
        }

        private void SetLang(bool toEnglish)
        {
            english = toEnglish;
            lblZh.ForeColor = english ? Color.FromArgb(170, 170, 170) : Color.FromArgb(230, 193, 90);
            lblTw.ForeColor = Color.FromArgb(170, 170, 170);
            lblEn.ForeColor = english ? Color.FromArgb(230, 193, 90) : Color.FromArgb(170, 170, 170);
            lblHint.Text = english
                ? "Generated by dsh-trainer-factory · keep this window open · see the .log next to the exe"
                : "本程序由 dsh-trainer-factory 生成 · 修改器窗口需保持运行 · 详细日志见同名 .log";
            RefreshStatus();
        }

        private string HotkeyText(FeatureConfig f, int index)
        {
            int vk = PickVk(f, index);
            if (vk == 0) return "—";
            return (english ? "Num " : "数字键 ") + KeyName(vk);
        }

        private string KeyName(int vk)
        {
            if (vk >= 0x30 && vk <= 0x39) return ((char)vk).ToString();
            if (vk >= 0x41 && vk <= 0x5A) return ((char)vk).ToString();
            if (vk >= 0x70 && vk <= 0x87) return "F" + (vk - 0x6F);
            if (vk == VK_END) return "END";
            return "0x" + vk.ToString("X");
        }

        /// <summary>spec 里给了 hotkey 就用它，否则按序号自动分配 数字键 1..9,0。</summary>
        private int PickVk(FeatureConfig f, int index)
        {
            foreach (long k in f.HotkeyKeys)
            {
                int v = (int)k;
                if (v != 16 && v != 17 && v != 18) return v;
            }
            return 0;
        }

        private uint PickMods(FeatureConfig f)
        {
            uint mods = 0;
            foreach (long k in f.HotkeyKeys)
            {
                if (k == 17) mods |= 0x0002;
                else if (k == 16) mods |= 0x0004;
                else if (k == 18) mods |= 0x0001;
            }
            return mods;
        }

        // ---------------- 热键 ----------------
        protected override void OnHandleCreated(EventArgs e)
        {
            base.OnHandleCreated(e);
        }

        private void RegisterHotkeys()
        {
            int id = 1;
            int index = 0;
            foreach (Row r in rows)
            {
                int vk = PickVk(r.F, index);
                index += 1;
                if (vk == 0) continue;
                if (Native.RegisterHotKey(Handle, id, PickMods(r.F), (uint)vk))
                {
                    r.F.HotkeyId = id;
                    registered.Add(id);
                    id += 1;
                }
                else
                {
                    Program.Log("热键注册失败 vk=0x" + vk.ToString("X") + " feature=" + r.F.Id);
                }
            }
            if (Native.RegisterHotKey(Handle, HOTKEY_CANCEL_ALL, 0, VK_END)) registered.Add(HOTKEY_CANCEL_ALL);
        }

        private void ReleaseAll()
        {
            foreach (int id in registered) Native.UnregisterHotKey(Handle, id);
            registered.Clear();
            if (target != null) { try { target.Dispose(); } catch { } target = null; }
        }

        protected override void WndProc(ref Message m)
        {
            if (m.Msg == WM_HOTKEY)
            {
                OnHotkey(m.WParam.ToInt32());
                return;
            }
            base.WndProc(ref m);
        }

        private void OnHotkey(int id)
        {
            if (id == HOTKEY_CANCEL_ALL) { CancelAll(); return; }
            foreach (Row r in rows)
            {
                if (r.F.HotkeyId != id) continue;
                if (target == null) { SetStatus("游戏没有运行，先启动 " + cfg.ProcessName); return; }
                if (r.F.HotkeyAction == "set")
                {
                    WriteOnce(r.F);
                    SetStatus(r.F.Name + " → 已写入 " + r.F.Value);
                }
                else
                {
                    r.F.Enabled = !r.F.Enabled;
                    ApplyRowState(r);
                    if (r.F.Enabled && r.F.Lock) WriteOnce(r.F);
                    SetStatus(r.F.Name + (r.F.Enabled ? " 已开启" : " 已关闭"));
                }
                return;
            }
        }

        private void CancelAll()
        {
            foreach (Row r in rows)
            {
                if (r.F.HotkeyAction == "set") continue;
                r.F.Enabled = false;
                ApplyRowState(r);
            }
            SetStatus("已取消全部功能");
        }

        private void ApplyRowState(Row r)
        {
            bool on = r.F.Enabled;
            r.Dot.Text = on ? "●" : "○";
            r.Dot.ForeColor = on ? Color.FromArgb(76, 175, 80) : Color.FromArgb(110, 110, 110);
            r.Name.ForeColor = on ? Color.FromArgb(235, 235, 235) : Color.FromArgb(150, 150, 150);
        }

        // ---------------- 连接 / 轮询 ----------------
        private void TryAttach()
        {
            if (target != null) return;
            try
            {
                target = forcedPid != 0 ? Target.OpenPid(forcedPid, cfg.ProcessName) : Target.Open(cfg.ProcessName);
            }
            catch (Exception ex)
            {
                SetStatus("游戏没有运行，修改器待机中");
                // 轮询很密（默认 50ms），同一条"还没启动"只每 3 秒记一次，避免日志被刷爆
                if (Environment.TickCount - lastAttachLogAt > 3000)
                {
                    lastAttachLogAt = Environment.TickCount;
                    Program.Log("attach-wait " + ex.Message);
                }
                return;
            }
            Program.Log("attached pid=" + target.Pid);
            lblPid.Text = "游戏进程名: " + cfg.ProcessName + "    进程ID: " + target.Pid;
            ulong moduleBase = 0;
            foreach (Row r in rows)
            {
                if (!r.F.Enabled) continue;
                if (!GateOk(r)) { Program.Log("gate-skip " + r.F.Id + " (不在 " + r.F.GateWindow + ")"); continue; }
                try
                {
                    ulong a = Engine.Resolve(target, r.F, ref moduleBase);
                    if (!target.SafeWrite(a, Engine.Encode(r.F.ValueType, r.F.Value)))
                        Program.Log("initial-skip " + r.F.Id + " @ " + Engine.Hex(a));
                }
                catch (Exception ex)
                {
                    // 当前游戏状态下这条链根本解析不出来（不在那一关/还没进游戏）：
                    // 把功能置灰并如实说明，而不是假装开着。
                    Program.Log("initial-resolve-skip " + r.F.Id + ": " + ex.Message);
                    r.F.Enabled = false;
                    ApplyRowState(r);
                }
            }
            foreach (Row r in rows)
            {
                if (!r.F.Enabled) continue;
                if (!GateOk(r)) continue;
                ApplyPatch(r.F);
            }
            RegisterHotkeys();
            SetStatus("已连接到 " + cfg.ProcessName + " (PID " + target.Pid + ")  按数字键开关功能");
        }

        private void OnTick()
        {
            if (target == null)
            {
                TryAttach();
                return;
            }
            if (!IsAlive())
            {
                Program.Log("target exited");
                ReleaseAll();
                lblPid.Text = "游戏进程名: " + cfg.ProcessName + "    进程ID: -";
                foreach (Row r in rows) { r.F.Enabled = false; ApplyRowState(r); }
                SetStatus("游戏已退出，修改器待机中");
                return;
            }
            ulong moduleBase = 0;
            foreach (Row r in rows)
            {
                if (!r.F.Enabled || !r.F.Lock) continue;
                if (!GateOk(r)) continue;
                ulong live;
                try { live = Engine.Resolve(target, r.F, ref moduleBase); }
                catch (Exception ex)
                {
                    Program.Log("resolve-skip " + r.F.Id + ": " + ex.Message);
                    continue;
                }
                ulong prev;
                int streak;
                if (stableAddr.TryGetValue(r.F.Id, out prev) && prev == live) streak = stableCount[r.F.Id] + 1;
                else streak = 1;
                stableAddr[r.F.Id] = live;
                stableCount[r.F.Id] = streak;
                if (streak < 2)
                {
                    Program.Log("debounce " + r.F.Id + " @ " + Engine.Hex(live));
                    continue;
                }
                if (!target.SafeWrite(live, Engine.Encode(r.F.ValueType, r.F.Value)))
                {
                    Program.Log("write-skip " + r.F.Id + " @ " + Engine.Hex(live) + " 不可读");
                }
            }
        }

        private bool IsAlive()
        {
            try
            {
                var p = System.Diagnostics.Process.GetProcessById((int)target.Pid);
                return p != null && !p.HasExited;
            }
            catch { return false; }
        }

        private readonly List<KeyValuePair<ulong, byte[]>> patched = new List<KeyValuePair<ulong, byte[]>>();

        private static byte[] HexBytes(string hex)
        {
            if (string.IsNullOrEmpty(hex)) return null;
            string t = hex.Replace(" ", "").Replace("0x", "");
            if (t.Length % 2 != 0) return null;
            var buf = new byte[t.Length / 2];
            for (int i = 0; i < buf.Length; i++) buf[i] = Convert.ToByte(t.Substring(i * 2, 2), 16);
            return buf;
        }

        /// <summary>应用代码补丁（等价 CE 的"替换成 NOP"）。写前用 patchOriginal 校验，避免打错位置。</summary>
        private bool ApplyPatch(FeatureConfig f)
        {
            if (string.IsNullOrEmpty(f.PatchBytes)) return false;
            // AOB 模式：补丁点每次进关可能搬家，先扫模式再打
            if (!string.IsNullOrEmpty(f.PatchAob) && string.IsNullOrEmpty(f.PatchAddress))
            {
                ulong hit;
                try
                {
                    ulong modBase = target.ModuleBase(target.ProcessName);
                    hit = Engine.ScanAob(target, modBase, f.PatchAob) + (ulong)Math.Abs(f.PatchAobOffset);
                }
                catch (Exception ex) { Program.Log("patch-aob-miss " + f.Id + ": " + ex.Message); return false; }
                f.PatchAddress = Engine.Hex(hit);
                Program.Log("patch-aob " + f.Id + " -> " + f.PatchAddress);
            }
            if (string.IsNullOrEmpty(f.PatchAddress)) return false;
            byte[] want = HexBytes(f.PatchBytes);
            byte[] orig = HexBytes(f.PatchOriginal);
            if (want == null) return false;
            ulong addr;
            try { addr = Engine.ParseBase(target, f.PatchAddress); }
            catch (Exception ex) { Program.Log("patch-addr-fail " + f.Id + ": " + ex.Message); return false; }
            byte[] now = target.TryRead(addr, want.Length);
            if (now == null) { Program.Log("patch-unreadable " + f.Id + " @ " + Engine.Hex(addr)); return false; }
            if (orig != null && !BytesEqual(now, orig))
            {
                if (BytesEqual(now, want)) return true;   // 已经是补丁态
                Program.Log("patch-mismatch " + f.Id + " @ " + Engine.Hex(addr) + " 实际 " + ToHex(now));
                return false;
            }
            target.Write(addr, want);
            patched.Add(new KeyValuePair<ulong, byte[]>(addr, orig ?? now));
            Program.Log("patched " + f.Id + " @ " + Engine.Hex(addr) + " " + ToHex(now) + " -> " + ToHex(want));
            return true;
        }

        private void RestorePatches()
        {
            foreach (var kv in patched)
            {
                try { target.Write(kv.Key, kv.Value); Program.Log("patch-restored @ " + Engine.Hex(kv.Key)); }
                catch { }
            }
            patched.Clear();
        }

        private static bool BytesEqual(byte[] a, byte[] b)
        {
            if (a == null || b == null || a.Length != b.Length) return false;
            for (int i = 0; i < a.Length; i++) if (a[i] != b[i]) return false;
            return true;
        }

        private static string ToHex(byte[] b)
        {
            if (b == null) return "";
            var sb = new StringBuilder(b.Length * 2);
            foreach (byte x in b) sb.Append(x.ToString("X2"));
            return sb.ToString();
        }

        private bool GateOk(Row r) { return GateOk(r.F); }

        private bool GateOk(FeatureConfig f)
        {
            if (target == null) return false;
            if (string.IsNullOrEmpty(f.GateWindow)) return true;
            return WindowProbe.HasTitle(target.Pid, f.GateWindow);
        }

        private void WriteOnce(FeatureConfig f)
        {
            if (target == null) return;
            if (!GateOk(f)) { Program.Log("gate-skip " + f.Id); return; }
            try
            {
                ulong moduleBase = 0;
                ulong a = Engine.Resolve(target, f, ref moduleBase);
                bool ok = target.SafeWrite(a, Engine.Encode(f.ValueType, f.Value));
                Program.Log("write-once " + f.Id + " @ " + Engine.Hex(a) + " ok=" + ok);
            }
            catch (Exception ex)
            {
                Program.Log("write-once-fail " + f.Id + ": " + ex.Message);
            }
        }

        private void SetStatus(string text)
        {
            hotkeyState = text;
            RefreshStatus();
        }

        private void RefreshStatus()
        {
            lblStatus.Text = "★ " + hotkeyState;
        }
    }

}
