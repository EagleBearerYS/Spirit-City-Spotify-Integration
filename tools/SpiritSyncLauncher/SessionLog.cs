using System.Diagnostics;

// One bounded session log. Only allow known diagnostic events from child processes.
// URLs, access tokens, account identifiers, track metadata and local paths stay out.
sealed class SessionLog : IDisposable
{
    private readonly StreamWriter? stream;
    private readonly object gate = new();
    private int remaining = 1200;

    private SessionLog(StreamWriter? stream) { this.stream = stream; }

    public static SessionLog Open(string root)
    {
        try
        {
            var file = Path.Combine(root, "spirit-sync.log");
            if ((File.GetAttributes(root) & FileAttributes.ReparsePoint) != 0 ||
                File.Exists(file) && (File.GetAttributes(file) & FileAttributes.ReparsePoint) != 0) return new(null);
            return new(new StreamWriter(file, false) { AutoFlush = true });
        }
        catch { return new(null); }
    }

    public void Write(string message)
    {
        lock (gate)
        {
            if (remaining-- <= 0) return;
            try { stream?.WriteLine($"{DateTime.UtcNow:HH:mm:ss.fff} {message}"); }
            catch (IOException) { }
        }
    }

    public Process Start(ProcessStartInfo info, string name, Action<string>? onOutput = null)
    {
        info.RedirectStandardOutput = info.RedirectStandardError = true;
        var process = new Process { StartInfo = info };
        process.OutputDataReceived += (_, e) =>
        {
            if (e.Data is not { } line) return;
            onOutput?.Invoke(line);
            if (line.StartsWith("native") || line.StartsWith("playerLatency") ||
                line.StartsWith("libraryReady") || line.StartsWith("menuReady")) Write(line);
        };
        process.ErrorDataReceived += (_, e) =>
        {
            if (!string.IsNullOrEmpty(e.Data)) Write(name + " reported a problem.");
        };
        process.Start();
        process.BeginOutputReadLine();
        process.BeginErrorReadLine();
        Write($"{name} started (PID {process.Id}).");
        return process;
    }

    public void Dispose()
    {
        lock (gate)
        {
            remaining = 0;
            stream?.Dispose();
        }
    }
}
