using System.IO.Compression;

// Build-time tool only. The installer never invokes a shell or a downloaded executable.
internal static class Compress
{
    private static void Main(string[] args)
    {
        ZipFile.CreateFromDirectory(args[0], args[1], CompressionLevel.Optimal, false);
    }
}
