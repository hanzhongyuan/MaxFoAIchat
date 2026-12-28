using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.IO;
using System.Runtime.InteropServices;

// Win32 resource compiler for the primary application icon in the staged
// Electron executable. Other resource groups, locales and manifests stay as-is.
internal static class Brand
{
    private const string Library = "kernel32.dll";
    private static readonly IntPtr Icon = new IntPtr(3), Group = new IntPtr(14);
    private delegate bool NameCallback(IntPtr module, IntPtr type, IntPtr name, IntPtr data);
    private delegate bool LangCallback(IntPtr module, IntPtr type, IntPtr name, ushort lang, IntPtr data);
    [DllImport(Library, CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern IntPtr LoadLibraryEx(string file, IntPtr reserved, uint flags);
    [DllImport(Library)] private static extern bool FreeLibrary(IntPtr module);
    [DllImport(Library, CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool EnumResourceNames(IntPtr module, IntPtr type, NameCallback callback, IntPtr data);
    [DllImport(Library, CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool EnumResourceLanguages(IntPtr module, IntPtr type, IntPtr name, LangCallback callback, IntPtr data);
    [DllImport(Library, CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern IntPtr BeginUpdateResource(string file, bool deleteExisting);
    [DllImport(Library, CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool UpdateResource(IntPtr edit, IntPtr type, IntPtr name, ushort language, byte[] bytes, uint size);
    [DllImport(Library, CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool EndUpdateResource(IntPtr edit, bool discard);

    private static void Check(bool ok)
    {
        if (!ok) throw new Win32Exception(Marshal.GetLastWin32Error());
    }

    public static void Main(string[] args)
    {
        string target = args[0];
        byte[] ico = File.ReadAllBytes(args[1]);
        int frames = BitConverter.ToUInt16(ico, 4);
        if (Path.GetFileName(target) != "MaxFoAIchat.exe" || frames < 1 || frames > 16 ||
            BitConverter.ToUInt32(ico, 0) != 0x10000) throw new InvalidDataException();
        var languages = new List<ushort>();
        var used = new HashSet<long>();
        IntPtr first = IntPtr.Zero;
        IntPtr module = LoadLibraryEx(target, IntPtr.Zero, 2); // LOAD_LIBRARY_AS_DATAFILE
        Check(module != IntPtr.Zero);
        try
        {
            Check(EnumResourceNames(module, Icon, (m, type, name, p) => { used.Add(name.ToInt64()); return true; }, IntPtr.Zero));
            Check(EnumResourceNames(module, Group, (m, type, name, p) => {
                if (first == IntPtr.Zero) first = name;
                return true;
            }, IntPtr.Zero));
            if (first.ToInt64() < 1 || first.ToInt64() > ushort.MaxValue) throw new InvalidDataException();
            Check(EnumResourceLanguages(module, Group, first, (m, t, n, lang, p) => {
                languages.Add(lang);
                return true;
            }, IntPtr.Zero));
        }
        finally { FreeLibrary(module); }
        IntPtr edit = BeginUpdateResource(target, false);
        Check(edit != IntPtr.Zero);
        bool discard = true;
        try
        {
            byte[] group = new byte[6 + 14 * frames];
            Array.Copy(ico, group, 6);
            ushort id = 0;
            for (int i = 0; i < frames; i++)
            {
                do { id = checked((ushort)(id + 1)); } while (used.Contains(id));
                int entry = 6 + i * 16;
                int length = BitConverter.ToInt32(ico, entry + 8);
                int start = BitConverter.ToInt32(ico, entry + 12);
                byte[] image = new byte[length];
                Array.Copy(ico, start, image, 0, length);
                Array.Copy(ico, entry, group, 6 + i * 14, 12);
                Array.Copy(BitConverter.GetBytes(id), 0, group, 18 + i * 14, 2);
                foreach (ushort lang in languages)
                    Check(UpdateResource(edit, Icon, new IntPtr(id), lang, image, (uint)length));
            }
            foreach (ushort lang in languages)
                Check(UpdateResource(edit, Group, first, lang, group, (uint)group.Length));
            discard = false;
        }
        finally { Check(EndUpdateResource(edit, discard)); }
    }
}
