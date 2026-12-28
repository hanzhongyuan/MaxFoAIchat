using System;
using System.Runtime.InteropServices;
using System.Text;

// Compiled only for the creation-time test into its own temporary directory.
internal static partial class Worker
{
    [DllImport(Kernel)] static extern bool IsProcessInJob(IntPtr process, IntPtr job, out bool member);
    [DllImport(Kernel)] static extern bool GetHandleInformation(IntPtr handle, out uint flags);

    static partial void Created(IntPtr process, IntPtr job)
    {
        bool member;
        uint flags;
        const uint Inheritable = 1;
        Require(IsProcessInJob(process, job, out member) && member);
        Require(GetHandleInformation(job, out flags) && (flags & Inheritable) == 0);
        var marker = Encoding.ASCII.GetBytes("created-in-job\n");
        var output = Console.OpenStandardError();
        output.Write(marker, 0, marker.Length);
        output.Flush();
        // Never advance past the CreateProcess boundary. The test interrupts
        // this helper here. The Node fixture has its own independent timeout.
        WaitForSingleObject(process, 10000);
        throw new InvalidOperationException();
    }
}
