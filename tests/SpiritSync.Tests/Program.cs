using System.Diagnostics;
using System.Globalization;
using System.Net;
using System.Net.Http.Json;
using System.Text;
using System.Text.Json;
using System.Threading.Channels;

int passed = 0;
void Check(bool ok, string description)
{
    if (!ok) throw new InvalidOperationException("Failed: " + description);
    passed++;
    Console.WriteLine($"PASS {description}");
}

static byte[] EmptySave()
{
    using var stream = new MemoryStream();
    using var b = new BinaryWriter(stream);
    b.Write("GVAS"u8);
    foreach (var key in new[] { "ImportFolderAddress", "StrProperty" })
    {
        b.Write(key.Length + 1);
        b.Write(Encoding.ASCII.GetBytes(key + '\0'));
    }
    b.Write(0);
    b.Write(4);
    b.Write((byte)0);
    b.Write(0);
    b.Write("None\0\0\0\0\0"u8);
    return stream.ToArray();
}

static string Decode(int length, DateTime? at = null) =>
    $"Encoded audio info: Validity of audio data in memory: Valid, audio data size: {length}, audio format: ERuntimeAudioFormat::Wav\r\n"
    + $"[{at?.ToString("yyyy.MM.dd-HH.mm.ss:fff", CultureInfo.InvariantCulture) ?? "time"}]"
    + "[frame]LogRuntimeAudioImporter: The audio data was successfully imported\r\n";

static byte[] MusicSave(bool playing, int playlist = 202, double? volume = .42, bool shuffle = true, bool loop = false)
{
    using var stream = new MemoryStream();
    using var b = new BinaryWriter(stream);
    b.Write("GVAS\0SAVE_Sessions_MusicPlayer_C\0"u8);
    void Tag(string name, string suffix, int size)
    {
        foreach (var key in new[] { name, suffix + "Property" })
        {
            b.Write(key.Length + 1);
            b.Write(Encoding.ASCII.GetBytes(key + '\0'));
        }
        b.Write(0);
        b.Write(size);
        b.Write((byte)(suffix == "Bool" ? 16 : 0));
    }
    Tag("currentPlaylistID", "Int", 4);
    b.Write(playlist);
    if (volume.HasValue)
    {
        Tag("currentVolume", "Double", 8);
        b.Write(volume.Value);
    }
    if (playing) Tag("IsPlaying", "Bool", 0);
    if (shuffle) Tag("isShuffle", "Bool", 0);
    if (loop) Tag("isLoop", "Bool", 0);
    b.Write("None\0\0\0\0\0"u8);
    return stream.ToArray();
}

void CheckExternalMenu()
{
    const string player = "http://127.0.0.1:8012/spirit-sync";
    const string landing = "https://www.youtube.com/";
    var menu = new ExternalMenuRecovery(player);
    CefTarget Page(string url, string id = "A") => new(id, "page", url, "");
    const string tile = "cYPJaHT5f3E";
    foreach (var address in new[] { "http://youtu.be/" + tile + "?si=abc",
        landing + "watch?si=abc&v=" + tile + "&feature=youtu.be", landing + "embed/" + tile })
        Check(ExternalMenu.ShouldRedirectTarget(Page(address)), "Known music tile recognized (" + address + ")");
    foreach (var address in new[] { landing + "results?search_query=" + tile, landing + "watch?v=other&list=" + tile,
        landing + "watch?v=" + tile + "extra", landing + "watch?v=other&v=" + tile,
        "https://youtube.com.example/watch?v=" + tile, "https://youtu.be/other?" + tile })
        Check(!ExternalMenu.ShouldRedirectTarget(Page(address)), "A search or unrelated page stays open (" + address + ")");
    bool Visit(string url, long ms, string id = "A") => menu.NeedsRestore(Page(url, id), ms);
    Check(!Visit(landing, 0) && !Visit(player, 1000) && !Visit(landing, 2000),
        "An initial YouTube homepage and an ordinary navigation stay untouched");
    Check(!Visit(player + "?launcher=123", 9000) && !Visit("http://youtube.com/", 9260),
        "An HTTP redirect alone does not restore the player");
    menu.NativeSelection(9460);
    Check(!Visit("", 9550) && !Visit(landing, 10100, "B") && Visit(landing, 11000) && !Visit(landing, 12000),
        "The observed native reset restores only the original player page and only once");
    Check(!Visit(player, 12001) && !Visit(landing, 12700),
        "The same native signal cannot take control of another navigation");
    menu.NativeSelection(12900);
    Check(Visit(landing, 13400), "A second real selection is independent of the first tile cooldown");
    foreach (var other in new[] { landing + "watch?v=another", landing + "?q=search", landing + "#library",
        "https://www.youtube.com:8080/", "https://accounts.google.com/", "https://youtube.com.example/",
        "http://127.0.0.1:8013/spirit-sync", "http://127.0.0.1:8012/login" })
    {
        Visit(player, 20000);
        menu.NativeSelection(20220);
        Check(!Visit(other, 20880) && !Visit(landing, 21690),
            "Other video, search, sign-in and unrelated pages cancel recovery (" + other + ")");
    }
    Visit(player, 30000);
    menu.NativeSelection(30100);
    menu.ForgetClosedPages([Page(landing, "B")]);
    Check(!Visit(landing, 31000), "A closed page cannot arm a reused CEF id");
    Visit(player, 40000);
    menu.NativeSelection(40100);
    Check(!Visit(landing, 45800), "An expired native selection cannot redirect the homepage");
    menu.NativeSelection(46000);
    Check(!Visit(landing, 47000), "An old visit to the player cannot redirect a later session");
    var external = new ExternalMenuRecovery("https://example.com/spirit-sync");
    external.NativeSelection(50500);
    Check(!external.NeedsRestore(Page("https://example.com/spirit-sync"), 50000)
        && !external.NeedsRestore(Page(landing), 51000), "Recovery applies only to the local player");
}

void CheckGameFiles(string folder)
{
    var music = Path.Combine(folder, "music.sav");
    var bytes = MusicSave(true);
    File.WriteAllBytes(music, bytes);
    var written = File.GetLastWriteTimeUtc(music);
    Check(NativeMusicSave.ReadCurrent(music, written.AddSeconds(1), null) == null,
        "A playing save from a prior game cannot start Spotify");
    var observed = NativeMusicSave.ReadCurrent(music, written.AddSeconds(-1), null);
    Check(observed is { CurrentPlaylistId: 202, IsPlaying: true, Volume: .42, IsShuffle: true, IsLoop: false },
        "Current playlist, volume and presence-only flags parse together");
    Check(NativeMusicSave.Parse(MusicSave(false), written) is { IsPlaying: false },
        "Omission of IsPlaying is a pause");
    Check(NativeMusicSave.Parse(MusicSave(true, volume: null), written) is { IsPlaying: true, Volume: null },
        "An omitted currentVolume remains unknown");
    Check(NativeMusicSave.Parse(MusicSave(true, volume: 0), written) is { IsPlaying: true, Volume: 0 },
        "An explicit zero volume is distinct from a missing or incomplete save");
    int? Percent(double? value) => NativeMusicSave.Parse(MusicSave(true, volume: value), written)?.VolumePercent;
    Check(Percent((double).01f) == 0 && Percent(.01198) == 0 && Percent(.02) == 2 &&
        Percent(.4417654) == 44 && Percent(1) == 100, "The native slider floor mutes Spotify and higher values retain their percentages");
    Check(Percent(null) == null && Percent(double.NaN) == null && Percent(double.PositiveInfinity) == null &&
        Percent(-1) == null && Percent(2) == null, "Unknown or invalid slider data cannot force mute or full volume");
    var brokenSlider = MusicSave(true, volume: .4);
    brokenSlider[brokenSlider.AsSpan().IndexOf("DoubleProperty"u8)] = (byte)'?';
    Check(NativeMusicSave.Parse(brokenSlider, written) == null, "A malformed slider field cannot become a mute");
    brokenSlider = MusicSave(true, volume: .4);
    brokenSlider[brokenSlider.AsSpan().IndexOf("currentVolume"u8) - 4] = 2;
    Check(NativeMusicSave.Parse(brokenSlider, written) == null, "A malformed slider key length is ignored");
    Check(NativeMusicSave.Parse(bytes.AsSpan(0, bytes.Length - 2), written) == null,
        "A partial write is never treated as pause");
    bytes[bytes.AsSpan().IndexOf("IntProperty"u8)] = (byte)'?';
    Check(NativeMusicSave.Parse(bytes, written) == null, "Malformed playlist type cannot trigger built-in enforcement");

    var path = Path.Combine(folder, "stream.log");
    var before = DateTime.UtcNow.AddDays(-1);
    var decoder = new AudioImportLog(path, before);
    File.WriteAllText(path, Decode(1250044, before.AddDays(-1)) + Decode(1251044) + Decode(1252044, DateTime.UtcNow.AddDays(1)));
    Check(decoder.ReadLatest() == null && decoder.LastDecodeUtc == null,
        "A touched startup log cannot replay stale, undated or future imports");
    var line = Decode(1376044);
    File.AppendAllText(path, line[..^1]);
    Check(decoder.ReadLatest() == null, "An incomplete success line waits for its terminator");
    File.AppendAllText(path, "\n");
    Check(decoder.ReadLatest() == 1376044 && decoder.ReadLatest() == null,
        "A completed decode is emitted once, not on every poll");
    File.WriteAllText(path, Decode(2340044));
    Check(decoder.ReadLatest() == 2340044, "Truncation resets the log cursor");
    File.WriteAllText(path, Decode(3160044));
    File.SetLastWriteTimeUtc(path, DateTime.UtcNow.AddSeconds(1));
    Check(decoder.ReadLatest() == 3160044, "Same-length replacement resets the log cursor");
    var priorWrite = File.GetLastWriteTimeUtc(path);
    File.AppendAllText(path, Decode(3900044));
    File.SetLastWriteTimeUtc(path, priorWrite);
    Check(decoder.ReadLatest(checkOpenLength: false) == 3900044 &&
        decoder.ReadLatest(checkOpenLength: false) == null,
        "A quiet poll still detects an append with an unchanged log timestamp");
    File.AppendAllText(path, Decode(4120044)[..^12]);
    Check(decoder.ReadLatest() == null, "A pending decode does not repeat the preceding row");
    File.WriteAllText(path, Decode(4120044)[^12..]);
    Check(decoder.ReadLatest() == null, "A line torn across two log files cannot be spliced into a new play");
    Check(decoder.Consume(Decode(1240044).Replace("Valid,", "Invalid,")) == null,
        "Invalid audio metadata is ignored even after a later success");
}

void CheckProxyValidation(string work, string root, NativeRow[] rows)
{
    var clock = Stopwatch.StartNew();
    var valid = rows.All(row => ProxyValidation.IsSilentWav(Path.Combine(root, row.RelativePath), row.Track.Bytes));
    clock.Stop();
    Check(valid, "The generated library passes exact WAV header, size and silence checks");
    Console.WriteLine($"Verified {rows.Length} WAVs ({rows.Sum(r => (long)r.Track.Bytes) / (1024 * 1024)} logical MiB) in {clock.ElapsedMilliseconds} ms");

    var dense = Path.Combine(work, "ordinary.wav");
    var sample = File.ReadAllBytes(Path.Combine(root, rows[0].RelativePath));
    File.WriteAllBytes(dense, sample);
    Check(ProxyValidation.IsSilentWav(dense) && !ProxyValidation.IsSilentWav(dense, sample.Length + 2),
        "Fully written legacy silence is valid, but a conflicting length is refused");
    static void SetByte(string path, long offset, byte value)
    {
        using var file = File.OpenHandle(path, FileMode.Open, FileAccess.Write, FileShare.None);
        RandomAccess.Write(file, [value], offset);
    }
    SetByte(dense, sample.Length - 1, 1);
    Check(!ProxyValidation.IsSilentWav(dense), "A nonzero final byte prevents deleting a fully written replacement");
    File.WriteAllBytes(dense, sample);
    SetByte(dense, 22, 2);
    Check(!ProxyValidation.IsSilentWav(dense), "An unexpected channel count protects an otherwise silent user WAV");
    File.WriteAllBytes(dense, sample[..43]);
    Check(!ProxyValidation.IsSilentWav(dense), "A truncated WAV header is never owned");

    const int genericBytes = 57_600_044;
    var sparse = Path.Combine(work, "generic.wav");
    SilentWav.Write(sparse, 8000 * 3600);
    Check(ProxyValidation.IsSilentWav(sparse, genericBytes), "A full one-hour generic WAV is accepted");
    using (var file = File.OpenHandle(sparse))
    {
        var inspected = ProxyValidation.ScanLength(file, File.GetAttributes(sparse), genericBytes);
        Console.WriteLine($"One-hour WAV validation reads {inspected} of {genericBytes} logical bytes");
    }
    foreach (var offset in new[] { 44, 65535, 65536, genericBytes / 2 + 7, genericBytes - 1 })
    {
        SetByte(sparse, offset, 1);
        Check(!ProxyValidation.IsSilentWav(sparse, genericBytes), $"A nonzero byte at WAV offset {offset} prevents deletion");
        SetByte(sparse, offset, 0);
    }
    Check(ProxyValidation.IsSilentWav(sparse, genericBytes), "Silence is checked across separated allocated ranges");
    if (OperatingSystem.IsWindows())
    {
        using var writer = File.Open(sparse, FileMode.Open, FileAccess.Write, FileShare.ReadWrite | FileShare.Delete);
        Check(!ProxyValidation.IsSilentWav(sparse), "A writer holding a generated file prevents ownership validation");
    }

    var playlist = new ImportPlaylist("spotify:playlist:test", "First", [new("Song", "Artist", "spotify:track:test", 1000)]);
    bool RefusesSwap(string directory)
    {
        try { LibraryBuilder.Publish(directory, [playlist with { Name = "Second" }]); }
        catch (InvalidDataException) { return true; }
        return false;
    }
    var audio = Path.Combine(work, "recording-guard");
    LibraryBuilder.Publish(audio, [playlist]);
    var active = Path.Combine(audio, "Spotify");
    var relative = NativeLibrary.Load(active)!.Rows().Single().RelativePath;
    var original = Path.Combine(active, relative);
    if (OperatingSystem.IsWindows())
    {
        using var writer = File.Open(original, FileMode.Open, FileAccess.Write, FileShare.ReadWrite | FileShare.Delete);
        Check(RefusesSwap(audio) && File.Exists(original), "A track being recorded cannot be replaced during sync");
    }
    var replaced = File.ReadAllBytes(original);
    replaced[^1] = 1;
    File.WriteAllBytes(original, replaced);
    Check(RefusesSwap(audio) && File.ReadAllBytes(original).SequenceEqual(replaced),
        "A v2 recording with a matching filename and length survives a library rebuild");
    var previous = Path.Combine(audio, ".spotify-previous");
    Directory.Move(active, previous);
    Check(RefusesSwap(audio) && File.ReadAllBytes(Path.Combine(previous, relative)).SequenceEqual(replaced),
        "Recovery cannot remove a recording from a previous library");

    var legacy = Path.Combine(work, "legacy-guard");
    var legacyFolder = Directory.CreateDirectory(Path.Combine(legacy, "Spotify", "Example")).FullName;
    var legacyTrack = new { file = "Song.wav", title = "Song", artist = "Artist", uri = "spotify:track:test", durationMs = 1000 };
    File.WriteAllText(Path.Combine(legacyFolder, NativeLibrary.Manifest), JsonSerializer.Serialize(
        new { version = 1, name = "Example", source = playlist.Source, tracks = new[] { legacyTrack } }));
    var legacyFile = Path.Combine(legacyFolder, legacyTrack.file);
    File.WriteAllBytes(legacyFile, replaced);
    Check(RefusesSwap(legacy) && File.ReadAllBytes(legacyFile).SequenceEqual(replaced),
        "Legacy manifest names alone cannot authorize removing a recording");

    var generic = Path.Combine(work, "generic-guard");
    LibraryBuilder.Publish(generic, []);
    var slot = Path.Combine(generic, "Spotify", "Spotify", "Spotify 07.wav");
    File.Delete(slot); // Unlink only this disposable slot before replacing it.
    File.WriteAllBytes(slot, sample);
    Check(RefusesSwap(generic) && File.ReadAllBytes(slot).SequenceEqual(sample),
        "An unexpected duration in a generic slot is preserved even when silent");

    if (OperatingSystem.IsWindows())
    {
        var lockedAudio = Path.Combine(work, "reader-guard");
        var lockedRoot = Path.Combine(lockedAudio, "Spotify");
        var leftover = Path.Combine(lockedAudio, ".spotify-previous");
        var newAudio = Path.Combine(work, "new-guard");
        LibraryBuilder.Publish(lockedAudio, [playlist]);
        LibraryBuilder.Publish(newAudio, [playlist]);
        Directory.Move(lockedRoot, leftover);
        Directory.Move(Path.Combine(newAudio, "Spotify"), lockedRoot);
        var locked = Path.Combine(leftover, relative);
        using (var reader = File.OpenRead(locked))
        {
            var blocked = false;
            try { LibraryBuilder.Publish(lockedAudio, [playlist]); }
            catch (IOException) { blocked = true; }
            Check(blocked && File.Exists(locked) && File.Exists(Path.Combine(leftover, NativeLibrary.Manifest))
                && NativeLibrary.Load(lockedRoot) != null,
                "A locked previous library retains its manifest and the current working mirror");
        }
        LibraryBuilder.Publish(lockedAudio, [playlist]);
        Check(!Directory.Exists(leftover) && NativeLibrary.Load(lockedRoot) != null,
            "Cleanup succeeds once a reader releases the previous WAV");

        // Recreate each slot independently as on filesystems without hard links.
        var slots = Directory.CreateDirectory(Path.Combine(leftover, "Spotify")).FullName;
        for (var i = 1; i <= 12; ++i)
            SilentWav.Write(Path.Combine(slots, $"Spotify {i:D2}.wav"), 8000 * 3600);
        using (var reader = File.OpenRead(Path.Combine(slots, "Spotify 12.wav")))
        {
            var blocked = false;
            try { LibraryBuilder.Publish(lockedAudio, [playlist]); }
            catch (IOException) { blocked = true; }
            Check(blocked && File.Exists(reader.Name) && NativeLibrary.Load(lockedRoot) != null,
                "A locked generic WAV survives cleanup on filesystems without hard links");
        }
        LibraryBuilder.Publish(lockedAudio, [playlist]);
        Check(!Directory.Exists(leftover) && NativeLibrary.Load(lockedRoot) != null,
            "Cleanup resumes safely when only some generic slots remain");

        Directory.CreateDirectory(slots);
        var recording = Path.Combine(slots, "Spotify 07.wav");
        SilentWav.Write(recording, 8000 * 3600);
        SetByte(recording, genericBytes - 1, 1);
        Check(RefusesSwap(lockedAudio) && File.Exists(recording) && NativeLibrary.Load(lockedRoot) != null,
            "An incomplete generic backup still protects a replacement recording");
    }
}

async Task CheckPlaybackRaces(NativeRow[] rows)
{
    var fake = new FakePlayer();
    using var client = new HttpClient(fake) { BaseAddress = new Uri("http://127.0.0.1") };
    var current = true;
    var player = new NativePlayback(client, true, true, _ => current);
    var state = new SaveSnapshot(true, 1900, DateTime.UtcNow, 201, 0.5, false, false);
    Task Poll(long ms, NativeRow? row = null, bool proxy = true) =>
        player.TickAsync(state, proxy, true, row, null, ms, CancellationToken.None);
    await Poll(0);
    state = state with { IsPlaying = false };
    await Poll(100);
    Check(fake.Requests.Count == 0, "A rapid play/pause before any mapped load leaves external playback untouched");
    state = state with { IsPlaying = true };
    await Poll(200, rows[0]);
    state = state with { IsPlaying = false };
    await Poll(250);
    state = state with { IsPlaying = true };
    await Poll(300);
    Check(fake.Requests.Select(r => r.Path).SequenceEqual(["play", "pause", "play"]),
        "Direct resume after a known pause requires no status round trip");
    var next = 250 + (rows[0].Track.Bytes - 44) / 16;
    fake.Uri = rows[1].Track.Uri;
    await Poll(next, rows[1]);
    Check(fake.Commands.Count == 3 && fake.Requests[^1].Path == "status",
        "Natural in-sync advance does not restart the newly playing row");
    Check(fake.Requests.All(r => r.Source == "native" && r.Ticks == state.LastWriteTimeUtc.Ticks.ToString()),
        "GET and POST both carry the exact save revision and native origin");
    fake.ProgressMs = 218000;
    await Poll(next * 2, rows[1]);
    Check(fake.Commands.Count == 4, "A stale copy of the old URI near its end does not suppress a restart");
    await Poll(next * 2 + 40, rows[1]);
    Check(fake.Commands.Count == 5, "Manual reselection of the same WAV restarts it immediately");

    fake.FailNext = true;
    await Poll(next * 2 + 120, rows[2]);
    var previous = fake.Commands.Count;
    state = state with { CurrentPlaylistId = 202 };
    await Poll(next * 2 + 800);
    Check(fake.Commands.Count == previous, "A failed row cannot retry into a different playlist");
    fake.FailNext = true;
    await Poll(next * 2 + 810, rows[2]);
    previous = fake.Commands.Count;
    player.ImportChanged();
    await Poll(next * 2 + 1400);
    Check(fake.Commands.Count == previous, "Reusing a numeric playlist ID after import drops a failed row");
    fake.ShuffleApplied = false;
    await Poll(next * 2 + 1450, rows[3]);
    await Poll(next * 2 + 1500);
    Check(fake.Commands.TakeLast(2).Select(c => c.Name).SequenceEqual(["play", "shuffle"]),
        "An optional shuffle failure retries shuffle alone");
    fake.ShuffleApplied = true;
    fake.FailNext = true;
    state = state with { Volume = .12, IsLoop = true };
    await Poll(next * 2 + 1540);
    await Poll(next * 2 + 1590);
    Check(fake.Commands.TakeLast(2).Select(c => c.Name).SequenceEqual(["volume", "repeat"]),
        "A device that rejects volume cannot starve repeat");

    fake.RetryAfter = TimeSpan.FromSeconds(8);
    await Poll(next * 2 + 1700, rows[4]);
    previous = fake.Requests.Count;
    await Poll(next * 2 + 2100, rows[5]);
    await Poll(next * 2 + 3100, rows[6]);
    Check(fake.Requests.Count == previous, "Repeated clicks respect the Spotify Retry-After cooldown");
    await Poll(next * 2 + 11000);
    Check(fake.Commands[^1].Body.GetProperty("uris")[0].GetString() == rows[6].Track.Uri,
        "After cooldown only the newest row is sent");

    var statusStarted = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
    fake.BeforeStatus = token => { statusStarted.SetResult(); return Task.Delay(Timeout.Infinite, token); };
    previous = fake.Commands.Count;
    var stale = Poll(next * 2 + 15200, proxy: false);
    await statusStarted.Task.WaitAsync(TimeSpan.FromSeconds(3));
    current = false;
    await stale.WaitAsync(TimeSpan.FromSeconds(3));
    fake.BeforeStatus = null;
    current = true;
    await Poll(next * 2 + 15300, rows[7]);
    Check(fake.Commands.Count == previous + 1 && fake.Last.Name == "play",
        "A pending built-in status check cannot delay or pause a new native selection");

    using var exit = new CancellationTokenSource();
    fake.BeforeStatus = _ => { exit.Cancel(); return Task.CompletedTask; };
    previous = fake.Commands.Count;
    try { await player.TickAsync(state, false, true, null, null, next * 2 + 15400, exit.Token); }
    catch (OperationCanceledException) { }
    Check(fake.Commands.Count == previous, "Exit during a status request cancels the subsequent command");

    fake.BeforeStatus = null;
    fake.IgnoreNext = true;
    var selectedAt = state.LastWriteTimeUtc.AddSeconds(2);
    await player.TickAsync(state, true, true, rows[0], null, next * 2 + 15600, CancellationToken.None, selectedAt);
    previous = fake.Requests.Count;
    await Poll(next * 2 + 20600);
    await Poll(next * 2 + 25600, rows[1]);
    Check(fake.Requests.Count == previous, "External owns playback after an ignored native command");
    var fresh = selectedAt.AddMilliseconds(180);
    await player.TickAsync(state, true, true, rows[2], null, next * 2 + 25780, CancellationToken.None, fresh);
    Check(fake.Requests.Count == previous + 1 && fake.Requests[^1].Ticks == fresh.Ticks.ToString() &&
        fake.Last.Body.GetProperty("offsetPosition").GetInt32() == 7,
        "A newer timed import retakes ownership without waiting for a new save");
    state = state with { LastWriteTimeUtc = fresh.AddSeconds(1), IsPlaying = false, CurrentPlaylistId = 201 };
    await Poll(next * 2 + 26900);
    Check(fake.Last.Name == "pause" && fake.Requests[^1].Ticks == state.LastWriteTimeUtc.Ticks.ToString(),
        "A delayed playlist save retains control and supersedes an earlier import time");

    var generic = new NativePlayback(client, true, true);
    state = state with { IsPlaying = true, IsShuffle = false };
    fake.Playing = true;
    Task Slot(long now, int slot) => generic.TickAsync(state, true, false, null, slot, now, CancellationToken.None);
    await Slot(0, 0);
    await Slot(100, 10);
    await Slot(140, 10);
    await Slot(180, 11);
    Check(fake.Commands.TakeLast(3).Select(c => c.Name).SequenceEqual(["previous", "previous", "next"]),
        "Offline slots follow multi-step changes and wrap in the shorter direction");
    state = state with { IsShuffle = true };
    await Slot(230, 5);
    await Slot(270, 5);
    Check(fake.Commands.TakeLast(2).Select(c => c.Name).SequenceEqual(["next", "shuffle"]),
        "Offline shuffle advances only once per new slot");
}

async Task CheckVolume(NativeRow[] rows)
{
    var fake = new FakePlayer();
    using var client = new HttpClient(fake) { BaseAddress = new Uri("http://127.0.0.1") };
    var player = new NativePlayback(client, true, true);
    var started = DateTime.UtcNow;
    Task Poll(long ms, double? level, NativeRow? row = null, int playlist = 202, bool playing = true, bool proxy = true) =>
        player.TickAsync(new SaveSnapshot(playing, 1900, started.AddMilliseconds(ms), playlist, level, false, false),
            proxy, true, row, null, ms, CancellationToken.None);
    int[] Levels() => fake.Commands.Where(c => c.Name == "volume").Select(c => c.Body.GetProperty("volume").GetInt32()).ToArray();

    await Poll(0, .5, rows[0], 201);
    await Poll(1, .5, playlist: 201);
    Check(Levels().Length == 0, "Entering a generated playlist does not overwrite the device volume");
    await Poll(25, .18, rows[3]);
    await Poll(26, .18);
    Check(Levels().SequenceEqual([18]), "A slider change saved together with a new playlist survives the track switch");
    for (int i = 0; i <= 50; ++i) await Poll(30 + i * 2, .2 + i / 100d);
    Check(Levels().Length == 1, "A rapid slider drag cannot flood the bridge");
    await Poll(155, .7);
    await Poll(160, (double).01f);
    await Poll(162, .01198);
    await Poll(165, .125);
    await Poll(300, .125);
    Check(Levels().SequenceEqual([18, 70, 0, 13]), "A drag delivers its final value, immediate mute and correctly rounded unmute");
    await Poll(500, .17, playing: false);
    await Poll(501, .17, playing: false);
    await Poll(650, .17);
    Check(fake.Commands.TakeLast(3).Select(c => c.Name).SequenceEqual(["pause", "volume", "play"]) && Levels()[^1] == 17,
        "Volume stays adjustable while paused and does not restart the song");

    foreach (var (at, level, failure) in new[]
        { (1000, .27, HttpStatusCode.UnprocessableEntity), (5900, .41, HttpStatusCode.Forbidden) })
    {
        var count = Levels().Length;
        fake.RejectNext = failure;
        await Poll(at, level);
        await Poll(at + 4300, level);
        await Poll(at + 4350, level);
        Check(Levels().Length == count + 1, $"HTTP {(int)failure} does not keep retrying an unchanged slider");
        await Poll(at + 4500, .28);
        await Poll(at + 4650, level);
        Check(Levels().Length == count + 3, "A fresh slider gesture can retry a previously unsupported value");
    }

    fake.RejectNext = HttpStatusCode.Conflict;
    await Poll(11000, .36);
    await Poll(11200, .47);
    Check(Levels().TakeLast(2).SequenceEqual([36, 47]), "A fresh adjustment supersedes a temporarily offline device retry");
    fake.FailNext = true;
    await Poll(11500, .68);
    var before = Levels().Length;
    await Poll(12000, .68);
    await Poll(12600, .68);
    Check(Levels().Length == before + 1 && Levels()[^1] == 68, "A transient slider failure retries once after backoff");

    fake.RetryAfter = TimeSpan.FromSeconds(1);
    await Poll(13000, .69);
    before = fake.Requests.Count;
    await Poll(13200, .73, rows[3]);
    await Poll(13900, .88);
    Check(fake.Requests.Count == before, "A volume Retry-After blocks both slider motion and transport");
    await Poll(14100, .88);
    Check(fake.Last.Name == "play" && fake.Last.Body.GetProperty("uris")[0].GetString() == rows[3].Track.Uri,
        "A row selected during a slider cooldown plays when it ends");
    await Poll(14101, .88);
    Check(Levels()[^1] == 88, "The latest volume is applied as soon as the rate limit expires");

    fake.FailNext = true;
    await Poll(14600, .88, rows[4]);
    await Poll(14700, .12);
    before = fake.Commands.Count;
    await Poll(14800, .12);
    Check(fake.Commands.Count == before && fake.Last.Name == "volume" && Levels()[^1] == 12,
        "A slider works during a failed track change without shortening its retry delay");
    await Poll(15200, .12);
    Check(fake.Last.Name == "play" && fake.Last.Body.GetProperty("uris")[0].GetString() == rows[4].Track.Uri,
        "A successful volume change does not discard a pending track retry");
    before = Levels().Length;
    await Poll(15600, .84, playing: false, proxy: false);
    await Poll(15800, .84, rows[3]);
    await Poll(16000, .84);
    Check(Levels().Length == before, "Leaving Custom music resets the slider baseline");
}

async Task CheckMuteBeforePlayback(NativeRow[] rows)
{
    var fake = new FakePlayer();
    using var client = new HttpClient(fake) { BaseAddress = new Uri("http://127.0.0.1") };
    await using var player = new NativePlayback(client, true, true);
    var start = DateTime.UtcNow;
    Task Tick(int now, double level, bool active, NativeRow? row = null) =>
        player.TickAsync(new SaveSnapshot(active, 1900, start.AddMilliseconds(now), 201, level, false, false),
            true, true, row, null, now, CancellationToken.None, row != null ? start.AddMilliseconds(now) : null);
    await Tick(0, .4, true, rows[0]);
    await Tick(200, .4, false);
    var gate = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
    fake.BeforePost = (name, token) => name == "volume" ? gate.Task.WaitAsync(token) : Task.CompletedTask;
    await Tick(400, 0, true);
    await Tick(800, 0, true);
    Check(fake.Commands.Select(c => c.Name).SequenceEqual(["play", "pause", "volume"]) &&
        fake.Last.Body.GetProperty("volume").GetInt32() == 0,
        "Resume waits for a new mute even when its acknowledgement takes longer than the decode window");
    await Tick(850, 0, false);
    Check(fake.Last.Name == "pause", "Pause can still cancel a resume while mute is in flight");
    gate.SetResult();
    fake.BeforePost = null;
    await Tick(900, 0, true);
    var watch = Stopwatch.StartNew();
    while (fake.Last.Name != "play" && watch.ElapsedMilliseconds < 2000)
    {
        await Tick(1250, 0, true);
        await Task.Delay(5);
    }
    Check(fake.Last.Name == "play" && !fake.Last.Body.EnumerateObject().Any(),
        "Acknowledging mute lets a new resume keep its track position");
    await Tick(1500, .6, true);
    await Tick(1720, 0, true, rows[1]);
    await Tick(1760, 0, true);
    Check(fake.Commands.TakeLast(3).Select(c => c.Name).SequenceEqual(["volume", "volume", "play"]) &&
        fake.Commands[^2].Body.GetProperty("volume").GetInt32() == 0,
        "A row and mute in the same save apply mute before the exact track");
}

async Task CheckVolumeOwnership(NativeRow[] rows)
{
    var fake = new FakePlayer();
    using var client = new HttpClient(fake) { BaseAddress = new Uri("http://127.0.0.1") };
    var player = new NativePlayback(client, true, true);
    var start = DateTime.UtcNow;
    var save = new SaveSnapshot(true, 1900, start, 201, .5, false, false);
    Task Poll(long ms, NativeRow? row = null, DateTime? decoded = null) =>
        player.TickAsync(save, true, true, row, null, ms, CancellationToken.None, decoded);
    await Poll(0, rows[0]);

    // External pauses playback before the watcher's next status check. The newer
    // slider save only authorizes a volume change, so the bridge ignores stale play.
    fake.Playing = false;
    save = save with { LastWriteTimeUtc = start.AddMilliseconds(2000), Volume = .16 };
    await Poll(2000);
    Check(fake.Last.Name == "volume" && fake.Requests[^1].Ticks == save.LastWriteTimeUtc.Ticks.ToString(),
        "A native slider uses its own fresh save time after a Web pause");
    fake.IgnoreNext = true;
    await Poll(4100);
    Check(!fake.Playing && fake.Last.Name == "play" &&
        fake.Requests.TakeLast(2).All(r => r.Ticks == start.Ticks.ToString()),
        "Status and play enforcement do not inherit a fresh slider timestamp");
    var before = fake.Requests.Count;
    save = save with { LastWriteTimeUtc = start.AddMilliseconds(4200), Volume = .01 };
    await Poll(4200);
    await Poll(8300);
    Check(!fake.Playing && fake.Requests.Count == before + 1 && fake.Last.Body.GetProperty("volume").GetInt32() == 0,
        "Mute works after ignored enforcement without resuming External playback");
    var selected = start.AddMilliseconds(8400);
    await Poll(8400, rows[1], selected);
    Check(fake.Playing && fake.Requests[^1].Ticks == selected.Ticks.ToString(),
        "A fresh native row, even with no new save, deliberately retakes playback");

    // A temporarily unavailable device rejects a slider request. A later Web volume
    // change wins over that retry even if a fresh native row has since started.
    var adjusted = start.AddMilliseconds(9000);
    save = save with { LastWriteTimeUtc = adjusted, Volume = .62 };
    fake.RejectNext = HttpStatusCode.Conflict;
    await Poll(9000);
    selected = start.AddMilliseconds(9600);
    save = save with { LastWriteTimeUtc = start.AddMilliseconds(9500) };
    await Poll(9600, rows[2], selected);
    fake.IgnoreNext = true;
    await Poll(13200);
    Check(fake.Last.Name == "volume" && fake.Requests[^1].Ticks == adjusted.Ticks.ToString(),
        "An old volume retry cannot override Web volume by borrowing a new song's timestamp");
    fake.Playing = false;
    await Poll(13800);
    Check(fake.Playing && fake.Last.Name == "play" && fake.Requests[^1].Ticks == selected.Ticks.ToString(),
        "An ignored slider retry does not disable the four-second playback guard");
}

async Task CheckParallelVolume(NativeRow[] rows)
{
    var fake = new FakePlayer();
    using var client = new HttpClient(fake) { BaseAddress = new Uri("http://127.0.0.1") };
    var current = true;
    await using var player = new NativePlayback(client, true, true, _ => current);
    var started = DateTime.UtcNow;
    Task Tick(long t, double level, NativeRow? row = null) =>
        player.TickAsync(new SaveSnapshot(true, 1900, started.AddMilliseconds(t), 201, level, false, false),
            true, true, row, null, t, CancellationToken.None);
    int[] Levels() => fake.Commands.Where(c => c.Name == "volume").Select(c => c.Body.GetProperty("volume").GetInt32()).ToArray();
    TaskCompletionSource Hold()
    {
        var gate = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        fake.BeforePost = (command, token) => command == "volume" ? gate.Task.WaitAsync(token) : Task.CompletedTask;
        return gate;
    }
    async Task Drain(long t, double level, int count)
    {
        var wait = Stopwatch.StartNew();
        while (Levels().Length < count && wait.ElapsedMilliseconds < 2000)
        {
            await Tick(t, level);
            await Task.Delay(5);
        }
    }
    await Tick(0, .5, rows[0]);
    current = false;
    await Tick(10, .25);
    current = true;
    await Tick(11, .25);
    Check(Levels().SequenceEqual([25]), "A superseded volume preflight cannot delay a fresh save");

    var rejected = Hold();
    await Tick(200, .4);
    await Tick(400, .7);
    await Tick(430, .7, rows[1]);
    fake.BeforePost = null;
    rejected.SetException(new HttpRequestException("Unsupported device", null, HttpStatusCode.UnprocessableEntity));
    await Drain(600, .7, 3);
    Check(Levels().SequenceEqual([25, 40, 70]) && fake.Requests[^1].Ticks == started.AddMilliseconds(400).Ticks.ToString(),
        "A delayed device rejection cannot suppress a new gesture or change its revision to a newer row");

    var previous = Hold();
    await Tick(800, .33);
    player.ImportChanged();
    await Tick(850, .71, rows[3]);
    await Tick(860, .33);
    fake.BeforePost = null;
    previous.SetResult();
    await Drain(1100, .33, 5);
    Check(Levels().SequenceEqual([25, 40, 70, 33, 33]) && fake.Requests[^1].Ticks == started.AddMilliseconds(860).Ticks.ToString(),
        "An acknowledgement from an old import cannot consume the new folder's gesture");
}

async Task CheckDelayedPlaylistSave(NativeRow[] rows)
{
    var fake = new FakePlayer();
    using var client = new HttpClient(fake) { BaseAddress = new Uri("http://127.0.0.1") };
    var player = new NativePlayback(client, true, true);
    var start = DateTime.UtcNow;
    Task Tick(int now, int id, bool active, double level, NativeRow? row = null) =>
        player.TickAsync(new SaveSnapshot(active, 1900, start.AddMilliseconds(row == null ? now : 0),
            id, level, false, false), true, true, row, null, now, CancellationToken.None,
            row == null ? null : start.AddMilliseconds(now));
    await Tick(0, 201, true, .5, rows[0]);
    await Tick(100, 201, true, .5, rows[^1]);
    await Tick(120, 201, true, .22);
    Check(player.HasRecentSelection(start.AddMilliseconds(200)) &&
        !player.HasRecentSelection(start.AddMilliseconds(2200)),
        "An early selection survives an interim slider save but expires after two seconds");
    await Tick(200, 202, true, .22);
    Check(!player.HasRecentSelection(start.AddMilliseconds(210)),
        "An early decode belongs to only one delayed playlist change");
    await Tick(230, 202, false, .22);
    await Tick(4800, 202, false, .22);
    Check(!fake.Playing && fake.Commands.Select(c => c.Name).SequenceEqual(["play", "play", "volume", "pause"]),
        "An intervening slider save cannot drop pause after a playlist change");
}

async Task CheckNativeSession(string work, string root)
{
    // Exercise the actual timed watcher with isolated game files. This process is a lifetime
    // signal only. Path scanning is disabled and HTTP stops at the in-memory transport.
    using var lifetime = Process.GetCurrentProcess();
    var rows = NativeLibrary.Load(root)!.Rows().ToArray();
    var music = Path.Combine(work, "watch-music.sav");
    var custom = Path.Combine(work, "watch-custom.sav");
    var log = Path.Combine(work, "watch.log");
    File.WriteAllBytes(custom, CustomMusicSave.ReplaceAddress(EmptySave(), root)!);
    File.WriteAllBytes(music, MusicSave(true, 201));
    File.SetLastWriteTimeUtc(music, lifetime.StartTime.ToUniversalTime().AddSeconds(-5));
    File.WriteAllText(log, "");

    var bridge = new Uri("http://127.0.0.1");
    var events = Channel.CreateUnbounded<(long At, string Name, JsonElement Body)>();
    var handler = new FakePlayer { OnPost = (at, name, body) => events.Writer.TryWrite((at, name, body)) };
    using var http = new HttpClient(handler) { BaseAddress = bridge };
    using var stop = new CancellationTokenSource(TimeSpan.FromSeconds(15));
    var session = new NativeSession(lifetime, music, custom, log, root, bridge,
        pauseBuiltIn: true, trackEnabled: true, quiet: true);
    var watch = session.WatchAsync(http, stop.Token, allowPathFallback: false);
    Task<(long At, string Name, JsonElement Body)> Next() =>
        events.Reader.ReadAsync(stop.Token).AsTask().WaitAsync(TimeSpan.FromSeconds(2));
    // Two quick saves can share one filesystem time. Replace atomically so the
    // watcher can never see an intermediate file with a different timestamp.
    static void RewriteAtSameTime(string path, byte[] data)
    {
        var written = File.GetLastWriteTimeUtc(path);
        var replacement = path + ".next";
        File.WriteAllBytes(replacement, data);
        File.SetLastWriteTimeUtc(replacement, written);
        File.Move(replacement, path, overwrite: true);
        if (File.GetLastWriteTimeUtc(path) != written) throw new IOException("Fixture timestamp was not preserved.");
    }
    const int sampleCount = 30;
    long finalStamp = 0;
    try
    {
        await Task.Delay(120);
        Check(!events.Reader.TryPeek(out _), "Watcher is passive on startup with an old playing save");
        File.WriteAllBytes(music, MusicSave(true, 201));
        var latency = new double[sampleCount];
        for (int i = 0; i < latency.Length; ++i)
        {
            // Vary the phase relative to the timer. Report timing without making CI depend
            // on exact OS scheduling. Each command must still arrive within Next's timeout.
            await Task.Delay(i * 13 % 35);
            finalStamp = DateTime.UtcNow.Ticks / TimeSpan.TicksPerMillisecond * TimeSpan.TicksPerMillisecond;
            var decoded = Decode(rows[i].Track.Bytes, new DateTime(finalStamp, DateTimeKind.Utc));
            var start = Stopwatch.GetTimestamp();
            File.AppendAllText(log, decoded);
            var sent = await Next();
            latency[i] = Stopwatch.GetElapsedTime(start, sent.At).TotalMilliseconds;
            if (sent.Name != "play" || sent.Body.GetProperty("uris")[0].GetString() != rows[i].Track.Uri)
                throw new InvalidOperationException($"Watcher selected the wrong row on sample {i + 1}.");
        }
        Array.Sort(latency);
        Check(!events.Reader.TryPeek(out _), "Every log append selects its exact row once without scanning");
        Console.WriteLine($"Watcher WAV event to HTTP handler ({latency.Length} samples, no network) " +
            $"p50={latency[14]:F1} ms p95={latency[28]:F1} ms max={latency[^1]:F1} ms");

        using (var output = File.Open(log, FileMode.Append, FileAccess.Write, FileShare.ReadWrite | FileShare.Delete))
        {
            await Task.Delay(600);
            var start = Stopwatch.GetTimestamp();
            output.Write(Encoding.ASCII.GetBytes(Decode(rows[34].Track.Bytes) + Decode(rows[35].Track.Bytes)));
            output.Flush();
            var burst = await Next();
            Check(burst.Body.GetProperty("uris")[0].GetString() == rows[35].Track.Uri,
                "A burst of decodes on an open game log after idle starts only the final selection");
            Console.WriteLine($"Open log change after idle: {Stopwatch.GetElapsedTime(start, burst.At).TotalMilliseconds:F1} ms");
        }
        File.WriteAllBytes(music, MusicSave(false, 201)[..^2]);
        await Task.Delay(100);
        Check(!events.Reader.TryPeek(out _), "Watcher ignores an interrupted save instead of pausing");
        File.WriteAllBytes(music, MusicSave(false, 201));
        Check((await Next()).Name == "pause", "A complete pause arrives without an importer event");
        RewriteAtSameTime(music, MusicSave(true, 201));
        var resume = await Next();
        Check(resume.Name == "play" && !resume.Body.EnumerateObject().Any(),
            "A same-timestamp resume keeps the existing track position");
        File.WriteAllBytes(music, MusicSave(true, 201, .18, false, true));
        var volume = await Next();
        var shuffle = await Next();
        var repeat = await Next();
        Check(volume.Name == "volume" && volume.Body.GetProperty("volume").GetInt32() == 18 &&
            shuffle.Name == "shuffle" && !shuffle.Body.GetProperty("state").GetBoolean() &&
            repeat.Name == "repeat" && repeat.Body.GetProperty("state").GetString() == "context",
            "The watcher forwards volume, shuffle and repeat in order");
        var release = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        handler.BeforePost = (command, token) => command == "volume" ? release.Task.WaitAsync(token) : Task.CompletedTask;
        File.WriteAllBytes(music, MusicSave(true, 201, .31, false, true));
        var first = await Next();
        foreach (var level in new[] { .55, .39, .18 })
            File.WriteAllBytes(music, MusicSave(true, 201, level, false, true));
        File.AppendAllText(log, Decode(rows[44].Track.Bytes, DateTime.UtcNow));
        var skip = await Next();
        File.WriteAllBytes(music, MusicSave(false, 201, .18, false, true));
        var paused = await Next();
        File.WriteAllBytes(music, MusicSave(true, 201, .18, false, true));
        var resumed = await Next();
        Check(skip.Name == "play" && skip.Body.GetProperty("uris")[0].GetString() == rows[44].Track.Uri &&
            paused.Name == "pause" && resumed.Name == "play" && !resumed.Body.EnumerateObject().Any() &&
            !events.Reader.TryPeek(out _),
            "A blocked volume request cannot stall skip, pause or resume");
        release.TrySetResult();
        var final = await Next();
        handler.BeforePost = null;
        Check(first.Name == "volume" && first.Body.GetProperty("volume").GetInt32() == 31 &&
            final.Name == "volume" && final.Body.GetProperty("volume").GetInt32() == 18,
            "A delayed drag sends only the final volume after the first request completes");

        var previous = Path.Combine(work, ".spotify-previous");
        Directory.Move(root, previous);
        try
        {
            File.WriteAllBytes(music, MusicSave(false, 201, .18, false, true));
            Check((await Next()).Name == "pause", "Pause remains available during a library swap");
            var muted = MusicSave(false, 201, .01, false, true);
            var muteAt = Stopwatch.GetTimestamp();
            RewriteAtSameTime(music, muted);
            var mute = await Next();
            Check(mute.Name == "volume" && mute.Body.GetProperty("volume").GetInt32() == 0,
                "A same-size, same-timestamp mute survives a library swap");
            Console.WriteLine($"Same-timestamp mute to HTTP handler: {Stopwatch.GetElapsedTime(muteAt, mute.At).TotalMilliseconds:F1} ms");
            RewriteAtSameTime(music, muted);
            await Task.Delay(150);
            Check(!events.Reader.TryPeek(out _), "A duplicate file notification never resends an unchanged mute");
            File.WriteAllBytes(music, MusicSave(true, 201, .18, false, true));
            File.AppendAllText(log, Decode(rows[13].Track.Bytes, DateTime.UtcNow));
            var restored = await Next();
            await Task.Delay(150);
            Check(restored.Name == "volume" && restored.Body.GetProperty("volume").GetInt32() == 18 &&
                !events.Reader.TryPeek(out _), "Resume and row selection wait for a validated replacement");
        }
        finally { Directory.Move(previous, root); }
        var recovered = await Next();
        Check(recovered.Name == "play" && recovered.Body.GetProperty("uris")[0].GetString() == rows[13].Track.Uri,
            "A selection made during a short swap starts its exact row once the library returns");

        File.WriteAllBytes(music, MusicSave(true, 202, .18));
        File.AppendAllText(log, Decode(rows[^1].Track.Bytes));
        var switched = await Next();
        Check(switched.Name == "play" && switched.Body.GetProperty("offsetPosition").GetInt32() == 7,
            "Changing playlists maps a duplicate URI to its original context position");
        await Task.Delay(10);
        File.AppendAllText(log, Decode(rows[10].Track.Bytes, DateTime.UtcNow));
        Check((await Next()).Body.GetProperty("uris")[0].GetString() == rows[10].Track.Uri,
            "A decoded row starts even before the new playlist ID reaches disk");
        File.WriteAllBytes(music, MusicSave(true, 202, .43));
        var interim = await Next();
        Check(interim.Name == "volume" && interim.Body.GetProperty("volume").GetInt32() == 43,
            "The slider still works while the new playlist ID is pending");
        File.WriteAllBytes(music, MusicSave(false, 201, .43));
        Check((await Next()).Name == "pause", "A volume write before a delayed playlist change preserves pause");
        await Task.Delay(10);
        File.AppendAllText(log, Decode(rows[^1].Track.Bytes, DateTime.UtcNow));
        await Task.Delay(100);
        File.WriteAllBytes(music, MusicSave(true, 202, .43));
        Check((await Next()).Body.GetProperty("offsetPosition").GetInt32() == 7,
            "A decode received while paused survives a delayed playing save for another list");
        File.WriteAllBytes(music, MusicSave(true, 200));
        Check((await Next()).Name == "pause", "Spirit City's own Liked list pauses Spotify");

        var single = Path.Combine(root, rows[^1].Playlist.Folder);
        File.WriteAllBytes(custom, CustomMusicSave.ReplaceAddress(EmptySave(), single)!);
        File.WriteAllBytes(music, MusicSave(true, 201));
        File.AppendAllText(log, Decode(rows[0].Track.Bytes, DateTime.UtcNow));
        await Task.Delay(120);
        Check(!events.Reader.TryPeek(out _), "A manual single-folder import ignores another playlist's decode");
        File.AppendAllText(log, Decode(rows[^1].Track.Bytes, DateTime.UtcNow));
        Check((await Next()).Body.GetProperty("offsetPosition").GetInt32() == 7,
            "A manual single-folder import plays its own rows");
        File.WriteAllBytes(custom, CustomMusicSave.ReplaceAddress(EmptySave(), Path.Combine(work, "Real Music"))!);
        Check((await Next()).Name == "pause", "Switching to personal Custom music pauses Spotify even if the ID is reused");

        RewriteAtSameTime(custom, CustomMusicSave.ReplaceAddress(EmptySave(), root)!);
        File.AppendAllText(log, Decode(rows[0].Track.Bytes, DateTime.UtcNow));
        Check((await Next()).Name == "play", "A same-timestamp reimport restores native controls");
        var cancelled = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        handler.BeforePost = async (command, token) =>
        {
            if (command != "volume") return;
            try { await Task.Delay(Timeout.Infinite, token); }
            finally { if (token.IsCancellationRequested) cancelled.TrySetResult(); }
        };
        File.WriteAllBytes(music, MusicSave(true, 201, .71));
        Check((await Next()).Name == "volume", "A slider request can be in flight at shutdown");
        stop.Cancel();
        await cancelled.Task.WaitAsync(TimeSpan.FromSeconds(2));
    }
    finally
    {
        stop.Cancel();
        try { await watch.WaitAsync(TimeSpan.FromSeconds(2)); }
        catch (OperationCanceledException) when (stop.IsCancellationRequested) { }
    }
    Check(watch.IsCompleted && !events.Reader.TryPeek(out _), "Watcher exits cleanly without queued commands");
    Check(handler.Requests.Where(r => r.Path == "play").ElementAt(sampleCount - 1).Ticks == finalStamp.ToString(),
        "The watcher preserves the logged UTC import time when the game delays a save");

    // Reattaching while paused can pick up an older import from this game's log.
    // A new playing save may precede the actual row decode by several frames.
    File.WriteAllBytes(music, MusicSave(false, 201));
    File.WriteAllText(log, Decode(rows[0].Track.Bytes, DateTime.UtcNow.AddSeconds(-3)));
    var restartHandler = new FakePlayer();
    using var restartedHttp = new HttpClient(restartHandler) { BaseAddress = bridge };
    using var restartStop = new CancellationTokenSource(TimeSpan.FromSeconds(5));
    var restarted = new NativeSession(lifetime, music, custom, log, root, bridge,
        pauseBuiltIn: true, trackEnabled: true, quiet: true);
    var reattached = restarted.WatchAsync(restartedHttp, restartStop.Token, allowPathFallback: false);
    try
    {
        await Task.Delay(140);
        File.WriteAllBytes(music, MusicSave(true, 201));
        await Task.Delay(120);
        File.AppendAllText(log, Decode(rows[1].Track.Bytes));
        await Task.Delay(400);
    }
    finally
    {
        restartStop.Cancel();
        try { await reattached.WaitAsync(TimeSpan.FromSeconds(2)); }
        catch (OperationCanceledException) when (restartStop.IsCancellationRequested) { }
    }
    var plays = restartHandler.Commands.Where(c => c.Name == "play").ToArray();
    Check(plays.Length == 1 && plays[0].Body.GetProperty("uris")[0].GetString() == rows[1].Track.Uri,
        "Reattaching while paused does not replay an older decode before a newly chosen row");
}

// Check a real installation without changing the save or launching either executable.
// Keep the proposed replacement entirely in memory. The write and backup paths are
// separately covered by CheckGameFiles and the disposable saves below.
if (args is ["--check-import", var customFile, var musicRoot])
{
    var original = File.ReadAllBytes(customFile);
    var old = CustomMusicSave.Read(original);
    Check(old != null, "Custom import property is recognized");
    Check(CustomMusicSave.CanSeed(old!, musicRoot), "Existing import may safely follow the generated parent folder");
    var simulated = CustomMusicSave.ReplaceAddress(original, musicRoot);
    Check(simulated != null && CustomMusicSave.Same(CustomMusicSave.Read(simulated), musicRoot),
        "The proposed folder address round-trips correctly");
    var installedLibrary = NativeLibrary.Load(musicRoot);
    Check(installedLibrary != null, "The controller accepts the installed manifest and every WAV length");
    Console.WriteLine($"Folders={installedLibrary!.Playlists.Count}, rows={installedLibrary.Rows().Count()}");
    Check(File.ReadAllBytes(customFile).SequenceEqual(original), "The actual save is unchanged");
    return;
}

// The package smoke test runs the real file watcher against a loopback-only mock Spotify
// service. Require the fixture handshake before starting, never use a default device or port.
if (args is ["--loopback-fixture", var fixturePort, var folder, var nonce])
{
    if (!Guid.TryParse(nonce, out _) || !int.TryParse(fixturePort, out var port) || port is < 1 or > 65535)
        throw new ArgumentException("Invalid fixture arguments.");
    using var http = new HttpClient(new HttpClientHandler { AllowAutoRedirect = false, UseProxy = false })
    {
        BaseAddress = new Uri($"http://127.0.0.1:{port}"), Timeout = TimeSpan.FromSeconds(8)
    };
    if (await http.GetStringAsync("/test/session") != nonce) throw new InvalidOperationException("Not a test bridge.");
    http.DefaultRequestHeaders.Add("X-Spirit-Sync-Test", nonce);
    var test = Directory.CreateTempSubdirectory("spirit-loopback-");
    try
    {
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(90));
        using var owner = Process.GetCurrentProcess();
        var music = Path.Combine(test.FullName, "music.sav");
        var imports = Path.Combine(test.FullName, "imports.sav");
        var log = Path.Combine(test.FullName, "game.log");
        File.WriteAllBytes(imports, CustomMusicSave.ReplaceAddress(EmptySave(), folder)!);
        File.WriteAllBytes(music, MusicSave(true, 201));
        File.WriteAllText(log, "");
        var rows = NativeLibrary.Load(folder)!.Rows().ToArray();
        var session = new NativeSession(owner, music, imports, log, folder, http.BaseAddress, true, true, true);
        var monitoring = session.WatchAsync(http, timeout.Token, allowPathFallback: false);
        var playing = true;
        var volume = .42;
        Console.WriteLine("listening");
        while (await Console.In.ReadLineAsync(timeout.Token) is { } input && input != "done")
        {
            if (input is "pause" or "resume")
            {
                playing = input == "resume";
                File.WriteAllBytes(music, MusicSave(playing, 201, volume));
            }
            else if (input.StartsWith("volume:", StringComparison.Ordinal) &&
                int.TryParse(input.AsSpan(7), out var level) && level is >= 0 and <= 100)
            {
                volume = level / 100d;
                File.WriteAllBytes(music, MusicSave(playing, 201, volume));
            }
            else if (input == "builtin") File.WriteAllBytes(music, MusicSave(true, 200));
            else File.AppendAllText(log, Decode(rows[int.Parse(input)].Track.Bytes, DateTime.UtcNow));
        }
        timeout.Cancel();
        try { await monitoring; } catch (OperationCanceledException) when (timeout.IsCancellationRequested) { }
    }
    finally { test.Delete(recursive: true); }
    return;
}

var work = Directory.CreateTempSubdirectory("spirit-sync-").FullName;
try
{
    var root = Path.Combine(work, "Spotify");
    var save = Path.Combine(work, "test.sav");
    var empty = EmptySave();
    Check(CustomMusicSave.Read(empty) == "", "Empty FString is a valid unconfigured import");
    var wide = CustomMusicSave.ReplaceAddress(empty, @"C:\日本語\Å\🍃")!;
    Check(CustomMusicSave.Read(wide) == "C:/日本語/Å/🍃/", "UTF-16 surrogate pairs round-trip through a negative length");
    var ascii = CustomMusicSave.ReplaceAddress(wide, @"C:\Music")!;
    Check(CustomMusicSave.Read(ascii) == "C:/Music/" && ascii.AsSpan().EndsWith("None\0\0\0\0\0"u8),
        "Switching to ASCII preserves the following save fields");
    Check(CustomMusicSave.Read(wide[..^22]) == null, "Truncated property cannot be seeded");
    if (OperatingSystem.IsWindows()) CustomLinkChecks.Run(work, empty, Check);
    if (args is ["--check-custom-link"])
    {
        Console.WriteLine($"{passed} checks passed.");
        return;
    }

    var repeated = new ImportTrack("Song <1>", "雨", "spotify:track:t1", 218543, 0);
    var second = repeated with { Title = "Track / two", Uri = "spotify:track:t2", ContextPosition = 1 };
    var more = Enumerable.Range(0, 101).Select(i => second with { Uri = "spotify:track:s" + i }).ToList();
    var a = new ImportPlaylist("spotify:playlist:AB", "Evening", [repeated, second, repeated with { ContextPosition = 7 }]);
    var b = new ImportPlaylist("spotify:liked", "Liked Songs", more);
    var c = new ImportPlaylist("spotify:album:x", "evening", [second]);
    var result = LibraryBuilder.Publish(work, [a,b,c]);
    var library = NativeLibrary.Load(root)!;
    var rows = library.Rows().ToArray();
    Check(result is { Changed: true, Tracks: 105, Playlists: 3, Folders: 4 } &&
        library.Playlists.Select(l => l.Folder).Distinct(StringComparer.OrdinalIgnoreCase).Count() == 4 &&
        library.Playlists.Select(l => l.PartStart).SequenceEqual([null, 0, 100, null]),
        "Three collections with duplicate names and a paged list use four distinct folders");
    Check(rows.Select(r => r.Track.Bytes).Distinct().Count() == rows.Length
        && rows.Max(r => Math.Abs((r.Track.Bytes - 44) / 16d - repeated.DurationMs)) < 15,
        "Every same-duration row has a distinct encoded length within 15 ms");
    CheckProxyValidation(work, root, rows);
    var wav = Path.Combine(root,rows[0].RelativePath);
    using (var stream = File.OpenRead(wav))
    {
        var header = new byte[44];
        stream.ReadExactly(header);
        Check(header.AsSpan().StartsWith("RIFF"u8) && BitConverter.ToInt32(header,40) + 44 == stream.Length &&
            stream.ReadByte() == 0, "Valid silent PCM header and data");
    }
    Check(!LibraryBuilder.Publish(work, [a,b,c]).Changed, "An unchanged library is reused");
    Check(!LibraryBuilder.Publish(work, []).Changed, "No import preserves working files");
    var priorBytes = File.ReadAllBytes(Path.Combine(root, NativeLibrary.Manifest));
    var foreign = Path.Combine(root, "Personal.txt");
    File.WriteAllText(foreign,"keep");
    try { LibraryBuilder.Publish(work, [b]); } catch (InvalidDataException) { }
    Check(File.Exists(foreign) && File.ReadAllBytes(Path.Combine(root, NativeLibrary.Manifest)).SequenceEqual(priorBytes),
        "An unexpected file prevents replacement without changing the live library");
    File.Delete(foreign);
    Check(LibraryBuilder.Publish(work, [b,a]).Changed && NativeLibrary.Load(root)!.Rows().First().Track.Bytes == rows[3].Track.Bytes,
        "Refreshing without a restart preserves existing row identities");

    File.WriteAllBytes(save, empty);
    Check(CustomMusicSave.Seed(save, root) && File.ReadAllBytes(save + ".spirit-sync.bak").SequenceEqual(empty),
        "Auto-seed backs up a valid empty import");
    var privateMusic = Directory.CreateDirectory(Path.Combine(work, "Real Music")).FullName;
    File.WriteAllBytes(save, CustomMusicSave.ReplaceAddress(empty, privateMusic)!);
    Check(!CustomMusicSave.Seed(save, root) && CustomMusicSave.Same(CustomMusicSave.Read(File.ReadAllBytes(save)), privateMusic),
        "Existing personal Custom music is left alone");

    var log = new AudioImportLog(Path.Combine(work,"game.log"), DateTime.UtcNow);
    var line = Decode(1782044);
    Check(log.Consume(line[..92]) == null && log.Consume(line[92..]) == 1782044,
        "Split audio log lines produce one event after import succeeds");
    Check(log.Consume(Decode(2450044) + Decode(2020044)) == 2020044 && log.Consume("other line\n") == null,
        "Rapid skips coalesce to the last newly decoded row");

    var handler = new FakePlayer();
    using var http = new HttpClient(handler) { BaseAddress = new Uri("http://127.0.0.1") };
    var player = new NativePlayback(http, true, true);
    var state = new SaveSnapshot(true, 1900, DateTime.UtcNow, 201, 0.5, false, false);
    Task Poll(long ms, NativeRow? row = null, bool proxy = true) =>
        player.TickAsync(state, proxy, true, row, null, ms, CancellationToken.None);
    await Poll(0);
    Check(handler.Commands.Count == 0, "Never resume an unrelated song while waiting for a row");
    await Poll(90, rows[2]);
    Check(handler.Commands.Count == 1 && handler.Last.Name == "play"
        && handler.Last.Body.GetProperty("offsetPosition").GetInt32() == 7, "Exact duplicate occurrence with context and no initial volume push");
    state = state with { IsPlaying = false };
    await Poll(200);
    await Poll(300);
    Check(handler.Commands.Count == 2 && handler.Last.Name == "pause", "Pause is edge-triggered");
    state = state with { IsPlaying = true };
    await Poll(400);
    Check(handler.Last.Name == "play" && !handler.Last.Body.EnumerateObject().Any(), "Resume retains position");
    state = state with { Volume = .27, IsLoop = true, IsShuffle = true };
    await Poll(490);
    await Poll(580);
    await Poll(670);
    Check(handler.Commands.TakeLast(3).Select(c => c.Name).SequenceEqual(["volume","shuffle","repeat"]),
        "Native volume, shuffle and repeat use one ordered command stream");
    await Poll(850,rows[103]);
    Check(handler.Last.Body.GetProperty("uris").GetArrayLength() > 1 && handler.Last.Body.GetProperty("shuffle").GetBoolean(),
        "Last Liked row keeps playable successors under shuffle");
    handler.FailNext = true;
    await Poll(950, rows[1]);
    var beforeRetry = handler.Commands.Count;
    await Poll(1050);
    await Poll(1550);
    Check(handler.Commands.Count == beforeRetry + 1 && handler.Last.Body.GetProperty("offsetUri").GetString() == second.Uri,
        "Failed exact play retries without flooding the bridge");
    handler.Playing = false;
    await Poll(5750);
    Check(handler.Last.Name == "play" && !handler.Last.Body.EnumerateObject().Any(), "Playing proxy is enforced every four seconds");
    await Poll(5900, proxy:false);
    handler.Playing = true;
    await Poll(10100, proxy:false);
    Check(handler.Commands.TakeLast(2).All(c => c.Name == "pause"), "Built-in music pauses Spotify and enforces it");
    var prior = handler.Commands.Count;
    try { await player.TickAsync(state, true, true, rows[0], null, 10200, new CancellationToken(true)); }
    catch (OperationCanceledException) { }
    Check(handler.Commands.Count == prior, "Session cancellation prevents post-exit commands");

    CheckExternalMenu();
    CheckGameFiles(work);
    LibraryChecks.Run(Check);
    ClearChecks.Run(Check);
    PageChecks.Run(work, Check);
    EditChecks.Run(Check);
    await CheckPlaybackRaces(rows);
    await NativeRecoveryChecks.Run(rows[3..10], Check);
    await CheckVolume(rows);
    await CheckMuteBeforePlayback(rows);
    await CheckVolumeOwnership(rows);
    await CheckParallelVolume(rows);
    await CheckDelayedPlaylistSave(rows);
    await CheckNativeSession(work, root);

    if (args.Length == 1)
    {
        var snapshot = NativeMusicSave.Read(Path.Combine(args[0], "SCLS_MusicPlayer.sav"));
        Check(snapshot is { CurrentPlaylistId: 201, IsPlaying: false, IsLoop: true, Volume: 1 },
            "Local pre-test save decoded");
        var import = CustomMusicSave.Read(File.ReadAllBytes(Path.Combine(args[0], "SCLS_CustomMusic.sav")));
        Check(import?.EndsWith("Liked Songs/") == true, "Local Custom address decoded");
        var captured = new AudioImportLog(Path.Combine(args[0], "first-test.log"), DateTime.MinValue);
        Check(captured.ReadLatest() == 5264044 && captured.ReadLatest() is null, "Live game log gives the expected final row exactly once");
    }
    Console.WriteLine($"{passed} checks passed.");
}
finally { Directory.Delete(work, recursive:true); }

sealed class FakePlayer : HttpMessageHandler
{
    public bool Playing, FailNext, IgnoreNext;
    public bool ShuffleApplied = true;
    public string? Uri;
    public int ProgressMs;
    public TimeSpan? RetryAfter;
    public HttpStatusCode? RejectNext;
    public Func<CancellationToken, Task>? BeforeStatus;
    public Func<string, CancellationToken, Task>? BeforePost;
    public Action<long, string, JsonElement>? OnPost;
    public readonly List<(string Path, string Source, string Ticks)> Requests = new();
    public readonly List<(string Name,JsonElement Body)> Commands = new();
    public (string Name, JsonElement Body) Last => Commands[^1];
    protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellation)
    {
        var arrived = Stopwatch.GetTimestamp();
        var command = request.RequestUri!.Segments[^1];
        Requests.Add((command, request.Headers.GetValues("X-Spirit-Sync-Source").Single(),
            request.Headers.GetValues("X-Spirit-Sync-Save").Single()));
        if (RetryAfter is { } delay)
        {
            RetryAfter = null;
            var limited = new HttpResponseMessage(HttpStatusCode.TooManyRequests);
            limited.Headers.RetryAfter = new(delay);
            return limited;
        }
        if (request.Method == HttpMethod.Get)
        {
            if (BeforeStatus != null) await BeforeStatus(cancellation);
            return new(HttpStatusCode.OK) { Content = JsonContent.Create(new
            {
                connected = true, playback = new { is_playing = Playing, item = new { uri = Uri }, progress_ms = ProgressMs }
            }) };
        }
        Commands.Add((command, await request.Content!.ReadFromJsonAsync<JsonElement>(cancellationToken:cancellation)));
        OnPost?.Invoke(arrived, command, Last.Body);
        if (BeforePost != null) await BeforePost(command, cancellation);
        if (RejectNext is { } status)
        {
            RejectNext = null;
            return new(status);
        }
        if (IgnoreNext)
        {
            IgnoreNext = false;
            return new(HttpStatusCode.OK) { Content = JsonContent.Create(new { ok = true, ignored = true }) };
        }
        if (FailNext)
        {
            FailNext = false;
            return new(HttpStatusCode.ServiceUnavailable);
        }
        if (command is "play" or "pause") Playing = command == "play";
        return new(HttpStatusCode.OK) { Content = JsonContent.Create(new { ok = true, shuffleApplied = ShuffleApplied }) };
    }
}
