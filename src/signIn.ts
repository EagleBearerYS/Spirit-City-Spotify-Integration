import type { Express } from "express";
import type { AppConfig } from "./config.js";
import { createCodeChallenge, createRandomString } from "./pkce.js";
import { SpotifyInviteRequired, type SpotifyClient } from "./spotify.js";

const lifetime = 10 * 60 * 1000;
type Attempt = { verifier: string; game: boolean; expires: number; sequence: number };

const messages = {
  connected: ["Spotify connected", "Return to Spirit City. Open Music → External → Spirit Sync to browse your library. To use the game’s bottom bar, choose Pin to Custom on a playlist and follow the steps there."],
  cancelled: ["Sign-in cancelled", "You can keep using Spirit City. Connect Spotify whenever you’re ready to listen."],
  expired: ["Start sign-in again", "This sign-in link has expired or a newer tab replaced it. Finish in the newest tab, or try again here."],
  permissions: ["Allow access to Spotify", "Spirit Sync needs permission to read your library and control playback. Sign in again to review the request."],
  invite: ["This account needs an invite", "Spotify accepted your sign-in, but this account doesn’t have access to the app. Try the invited Spotify account or ask the app owner for access."],
  failed: ["Couldn’t connect to Spotify", "Check your internet connection and try again in a moment."],
};
type SignInOutcome = "pending" | Exclude<keyof typeof messages, "connected">;

// Only fixed text and local destinations reach the browser. Do not reflect the
// authorization code, Spotify response, cookies or user-provided redirect URLs.
function page(outcome: keyof typeof messages, game: boolean) {
  const [title, detail] = messages[outcome];
  const retry = outcome === "invite" ? "Try another account" : "Try again";
  const next = outcome === "connected"
    ? '<p>You can close this tab.</p><a class="action" href="/">Open player here</a>'
    : '<a class="action" href="/login' + (game ? '?from=game' : '') + '">' + retry + '</a><a href="/">Back to player</a>';
  return [
    '<!doctype html><html lang="en"><head><meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    '<title>' + title + ' · Spirit Sync</title><link rel="icon" href="/spirit-sync.svg">',
    '<link rel="stylesheet" href="/sign-in.css"></head><body><main>',
    '<header><img src="/spirit-sync.svg" width="34" height="34" alt=""> Spirit Sync',
    '<img src="/spotify-logo-white.svg" alt="Spotify" width="90"></header>',
    '<h1>' + title + '</h1><p>' + detail + '</p>' + next + '</main></body></html>',
  ].join("");
}

export function mountSignIn(app: Express, config: AppConfig, spotify: SpotifyClient, connected: () => void) {
  // The browser only holds a random identifier. An exchange requires an
  // unexpired attempt from this bridge and that same browser's HTTP-only cookie.
  const attempts = new Map<string, Attempt>();
  // Share only a short status with the game. An expired tab or late exchange
  // must not change the message for a newer login or for a signed-out user.
  let sequence = 0;
  let feedback: { outcome: SignInOutcome; expires: number } | undefined;
  const reset = () => { attempts.clear(); feedback = undefined; sequence++; };
  const outcome = () => feedback?.outcome === "pending" && feedback.expires <= Date.now()
    ? "expired" : feedback?.outcome;
  app.get("/login", (req, res) => {
    if (!config.clientId) return res.redirect("/?error=missing_client_id");
    const now = Date.now();
    for (const [key, value] of attempts)
      if (value.expires <= now || key === req.cookies.spotify_state) attempts.delete(key);
    while (attempts.size >= 12) attempts.delete(attempts.keys().next().value!);
    const state = createRandomString(24);
    const verifier = createRandomString();
    const destination = spotify.buildAuthorizeUrl(state, createCodeChallenge(verifier));
    feedback = { outcome: "pending", expires: now + lifetime };
    attempts.set(state, { verifier, game: req.query.from === "game", expires: feedback.expires, sequence: ++sequence });
    res.cookie("spotify_state", state, { httpOnly: true, sameSite: "lax", maxAge: lifetime });
    res.redirect(destination);
  });

  app.get("/auth/callback", async (req, res) => {
    const state = req.cookies.spotify_state;
    const attempt = attempts.get(state);
    const finish = (result: keyof typeof messages) => {
      if (attempt?.sequence === sequence && req.query.state === state && result !== "connected")
        feedback = { outcome: result, expires: attempt.expires };
      res.redirect(303, "/auth/result/" + result + (attempt?.game ? "?from=game" : ""));
    };
    if (!attempt || req.query.state !== state || attempt.expires <= Date.now()) return finish("expired");
    // Consume the attempt before awaiting Spotify. Refresh/back cannot send a second exchange.
    attempts.delete(state);
    res.clearCookie("spotify_state");
    if (req.query.error === "access_denied") return finish("cancelled");
    const code = req.query.code;
    if (req.query.error || typeof code !== "string" || !code) return finish("failed");
    try {
      const grant = await spotify.exchangeCodeForTokens(code, attempt.verifier);
      const scopes = new Set(grant.scope.split(/\s+/));
      const ready = config.scopes.every(scope => scopes.has(scope));
      if (!ready) return finish("permissions");
      reset();
      connected();
      if (attempt.game) return finish("connected");
      res.redirect(303, "/");
    } catch (error) {
      return finish(error instanceof SpotifyInviteRequired ? "invite" : "failed");
    }
  });

  app.get("/auth/result/:outcome", async (req, res) => {
    const name = req.params.outcome;
    let outcome = Object.hasOwn(messages, name) ? name as keyof typeof messages : "expired";
    if (outcome === "connected") {
      const grant = await spotify.getValidTokens().catch(() => null);
      if (!grant) outcome = "expired";
      else if (!config.scopes.every(scope => grant.scope.split(/\s+/).includes(scope))) outcome = "permissions";
    }
    res.send(page(outcome, req.query.from === "game"));
  });
  return { reset, outcome };
}
