using Microsoft.Win32;
using System;
using System.IO;
using System.Threading.Tasks;
using System.Windows;
using System.Windows.Input;
using System.Windows.Media;

namespace SpiritSyncSetup;

public partial class MainWindow : Window
{
    private const string TestedSteamBuild = "27153197";
    private Installation? game;
    private Operation? confirm;
    private bool busy, finished, offerRelease;

    public MainWindow() : this(true) { }

    internal MainWindow(bool detect)
    {
        InitializeComponent();
        VersionLabel.Text = "Setup " + Setup.Version;
        MaxHeight = Math.Max(280, SystemParameters.WorkArea.Height - 24);
        SizeChanged += (_, _) =>
        {
            var area = SystemParameters.WorkArea;
            if (IsVisible && Left >= area.Left && Left < area.Right && Top >= area.Top && Top < area.Bottom &&
                Top + ActualHeight > area.Bottom)
                Top = Math.Max(area.Top, area.Bottom - ActualHeight - 8);
        };
        if (detect) Loaded += async (_, _) => await Detect();
        Closing += (_, e) => e.Cancel = busy;
        PreviewKeyDown += (_, e) =>
        {
            if (busy || e.Key != Key.Escape) return;
            e.Handled = true;
            if (confirm != null) ShowInstallation(game!);
            else Close();
        };
    }

    private static Visibility Show(bool visible) => visible ? Visibility.Visible : Visibility.Collapsed;

    private void SetPage(string heading, string description, string action, string? notice = null)
    {
        Heading.Text = heading;
        Summary.Text = description;
        Primary.Content = action;
        Primary.Background = (Brush)FindResource("Mint");
        Primary.IsEnabled = true;
        Secondary.Visibility = Show(!finished);
        Secondary.Content = confirm == null ? "Cancel" : "Go back";
        Location.Visibility = Options.Visibility = Disable.Visibility = Remove.Visibility = Copy.Visibility = Visibility.Collapsed;
        Note.Text = notice;
        Notice.Visibility = Show(!string.IsNullOrEmpty(notice));
        Progress.Visibility = Visibility.Collapsed;
        Actions.Visibility = Visibility.Visible;
    }

    private async Task Detect(string? root = null)
    {
        game = null;
        finished = false;
        confirm = null;
        Actions.Visibility = Location.Visibility = Options.Visibility = Notice.Visibility = Visibility.Collapsed;
        Progress.Visibility = Visibility.Visible;
        Heading.Text = "Finding Spirit City…";
        Summary.Text = "Checking your Steam libraries for the game folder.";
        try { ShowInstallation(await Setup.FindAsync(root)); }
        catch (Exception ex)
        {
            SetPage("Choose the game folder", "In Steam, open Manage → Browse local files for Spirit City. Browse here and select SpiritCity.exe in that folder.",
                "Find again", ex.Message.StartsWith("Could not find Spirit City") ? null : ex.Message);
            LocationLabel.Text = "Game folder";
            GamePath.Text = "No installation selected";
            GamePath.ToolTip = null;
            Location.Visibility = Visibility.Visible;
        }
    }

    internal void ShowInstallation(Installation state, string? error = null)
    {
        game = state;
        confirm = null;
        finished = false;
        var version = Version.TryParse(game.Version, out var found) ? found : null;
        var newer = version != null && version > Setup.Version;
        var upgrade = game.Installed && version != null && version < Setup.Version;
        string? warning = game.GameBuild != null && game.GameBuild != TestedSteamBuild
            ? $"Steam build {game.GameBuild} is untested. If the music menu changes, use Disable to restore the Steam launcher." : null;
        var heading = !game.Installed ? "Install Spirit Sync" : newer ? "A newer version is installed" :
            upgrade ? "Update Spirit Sync" : game.Stock && !game.Sidecar ? "Enable Spirit Sync" : "Manage Spirit Sync";
        var detail = !game.Installed
            ? "Close Spirit City first. Setup backs up the Steam launcher and adds Spotify controls to the game’s music menu."
            : newer ? "Get the latest setup from GitHub to repair this installation. You can still disable or uninstall it here."
            : "Close Spirit City first. Your Spotify sign-in, settings and pinned playlists will stay in place.";
        var button = !game.Installed ? "Install" : newer ? "Get latest setup" : upgrade ? "Update to " + Setup.Version
            : game.Stock && !game.Sidecar ? "Enable" : "Repair";
        SetPage(heading, detail, button, error ?? warning);
        LocationLabel.Text = !game.Installed ? "Spirit City found" :
            "Installed" + (version != null ? " · " + version : "") + (game.Sidecar ? " · Steam launch option" :
                game.Stock ? " · Steam launcher active" : "");
        GamePath.Text = game.Root;
        GamePath.ToolTip = game.Root;
        Location.Visibility = Visibility.Visible;
        Options.Visibility = Show(!newer);
        Sidecar.IsChecked = game.Sidecar;
        if (game.Sidecar)
        {
            ModeHint.Text = "Remove the launch option in Steam to disable Spirit Sync. You can copy it again below.";
            Copy.Content = "Copy launch option";
            Copy.Visibility = Visibility.Visible;
        }
        Disable.Visibility = Show(game.Installed && !game.Stock);
        Remove.Visibility = Show(game.Installed);
    }

    internal void Confirm(Operation action)
    {
        confirm = action;
        if (action == Operation.Disable)
            SetPage("Disable Spirit Sync?", "Restore the Steam launcher and keep your sign-in, settings and playlists. Run setup again to enable Spirit Sync.", "Disable");
        else
        {
            SetPage("Uninstall Spirit Sync?",
                "Restore the Steam launcher and remove Spirit Sync, its saved sign-in, pins and generated music files. Game progress and your Spotify library stay intact.",
                "Uninstall", "Setup removes settings it created. It leaves launcher backups, personal files and unrecognized content in place.");
            Primary.Background = new SolidColorBrush(Color.FromRgb(255, 188, 176));
        }
        Secondary.Focus();
    }

    internal void Finish(Operation action, bool sidecar, string output)
    {
        finished = true;
        confirm = null;
        string? note = null;
        if (action == Operation.Install)
        {
            if (sidecar) note = "In Steam → Spirit City → Properties → General, paste the copied line into Launch Options. Keep a copy of any existing options first.";
            else if (game!.Sidecar) note = "Remove the previous Spirit Sync launch option from Steam before starting the game.";
            SetPage("Spirit Sync is ready",
                "Start Spirit City from Steam. Sign in with Spotify in your browser if prompted. Open Music → External → Spirit Sync for your library or Music → Custom for the game’s controls.",
                "Done", note);
            Copy.Visibility = Show(sidecar);
        }
        else
        {
            if (game!.Sidecar) note = "Remove the Spirit Sync launch option from the game’s Steam properties.";
            if (output.IndexOf("Kept additional files", StringComparison.OrdinalIgnoreCase) >= 0)
                note = (note + " Some files were kept in the SpiritSync folder. Review them before sharing this computer.").Trim();
            var disable = action == Operation.Disable;
            SetPage(disable ? "Spirit Sync is disabled" : "Spirit Sync was removed",
                disable ? "The Steam launcher is back in place. Run setup again when you want to enable Spirit Sync."
                        : "The game is ready to launch from Steam. Setup kept any existing launcher backups.", "Done", note);
        }
        var warnings = Setup.Warnings(output);
        if (warnings.Length > 0)
        {
            Note.Text = (note + "\n" + warnings + "\nReview any remaining files before sharing this PC. They may include private data.").Trim();
            Notice.Visibility = Visibility.Visible;
        }
        Primary.Focus();
    }

    private async void Primary_Click(object sender, RoutedEventArgs e)
    {
        if (busy) return;
        if (finished) { Close(); return; }
        if (game == null) { await Detect(); return; }
        var action = confirm ?? Operation.Install;
        if (action == Operation.Install && Version.TryParse(game.Version, out var installed) && installed > Setup.Version)
        {
            Open(Updates.Releases);
            return;
        }

        var sidecar = action == Operation.Install && Sidecar.IsChecked == true;
        var state = game;
        busy = true;
        SetPage(action == Operation.Install ? "Setting up Spirit Sync…" :
            action == Operation.Disable ? "Disabling Spirit Sync…" : "Removing Spirit Sync…",
            "Keep setup open until this step finishes.", "");
        Actions.Visibility = Visibility.Collapsed;
        Progress.Visibility = Visibility.Visible;
        var progress = new Progress<string>(message => { if (busy) Summary.Text = message; });
        try { Finish(action, sidecar, await Setup.RunAsync(action, state.Root, sidecar: sidecar, progress: progress)); }
        catch (Exception ex) { ShowInstallation(state, ex.Message); }
        finally { busy = false; }
    }

    private void Browse_Click(object sender, RoutedEventArgs e)
    {
        var choose = new OpenFileDialog
        {
            Title = "Select SpiritCity.exe in the Spirit City game folder",
            Filter = "Spirit City launcher|SpiritCity.exe;SpiritCityBackup.exe;SpiritCitySteamBackup.exe",
            CheckFileExists = true,
            InitialDirectory = game?.Root ?? ""
        };
        if (choose.ShowDialog(this) == true) _ = Detect(Path.GetDirectoryName(choose.FileName));
    }

    private void ModeChanged(object sender, RoutedEventArgs e)
    {
        ModeHint.Text = "Keeps SpiritCity.exe in place. Setup gives you a line to paste into Steam.";
        ModeHint.Visibility = Show(Sidecar.IsChecked == true);
        Copy.Visibility = Show(game?.Sidecar == true && Sidecar.IsChecked == true);
    }

    private void Secondary_Click(object sender, RoutedEventArgs e)
    {
        if (confirm != null) ShowInstallation(game!);
        else Close();
    }

    private void Remove_Click(object sender, RoutedEventArgs e) => Confirm(Operation.Uninstall);
    private void Disable_Click(object sender, RoutedEventArgs e) => Confirm(Operation.Disable);

    private void Copy_Click(object sender, RoutedEventArgs e)
    {
        string option = "\"" + Path.Combine(game!.Root, @"SpiritSync\SpiritCity.exe") + "\" --spirit-sync-steam %command%";
        try { Clipboard.SetText(option); Copy.Content = "Copied"; }
        catch { MessageBox.Show(this, option, "Steam launch option"); }
    }

    private void Open(string link)
    {
        try { Updates.Open(link); }
        catch { MessageBox.Show(this, "Open this page in your browser.\n\n" + link, "Spirit Sync"); }
    }

    private void Guide_Click(object sender, RoutedEventArgs e) => Open(Updates.Guide);
    private void Bugs_Click(object sender, RoutedEventArgs e) => Open(Updates.Bugs);

    private async void Update_Click(object sender, RoutedEventArgs e)
    {
        if (offerRelease) { Open(Updates.Releases); return; }
        Update.IsEnabled = false;
        Update.Content = "Checking GitHub…";
        UpdateNote.Visibility = Visibility.Collapsed;
        try
        {
            var latest = await Updates.LatestAsync();
            if (latest > Setup.Version)
            {
                offerRelease = true;
                UpdateNote.Text = $"Version {latest} is available. Download SpiritSyncSetup.exe and run it to update.";
            }
            else UpdateNote.Text = latest == Setup.Version ? "You have the latest setup." :
                $"Your setup is newer than the latest public release ({latest}).";
        }
        catch
        {
            offerRelease = true;
            UpdateNote.Text = "Couldn’t check for updates. You can still use setup offline or open GitHub in your browser.";
        }
        UpdateNote.Visibility = Visibility.Visible;
        Update.Content = offerRelease ? "Open releases" : "Check for updates";
        Update.IsEnabled = true;
    }
}
