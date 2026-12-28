using System;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;

// One owner, one unnamed Job, one trusted Node entry point. Never fall back
// to starting a worker outside the Job if a required Windows API fails.
internal static partial class Worker
{
    const int Failure = 125;
    const uint Infinite = 0xffffffff;
    const uint WaitTimeout = 258;
    const uint ActiveProcessLimit = 0x8, KillOnClose = 0x2000;
    const uint ExtendedStartupInfo = 0x80000, NoWindow = 0x08000000, UnicodeEnvironment = 0x400;
    const uint UseStdHandles = 0x100;
    const int JobList = 0x2000d, HandleList = 0x20002;

    static void Require(bool ok)
    {
        if (!ok) throw new InvalidOperationException();
    }

    static int Main(string[] args)
    {
        IntPtr owner = IntPtr.Zero, job = IntPtr.Zero;
        try
        {
            Require(args.Length >= 3 && args[0].Length == 1 && args[0][0] >= '1' && args[0][0] <= '8');
            IntPtr[] pipes = { GetStdHandle(-10), GetStdHandle(-11), GetStdHandle(-12) };
            owner = WatchOwner(pipes, args[1]);
            job = CreateJobObjectW(IntPtr.Zero, null);
            Require(job != IntPtr.Zero);
            var limits = new JobLimits();
            limits.Basic.Flags = ActiveProcessLimit | KillOnClose;
            limits.Basic.ActiveProcesses = (uint)(args[0][0] - '0');
            Require(SetInformationJobObject(job, 9, ref limits, Marshal.SizeOf(limits)));
            Require(WaitForSingleObject(owner, 0) == WaitTimeout);
            return Run(owner, job, pipes, args);
        }
        catch (Exception) { return Failure; }
        finally
        {
            if (job != IntPtr.Zero) CloseHandle(job);
            if (owner != IntPtr.Zero) CloseHandle(owner);
        }
    }

    // libuv creates the three pipes in the spawning Node process. Only wait
    // for that owner. No PID from the command line or from a worker is used.
    static IntPtr WatchOwner(IntPtr[] pipes, string node)
    {
        uint pid = 0;
        foreach (IntPtr pipe in pipes)
        {
            uint server;
            Require(GetNamedPipeServerProcessId(pipe, out server) && server != 0 && (pid == 0 || pid == server));
            pid = server;
        }
        const uint Synchronize = 0x100000, QueryLimitedInformation = 0x1000;
        IntPtr owner = OpenProcess(Synchronize | QueryLimitedInformation, false, pid);
        Require(owner != IntPtr.Zero);
        try
        {
            // Reject PID reuse if the original owner exited during startup.
            long parentCreated, created, exit, kernel, user;
            Require(GetProcessTimes(owner, out parentCreated, out exit, out kernel, out user));
            Require(GetProcessTimes(GetCurrentProcess(), out created, out exit, out kernel, out user));
            Require(parentCreated <= created);
            int size = 32768;
            var path = new StringBuilder(size);
            Require(QueryFullProcessImageNameW(owner, 0, path, ref size));
            Require(node.Length > 3 && node[1] == ':' && node[2] == '\\' &&
                String.Equals(Path.GetFileName(node), "node.exe", StringComparison.OrdinalIgnoreCase) &&
                String.Equals(path.ToString(), node, StringComparison.OrdinalIgnoreCase));
            return owner;
        }
        catch { CloseHandle(owner); throw; }
    }

    // Quote every token according to Windows CRT argv rules. A quote and a
    // closing delimiter both require doubling the preceding backslashes.
    static StringBuilder Command(string[] args)
    {
        var result = new StringBuilder();
        for (int i = 1; i < args.Length; i++)
        {
            if (i > 1) result.Append(' ');
            result.Append('"');
            int slashes = 0;
            foreach (char c in args[i])
            {
                if (c == '\\') { slashes++; continue; }
                result.Append('\\', c == '"' ? 2 * slashes + 1 : slashes).Append(c);
                slashes = 0;
            }
            result.Append('\\', 2 * slashes).Append('"');
        }
        Require(result.Length < 32767);
        return result;
    }

    static string WorkerEnvironment()
    {
        string system = Environment.GetEnvironmentVariable("SystemRoot");
        string temporary = Directory.GetCurrentDirectory();
        Require(!String.IsNullOrEmpty(system));
        return "SystemRoot=" + system + "\0TEMP=" + temporary + "\0TMP=" + temporary + "\0TMPDIR=" + temporary + "\0\0";
    }

    static ProcessInfo Start(IntPtr job, IntPtr[] pipes, string[] args)
    {
        var startup = new StartupInfo();
        startup.Size = Marshal.SizeOf(startup);
        startup.Flags = UseStdHandles;
        startup.Input = pipes[0];
        startup.Output = pipes[1];
        startup.Error = pipes[2];
        IntPtr values = IntPtr.Zero, size = IntPtr.Zero;
        bool initialized = false;
        var worker = new ProcessInfo();
        try
        {
            InitializeProcThreadAttributeList(IntPtr.Zero, 2, 0, ref size);
            Require(size.ToInt64() > 0);
            startup.Attributes = Marshal.AllocHGlobal(size);
            initialized = InitializeProcThreadAttributeList(startup.Attributes, 2, 0, ref size);
            Require(initialized);
            // Attribute values must remain valid until the list is deleted.
            values = Marshal.AllocHGlobal(4 * IntPtr.Size);
            Marshal.WriteIntPtr(values, job);
            IntPtr handles = IntPtr.Add(values, IntPtr.Size);
            Marshal.Copy(pipes, 0, handles, pipes.Length);
            Require(UpdateProcThreadAttribute(startup.Attributes, 0, (IntPtr)JobList, values,
                (IntPtr)IntPtr.Size, IntPtr.Zero, IntPtr.Zero));
            Require(UpdateProcThreadAttribute(startup.Attributes, 0, (IntPtr)HandleList, handles,
                (IntPtr)(pipes.Length * IntPtr.Size), IntPtr.Zero, IntPtr.Zero));
            Require(CreateProcessW(args[1], Command(args), IntPtr.Zero, IntPtr.Zero, true,
                ExtendedStartupInfo | NoWindow | UnicodeEnvironment, WorkerEnvironment(), null,
                ref startup, out worker));
            return worker;
        }
        finally
        {
            if (initialized) DeleteProcThreadAttributeList(startup.Attributes);
            Marshal.FreeHGlobal(startup.Attributes);
            Marshal.FreeHGlobal(values);
        }
    }

    static int Run(IntPtr owner, IntPtr job, IntPtr[] pipes, string[] args)
    {
        ProcessInfo worker = Start(job, pipes, args);
        try
        {
            Created(worker.Process, job);
            // Leave Node as the only holder of its end of each pipe. In
            // particular, an early stdout EOF must reach the RPC supervisor.
            foreach (IntPtr pipe in pipes) Require(CloseHandle(pipe));
            Require(CloseHandle(worker.Thread));
            var waits = new IntPtr[] { worker.Process, owner };
            Require(WaitForMultipleObjects(2, waits, false, Infinite) == 0);
            int code;
            Require(GetExitCodeProcess(worker.Process, out code));
            return code;
        }
        finally
        {
            CloseHandle(worker.Process);
        }
    }

    // No implementation or call survives in the shipping build.
    static partial void Created(IntPtr process, IntPtr job);
}
