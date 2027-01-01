using System;
using System.Text;
using System.Windows;

namespace SpiritSyncSetup;

internal static class Program
{
    [STAThread]
    private static int Main(string[] args)
    {
        if (args.Length == 0)
        {
            try { return new Application().Run(new MainWindow()); }
            catch (Exception ex)
            {
                MessageBox.Show(ex.GetBaseException().Message, "Spirit Sync Setup", MessageBoxButton.OK, MessageBoxImage.Error);
                return 1;
            }
        }

        // Every unattended operation requires an explicit installation target.
        try
        {
            var (operation, root, steam, sidecar) = Arguments(args);
            var result = Setup.RunAsync(operation, root, steam, sidecar).GetAwaiter().GetResult();
            var output = Encoding.UTF8.GetBytes(result + "\r\n");
            Console.OpenStandardOutput().Write(output, 0, output.Length);
            return 0;
        }
        catch (Exception ex)
        {
            var error = Encoding.UTF8.GetBytes(ex.GetBaseException().Message + "\r\n");
            Console.OpenStandardError().Write(error, 0, error.Length);
            return 1;
        }
    }

    internal static (Operation, string, bool, bool) Arguments(string[] args)
    {
        const string usage = "Use --status, --install, --disable or --uninstall followed by --game-root <folder> or --steam-root <folder>.";
        if (args.Length is not (3 or 4) || args[1] is not ("--game-root" or "--steam-root") ||
            args.Length == 4 && (args[0] != "--install" || args[3] != "--no-exe-replace"))
            throw new ArgumentException(usage);
        var operation = args[0] switch
        {
            "--status" => Operation.Status, "--install" => Operation.Install,
            "--disable" => Operation.Disable, "--uninstall" => Operation.Uninstall,
            _ => throw new ArgumentException(usage)
        };
        return (operation, Setup.LocalFolder(args[2]), args[1] == "--steam-root", args.Length == 4);
    }
}
