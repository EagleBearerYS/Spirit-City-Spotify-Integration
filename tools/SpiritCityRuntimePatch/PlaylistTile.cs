using System.Buffers.Binary;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.Runtime.Versioning;
using System.Security.Cryptography;
using System.Text;

// A Custom tile is about 1.65:1. The game draws a name at center-left and
// a hover button at bottom-right, independently of the supplied image.
[SupportedOSPlatform("windows")]
static class PlaylistTile
{
    private const int Width = 640, Height = 388;
    private static readonly Color[] Palette =
    [
        Color.FromArgb(44, 140, 148), Color.FromArgb(177, 76, 113),
        Color.FromArgb(80, 107, 180), Color.FromArgb(145, 83, 165),
        Color.FromArgb(192, 108, 65), Color.FromArgb(36, 139, 105),
    ];

    public static (byte[] Png, bool Original) Draw(ImportPlaylist playlist, string? range = null, string? folder = null)
    {
        var liked = playlist.Source == "spotify:liked";
        using var original = liked ? null : Decode(playlist.CoverData);
        var seed = SHA256.HashData(Encoding.UTF8.GetBytes(playlist.Source));
        var tint = liked ? Color.FromArgb(118, 94, 221) : Palette[seed[0] % Palette.Length];
        if (original != null) tint = Accent(original, tint);

        using var canvas = new Bitmap(Width, Height, PixelFormat.Format24bppRgb);
        using var g = Graphics.FromImage(canvas);
        g.SmoothingMode = SmoothingMode.AntiAlias;
        g.InterpolationMode = InterpolationMode.HighQualityBicubic;
        g.PixelOffsetMode = PixelOffsetMode.HighQuality;
        using var back = new LinearGradientBrush(new Point(35, 270), new Point(600, 10),
            Blend(tint, Color.FromArgb(10, 15, 30), .78), tint) { WrapMode = WrapMode.TileFlipXY };
        g.FillRectangle(back, 0, 0, Width, Height);

        // A dark vinyl record and soft highlights make fallback tiles distinct
        // without baking any text into the background under the game's own label.
        using var vinyl = new LinearGradientBrush(new Point(340, 0), new Point(620, 366),
            Color.FromArgb(210, 18, 19, 35), Color.FromArgb(90, 27, 24, 46)) { WrapMode = WrapMode.TileFlipXY };
        var record = g.Save();
        if (original == null) g.TranslateTransform(19, -97);
        g.FillEllipse(vinyl, 279, -40, 454, 454);
        using var groove = new Pen(Color.FromArgb(27, Color.White), 1.6f);
        for (int i = 8; i < 110; i += 9)
            g.DrawEllipse(groove, 279 + i, -40 + i, 454 - 2 * i, 454 - 2 * i);
        using var highlight = new Pen(Color.FromArgb(45, Color.White), 3);
        g.DrawArc(highlight, 296, -23, 420, 420, 115, 43);
        g.DrawArc(highlight, 313, -6, 386, 386, 126, 32);
        g.Restore(record);

        if (original is not null)
        {
            // At 166 × 101 in game the title starts near y=43, or y=33
            // when wrapped. Keep the full cover above it, including the shadow.
            // Measure the displayed folder, which can include a page suffix.
            using var title = new Font("Segoe UI", 64, FontStyle.Bold, GraphicsUnit.Pixel);
            var wraps = g.MeasureString(folder ?? playlist.Name, title).Width > 510;
            int side = wraps ? 104 : 138;
            var scale = (double)side / Math.Max(original.Width, original.Height);
            int w = Math.Max(1, (int)Math.Round(original.Width * scale));
            int h = Math.Max(1, (int)Math.Round(original.Height * scale));
            var destination = new Rectangle(Width - 28 - (side + w) / 2, 12 + (side - h) / 2, w, h);
            using var shadow = new SolidBrush(Color.FromArgb(70, Color.Black));
            g.FillRectangle(shadow, destination.X + 4, destination.Y + 6, w, h);
            DrawImage(g, original, destination);
        }
        else
        {
            // The game wraps "Spotify - Liked Songs" over the center of the
            // record. Keep the glyph above the title and the hover button.
            var saved = g.Save();
            g.TranslateTransform(525, 90);
            g.ScaleTransform(.72f, .72f);
            g.TranslateTransform(-478, -179);
            using var label = new LinearGradientBrush(new Point(380, 60), new Point(550, 300),
                Blend(tint, Color.White, .30), tint);
            g.FillEllipse(label, 374, 75, 208, 208);
            if (liked) DrawHeart(g);
            else DrawNotes(g);
            g.Restore(saved);
        }

        using (var asset = typeof(PlaylistTile).Assembly.GetManifestResourceStream("SpiritSync.SpotifyIcon.png"))
        {
            if (asset != null)
            {
                using var icon = Image.FromStream(asset);
                DrawImage(g, icon, new Rectangle(63, 36, 87, 87));
            }
        }
        if (range != null) DrawRange(g, range);
        return (Encode(canvas), original != null);
    }

    // On an offline upgrade only our generated single-folder tile is available.
    // Reuse that exact layout, adding the new label outside the artwork area.
    internal static byte[]? NumberExisting(byte[] previous, string range)
    {
        using var canvas = Decode(previous);
        if (canvas is not { Width: Width, Height: Height }) return null;
        using var g = Graphics.FromImage(canvas);
        DrawRange(g, range);
        return Encode(canvas);
    }

    private static void DrawRange(Graphics g, string range)
    {
        // The native title is centered vertically. Put the global song range
        // below it, clear of both the original artwork and the hover button.
        g.TextRenderingHint = System.Drawing.Text.TextRenderingHint.AntiAliasGridFit;
        using var font = new Font("Segoe UI", 47, FontStyle.Bold, GraphicsUnit.Pixel);
        using var ink = new SolidBrush(Color.FromArgb(230, Color.White));
        g.DrawString(range, font, ink, 51, 284);
    }

    private static byte[] Encode(Bitmap canvas)
    {
        using var output = new MemoryStream();
        canvas.Save(output, ImageFormat.Png);
        return output.ToArray();
    }

    private static void DrawImage(Graphics g, Image image, Rectangle bounds)
    {
        using var edge = new ImageAttributes();
        edge.SetWrapMode(WrapMode.TileFlipXY);
        g.DrawImage(image, bounds, 0, 0, image.Width, image.Height, GraphicsUnit.Pixel, edge);
    }

    private static Color Blend(Color start, Color end, double fraction)
    {
        int Mix(int a, int b) => (int)Math.Round(a + (b - a) * fraction);
        return Color.FromArgb(Mix(start.R, end.R), Mix(start.G, end.G), Mix(start.B, end.B));
    }

    private static Color Accent(Bitmap source, Color fallback)
    {
        // Only the surrounding panel takes its palette from the original.
        int r = 0, g = 0, b = 0, n = 0;
        for (int y = 0; y < 10; y++)
            for (int x = 0; x < 10; x++)
            {
                var color = source.GetPixel((2 * x + 1) * source.Width / 20, (2 * y + 1) * source.Height / 20);
                if (color.A < 100 || color.GetSaturation() < .16 || color.GetBrightness() < .12) continue;
                r += color.R; g += color.G; b += color.B; n++;
            }
        return n == 0 ? fallback : Blend(Color.FromArgb(r / n, g / n, b / n), fallback, .20);
    }

    private static void DrawHeart(Graphics g)
    {
        using var path = new GraphicsPath();
        path.AddBezier(477, 146, 431, 91, 366, 157, 477, 229);
        path.AddBezier(477, 229, 588, 157, 523, 91, 477, 146);
        path.CloseFigure();
        g.FillPath(Brushes.White, path);
    }

    private static void DrawNotes(Graphics g)
    {
        using var line = new Pen(Color.White, 13);
        g.DrawLines(line, new Point[] { new(447, 214), new(447, 149), new(520, 133), new(520, 201) });
        g.FillEllipse(Brushes.White, 414, 195, 40, 30);
        g.FillEllipse(Brushes.White, 487, 182, 40, 30);
    }

    private static Bitmap? Decode(byte[]? data)
    {
        if (data is not { Length: >= 24 and <= NativeCover.Limit } || !HasBoundedDimensions(data)) return null;
        try
        {
            using var stream = new MemoryStream(data, writable: false);
            using var image = Image.FromStream(stream, useEmbeddedColorManagement: false, validateImageData: true);
            if (image.Width > 2048 || image.Height > 2048 ||
                (image.RawFormat.Guid != ImageFormat.Png.Guid && image.RawFormat.Guid != ImageFormat.Jpeg.Guid)) return null;
            return new Bitmap(image);
        }
        catch (Exception error) when (error is ArgumentException or OutOfMemoryException or
            System.Runtime.InteropServices.ExternalException) { return null; }
    }

    // Check dimensions before the decoder can allocate a large pixel buffer.
    internal static bool HasBoundedDimensions(ReadOnlySpan<byte> source)
    {
        static bool Valid(int w, int h) => w is > 0 and <= 2048 && h is > 0 and <= 2048;
        if (source.Length < 24) return false;
        if (source[0] == 137 && source[1..8].SequenceEqual("PNG\r\n\x1a\n"u8) && source[12..16].SequenceEqual("IHDR"u8))
            return Valid(BinaryPrimitives.ReadInt32BigEndian(source[16..]), BinaryPrimitives.ReadInt32BigEndian(source[20..]));
        if (source[0] != 0xff || source[1] != 0xd8) return false;
        int offset = 2;
        while (offset + 9 <= source.Length && source[offset++] == 0xff)
        {
            while (offset < source.Length && source[offset] == 0xff) offset++;
            if (offset + 8 > source.Length) return false;
            var marker = source[offset++];
            var length = BinaryPrimitives.ReadUInt16BigEndian(source[offset..]);
            if (length < 2 || offset + length > source.Length) return false;
            if (marker is 0xc0 or 0xc1 or 0xc2)
                return length >= 8 && Valid(BinaryPrimitives.ReadUInt16BigEndian(source[(offset + 5)..]),
                    BinaryPrimitives.ReadUInt16BigEndian(source[(offset + 3)..]));
            if (marker is 0xda or 0xd9) break;
            offset += length;
        }
        return false;
    }
}
