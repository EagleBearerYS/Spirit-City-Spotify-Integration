using System;
using System.Diagnostics;
using System.IO;
using System.Net.Http;
using System.Runtime.Serialization;
using System.Text.RegularExpressions;
using System.Threading.Tasks;

namespace SpiritSyncSetup;

// Only read release metadata on request. The browser owns the download. No
// server-provided URL, downloaded script or remote installer runs in this process.
internal static class Updates
{
    internal const string Repository = "EagleBearerYS/Spirit-City-Spotify-Integration";
    internal const string Releases = "https://github.com/" + Repository + "/releases/latest";
    internal const string Guide = "https://github.com/" + Repository + "#readme";
    internal const string Bugs = "https://github.com/" + Repository + "/issues/new/choose";

    [DataContract]
    private sealed class Release
    {
        [DataMember(Name = "tag_name", IsRequired = true)] public string Tag { get; set; } = "";
        [DataMember(Name = "draft", IsRequired = true)] public bool Draft { get; set; }
        [DataMember(Name = "prerelease", IsRequired = true)] public bool Prerelease { get; set; }
    }

    internal static Version Parse(string json)
    {
        var release = Setup.Parse<Release>(json);
        var tag = release.Tag ?? "";
        if (release.Draft || release.Prerelease ||
            !Regex.IsMatch(tag, @"\Av?(?:0|[1-9]\d{0,4})(?:\.(?:0|[1-9]\d{0,4})){2}\z") ||
            !Version.TryParse(tag.TrimStart('v'), out var version))
            throw new InvalidDataException("GitHub did not return a stable release.");
        return version;
    }

    internal static async Task<Version> LatestAsync()
    {
        using var http = new HttpClient(new HttpClientHandler { AllowAutoRedirect = false, UseCookies = false })
        {
            Timeout = TimeSpan.FromSeconds(8), MaxResponseContentBufferSize = 256 * 1024
        };
        http.DefaultRequestHeaders.UserAgent.ParseAdd("SpiritSyncSetup/" + Setup.Version);
        http.DefaultRequestHeaders.Accept.ParseAdd("application/vnd.github+json");
        return Parse(await http.GetStringAsync("https://api.github.com/repos/" + Repository + "/releases/latest"));
    }

    internal static void Open(string link)
    {
        if (link != Releases && link != Guide && link != Bugs) throw new ArgumentException("Unknown support page.");
        Process.Start(new ProcessStartInfo(link) { UseShellExecute = true });
    }
}
