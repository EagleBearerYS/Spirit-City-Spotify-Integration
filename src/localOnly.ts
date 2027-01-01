import type { RequestHandler } from "express";
import type { AppConfig } from "./config.js";

export const localOrigin = (port: number) => port === 80 ? "http://127.0.0.1" : "http://127.0.0.1:" + port;

// The launcher and watcher don't send browser headers. Browsers that do must
// be on our exact origin. In particular, another loopback port is only same-site.
export function localOnly(config: AppConfig): RequestHandler {
  return (req, res, next) => {
    const local = localOrigin(config.port);
    const host = req.get("host");
    const origin = req.get("origin");
    const site = req.get("sec-fetch-site");
    const mode = req.get("sec-fetch-mode");
    const dest = req.get("sec-fetch-dest");
    const referer = req.get("referer");
    // Express routes are case insensitive and accept an optional trailing slash.
    const path = req.path.toLowerCase().replace(/\/$/, "");
    const api = path.startsWith("/api/");
    const login = path === "/login" || path === "/setup" || path === "/spirit-sync-setup";
    const callback = path === "/auth/callback";
    const read = req.method === "GET" || req.method === "HEAD";
    const privateRoute = api || !read || login || path.startsWith("/auth/");
    res.set({
      "Referrer-Policy": "no-referrer",
      "X-Frame-Options": "SAMEORIGIN",
      "X-Content-Type-Options": "nosniff",
      "Cross-Origin-Resource-Policy": "same-origin",
      "Content-Security-Policy": api ? "default-src 'none'; frame-ancestors 'none'" :
        "base-uri 'none'; object-src 'none'; frame-ancestors 'self'",
    });
    if (privateRoute) res.set("Cache-Control", "no-store");
    const deny = () => {
      res.set("Cache-Control", "no-store");
      res.status(403).json({ error: "Open Spirit Sync on this PC." });
    };

    // Never derive the trusted origin from the request or proxy headers.
    if (req.headersDistinct.host?.length !== 1 ||
        (host !== "127.0.0.1:" + config.port && !(config.port === 80 && host === "127.0.0.1")) ||
        !req.url.startsWith("/") || req.url.startsWith("//")) return deny();
    if (origin !== undefined && origin !== local &&
        !(callback && origin === "https://accounts.spotify.com")) return deny();

    // Only the OAuth return may arrive from Spotify. The handler also verifies
    // a one-time state and the originating browser's cookie before exchanging.
    if (login || callback) {
      if (req.method !== "GET" || (dest !== undefined && dest !== "document") || mode === "no-cors" ||
          /prefetch/i.test(req.get("sec-purpose") ?? req.get("purpose") ?? "")) return deny();
    }
    if (api || login || !read) {
      if ((site !== undefined && site !== "same-origin" && !(site === "none" && read)) ||
          (referer !== undefined && referer !== local && !referer.startsWith(local + "/")) ||
          mode === "no-cors") return deny();
    }
    // The SDK only uses fetch. Never display the bearer credential as a page,
    // serve it as a subresource, or run a token refresh for a HEAD request.
    if (path === "/api/token" && (req.method !== "GET" || site === "none" ||
        (mode !== undefined && mode !== "cors" && mode !== "same-origin") ||
        (dest !== undefined && dest !== "empty"))) return deny();
    if (req.method === "POST" && !req.is("application/json")) {
      res.status(415).json({ error: "Expected a JSON body." });
      return;
    }
    next();
  };
}
