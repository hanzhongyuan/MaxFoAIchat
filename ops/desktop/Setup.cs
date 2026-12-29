using System;
using System.Collections.Generic;
using System.IO;
using System.IO.Compression;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Runtime.InteropServices.ComTypes;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using System.Windows.Forms;

// Windows x64, per-user install. No downloads, elevated privileges, post-install
// launch or application-data migrations. --verify never installs or shows a UI.
internal static class Setup
{
    private const string Product = "MaxFoAIchat";
#if CLOUD_PACKAGE || STANDALONE_PACKAGE
    private const string Folder = Build.AppId;
    private const string Display = Build.Label;
#else
    private const string Folder = Product;
    private const string Display = Product;
#endif
    private const string Receipt = ".maxfo-deployment";
    private const string Format = "MaxFoAIchat/1";
    private const string WorkerExe = @"resources\app\runtime\MaxFoWorker.exe";
    private const string WorkerStamp = @"resources\app\runtime\MaxFoWorker.sha256";
    private const long MaxExtractedBytes = 2000000000;
    private static readonly StringComparer Paths = StringComparer.OrdinalIgnoreCase;
    private static readonly string Local = Path.GetFullPath(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData));
    private static readonly string Programs = Path.Combine(Local, "Programs");
    private static readonly string Root = Path.Combine(Programs, Folder);
    private static readonly string Active = Path.Combine(Root, "current");
    private static readonly string Link = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.Programs), Display + ".lnk");

    [STAThread]
    private static int Main(string[] args)
    {
        bool verify = args.Length == 1 && args[0] == "--verify";
        bool uninstall = args.Length == 1 && args[0] == "--uninstall";
        if (args.Length != 0 && !verify && !uninstall) return 2;
        try
        {
            if (verify) { ReadPackage(null); return 0; }
            if (uninstall) { Uninstall(); return 0; }
            if (Confirm("为当前用户安装 " + Display + " " + Build.Version + "？\n\n" + Active +
                "\n\n请先在托盘退出协作台。升级前请另行备份数据。安装完成后需要手动打开协作台。"))
                Install();
            return 0;
        }
        catch (Exception e)
        {
            if (verify) Console.Error.WriteLine(e.Message);
            else MessageBox.Show(e.Message, "协作台安装未完成", MessageBoxButtons.OK, MessageBoxIcon.Warning);
            return 1;
        }
    }

    private static bool Confirm(string message)
    {
        return MessageBox.Show(message, Product, MessageBoxButtons.YesNo,
            MessageBoxIcon.Question, MessageBoxDefaultButton.Button2) == DialogResult.Yes;
    }

    private static void Check(bool valid, string error)
    {
        if (!valid) throw new InvalidDataException(error);
    }

    private static string Digest(Stream stream)
    {
        using (SHA256 hash = SHA256.Create())
            return BitConverter.ToString(hash.ComputeHash(stream)).Replace("-", "").ToLowerInvariant();
    }

    private static string SafeName(string input)
    {
        string name = input.Replace('/', '\\');
        Check(!String.IsNullOrEmpty(name) && !Path.IsPathRooted(name) &&
            !Paths.Equals(name, Receipt) && name.Length < 220, "包内文件名无效");
        foreach (string part in name.Split('\\'))
        {
            Check(part.Length != 0 && !part.EndsWith(".") && !part.EndsWith(" ") &&
                part.IndexOfAny(Path.GetInvalidFileNameChars()) < 0 &&
                !Regex.IsMatch(part, @"^(con|prn|aux|nul|lpt\d|com\d)(\.|$)", RegexOptions.IgnoreCase),
                "包内文件名无效");
        }
        return name;
    }

    private static void CheckPath(string directory)
    {
        string path = Path.GetFullPath(directory);
        Check(Paths.Equals(Local, path) || path.StartsWith(Local + "\\", StringComparison.OrdinalIgnoreCase),
            "安装位置超出本地用户目录");
        for (string p = path; !Paths.Equals(Local, p); p = Path.GetDirectoryName(p))
        {
            if (!Directory.Exists(p) && !File.Exists(p)) continue;
            Check((File.GetAttributes(p) & FileAttributes.ReparsePoint) == 0, "安装目录中包含链接，操作已停止");
        }
    }

    private static void ReadPackage(string staging)
    {
        HashSet<string> files = new HashSet<string>(Paths);
        List<string> journal = new List<string> { Format, Build.Version, Build.Digest };
        string workerDigest = null, workerStamp = null;
        long size = 0;
        using (Stream payload = Assembly.GetExecutingAssembly().GetManifestResourceStream("Payload.zip"))
        {
            Check(payload != null && Digest(payload) == Build.Digest, "安装包校验失败，请重新获取");
            payload.Position = 0;
            using (ZipArchive archive = new ZipArchive(payload, ZipArchiveMode.Read))
            {
                foreach (ZipArchiveEntry entry in archive.Entries)
                {
                    if (entry.Name.Length == 0 && entry.Length == 0) continue;
                    string file = SafeName(entry.FullName);
                    if (file.StartsWith(@"resources\app\runtime\", StringComparison.OrdinalIgnoreCase))
                        Check(entry.Length > 0, "运行时文件为空 " + file);
                    size = checked(size + entry.Length);
                    Check(size <= MaxExtractedBytes && files.Add(file) && files.Count <= 30000,
                        "包内文件重复或超过容量上限");
                    // Reject a mixed or incomplete worker runtime before switching
                    // directories, including when upgrading from a pre-job build.
                    if (Paths.Equals(file, WorkerExe))
                    {
                        Check(entry.Length <= 1024 * 1024, "工作进程管理程序大小无效");
                        using (Stream input = entry.Open()) workerDigest = Digest(input);
                        if (staging == null) continue;
                    }
                    if (Paths.Equals(file, WorkerStamp))
                    {
                        Check(entry.Length == 65, "工作进程管理程序摘要格式无效");
                        using (StreamReader input = new StreamReader(entry.Open(), Encoding.ASCII, false))
                            workerStamp = input.ReadToEnd();
                        if (staging == null) continue;
                    }
                    using (Stream input = entry.Open())
                    {
                        if (staging == null) { input.CopyTo(Stream.Null); continue; }
                        string target = Path.GetFullPath(Path.Combine(staging, file));
                        Check(target.StartsWith(staging + "\\", StringComparison.OrdinalIgnoreCase), "安装路径无效");
                        string parent = Path.GetDirectoryName(target);
                        CheckPath(parent);
                        Directory.CreateDirectory(parent);
                        CheckPath(parent);
                        using (FileStream output = new FileStream(target, FileMode.CreateNew, FileAccess.ReadWrite, FileShare.None))
                        {
                            input.CopyTo(output);
                            Check(entry.Length == output.Length, "文件不完整，请重新安装");
                            output.Position = 0;
                            journal.Add(Digest(output) + "  " + file);
                        }
                    }
                }
            }
        }
        foreach (string essential in new string[] { Product + ".exe", Product + ".ico",
            @"resources\app\desktop\main.cjs", @"resources\app\desktop\preload.cjs",
            @"resources\app\runtime\node.exe", @"resources\app\runtime\node.sha256", @"resources\app\runtime\LICENSE",
            WorkerExe, WorkerStamp, @"resources\app\src\kernel\rpc\launcher.ts", @"resources\app\src\kernel\rpc\worker-job.ts",
            @"resources\app\src\host\main.ts", @"resources\app\dist\index.html", @"resources\app\package.json" })
            Check(files.Contains(essential), "安装包缺少必要文件 " + essential);
        Check(workerStamp == workerDigest + "\n", "工作进程管理程序摘要不符，请重新获取完整安装包");
        if (staging != null)
        {
            using (StreamWriter writer = new StreamWriter(new FileStream(Path.Combine(staging, Receipt),
                FileMode.CreateNew, FileAccess.Write, FileShare.None), Encoding.UTF8))
                foreach (string line in journal) writer.WriteLine(line);
        }
    }

    private static string[] ReadReceipt(string directory)
    {
        CheckPath(directory);
        string path = Path.Combine(directory, Receipt);
        CheckPath(path);
        Check(File.Exists(path), "目标含有无法确认来源的文件，请先人工核对");
        string[] lines = File.ReadAllLines(path);
        Version version;
        Check(lines.Length > 3 && lines[0] == Format && Version.TryParse(lines[1], out version) &&
            Regex.IsMatch(lines[2], "^[0-9a-f]{64}$"), "现有安装格式不兼容");
        string executable = Path.Combine(directory, Product + ".exe");
        CheckPath(executable);
        using (File.Open(executable, FileMode.Open, FileAccess.ReadWrite, FileShare.None)) { }
        return lines;
    }

    private static void Install()
    {
        CheckPath(Root);
        Directory.CreateDirectory(Root);
        CheckPath(Active);
        bool replace = Directory.Exists(Active);
        if (replace)
        {
            string[] old = ReadReceipt(Active);
            Check(new Version(Build.Version) >= new Version(old[1]), "请勿直接回退程序版本，先核对数据兼容性");
        }
        else
        {
            // A power loss can leave the old directory safely renamed but no current
            // directory. Carry forward its version floor, even on the repair path.
            foreach (string backup in Directory.GetDirectories(Root))
            {
                if (!Regex.IsMatch(Path.GetFileName(backup), @"^previous-[a-f0-9]{32}$")) continue;
                string[] old = ReadReceipt(backup);
                Check(new Version(Build.Version) >= new Version(old[1]), "请用上一次安装的版本或更新版本修复");
            }
        }
        CheckShortcut();
        string id = Guid.NewGuid().ToString("N");
        string incoming = Path.Combine(Root, "incoming-" + id);
        string previous = Path.Combine(Root, "previous-" + id);
        CheckPath(incoming);
        CheckPath(previous);
        Check(!Directory.Exists(incoming) && !Directory.Exists(previous), "临时目录已被占用");
        Directory.CreateDirectory(incoming);
        ReadPackage(incoming);
        // Both moves stay inside the same verified installation root. A failed
        // publication restores the old program, never an older copy of user data.
        CheckPath(Active);
        CheckPath(incoming);
        CheckPath(previous);
        if (replace) Directory.Move(Active, previous);
        try
        {
            Directory.Move(incoming, Active);
            CreateShortcut();
        }
        catch
        {
            CheckPath(Active);
            CheckPath(incoming);
            CheckPath(previous);
            if (Directory.Exists(Active) && !Directory.Exists(incoming)) Directory.Move(Active, incoming);
            if (replace && !Directory.Exists(Active)) Directory.Move(previous, Active);
            throw;
        }
#if STANDALONE_PACKAGE
        string location = DesktopShortcut(false)
            ? "请双击桌面上的「" + Display + "」，也可以从开始菜单打开。"
            : "桌面同名入口已被占用或桌面不可写，请从开始菜单打开「" + Display + "」。";
        MessageBox.Show("安装完成。" + location + "\n\n保留此安装包可用于卸载。本机资料保存在独立目录。", Display);
#else
        MessageBox.Show("安装完成。请从开始菜单打开 " + Display + "。\n\n" +
            "保留此安装包可用于卸载。本地账号资料保存在独立目录。", Product);
#endif
    }

    private static void CheckShortcut()
    {
        if (!File.Exists(Link)) return;
        Check((File.GetAttributes(Link) & FileAttributes.ReparsePoint) == 0, "快捷方式指向无法确认的位置");
        IShellLink link = (IShellLink)new ShellLink();
        ((IPersistFile)link).Load(Link, 0);
        StringBuilder path = new StringBuilder(1024);
        link.GetPath(path, path.Capacity, IntPtr.Zero, 4);
        Check(Paths.Equals(path.ToString(), Path.Combine(Active, Product + ".exe")), "存在其他程序的同名快捷方式");
    }

    private static IShellLink ApplicationShortcut()
    {
        IShellLink link = (IShellLink)new ShellLink();
        link.SetPath(Path.Combine(Active, Product + ".exe"));
        link.SetWorkingDirectory(Active);
        link.SetIconLocation(Path.Combine(Active, Product + ".ico"), 0);
        return link;
    }

    private static void CreateShortcut()
    {
        ((IPersistFile)ApplicationShortcut()).Save(Link, true);
    }

#if STANDALONE_PACKAGE
    private static bool OwnDesktopShortcut(string path)
    {
        if ((File.GetAttributes(path) & FileAttributes.ReparsePoint) != 0) return false;
        IShellLink link = (IShellLink)new ShellLink();
        try
        {
            ((IPersistFile)link).Load(path, 0);
            StringBuilder value = new StringBuilder(1024);
            link.GetPath(value, value.Capacity, IntPtr.Zero, 4);
            if (!Paths.Equals(value.ToString(), Path.Combine(Active, Product + ".exe"))) return false;
            link.GetDescription(value.Clear(), value.Capacity);
            if (value.ToString() != Display) return false;
            link.GetWorkingDirectory(value.Clear(), value.Capacity);
            if (!Paths.Equals(value.ToString(), Active)) return false;
            link.GetArguments(value.Clear(), value.Capacity);
            return value.Length == 0;
        }
        finally { Marshal.ReleaseComObject(link); }
    }

    // Desktop is optional and can be redirected. Keep a user's existing link
    // intact, including a customized link to this program. Updates keep the
    // stable current\ target so an existing managed link never needs rewriting.
    private static bool DesktopShortcut(bool remove)
    {
        try
        {
            string desktop = Environment.GetFolderPath(Environment.SpecialFolder.DesktopDirectory);
            if (String.IsNullOrEmpty(desktop) || !Path.IsPathRooted(desktop)) return false;
            string destination = Path.Combine(desktop, Display + ".lnk");
            if (Directory.Exists(destination)) return false;
            if (File.Exists(destination))
            {
                if (!OwnDesktopShortcut(destination)) return false;
                if (remove) File.Delete(destination);
                return true;
            }
            if (remove) return true;

            // Save under a private name then publish without replacement, even
            // if another installer creates the destination while we are saving.
            string pending = Path.Combine(desktop, Guid.NewGuid().ToString("N") + ".lnk");
            using (File.Open(pending, FileMode.CreateNew, FileAccess.Write, FileShare.None)) { }
            try
            {
                IShellLink link = ApplicationShortcut();
                try
                {
                    link.SetDescription(Display);
                    ((IPersistFile)link).Save(pending, true);
                }
                finally { Marshal.ReleaseComObject(link); }
                File.Move(pending, destination);
                pending = null;
                return true;
            }
            finally { if (pending != null) File.Delete(pending); }
        }
        catch (IOException) { return false; }
        catch (UnauthorizedAccessException) { return false; }
        catch (COMException) { return false; }
        catch (System.Security.SecurityException) { return false; }
        catch (ArgumentException) { return false; }
    }
#endif

    private static void Uninstall()
    {
#if STANDALONE_PACKAGE
        if (!Confirm("卸载当前用户的「" + Display + "」？\n\n请先关闭开机启动并从托盘退出。\n将核对并移除程序文件及本安装创建的开始菜单和桌面快捷方式，保留本机数据和工作区。")) return;
#else
        if (!Confirm("卸载当前用户的协作台？\n\n请先关闭开机启动并从托盘退出。\n将核对并移除安装的程序文件及开始菜单快捷方式，保留本地数据和工作区。")) return;
#endif
        CheckPath(Root);
        CheckShortcut();
        List<string> files = new List<string>();
        HashSet<string> folders = new HashSet<string>(Paths);
        foreach (string dir in Directory.GetDirectories(Root))
        {
            if (!Paths.Equals(dir, Active) && !Regex.IsMatch(Path.GetFileName(dir), @"^previous-[a-f0-9]{32}$")) continue;
            string[] lines = ReadReceipt(dir);
            HashSet<string> targets = new HashSet<string>(Paths);
            for (int i = 3; i < lines.Length; ++i)
            {
                Check(lines[i].Length > 66, "安装记录不完整");
                string target = Path.GetFullPath(Path.Combine(dir, SafeName(lines[i].Substring(66))));
                CheckPath(target);
                Check(target.StartsWith(dir + "\\", StringComparison.OrdinalIgnoreCase) && targets.Add(target), "安装记录无效");
                using (Stream input = File.OpenRead(target))
                    Check(Digest(input) == lines[i].Substring(0, 64), "程序文件发生变动，已停止卸载以便核对");
                files.Add(target);
                for (string parent = Path.GetDirectoryName(target); !Paths.Equals(parent, dir); parent = Path.GetDirectoryName(parent))
                    folders.Add(parent);
            }
            files.Add(Path.Combine(dir, Receipt));
            folders.Add(dir);
        }
        Check(files.Count > 0, "未找到受管理的安装");
        foreach (string path in files) { CheckPath(path); File.Delete(path); }
        List<string> deepestFirst = new List<string>(folders);
        deepestFirst.Sort((a, b) => b.Length.CompareTo(a.Length));
        foreach (string dir in deepestFirst)
        {
            CheckPath(dir);
            if (Directory.GetFileSystemEntries(dir).Length == 0) Directory.Delete(dir, false);
        }
        CheckShortcut();
        if (File.Exists(Link)) File.Delete(Link);
#if STANDALONE_PACKAGE
        bool removed = DesktopShortcut(true);
        MessageBox.Show("已移除「" + Display + "」程序。本机数据和其他文件未删除。" +
            (removed ? "" : "\n桌面快捷方式无法核实或移除，已保留。"), Display);
#else
        MessageBox.Show("已移除协作台程序。用户数据和其他文件未删除。", Product);
#endif
    }

}

[ComImport, Guid("00021401-0000-0000-C000-000000000046")]
internal class ShellLink { }

[ComImport, Guid("000214F9-0000-0000-C000-000000000046"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
internal interface IShellLink
{
    void GetPath([Out, MarshalAs(UnmanagedType.LPWStr)] StringBuilder path, int max, IntPtr data, uint flags);
    void GetIDList(out IntPtr list);
    void SetIDList(IntPtr list);
    void GetDescription([Out, MarshalAs(UnmanagedType.LPWStr)] StringBuilder text, int max);
    void SetDescription([MarshalAs(UnmanagedType.LPWStr)] string text);
    void GetWorkingDirectory([Out, MarshalAs(UnmanagedType.LPWStr)] StringBuilder dir, int max);
    void SetWorkingDirectory([MarshalAs(UnmanagedType.LPWStr)] string dir);
    void GetArguments([Out, MarshalAs(UnmanagedType.LPWStr)] StringBuilder args, int max);
    void SetArguments([MarshalAs(UnmanagedType.LPWStr)] string args);
    void GetHotkey(out ushort hotkey);
    void SetHotkey(ushort hotkey);
    void GetShowCmd(out int show);
    void SetShowCmd(int show);
    void GetIconLocation([Out, MarshalAs(UnmanagedType.LPWStr)] StringBuilder icon, int max, out int index);
    void SetIconLocation([MarshalAs(UnmanagedType.LPWStr)] string icon, int index);
    void SetRelativePath([MarshalAs(UnmanagedType.LPWStr)] string path, uint reserved);
    void Resolve(IntPtr hwnd, uint flags);
    void SetPath([MarshalAs(UnmanagedType.LPWStr)] string path);
}
