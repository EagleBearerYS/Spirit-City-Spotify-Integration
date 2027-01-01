using System.Diagnostics;
using System.Globalization;
using System.Net;
using System.Net.Http.Json;
using System.Text.Json.Serialization;

sealed record PlaybackStatus(bool Connected, PlaybackInfo? Playback);
sealed record PlaybackInfo(
    [property: JsonPropertyName("is_playing")] bool IsPlaying,
    PlaybackItem? Item,
    [property: JsonPropertyName("progress_ms")] long? ProgressMs);
sealed record PlaybackItem(string? Uri);
sealed record CommandResult(bool Ok, bool? ShuffleApplied, bool Ignored = false);

// The watcher owns all playback state. Transport stays ordered while a single
// outstanding volume request can finish independently of a skip or pause.
sealed class NativePlayback(HttpClient http, bool pauseBuiltIn, bool quiet,
    Func<DateTime, bool>? stillCurrent = null) : IAsyncDisposable
{
    private const long EnforcementMs = 4000;
    private const long VolumeIntervalMs = 125;
    // The game's buffered log can trail a row click by ~270 ms on this build.
    private const long ResumeWindowMs = 300;
    private bool inProxy, wasMapped;
    private bool? playing;
    private int? playlist;
    private int? volume, observedVolume, failedVolume;
    private long nextVolumeAt, retryVolumeAt;
    private sealed record VolumePost(int Level, DateTime Revision, int Session, long At, long Started,
        CancellationTokenSource Stop, Task<CommandResult> Response);
    private VolumePost? volumePost;
    private int volumeSession;
    private sealed class RateLimited(long until) : HttpRequestException(
        "Player request rate limited.", null, HttpStatusCode.TooManyRequests)
    {
        internal long Until { get; } = until;
    }
    private bool? shuffle, loop;
    private int? genericSlot, destinationSlot;
    private NativeRow? pending, current, clockRow;
    private SaveSnapshot? lastSnapshot;
    private DateTime controlWrite;
    private long endAt, pausedAt, resumeAt, enforceAt, retryAt, blockedUntil;
    private long? uncertainPlayAt;
    private readonly Dictionary<string, long> controlBackoff = new();
    private int failures;
    private bool autoAdvance, pausePending, resumePending, awaitingPlaylistSave;
    private DateTime saveTime, lastSelection, transportTime, volumeTime;
    private DateTime? ignoredTransportThrough;

    // The importer can finish before Unreal saves the new playlist ID. An interim
    // volume write still carries the old ID, so only an ID change consumes this hint.
    public bool HasRecentSelection(DateTime updated) => awaitingPlaylistSave &&
        Math.Abs((updated - lastSelection).TotalMilliseconds) < 2000 &&
        (pending == null && current != null || pending != null && playing == false && failures == 0);

    public void ImportChanged()
    {
        // Unreal can reuse a playlist ID after importing a different Custom folder.
        playlist = null;
        lastSelection = default;
        awaitingPlaylistSave = false;
    }

    public void LibraryChanged(IReadOnlyDictionary<int, NativeRow> rows)
    {
        // A retry may outlive the manifest that supplied its queue or offset.
        NativeRow? Match(NativeRow row) => rows.TryGetValue(row.Track.Bytes, out var next)
            && next.Playlist.Source == row.Playlist.Source && next.Track.Uri == row.Track.Uri ? next : null;
        // Keep an already-playing removed track pausable until its successor loads.
        if (current != null) current = Match(current) ?? current;
        if (clockRow != null) clockRow = Match(clockRow) ?? clockRow;
        if (pending == null) return;
        pending = Match(pending);
        if (pending != null) return;
        uncertainPlayAt = null;
        awaitingPlaylistSave = false;
        if (current == null) pausePending = false;
        ResetRetry();
    }

    public async Task TickAsync(SaveSnapshot save, bool proxy, bool mapped, NativeRow? loaded,
        int? genericIndex, long now, CancellationToken token, DateTime? decodedAtUtc = null, bool swapping = false)
    {
        token.ThrowIfCancellationRequested();
        await CollectVolumeAsync();
        if (proxy && inProxy && mapped && wasMapped && loaded == null &&
            playlist != save.CurrentPlaylistId && HasRecentSelection(save.LastWriteTimeUtc))
        {
            playlist = save.CurrentPlaylistId;
            awaitingPlaylistSave = false;
        }
        saveTime = save.LastWriteTimeUtc;
        var active = save.IsPlaying;
        var percent = save.VolumePercent;

        if (proxy != inProxy || playlist != save.CurrentPlaylistId || mapped != wasMapped)
        {
            // Volume is one slider across all generated playlists. A playlist change
            // can share a save with the final slider position from a drag.
            if (!inProxy || !proxy || playlist == null)
            {
                volumeSession++;
                volume = observedVolume = percent;
                volumeTime = saveTime;
                failedVolume = null;
                nextVolumeAt = 0;
            }
            // Switching between two generated folders never crosses a non-proxy save.
            // Drop any pending retry from the old playlist before its new WAV arrives.
            inProxy = proxy;
            playlist = save.CurrentPlaylistId;
            wasMapped = mapped;
            playing = null;
            current = pending = clockRow = null;
            lastSnapshot = null;
            controlWrite = default;
            uncertainPlayAt = null;
            lastSelection = default;
            awaitingPlaylistSave = false;
            genericSlot = destinationSlot = null;
            shuffle = save.IsShuffle;
            loop = save.IsLoop;
            enforceAt = 0;
            pausePending = resumePending = false;
            controlBackoff.Clear();
            ResetRetry();
        }

        // Keep authority for the slider separate from play/pause. Moving it after a Web
        // pause must not make an old native play command look new. Similarly, a row click
        // cannot give a pending slider retry precedence over a newer Web volume change.
        if (lastSnapshot is { } prior && prior.LastWriteTimeUtc != saveTime &&
            prior.CurrentPlaylistId == save.CurrentPlaylistId && prior.IsPlaying == active &&
            (prior.Volume != save.Volume || prior.IsShuffle != save.IsShuffle || prior.IsLoop != save.IsLoop))
            controlWrite = saveTime;
        lastSnapshot = save;
        if (percent.HasValue && observedVolume != percent)
        {
            volume ??= percent;
            observedVolume = percent;
            volumeTime = saveTime;
            failedVolume = null;
        }
        if (proxy && loaded != null)
        {
            awaitingPlaylistSave = decodedAtUtc > saveTime;
            if (decodedAtUtc > lastSelection) lastSelection = decodedAtUtc.Value;
        }
        // The silent WAV keeps running even after a Web pause or selection.
        // An automatic decode must keep the older command's timestamp.
        var continuation = proxy && loaded != null && clockRow != null &&
            active && playing == true && IsAutomaticDecode(save, clockRow, loaded, now, decodedAtUtc);
        if (active != playing || (loaded != null && !continuation) || (genericIndex.HasValue && genericIndex != genericSlot))
            transportTime = lastSelection > saveTime ? lastSelection : saveTime;
        var transportIgnored = transportTime <= ignoredTransportThrough;

        if (continuation && transportIgnored)
        {
            // Follow the silent clock locally so the next boundary also stays passive.
            RememberRow(loaded!, now);
        }
        else if (proxy && loaded != null && !transportIgnored)
        {
            // A decode is a new selection. Pause/resume leaves the WAV loaded.
            autoAdvance = !resumePending && current != null && playing == true && Math.Abs(now - endAt) <= 3500;
            pending = loaded;
            uncertainPlayAt = null;
            resumePending = false;
            ResetRetry();
        }

        // The game starts its timer on decode, even when Spotify is offline or a
        // play is still waiting for a retry. A late HTTP reply must not shift it.
        if (proxy && loaded != null)
        {
            clockRow = loaded;
            endAt = now + (loaded.Track.Bytes - 44) / 16; // 8 kHz mono PCM16
            if (!active) pausedAt = now;
        }

        if (active != playing)
        {
            if (proxy && !active && playing == true)
            {
                pausedAt = now;
                pausePending = !mapped || current != null || uncertainPlayAt.HasValue;
                resumePending = false;
            }
            if (active)
            {
                // A row click while paused writes IsPlaying just before the importer logs its
                // new WAV. Only a bare resume needs a short wait for that signal. A decode
                // cancels it and plays the exact row immediately, without a status read.
                resumePending = proxy && playing == false && !pausePending && current != null && pending == null;
                resumeAt = now + (lastSelection == default ? 0 : ResumeWindowMs);
                if (playing == false && clockRow != null && loaded == null) endAt += now - pausedAt;
                pausePending = false;
            }
            playing = active;
            enforceAt = 0;
            ResetRetry();
        }
        if (genericIndex is int slot)
        {
            genericSlot ??= slot;
            destinationSlot = slot;
        }
        if (now < blockedUntil) return;
        var transportReady = !transportIgnored && now >= retryAt && (!swapping || !active);

        string? control = null;
        var requestStarted = Stopwatch.GetTimestamp();
        try
        {
            if (!proxy)
            {
                if (transportReady && active && pauseBuiltIn && now >= enforceAt)
                    await EnforceAsync(false, now, token);
                return;
            }

            // A resume or row click can share a save with a new mute. Give that
            // gesture the first request and let the loop keep accepting Pause
            // while the device responds. Ordinary drags stay independent.
            if (active && (resumePending || pending != null) && percent == 0 && failedVolume == null &&
                (volume != 0 || volumePost != null))
            {
                if (volumePost == null) await StartVolumeAsync(0, now, requestStarted, token);
                return;
            }

            if (transportReady && uncertainPlayAt is long sent && pending is { } unconfirmed)
            {
                // A timed-out response can hide a successful play. Verify its URI and
                // position before restarting it, or pausing an unrelated Spotify session.
                var started = await IsPlayingAsync(unconfirmed.Track.Uri, now, token, now - sent + 1500);
                if (!IsCurrent()) return;
                uncertainPlayAt = null;
                autoAdvance = false;
                if (started)
                {
                    RememberRow(unconfirmed, sent);
                    if (active) return;
                }
                else if (!active && current == null)
                {
                    pausePending = false;
                    return;
                }
            }
            if (transportReady && (pausePending || resumePending && now >= resumeAt))
            {
                await CommandAsync(active ? "play" : "pause", new { }, now, token);
                pausePending = resumePending = false;
                enforceAt = now + EnforcementMs;
                return;
            }

            if (transportReady && active && pending is { } row)
            {
                if (row.PlayBody(save.IsShuffle) is not { } body) return;
                // Keep Spotify's position when both players advanced to the same row. A
                // delayed status response must not overwrite a newer click, skip or pause.
                var aligned = autoAdvance && await IsPlayingAsync(row.Track.Uri, now, token);
                if (aligned && !IsCurrent()) return;
                if (!aligned)
                {
                    try
                    {
                        var result = await CommandAsync("play", body, now, token);
                        shuffle = result.ShuffleApplied == false ? !save.IsShuffle : save.IsShuffle;
                    }
                    catch (Exception e) when (e is TaskCanceledException or IOException or System.Text.Json.JsonException
                        or HttpRequestException { StatusCode: null or HttpStatusCode.RequestTimeout or HttpStatusCode.GatewayTimeout })
                    {
                        uncertainPlayAt = now;
                        throw;
                    }
                }
                if (!quiet) Console.WriteLine($"nativeRow={row.CollectionIndex + 1} matched={row.Track.Bytes} aligned={aligned}");
                RememberRow(row, now);
                return;
            }

            if (transportReady && active && !mapped && genericSlot is int from && destinationSlot is int to && from != to)
            {
                var next = save.IsShuffle || (to - from + 12) % 12 <= 6;
                await CommandAsync(next ? "next" : "previous", new { }, now, token);
                genericSlot = save.IsShuffle ? to : (from + (next ? 1 : 11)) % 12;
                return;
            }

            // Read the latest saved position on each pass. A drag is coalesced while
            // another request is in flight. Mute bypasses the slider throttle.
            if (volumePost == null && percent is int level && level != volume && (level == 0 || now >= nextVolumeAt)
                && (failedVolume == null || now >= retryVolumeAt))
            {
                await StartVolumeAsync(level, now, requestStarted, token);
                return;
            }
            if (swapping || now < retryAt || resumePending) return;
            // No unsolicited resume while waiting for the very first mapped row.
            if (transportReady && active && (!mapped || current != null) && now >= enforceAt)
            {
                await EnforceAsync(true, now, token);
                return;
            }
            if (shuffle != save.IsShuffle && now >= controlBackoff.GetValueOrDefault("shuffle"))
            {
                control = "shuffle";
                await CommandAsync(control, new { state = save.IsShuffle }, now, token);
                shuffle = save.IsShuffle;
            }
            else if (loop != save.IsLoop && now >= controlBackoff.GetValueOrDefault("repeat"))
            {
                control = "repeat";
                await CommandAsync(control, new { state = save.IsLoop ? "context" : "off" }, now, token);
                loop = save.IsLoop;
            }
        }
        catch (Exception e) when (!token.IsCancellationRequested &&
            e is HttpRequestException or IOException or System.Text.Json.JsonException or OperationCanceledException)
        {
            if (e is OperationCanceledException && !IsCurrent()) return;
            var failedAt = now + (long)Stopwatch.GetElapsedTime(requestStarted).TotalMilliseconds;
            if (e is RateLimited limit) blockedUntil = Math.Max(blockedUntil, limit.Until);
            if (control != null)
            {
                controlBackoff[control] = failedAt + EnforcementMs;
            }
            else
            {
                failures = Math.Min(failures + 1, 7);
                retryAt = failedAt + Math.Min(30000, 250L << failures);
            }
            if (!quiet || failures == 1) Console.Error.WriteLine($"Spotify command deferred. {e.GetType().Name}");
        }
    }

    private bool IsAutomaticDecode(SaveSnapshot save, NativeRow before, NativeRow after, long now, DateTime? decoded)
    {
        if (before.Playlist != after.Playlist || Math.Abs(now - endAt) > 1000) return false;
        // On this build selecting a row, Next or Previous writes the music save
        // alongside the decode. A natural end leaves the save untouched, even
        // on shuffle and repeat. Ignore slider writes from earlier in the song.
        if (decoded is DateTime at)
        {
            if (save.LastWriteTimeUtc != controlWrite && (at - save.LastWriteTimeUtc).TotalMilliseconds < 1000)
                return false;
        }
        else if (save.LastWriteTimeUtc > transportTime || save.IsShuffle) return false;

        if (save.IsLoop) return after.Track.Bytes == before.Track.Bytes;
        return save.IsShuffle || after.Index == (before.Index + 1) % before.Playlist.Tracks.Count;
    }

    private void RememberRow(NativeRow row, long now)
    {
        current = row;
        pending = null;
        enforceAt = now + EnforcementMs;
        ResetRetry();
    }

    private ValueTask StartVolumeAsync(int level, long now, long started, CancellationToken token)
    {
        var stop = CancellationTokenSource.CreateLinkedTokenSource(token);
        volumePost = new(level, volumeTime, volumeSession, now, started, stop,
            SendCommandAsync("volume", new { volume = level }, now, stop.Token));
        nextVolumeAt = now + VolumeIntervalMs;
        return CollectVolumeAsync();
    }

    private async ValueTask CollectVolumeAsync(bool stopping = false)
    {
        // Only shutdown waits for an unfinished POST. A drag queues no intermediate requests.
        if (volumePost is not { } sent || !stopping && !sent.Response.IsCompleted) return;
        volumePost = null;
        using var stop = sent.Stop;
        try
        {
            await sent.Response;
            if (sent.Session != volumeSession) return;
            volume = sent.Level;
            failedVolume = null;
        }
        catch (Exception error) when (error is HttpRequestException or IOException or
            System.Text.Json.JsonException or OperationCanceledException)
        {
            if (stopping) return;
            if (error is OperationCanceledException && !IsCurrent())
            {
                // A newer log entry or save won the preflight check. No request
                // was sent, so the fresh snapshot does not need a retry delay.
                nextVolumeAt = 0;
                return;
            }
            if (error is RateLimited limit) blockedUntil = Math.Max(blockedUntil, limit.Until);
            // A failed gesture cannot throttle a newer level or an unrelated
            // Custom folder. Only the bridge-wide Retry-After survives those.
            if (sent.Session != volumeSession || sent.Revision != volumeTime || observedVolume != sent.Level) return;
            var failedAt = sent.At + (long)Stopwatch.GetElapsedTime(sent.Started).TotalMilliseconds;
            failedVolume = sent.Level;
            retryVolumeAt = (error as HttpRequestException)?.StatusCode switch
            {
                HttpStatusCode.Forbidden or HttpStatusCode.UnprocessableEntity or HttpStatusCode.BadRequest => long.MaxValue,
                HttpStatusCode.TooManyRequests => blockedUntil,
                HttpStatusCode.NotFound or HttpStatusCode.Conflict => failedAt + EnforcementMs,
                _ => failedAt + 1000
            };
            if (!quiet) Console.Error.WriteLine($"Volume command deferred. {error.GetType().Name}");
        }
    }

    public ValueTask DisposeAsync()
    {
        volumePost?.Stop.Cancel();
        return CollectVolumeAsync(stopping: true);
    }

    private bool IsCurrent() => stillCurrent?.Invoke(saveTime) ?? true;

    private async Task<bool> IsPlayingAsync(string? uri, long now, CancellationToken token, long maxProgressMs = 5000)
    {
        // A scheduled status read must not hold up a new selection. Interrupt only
        // reads. Already sent mutations finish in order before the next one starts.
        using var check = CancellationTokenSource.CreateLinkedTokenSource(token);
        var read = SendAsync("/api/status", null, now, check.Token);
        while (stillCurrent != null && !read.IsCompleted)
        {
            await Task.WhenAny(read, Task.Delay(35, token));
            if (IsCurrent()) continue;
            check.Cancel();
            break;
        }
        using var response = await read;
        var status = await response.Content.ReadFromJsonAsync<PlaybackStatus>(cancellationToken: token);
        if (status?.Connected != true) throw new HttpRequestException("Connect Spotify to continue.");
        return status.Playback?.IsPlaying == true && (uri is null ||
            status.Playback.Item?.Uri == uri && !(status.Playback.ProgressMs > maxProgressMs));
    }

    private async Task EnforceAsync(bool shouldPlay, long now, CancellationToken token)
    {
        var active = await IsPlayingAsync(null, now, token);
        if (active != shouldPlay)
            await CommandAsync(shouldPlay ? "play" : "pause", new { }, now, token);
        else if (!IsCurrent()) return;
        enforceAt = now + EnforcementMs;
        ResetRetry();
    }

    private async Task<CommandResult> CommandAsync(string command, object body, long now, CancellationToken token)
    {
        var result = await SendCommandAsync(command, body, now, token);
        if (result.Ignored && command is "play" or "pause" or "next" or "previous")
            ignoredTransportThrough = transportTime;
        ResetRetry();
        return result;
    }

    private async Task<CommandResult> SendCommandAsync(string command, object body, long now, CancellationToken token)
    {
        using var response = await SendAsync("/api/player/" + command, body, now, token);
        var result = await response.Content.ReadFromJsonAsync<CommandResult>(cancellationToken: token);
        if (result?.Ok != true) throw new HttpRequestException("Player did not acknowledge the command.");
        return result;
    }

    private async Task<HttpResponseMessage> SendAsync(string path, object? body, long now, CancellationToken token)
    {
        token.ThrowIfCancellationRequested();
        if (!IsCurrent()) throw new OperationCanceledException();
        using var request = new HttpRequestMessage(body == null ? HttpMethod.Get : HttpMethod.Post, path);
        request.Headers.Add("X-Spirit-Sync-Source", "native");
        var revision = path switch
        {
            "/api/player/volume" => volumeTime,
            "/api/player/shuffle" or "/api/player/repeat" => saveTime,
            _ => transportTime
        };
        request.Headers.Add("X-Spirit-Sync-Save", revision.Ticks.ToString(CultureInfo.InvariantCulture));
        if (body != null) request.Content = JsonContent.Create(body);
        var started = Stopwatch.GetTimestamp();
        var response = await http.SendAsync(request, token);
        var elapsed = (long)Stopwatch.GetElapsedTime(started).TotalMilliseconds;
        if (!quiet) Console.WriteLine($"nativeCommand={path.Split('/')[^1]} status={(int)response.StatusCode} httpMs={elapsed}");
        if (response.IsSuccessStatusCode) return response;

        using (response)
        {
            if (response.StatusCode == HttpStatusCode.TooManyRequests)
            {
                var header = response.Headers.RetryAfter;
                var delay = header?.Delta ?? (header?.Date - DateTimeOffset.UtcNow) ?? TimeSpan.FromSeconds(30);
                // The bridge-wide cooldown survives new row clicks and playlist switches.
                throw new RateLimited(now + elapsed + Math.Max(1000, (long)delay.TotalMilliseconds));
            }
            throw new HttpRequestException("Player request failed.", null, response.StatusCode);
        }
    }

    private void ResetRetry()
    {
        failures = 0;
        retryAt = 0;
    }
}
