using System.Net.Http.Json;
using System.Net.WebSockets;
using System.Text;
using System.Text.Json;
using System.Text.Json.Serialization;

static class ExternalMenu
{
    public static async Task RunAsync(
        HttpClient http,
        string inGameUrl,
        int cefDebugPort,
        ExternalMenuRecovery menu,
        CancellationToken cancellationToken
    )
    {
        var debugBaseUrl = $"http://127.0.0.1:{cefDebugPort}";
        var redirectedTargets = new Dictionary<string, DateTimeOffset>();

        while (!cancellationToken.IsCancellationRequested)
        {
            try
            {
                var targets = await http.GetFromJsonAsync<List<CefTarget>>(
                    $"{debugBaseUrl}/json",
                    cancellationToken
                ) ?? [];

                var now = Environment.TickCount64;
                menu.ForgetClosedPages(targets);
                foreach (var target in targets)
                {
                    var reset = menu.NeedsRestore(target, now);
                    if (!reset && !ShouldRedirectTarget(target)) continue;
                    if (!reset && redirectedTargets.TryGetValue(target.Id, out var redirectedAt)
                        && DateTimeOffset.UtcNow - redirectedAt < TimeSpan.FromSeconds(30)
                    )
                    {
                        continue;
                    }

                    await NavigateTargetAsync(
                        target,
                        cefDebugPort,
                        WithLauncherCacheBust(inGameUrl),
                        cancellationToken
                    );
                    if (!reset) redirectedTargets[target.Id] = DateTimeOffset.UtcNow;
                    Console.WriteLine("Redirected external music browser to Spirit Sync.");
                }
            }
            catch
            {
                // CEF is not ready until the in-game browser has been opened.
            }

            await Task.Delay(1000, cancellationToken);
        }
    }

    static string WithLauncherCacheBust(string url)
    {
        var parts = url.Split('#', 2);
        var separator = parts[0].Contains('?') ? '&' : '?';
        var fragment = parts.Length == 2 ? "#" + parts[1] : "";
        return $"{parts[0]}{separator}launcher={DateTimeOffset.UtcNow.ToUnixTimeMilliseconds()}{fragment}";
    }

    internal static bool ShouldRedirectTarget(CefTarget target)
    {
        const string tile = "cYPJaHT5f3E";
        if (target.Type != "page" || !Uri.TryCreate(target.Url, UriKind.Absolute, out var uri) ||
            uri.Scheme is not ("http" or "https") || !uri.IsDefaultPort || uri.UserInfo.Length != 0) return false;
        if (uri.Host == "youtu.be") return uri.AbsolutePath == "/" + tile;
        if (uri.Host is not ("youtube.com" or "www.youtube.com" or "m.youtube.com")) return false;
        // Matching a substring would also claim searches and unrelated URLs that
        // happen to mention the old tile's ID.
        return uri.AbsolutePath == "/embed/" + tile || uri.AbsolutePath == "/watch" &&
            System.Web.HttpUtility.ParseQueryString(uri.Query)["v"] == tile;
    }

    static async Task NavigateTargetAsync(
        CefTarget target,
        int cefDebugPort,
        string url,
        CancellationToken cancellationToken
    )
    {
        if (!Uri.TryCreate(target.WebSocketDebuggerUrl, UriKind.Absolute, out var endpoint) ||
            endpoint.Scheme != "ws" || !endpoint.IsLoopback || endpoint.Port != cefDebugPort ||
            endpoint.UserInfo != "" || endpoint.AbsolutePath != "/devtools/page/" + target.Id) return;
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
        timeout.CancelAfter(TimeSpan.FromSeconds(3));
        using var socket = new ClientWebSocket();
        await socket.ConnectAsync(endpoint, timeout.Token);
        await SendCdpMessageAsync(
            socket,
            new
            {
                id = 1,
                method = "Page.navigate",
                @params = new
                {
                    url,
                },
            },
            timeout.Token
        );
    }

    static async Task SendCdpMessageAsync(
        ClientWebSocket socket,
        object message,
        CancellationToken cancellationToken
    )
    {
        var json = JsonSerializer.Serialize(message);
        var bytes = Encoding.UTF8.GetBytes(json);
        await socket.SendAsync(
            bytes,
            WebSocketMessageType.Text,
            true,
            cancellationToken
        );
    }
}

// Spirit City 2.4.1 clears the current web player on a Custom selection, then
// remembers the tile as already open. Catch only that target's short transition
// through http://youtube.com, an empty URL and the bare HTTPS landing page.
sealed class ExternalMenuRecovery(string playerUrl)
{
    private readonly Uri? player = Uri.TryCreate(playerUrl, UriKind.Absolute, out var url) && url.IsLoopback ? url : null;
    private readonly Dictionary<string, long> seen = new();
    private long selection = -1;

    public void NativeSelection(long now) => Interlocked.Exchange(ref selection, now);

    public void ForgetClosedPages(List<CefTarget> targets)
    {
        foreach (var id in seen.Keys)
            if (!targets.Exists(t => t.Id == id && t.Type == "page")) seen.Remove(id);
    }

    public bool NeedsRestore(CefTarget target, long now)
    {
        if (player == null || target.Type != "page" || string.IsNullOrEmpty(target.Id)) return false;
        if (string.IsNullOrEmpty(target.Url) || target.Url == "about:blank") return false;
        if (!Uri.TryCreate(target.Url, UriKind.Absolute, out var page))
        {
            seen.Remove(target.Id);
            return false;
        }
        if (page.Scheme == player.Scheme && page.Authority == player.Authority &&
            page.UserInfo == "" && page.AbsolutePath == player.AbsolutePath)
        {
            seen[target.Id] = now;
            return false;
        }
        if (!seen.TryGetValue(target.Id, out var lastPlayer)) return false;
        if (now - lastPlayer > 6000 || page.Scheme is not ("http" or "https") ||
            page.Host is not ("www.youtube.com" or "youtube.com") || !page.IsDefaultPort ||
            page.UserInfo != "" || page.PathAndQuery != "/" || page.Fragment != "")
        {
            seen.Remove(target.Id);
            return false;
        }
        var row = Interlocked.Read(ref selection);
        if (page.Scheme != "https" || row < 0 || now - row > 5000 || row < lastPlayer - 1000) return false;
        // Consume once, even if the user navigates away before CEF settles.
        seen.Remove(target.Id);
        return Interlocked.CompareExchange(ref selection, -1, row) == row;
    }
}

sealed record CefTarget(
    [property: JsonPropertyName("id")] string Id,
    [property: JsonPropertyName("type")] string Type,
    [property: JsonPropertyName("url")] string Url,
    [property: JsonPropertyName("webSocketDebuggerUrl")] string WebSocketDebuggerUrl
);
