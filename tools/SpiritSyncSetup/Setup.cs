using System;
using System.Diagnostics;
using System.IO;
using System.IO.Compression;
using System.Linq;
using System.Reflection;
using System.Runtime.Serialization;
using System.Runtime.Serialization.Json;
using System.Security.AccessControl;
using System.Security.Cryptography;
using System.Security.Principal;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading.Tasks;

namespace SpiritSyncSetup;

internal enum Operation { Status, Install, Disable, Uninstall }

[DataContract]
internal sealed class Installation
{
    [DataMember(Name = "root", IsRequired = true)] public string Root { get; set; } = "";
    [DataMember(Name = "installed", IsRequired = true)] public bool Installed { get; set; }
    [DataMember(Name = "stock")] public bool Stock { get; set; }
    [DataMember(Name = "sidecar")] public bool Sidecar { get; set; }
    [DataMember(Name = "version")] public string? Version { get; set; }
    [DataMember(Name = "build")] public string? GameBuild { get; set; }
}

internal static class Setup
{
    private static readonly Assembly App = typeof(Setup).Assembly;
    internal static readonly Version Version = new(App.GetName().Version.ToString(3));

    internal static T Parse<T>(string data)
    {
        using var stream = new MemoryStream(Encoding.UTF8.GetBytes(data));
        return (T)new DataContractJsonSerializer(typeof(T)).ReadObject(stream);
    }

    internal static string LocalFolder(string path)
    {
        if (string.IsNullOrWhiteSpace(path) || !Regex.IsMatch(path, @"^[a-zA-Z]:[\\/]") ||
            path.IndexOfAny(Path.GetInvalidPathChars()) >= 0 || path.IndexOf(':', 2) >= 0)
            throw new ArgumentException("Choose a local folder with an absolute drive path.");
        var result = Path.GetFullPath(path).TrimEnd('\\');
        if (result.Length <= 2) throw new ArgumentException("Please choose the game folder.");
        return result;
    }

    internal static async Task<Installation> FindAsync(string? root = null) =>
        Parse<Installation>(await RunAsync(Operation.Status, root));

    // Nothing beside the downloaded EXE (including .env, tokens or scripts) is trusted.
    // Status and removal only need tiny scripts, even on a nearly full drive.
    internal static Task<string> RunAsync(Operation action, string? folder, bool steam = false, bool sidecar = false,
        IProgress<string>? progress = null) => Task.Run(() =>
    {
        if (folder == null && action != Operation.Status)
            throw new ArgumentException("Select the game folder before making changes.");
        var root = folder == null ? null : LocalFolder(folder);
        var temp = LocalFolder(Path.GetTempPath());
        var work = Path.Combine(temp, "SpiritSync-" + Guid.NewGuid().ToString("N"));
        var access = new DirectorySecurity();
        access.SetAccessRuleProtection(true, false);
        access.AddAccessRule(new FileSystemAccessRule(WindowsIdentity.GetCurrent().User,
            FileSystemRights.FullControl, InheritanceFlags.ContainerInherit | InheritanceFlags.ObjectInherit,
            PropagationFlags.None, AccessControlType.Allow));
        Directory.CreateDirectory(work, access);
        try
        {
            var scripts = Directory.CreateDirectory(Path.Combine(work, "scripts")).FullName;
            if (action == Operation.Install)
            {
                progress?.Report("Checking the installer…");
                using var data = Resource("Payload.zip");
                var expected = App.GetCustomAttributes<AssemblyMetadataAttribute>()
                    .Single(a => a.Key == "PayloadSha256").Value;
                Validate(data, expected);
                progress?.Report("Unpacking Spirit Sync…");
                Extract(data, work);
            }
            else
            {
                WriteScript(scripts, "spirit-sync-install-common.ps1");
                if (action != Operation.Status) WriteScript(scripts, "uninstall-spirit-sync-launcher.ps1");
            }
            WriteScript(scripts, "Setup.ps1");
            progress?.Report(action switch
            {
                Operation.Install => "Checking your game and installing files…",
                Operation.Uninstall => "Checking files and restoring the Steam launcher…",
                Operation.Disable => "Restoring the Steam launcher…",
                _ => "Finding Spirit City…"
            });
            return RunScript(scripts, action, root, steam, sidecar, progress);
        }
        finally
        {
            // Never retry a completed install because temporary files were held by a scanner.
            try
            {
                if (Path.GetDirectoryName(Path.GetFullPath(work)) == temp &&
                    (File.GetAttributes(work) & FileAttributes.ReparsePoint) == 0)
                    Directory.Delete(work, true);
            }
            catch (IOException) { }
            catch (UnauthorizedAccessException) { }
        }
    });

    private static Stream Resource(string name) => App.GetManifestResourceStream(name)
        ?? throw new InvalidDataException("Incomplete setup. Download SpiritSyncSetup.exe from the GitHub release.");

    private static void WriteScript(string folder, string name)
    {
        using var data = Resource(name);
        using var output = File.Open(Path.Combine(folder, name), FileMode.CreateNew, FileAccess.Write, FileShare.None);
        data.CopyTo(output);
    }

    internal static void Validate(Stream data, string expected)
    {
        using var sha = SHA256.Create();
        string hash = BitConverter.ToString(sha.ComputeHash(data)).Replace("-", "");
        if (!hash.Equals(expected, StringComparison.OrdinalIgnoreCase))
            throw new InvalidDataException("The installer is damaged. Download SpiritSyncSetup.exe again.");
        data.Position = 0;
    }

    internal static void Extract(Stream data, string work)
    {
        using var archive = new ZipArchive(data, ZipArchiveMode.Read, leaveOpen: true);
        string parent = Path.GetFullPath(work).TrimEnd('\\') + "\\";
        foreach (var item in archive.Entries)
        {
            if (item.FullName.IndexOf(':') >= 0 || Path.IsPathRooted(item.FullName) ||
                item.FullName.Split('/', '\\').Any(part => part == ".."))
                throw new InvalidDataException("Invalid package path.");
            string path = Path.GetFullPath(Path.Combine(parent, item.FullName));
            if (!path.StartsWith(parent, StringComparison.OrdinalIgnoreCase))
                throw new InvalidDataException("Invalid package folder.");
            if (string.IsNullOrEmpty(Path.GetFileName(path))) continue;
            Directory.CreateDirectory(Path.GetDirectoryName(path));
            using var input = item.Open();
            using var output = File.Open(path, FileMode.CreateNew, FileAccess.Write, FileShare.None);
            input.CopyTo(output);
        }
    }

    internal static string Warnings(string output)
    {
        const string marker = "SetupWarning: ";
        return string.Join(Environment.NewLine, output.Split('\n').Where(s => s.StartsWith(marker, StringComparison.Ordinal))
            .Select(s => s.Substring(marker.Length).Trim()).Distinct());
    }

    private static string RunScript(string scripts, Operation action, string? folder, bool steam, bool sidecar,
        IProgress<string>? progress)
    {
        // Script name, switches and version are fixed. A selected path cannot contain a quote
        // or end with a separator. No command string is evaluated by PowerShell.
        var powershell = Path.Combine(Environment.SystemDirectory, @"WindowsPowerShell\v1.0");
        string args = "-NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File .\\Setup.ps1" +
            $" -Action {action} -SetupVersion {Version}";
        if (folder != null) args += (steam ? " -SteamRoot " : " -GameRoot ") + "\"" + folder + "\"";
        if (sidecar) args += " -Sidecar";
        var start = new ProcessStartInfo(Path.Combine(powershell, "powershell.exe"), args)
        {
            WorkingDirectory = scripts, CreateNoWindow = true, UseShellExecute = false,
            RedirectStandardOutput = true, RedirectStandardError = true,
            StandardOutputEncoding = Encoding.UTF8, StandardErrorEncoding = Encoding.UTF8
        };
        start.EnvironmentVariables["PSModulePath"] = Path.Combine(powershell, "Modules");
        using var child = Process.Start(start) ?? throw new IOException("Windows PowerShell could not start.");
        var error = child.StandardError.ReadToEndAsync();
        var output = new StringBuilder();
        while (child.StandardOutput.ReadLine() is { } line)
        {
            if (line.StartsWith("Checked ") || line.StartsWith("Verifying ") || line.StartsWith("Verification complete."))
                progress?.Report(line);
            output.AppendLine(line);
        }
        child.WaitForExit();
        var result = output.ToString().Trim();
        if (child.ExitCode != 0 || !string.IsNullOrWhiteSpace(error.Result))
        {
            var problem = string.IsNullOrWhiteSpace(error.Result)
                ? "Setup stopped. Close the game and check the selected folder." : error.Result.Trim();
            throw new IOException((problem + Environment.NewLine + Warnings(result)).Trim());
        }
        return result;
    }
}
