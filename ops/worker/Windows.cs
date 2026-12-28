using System;
using System.Runtime.InteropServices;
using System.Text;

internal static partial class Worker
{
    const string Kernel = "kernel32.dll";

    [StructLayout(LayoutKind.Sequential)]
    struct BasicLimits
    {
        public long ProcessTime, JobTime;
        public uint Flags;
        public UIntPtr MinWorkingSet, MaxWorkingSet;
        public uint ActiveProcesses;
        public UIntPtr Affinity;
        public uint Priority, Scheduling;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct JobLimits
    {
        public BasicLimits Basic;
        public ulong ReadOps, WriteOps, OtherOps, ReadBytes, WriteBytes, OtherBytes;
        public UIntPtr ProcessMemory, JobMemory, PeakProcessMemory, PeakJobMemory;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct StartupInfo // STARTUPINFOEXW
    {
        public int Size;
        public IntPtr Reserved, Desktop, Title;
        public uint X, Y, Width, Height, XChars, YChars, Fill, Flags;
        public ushort ShowWindow, ReservedBytes;
        public IntPtr Reserved2, Input, Output, Error;
        public IntPtr Attributes;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct ProcessInfo
    {
        public IntPtr Process, Thread;
        public uint ProcessId, ThreadId;
    }

    [DllImport(Kernel)] static extern IntPtr GetStdHandle(int number);
    [DllImport(Kernel)] static extern bool GetNamedPipeServerProcessId(IntPtr pipe, out uint pid);
    [DllImport(Kernel)] static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);
    [DllImport(Kernel)] static extern IntPtr GetCurrentProcess();
    [DllImport(Kernel)] static extern bool GetProcessTimes(IntPtr process, out long created,
        out long exit, out long kernel, out long user);
    [DllImport(Kernel, CharSet = CharSet.Unicode, ExactSpelling = true)]
    static extern bool QueryFullProcessImageNameW(IntPtr process, int flags, StringBuilder path, ref int size);
    [DllImport(Kernel, CharSet = CharSet.Unicode, ExactSpelling = true)]
    static extern IntPtr CreateJobObjectW(IntPtr security, string name);
    [DllImport(Kernel)] static extern bool SetInformationJobObject(IntPtr job, int type,
        ref JobLimits limits, int length);
    [DllImport(Kernel)] static extern bool InitializeProcThreadAttributeList(IntPtr list,
        int count, int flags, ref IntPtr size);
    [DllImport(Kernel)] static extern bool UpdateProcThreadAttribute(IntPtr list, int flags,
        IntPtr kind, IntPtr value, IntPtr size, IntPtr previous, IntPtr returned);
    [DllImport(Kernel)] static extern void DeleteProcThreadAttributeList(IntPtr list);
    [DllImport(Kernel, CharSet = CharSet.Unicode, ExactSpelling = true)]
    static extern bool CreateProcessW(string executable, StringBuilder command,
        IntPtr processSecurity, IntPtr threadSecurity, bool inherit, uint flags, string environment,
        string cwd, ref StartupInfo startup, out ProcessInfo process);
    [DllImport(Kernel)] static extern uint WaitForSingleObject(IntPtr handle, uint timeout);
    [DllImport(Kernel)] static extern uint WaitForMultipleObjects(uint count, IntPtr[] handles,
        bool all, uint timeout);
    [DllImport(Kernel)] static extern bool GetExitCodeProcess(IntPtr process, out int code);
    [DllImport(Kernel)] static extern bool CloseHandle(IntPtr handle);
}
