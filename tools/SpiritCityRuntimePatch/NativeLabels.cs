using System.Runtime.InteropServices;
using System.Text.RegularExpressions;

// Spirit City 2.4.1 displays Arabic script as missing glyphs in both native
// music views. Convert only those runs for the generated path. The manifest,
// player, search results and Spotify all keep the original spelling.
sealed class NativeLabels : IDisposable
{
    private static readonly Regex Arabic = new(
        @"[\u0600-\u06ff\u0750-\u077f\u08a0-\u08ff\ufb50-\ufdff\ufe70-\ufefc]+",
        RegexOptions.CultureInvariant);
    private bool disabled = !OperatingSystem.IsWindows() ||
        string.Equals(Environment.GetEnvironmentVariable("SPIRIT_SYNC_NATIVE_ARABIC"),
            "original", StringComparison.OrdinalIgnoreCase);
    private IntPtr transliterator;

    internal string Display(string input)
    {
        if (disabled || !Arabic.IsMatch(input)) return input;
        try
        {
            if (transliterator == IntPtr.Zero)
            {
                int status = 0;
                transliterator = utrans_openU("Arabic-Latin; Latin-ASCII", -1, 0,
                    IntPtr.Zero, 0, IntPtr.Zero, ref status);
                if (transliterator == IntPtr.Zero || status > 0)
                {
                    disabled = true;
                    return input;
                }
            }
            return Arabic.Replace(input, m => Transliterate(m.Value));
        }
        catch (Exception ex) when (ex is DllNotFoundException or EntryPointNotFoundException or BadImageFormatException)
        {
            disabled = true;
            return input;
        }
    }

    private string Transliterate(string text)
    {
        if (text.Length > 2048) return text;
        var buffer = new char[text.Length * 8 + 32];
        text.CopyTo(0, buffer, 0, text.Length);
        int length = text.Length, limit = length, status = 0;
        utrans_transUChars(transliterator, buffer, ref length, buffer.Length, 0, ref limit, ref status);
        if (status > 0 || length <= 0 || length >= buffer.Length) return text;
        var result = new string(buffer, 0, length).Replace('\u02bf', '\'').Replace('\u02be', '\'');
        return char.ToUpperInvariant(result[0]) + result[1..];
    }

    public void Dispose()
    {
        if (transliterator != IntPtr.Zero) utrans_close(transliterator);
        transliterator = IntPtr.Zero;
    }

    // Use the Windows copy of ICU only. A system without the optional
    // transliterator still gets a complete library with original metadata.
    [DefaultDllImportSearchPaths(DllImportSearchPath.System32)]
    [DllImport("icu.dll", ExactSpelling = true, CallingConvention = CallingConvention.Cdecl, CharSet = CharSet.Unicode)]
    private static extern IntPtr utrans_openU(string id, int idLength, int direction, IntPtr rules,
        int rulesLength, IntPtr parseError, ref int status);

    [DefaultDllImportSearchPaths(DllImportSearchPath.System32)]
    [DllImport("icu.dll", ExactSpelling = true, CallingConvention = CallingConvention.Cdecl, CharSet = CharSet.Unicode)]
    private static extern void utrans_transUChars(IntPtr transform, [In, Out] char[] text,
        ref int textLength, int textCapacity, int start, ref int limit, ref int status);

    [DefaultDllImportSearchPaths(DllImportSearchPath.System32)]
    [DllImport("icu.dll", ExactSpelling = true, CallingConvention = CallingConvention.Cdecl)]
    private static extern void utrans_close(IntPtr transform);
}
