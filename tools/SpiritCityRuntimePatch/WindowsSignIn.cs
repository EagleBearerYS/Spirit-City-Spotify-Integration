using System.Security.Cryptography;
using System.Text;

// The installed bridge exchanges one small record over anonymous pipes. Never put
// account data in process arguments, the environment, diagnostics or temporary files.
internal static class WindowsSignIn
{
    private static readonly byte[] Purpose = "Spirit Sync: Spotify credentials v1"u8.ToArray();

    internal static int Run(bool protect)
    {
        if (!OperatingSystem.IsWindows() || !Console.IsInputRedirected || !Console.IsOutputRedirected) return 1;
        try
        {
            var data = new byte[128 * 1024];
            int count = Console.OpenStandardInput().ReadAtLeast(data, data.Length, throwOnEndOfStream: false);
            if (count == 0 || count == data.Length) return 1;
            var output = protect
                ? Encoding.ASCII.GetBytes(Convert.ToBase64String(
                    ProtectedData.Protect(data[..count], Purpose, DataProtectionScope.CurrentUser)))
                : ProtectedData.Unprotect(Convert.FromBase64String(Encoding.ASCII.GetString(data, 0, count)),
                    Purpose, DataProtectionScope.CurrentUser);
            Console.OpenStandardOutput().Write(output);
            return 0;
        }
        catch (Exception ex) when (!protect && ex is CryptographicException or FormatException) { return 2; }
        catch { return 1; }
    }
}
