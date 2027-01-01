using System;
using System.IO;
using System.IO.Compression;
using System.Text;
using System.Windows;
using System.Windows.Media;
using System.Windows.Media.Imaging;
using SpiritSyncSetup;

internal static class TestSetup
{
    private static int count;
    private static void Check(bool ok, string name)
    {
        if (!ok) throw new Exception("Failed: " + name);
        count++;
    }

    private static void Reject(Action action, string name)
    {
        try { action(); }
        catch { Check(true, name); return; }
        throw new Exception("Expected rejection: " + name);
    }

    [STAThread]
    public static void Main(string[] args)
    {
        if (args.Length == 1 && args[0] == "--check-github")
        {
            var latest = Updates.LatestAsync().GetAwaiter().GetResult();
            Console.WriteLine($"Stable release on GitHub: {latest}. Current setup: {Setup.Version}.");
            return;
        }
        var root = @"C:\Steam Library\steamapps\common\Spirit City Lofi Sessions";
        Check(Program.Arguments(["--install", "--game-root", root, "--no-exe-replace"]) ==
            (Operation.Install, root, false, true), "sidecar");
        Check(Program.Arguments(["--uninstall", "--steam-root", root]) ==
            (Operation.Uninstall, root, true, false), "explicit uninstall");
        Reject(() => Program.Arguments(["--uninstall"]), "implicit target");
        Reject(() => Program.Arguments(["--disable", "--game-root", root, "--no-exe-replace"]), "invalid switch");
        Reject(() => Program.Arguments(["--install", "--game-root", "."]), "relative directory");
        foreach (var bad in new[] { @"C:\", @"\\server\game", @"\\?\C:\game", @"D:\game:stream", "C:\\foo\" -bad" })
            Reject(() => Setup.LocalFolder(bad), "local folder");
        Check(Setup.LocalFolder(@"D:\Musique & études\月\") == @"D:\Musique & études\月", "Unicode path");
        var sample = @"{""tag_name"":""v0.10.1"",""prerelease"":false,""draft"":false,""browser_download_url"":""https://untrusted.invalid/""}";
        Check(Updates.Parse(sample) > new Version(0, 9, 9), "numeric stable release");
        Reject(() => Updates.Parse(sample.Replace("false", "true")), "nonfinal release");
        Reject(() => Updates.Parse("{}"), "incomplete release");
        foreach (var tag in new[] { "v1", "v2.0.0-dev", "v1.2.3.4", "1.2.3/abc", "01.2.3", "v1.0.2 " })
            Reject(() => Updates.Parse(sample.Replace("v0.10.1", tag)), "invalid version");
        Reject(() => Updates.Open("https://untrusted.invalid"), "non-project link");
        var data = new MemoryStream(Encoding.ASCII.GetBytes("abc"));
        Setup.Validate(data, "BA7816BF8F01CFEA414140DE5DAE2223B00361A396177A9CB410FF61F20015AD");
        Check(data.Position == 0, "validated stream can be read again");
        Reject(() => Setup.Validate(data, "bad"), "changed payload");
        foreach (var path in new[] { "../bad", "x/../file", @"..\bad", @"D:\unsafe", @"\\server\share", "file:data" })
        {
            using var archive = new MemoryStream();
            using (var writer = new ZipArchive(archive, ZipArchiveMode.Create, true)) writer.CreateEntry(path);
            archive.Position = 0;
            Reject(() => Setup.Extract(archive, Path.GetTempPath()), "unsafe archive entry");
        }

        // Lay out the actual XAML in memory. No game, desktop automation, network or Steam discovery.
        var app = new Application();
        var window = new MainWindow(false);
        var state = new Installation { Root = root, Stock = true };
        window.ShowInstallation(state);
        Check((string)window.Primary.Content == "Install" && window.Remove.Visibility == Visibility.Collapsed, "first run");
        Render(window, "install", args);
        state.Installed = true;
        state.Stock = false;
        state.Version = "0.2.2";
        window.ShowInstallation(state);
        Check(window.Heading.Text == "Update Spirit Sync" &&
            window.Remove.Visibility == Visibility.Visible, "upgrade available");
        Render(window, "upgrade", args);
        window.Remove.RaiseEvent(new RoutedEventArgs(System.Windows.Controls.Button.ClickEvent));
        Check(window.Heading.Text == "Uninstall Spirit Sync?" && window.Secondary.Content.Equals("Go back"), "first click asks for removal");
        window.Secondary.RaiseEvent(new RoutedEventArgs(System.Windows.Controls.Button.ClickEvent));
        Check(window.Heading.Text == "Update Spirit Sync", "cancel returns without external operations");
        state.Version = Setup.Version.ToString();
        window.ShowInstallation(state);
        Check((string)window.Primary.Content == "Repair", "repair");
        Render(window, "repair", args);
        window.Confirm(Operation.Uninstall);
        Check(window.Note.Text.Contains("personal files") && window.Secondary.Visibility == Visibility.Visible, "uninstall requires confirmation");
        Render(window, "uninstall", args);
        state.Stock = true;
        state.GameBuild = "123456789";
        window.ShowInstallation(state);
        Check((string)window.Primary.Content == "Enable" && window.Note.Text.Contains(state.GameBuild), "Steam update");
        Render(window, "steam", args);
        state.Sidecar = true;
        window.ShowInstallation(state);
        Check(window.Sidecar.IsChecked == true && window.Copy.Visibility == Visibility.Visible &&
            window.ModeHint.Text.Contains("disable"), "preserve optional Steam mode and offer to copy again");
        state.Sidecar = false;
        state.Version = "99.0.0";
        state.Root = @"C:\" + new string('x', 128) + @"\SteamLibrary\steamapps\common\Spirit City Lofi Sessions";
        window.ShowInstallation(state);
        Check((string)window.Primary.Content == "Get latest setup", "downgrade blocked");
        Render(window, "newer", args);
        window.Finish(Operation.Install, true, "");
        Check(window.Copy.Visibility == Visibility.Visible && (string)window.Primary.Content == "Done", "copy Steam option");
        Render(window, "sidecar", args);
        window.Finish(Operation.Uninstall, false, "Kept additional files");
        Check(window.Note.Text.Contains("Some files were kept"), "retained content warning");
        window.Finish(Operation.Uninstall, false, "SetupWarning: Recovery files are in .ss-ABC");
        Check(window.Note.Text.Contains(".ss-ABC") && window.Note.Text.Contains("private data"), "recovery folder warning");
        window.Close();
        app.Shutdown();
        Console.WriteLine($"{count} setup checks passed.");
    }

    private static void Render(MainWindow window, string page, string[] args)
    {
        var content = (FrameworkElement)window.Content;
        content.Measure(new Size(550, 750));
        double height = Math.Ceiling(content.DesiredSize.Height);
        content.Arrange(new Rect(0, 0, 550, height));
        content.UpdateLayout();
        Check(height >= 220 && height < 680 && window.Primary.ActualWidth >= 90 && window.Primary.ActualHeight >= 36,
            page + " fits the window");
        if (args.Length != 1) return;
        Directory.CreateDirectory(args[0]);
        var image = new RenderTargetBitmap(1100, (int)height * 2, 192, 192, PixelFormats.Pbgra32);
        var background = new DrawingVisual();
        using (var context = background.RenderOpen()) context.DrawRectangle(window.Background, null, new Rect(0, 0, 550, height));
        image.Render(background);
        image.Render(content);
        var png = new PngBitmapEncoder();
        png.Frames.Add(BitmapFrame.Create(image));
        using var file = File.Create(Path.Combine(args[0], "setup-" + page + ".png"));
        png.Save(file);
    }
}
