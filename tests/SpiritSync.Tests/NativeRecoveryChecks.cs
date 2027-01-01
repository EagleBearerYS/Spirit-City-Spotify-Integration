using System.Net;

static class NativeRecoveryChecks
{
    public static async Task Run(NativeRow[] rows, Action<bool, string> check)
    {
        check(NativeSession.WatchDuration("43200", true) == Timeout.InfiniteTimeSpan &&
            NativeSession.WatchDuration(null, false) == TimeSpan.FromSeconds(120) &&
            NativeSession.WatchDuration("999999", false) == TimeSpan.FromDays(1),
            "Game-bound watches survive overnight while diagnostic watches stay bounded");
        await Boundary(rows, check);
        await SilentClock(rows, check);
        await DelayedClock(rows, check);
        await SelectWhilePaused(rows, check);
        await Timeouts(rows, check);
        await Replacement(rows, check);
    }

    private static async Task DelayedClock(NativeRow[] rows, Action<bool, string> check)
    {
        foreach (var scenario in new[] { "retry", "cooldown", "volume", "shuffle" })
        {
            var fake = new FakePlayer();
            using var http = new HttpClient(fake) { BaseAddress = new Uri("http://127.0.0.1") };
            await using var player = new NativePlayback(http, true, true);
            var start = DateTime.UtcNow;
            var save = new SaveSnapshot(true, 1900, start, 201, .42, false, false);
            Task Tick(long at, NativeRow? row = null) => player.TickAsync(save, true, true, row, null, at,
                CancellationToken.None, row == null ? null : start.AddMilliseconds(at));
            var end = (rows[0].Track.Bytes - 44) / 16;
            if (scenario == "retry") fake.FailNext = true;
            if (scenario == "cooldown") fake.RetryAfter = TimeSpan.FromMilliseconds(end + 1000);
            await Tick(0, rows[0]);
            fake.Playing = false;
            fake.BeforePost = (action, _) =>
            {
                fake.IgnoreNext = action == "play" && long.Parse(fake.Requests[^1].Ticks) <= start.AddSeconds(1).Ticks;
                return Task.CompletedTask;
            };
            await Tick(2000);
            if (scenario is "volume" or "shuffle")
            {
                await Tick(4100);
                save = save with { LastWriteTimeUtc = start.AddMilliseconds(end - 150),
                    Volume = scenario == "volume" ? .01 : .42, IsShuffle = scenario == "shuffle" };
                await Tick(end - 150);
            }
            await Tick(end, rows[1]);
            await Tick(end + 2000);
            check(!fake.Playing, $"The original silent clock respects a Web pause through {scenario}");
            save = save with { LastWriteTimeUtc = start.AddMilliseconds(end + 2110) };
            await Tick(end + 2120, rows[2]);
            check(fake.Playing, $"An explicit click after {scenario} still starts the requested song");
        }
    }

    private static async Task SelectWhilePaused(NativeRow[] rows, Action<bool, string> check)
    {
        var fake = new FakePlayer();
        using var http = new HttpClient(fake) { BaseAddress = new Uri("http://127.0.0.1") };
        await using var player = new NativePlayback(http, true, true);
        var start = DateTime.UtcNow;
        var save = new SaveSnapshot(true, 1900, start, 201, .42, false, false);
        Task Tick(long at, bool active, int? index = null)
        {
            if (save.IsPlaying != active)
                save = save with { LastWriteTimeUtc = start.AddMilliseconds(at), IsPlaying = active };
            return player.TickAsync(save, true, true, index.HasValue ? rows[index.Value] : null,
                null, at, CancellationToken.None, index.HasValue ? start.AddMilliseconds(at) : null);
        }
        await Tick(0, true, 0);
        await Tick(100, false);
        check(fake.Requests.Select(x => x.Path).SequenceEqual(["play", "pause"]),
            "Log-based selections and pauses stay immediate");
        await Tick(200, true);
        await Tick(310, true);
        await Tick(470, true, 1);
        check(fake.Requests.Count == 3 && fake.Last.Body.GetProperty("uris")[0].GetString() == rows[1].Track.Uri,
            "An IsPlaying write 270 ms before a new decode never resumes the preceding song");
        await Tick(500, true);
        await Tick(600, false);
        await Tick(700, true);
        save = save with { Volume = .01, LastWriteTimeUtc = start.AddMilliseconds(800) };
        await Tick(820, true);
        check(fake.Requests.Count == 5 && fake.Last.Name == "volume" &&
            fake.Last.Body.GetProperty("volume").GetInt32() == 0,
            "Mute goes through immediately during an ambiguous resume, before playback");
        await Tick(1000, true);
        await Tick(1100, true);
        check(fake.Requests.Count == 6 && fake.Last.Name == "play" && !fake.Last.Body.EnumerateObject().Any(),
            "An ordinary resume retains position with one command and no status request");
        await Tick(1200, false);
        await Tick(1300, true);
        await Tick(1350, false);
        await Tick(1600, false);
        check(!fake.Playing && fake.Commands.Skip(6).All(x => x.Name == "pause"),
            "A rapid second pause cancels an outstanding resume");
    }

    private static async Task Replacement(NativeRow[] rows, Action<bool, string> check)
    {
        foreach (var keep in new[] { true, false })
        {
            var fake = new FakePlayer { FailNext = true };
            using var http = new HttpClient(fake) { BaseAddress = new Uri("http://127.0.0.1") };
            await using var player = new NativePlayback(http, true, true);
            var save = new SaveSnapshot(true, 1900, DateTime.UtcNow, 201, .42, false, false);
            await player.TickAsync(save, true, true, rows[0], null, 0, CancellationToken.None);
            await player.TickAsync(save, true, true, null, null, 900, CancellationToken.None, swapping: true);
            check(fake.Commands.Count == 1, "A pending play cannot retry against an incomplete swap");

            var first = keep ? rows[0].Track : rows[1].Track with { Bytes = rows[0].Track.Bytes };
            var replacement = rows[0].Playlist with { Tracks = [first, rows[4].Track], PartStart = null };
            player.LibraryChanged(new NativeLibrary(2, [replacement]).Rows().ToDictionary(row => row.Track.Bytes));
            await player.TickAsync(save, true, true, null, null, 1500, CancellationToken.None);
            if (keep)
                check(fake.Commands.Count == 2 && fake.Last.Body.GetProperty("uris")[1].GetString() == rows[4].Track.Uri,
                    "A retained row retries with its replacement queue");
            else
                check(fake.Commands.Count == 1, "Reusing a length for another URI cannot revive a removed selection");
        }
    }

    private static async Task Boundary(NativeRow[] rows, Action<bool, string> check)
    {
        var fake = new FakePlayer();
        using var http = new HttpClient(fake) { BaseAddress = new Uri("http://127.0.0.1") };
        await using var player = new NativePlayback(http, true, true);
        var start = DateTime.UtcNow;
        var save = new SaveSnapshot(true, 1900, start.AddSeconds(-1), 201, .42, false, false);
        Task Tick(long ms, int? index = null) => player.TickAsync(save, true, true,
            index.HasValue ? rows[index.Value] : null, null, ms, CancellationToken.None,
            index.HasValue ? start.AddMilliseconds(ms) : null);
        static long Duration(NativeRow row) => (row.Track.Bytes - 44) / 16;
        long cutoff = 0;
        fake.BeforePost = (_, _) =>
        {
            fake.IgnoreNext = long.Parse(fake.Requests[^1].Ticks) <= cutoff;
            return Task.CompletedTask;
        };

        await Tick(0, 0);
        var next = Duration(rows[0]);
        fake.Playing = false;
        await Tick(next, 1);
        check(fake.Playing && fake.Requests[^1].Ticks == start.Ticks.ToString(),
            "A native-owned sequential advance still starts the next song if Spotify stopped");

        // Simulate the bridge accepting a Web play while the silent WAV keeps running.
        cutoff = start.AddMilliseconds(next + 2000).Ticks;
        fake.Uri = "spotify:track:web";
        next += Duration(rows[1]);
        await Tick(next, 2);
        check(fake.Requests[^1].Path == "play" && fake.Requests[^1].Ticks == start.Ticks.ToString(),
            "A timed advance cannot borrow its fresh decode timestamp to override a Web selection");
        var count = fake.Requests.Count;
        next += Duration(rows[2]);
        await Tick(next, 3);
        next += Duration(rows[3]);
        await Tick(next, 4);
        check(fake.Requests.Count == count, "Later silent boundaries preserve Web control without additional requests");
        await Tick(next + 200, 1);
        check(fake.Requests.Count == count + 1 && fake.Requests[^1].Ticks == start.AddMilliseconds(next + 200).Ticks.ToString(),
            "An explicit skip immediately retakes control after Web playback");

        // A Web pause is noticed by the normal four-second guard before the boundary.
        fake.Playing = false;
        cutoff = start.AddMilliseconds(next + 1000).Ticks;
        await Tick(next + 5000);
        count = fake.Requests.Count;
        next += 200 + Duration(rows[1]);
        await Tick(next, 2);
        check(!fake.Playing && fake.Requests.Count == count, "A Web pause survives the next silent WAV boundary");
        save = save with { LastWriteTimeUtc = start.AddMilliseconds(next + 100), Volume = .51 };
        await Tick(next + 100);
        next += Duration(rows[2]);
        await Tick(next, 3);
        check(!fake.Playing, "An earlier volume adjustment cannot give a silent advance ownership of playback");

        next += Duration(rows[3]);
        save = save with { LastWriteTimeUtc = start.AddMilliseconds(next - 70) };
        await Tick(next, 4);
        check(fake.Playing && fake.Requests[^1].Ticks == start.AddMilliseconds(next).Ticks.ToString(),
            "A fresh native save makes a near-boundary selection explicit");

        next += Duration(rows[4]);
        await Tick(next, 0);
        check(fake.Requests[^1].Ticks == start.AddMilliseconds(next).Ticks.ToString(),
            "An out-of-order click at the boundary always uses its own revision");
        save = save with { IsShuffle = true, LastWriteTimeUtc = start.AddMilliseconds(next + 30) };
        await Tick(next + 40, 1);
        next += 40 + Duration(rows[1]);
        save = save with { LastWriteTimeUtc = start.AddMilliseconds(next - 20) };
        await Tick(next, 2);
        check(fake.Requests[^1].Ticks == start.AddMilliseconds(next).Ticks.ToString(),
            "Shuffle does not infer intent from consecutive row numbers");
    }

    private static async Task SilentClock(NativeRow[] rows, Action<bool, string> check)
    {
        // Observed in Spirit City. Clicks write a fresh save. An automatic loop
        // or shuffled decode leaves the music save untouched as the WAV ends.
        foreach (var (shuffle, loop) in new[] { (true, true), (true, false), (false, true), (false, false) })
        {
            var fake = new FakePlayer();
            using var http = new HttpClient(fake) { BaseAddress = new Uri("http://127.0.0.1") };
            await using var player = new NativePlayback(http, true, true);
            var start = DateTime.UtcNow;
            var save = new SaveSnapshot(true, 1900, start.AddMilliseconds(-44), 201, .42, shuffle, loop);
            Task Tick(long at, NativeRow? loaded) => player.TickAsync(save, true, true, loaded, null, at,
                CancellationToken.None, loaded == null ? null : start.AddMilliseconds(at));
            static long Duration(NativeRow row) => (row.Track.Bytes - 44) / 16;
            var current = rows[0];
            await Tick(0, current);
            fake.Playing = false;
            fake.IgnoreNext = true;
            await Tick(4300, null);
            var before = fake.Requests.Count;
            long now = 0;
            for (int i = 0; i < 3; i++)
            {
                now += Duration(current) + 87;
                current = loop ? current : shuffle ? rows[6 - i] : rows[i + 1];
                await Tick(now, current);
            }
            check(!fake.Playing && fake.Requests.Count == before,
                $"Three automatic decodes respect a Web pause (shuffle={shuffle}, loop={loop})");
            now += Duration(current);
            save = save with { LastWriteTimeUtc = start.AddMilliseconds(now - 18) };
            await Tick(now, loop ? current : rows[4]);
            check(fake.Playing && fake.Last.Name == "play" && fake.Requests[^1].Ticks == start.AddMilliseconds(now).Ticks.ToString(),
                $"An explicit selection still starts at the exact boundary (shuffle={shuffle}, loop={loop})");
        }
    }

    private static async Task Timeouts(NativeRow[] rows, Action<bool, string> check)
    {
        var start = DateTime.UtcNow;
        foreach (var scenario in new[] { "confirmed", "other", "late", "pause", "unrelated", "skip" })
        {
            var fake = new FakePlayer();
            using var http = new HttpClient(fake) { BaseAddress = new Uri("http://127.0.0.1") };
            await using var player = new NativePlayback(http, true, true);
            Task Tick(long ms, int? index = null, bool playing = true) => player.TickAsync(
                new SaveSnapshot(playing, 1900, start.AddMilliseconds(ms), 201, .42, false, false),
                true, true, index.HasValue ? rows[index.Value] : null, null, ms, CancellationToken.None);

            if (scenario == "confirmed")
                fake.BeforePost = (_, _) => throw new TaskCanceledException("Simulated lost reply");
            else fake.RejectNext = HttpStatusCode.GatewayTimeout;
            await Tick(0, 0);
            fake.BeforePost = null;
            fake.Playing = true;
            fake.Uri = scenario is "other" or "unrelated" ? "spotify:track:other" : rows[0].Track.Uri;
            fake.ProgressMs = scenario == "late" ? 92000 : 6800;
            await Tick(7000, scenario == "skip" ? 3 : null, scenario is not ("pause" or "unrelated"));
            var requests = fake.Requests.Select(r => r.Path);
            switch (scenario)
            {
                case "confirmed":
                    check(requests.SequenceEqual(["play", "status"]),
                        "A lost reply does not restart a confirmed play after the six-second timeout");
                    break;
                case "other": case "late":
                    check(requests.SequenceEqual(["play", "status", "play"]) &&
                        fake.Last.Body.GetProperty("uris")[0].GetString() == rows[0].Track.Uri,
                        "An unconfirmed play retries the exact row after checking " +
                        (scenario == "other" ? "a different URI" : "an old position on the same URI"));
                    break;
                case "pause":
                    check(requests.SequenceEqual(["play", "status", "pause"]) && !fake.Playing,
                        "A pause still reaches an accepted first play whose reply timed out");
                    await Tick(8000);
                    check(fake.Last.Name == "play" && !fake.Last.Body.EnumerateObject().Any(),
                        "Resuming a verified delayed play keeps its position");
                    break;
                case "unrelated":
                    check(requests.SequenceEqual(["play", "status"]) && fake.Playing,
                        "A failed first selection never pauses unrelated playback");
                    break;
                case "skip":
                    check(requests.SequenceEqual(["play", "play"]) &&
                        fake.Last.Body.GetProperty("uris")[0].GetString() == rows[3].Track.Uri,
                        "A new skip supersedes a timed-out selection without waiting on status");
                    break;
            }
        }
    }
}
