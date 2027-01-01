// Spirit City sorts Custom by its UTF-16 filenames and shows the part before
// the first period in the bottom bar. These two nonprinting characters keep
// that order without using the limited space for row numbers. They are only
// used inside the generated WAV directory. No bidi overrides or source text
// participate in the key, and the Spotify metadata stays unchanged.
static class NativeOrder
{
    internal const int Width = 16;
    private const int Limit = 1 << Width;
    private const char Zero = '\u200b', One = '\u200c';

    internal static int Read(string file)
    {
        if (file.Length <= Width) return -1;
        var value = 0;
        foreach (var c in file.AsSpan(0, Width))
        {
            if (c != Zero && c != One) return -1;
            value = 2 * value + (c == One ? 1 : 0);
        }
        return value;
    }

    private static string Prefix(int key) => string.Create(Width, key, (text, value) =>
    {
        for (var i = Width - 1; i >= 0; --i, value >>= 1) text[i] = (value & 1) == 0 ? Zero : One;
    });

    internal static void Apply(List<NativeTrack> tracks, Dictionary<int, int> oldKeys)
    {
        var count = tracks.Count;
        var keys = tracks.Select(t => oldKeys.GetValueOrDefault(t.Bytes, -1)).ToArray();

        // Keep the largest ordered set of prior keys with space for any gaps.
        // Subtracting the new row index reduces this to a longest nondecreasing
        // subsequence. Prepending to Liked Songs usually changes just one file.
        var tails = new int[count];
        var prior = new int[count];
        var length = 0;
        for (var i = 0; i < count; i++)
        {
            var adjusted = keys[i] - i;
            if (adjusted < 0 || adjusted > Limit - count) continue;
            int lo = 0, hi = length;
            while (lo < hi)
            {
                var mid = lo + (hi - lo) / 2;
                var row = tails[mid];
                if (keys[row] - row <= adjusted) lo = mid + 1;
                else hi = mid;
            }
            prior[i] = lo == 0 ? -1 : tails[lo - 1];
            tails[lo] = i;
            if (lo == length) length++;
        }

        // Leave space at both ends on a fresh build. When extending one
        // edge, allocate next to its neighbor instead of halving that space.
        var right = count;
        for (var left = length == 0 ? -1 : tails[length - 1]; ; left = prior[left])
        {
            var low = left < 0 ? -1 : keys[left];
            var high = right == count ? Limit : keys[right];
            var step = (high - low) / (right - left);
            if (left < 0 && right == count)
            {
                low = Limit / 8;
                step = (Limit - 2 * low) / (count + 1);
            }
            else if (left < 0 || right == count)
            {
                step = Math.Min(step, 2);
                if (left < 0) low = high - step * (right - left);
            }
            for (var i = left + 1; i < right; i++) keys[i] = low + step * (i - left);
            if (left < 0) break;
            right = left;
        }
        for (var i = 0; i < count; i++)
            tracks[i] = tracks[i] with { File = Prefix(keys[i]) + tracks[i].File };
    }
}
