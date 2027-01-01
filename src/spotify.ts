import type { AppConfig } from "./config.js";
import type { StoredTokens, TokenStore } from "./tokenStore.js";

type TokenResponse = {
  access_token: string;
  refresh_token?: string;
  token_type: string;
  scope?: string;
  expires_in: number;
};

export class SpotifyClient {
  private refreshing?: Promise<StoredTokens>;
  private credentials = Promise.resolve();
  private blockedUntil = 0;
  private accountVersion = 0;
  constructor(
    private readonly config: AppConfig,
    private readonly tokenStore: TokenStore,
  ) {}

  buildAuthorizeUrl(state: string, codeChallenge: string): string {
    this.ensureClientId();

    const authUrl = new URL("https://accounts.spotify.com/authorize");
    authUrl.search = new URLSearchParams({
      response_type: "code",
      client_id: this.config.clientId,
      scope: this.config.scopes.join(" "),
      redirect_uri: this.config.redirectUri,
      // Ask the user to approve an interactive sign-in, even if another
      // browser session previously approved this app on the same computer.
      show_dialog: "true",
      state,
      code_challenge_method: "S256",
      code_challenge: codeChallenge,
    }).toString();

    return authUrl.toString();
  }

  async exchangeCodeForTokens(
    code: string,
    codeVerifier: string,
  ): Promise<StoredTokens> {
    const version = this.accountVersion;
    this.ensureClientId();

    const response = await fetch("https://accounts.spotify.com/api/token", {
      redirect: "error",
      signal: AbortSignal.timeout(8000),
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: this.config.redirectUri,
        client_id: this.config.clientId,
        code_verifier: codeVerifier,
      }),
    });

    const payload = await readSpotifyResponse<TokenResponse>(response, "token");
    const tokens = toStoredTokens(payload);
    this.checkAccount(version);
    const granted = new Set(tokens.scope.split(/\s+/));
    // A partial grant or a rejected account must never replace a working sign-in.
    if (!this.config.scopes.every(scope => granted.has(scope))) return tokens;

    // Personal apps can complete OAuth before Spotify checks the account list.
    // Verify one small, read-only library request before saving a new grant.
    // This runs on interactive sign-in only, never on launch, refresh or playback.
    try {
      const check = await fetch("https://api.spotify.com/v1/me/playlists?limit=1", {
        redirect: "error",
        signal: AbortSignal.timeout(6000),
        headers: { Authorization: "Bearer " + tokens.accessToken },
      });
      if (!check.ok) await readSpotifyResponse(check, "api");
      else await check.body?.cancel();
    } finally {
      this.checkAccount(version);
    }
    const next = ++this.accountVersion;
    this.refreshing = undefined;
    await this.saveCredentials(tokens);
    this.checkAccount(next);
    return tokens;
  }

  async getValidTokens(): Promise<StoredTokens | null> {
    const version = this.accountVersion;
    await this.credentials;
    const tokens = await this.tokenStore.read();
    this.checkAccount(version);

    if (!tokens) {
      return null;
    }

    if (tokens.expiresAt > Date.now() + 60_000) {
      return tokens;
    }

    return this.refreshOnce(tokens);
  }

  async disconnect(): Promise<void> {
    this.accountVersion++;
    this.refreshing = undefined;
    await this.saveCredentials(null);
  }

  // A refresh can be partway through a disk write when the user signs out.
  // Queue only file mutations, never wait for an old account's network call.
  private saveCredentials(tokens: StoredTokens | null) {
    const changed = this.credentials.then(() =>
      tokens ? this.tokenStore.write(tokens) : this.tokenStore.clear());
    this.credentials = changed.catch(() => {});
    return changed;
  }

  private refreshOnce(tokens: StoredTokens) {
    if (this.refreshing) return this.refreshing;
    const refresh = this.refreshTokens(tokens).finally(() => {
      if (this.refreshing === refresh) this.refreshing = undefined;
    });
    this.refreshing = refresh;
    return refresh;
  }

  private async refreshTokens(tokens: StoredTokens): Promise<StoredTokens> {
    const version = this.accountVersion;
    this.ensureClientId();

    const response = await fetch("https://accounts.spotify.com/api/token", {
      redirect: "error",
      signal: AbortSignal.timeout(8000),
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: tokens.refreshToken,
        client_id: this.config.clientId,
      }),
    });

    const payload = await readSpotifyResponse<TokenResponse>(response, "token");
    const refreshed = toStoredTokens(
      payload,
      tokens.refreshToken,
      tokens.scope,
    );
    this.checkAccount(version);
    await this.saveCredentials(refreshed);
    this.checkAccount(version);
    return refreshed;
  }

  async request<T>(
    endpoint: string,
    init: RequestInit = {},
  ): Promise<{ status: number; data: T | null }> {
    const account = this.accountVersion;
    this.checkSession(account);
    const tokens = await this.getValidTokens();

    if (!tokens) {
      const error = new Error("Spotify account is not connected.");
      error.name = "UnauthorizedError";
      throw error;
    }

    const catalog = (init.method ?? "GET") === "GET" && !endpoint.startsWith("/me/player");
    let access = tokens.accessToken;
    let renewed = false;
    let retried = false;
    for (;;) {
      this.checkSession(account);
      try {
        const response = await fetch("https://api.spotify.com/v1" + endpoint, {
          ...init,
            redirect: "error",
          signal: init.signal ?? AbortSignal.timeout(catalog && !retried ? 4500 : 6000),
          headers: {
            Authorization: "Bearer " + access,
            "Content-Type": "application/json",
            ...init.headers,
          },
        });
        if (response.status === 401 && !renewed) {
          await response.body?.cancel();
          this.checkSession(account);
          const current = await this.tokenStore.read();
          this.checkAccount(account);
          if (!current) throw new SpotifyApiError(401, "Spotify account is not connected.");
          renewed = true;
          access = current.accessToken === access ? (await this.refreshOnce(current)).accessToken : current.accessToken;
          continue;
        }
        if (response.status === 429) {
          await response.body?.cancel();
          const seconds = Math.max(1, Number(response.headers.get("retry-after")) || 30);
          this.blockedUntil = Math.max(this.blockedUntil, Date.now() + seconds * 1000);
          throw new SpotifyApiError(429, "Spotify is rate limiting requests.", seconds);
        }
        const data = response.status === 204 ? null : await readSpotifyResponse<T>(response, "api");
        if (account !== this.accountVersion) throw new SpotifyApiError(401, "Spotify session changed.");
        return { status: response.status, data };
      } catch (error) {
        if (error instanceof SpotifyInviteRequired) this.checkAccount(account);
        // A transient failure loading a page can be retried safely. A play or a skip might
        // already have reached a device, so never repeat one after a transport failure.
        const transient = error instanceof TypeError ||
          (error instanceof Error && error.name === "TimeoutError") ||
          (error instanceof SpotifyApiError && error.status >= 500);
        if (!catalog || retried || renewed || !transient || init.signal?.aborted) throw error;
        retried = true;
        await new Promise(resolve => setTimeout(resolve, 150));
      }
    }
  }

  private checkAccount(account: number) {
    if (this.accountVersion !== account) throw new SpotifyApiError(401, "Spotify session changed.");
  }

  private checkSession(account: number) {
    this.checkAccount(account);
    const remaining = this.blockedUntil - Date.now();
    if (remaining > 0)
      throw new SpotifyApiError(429, "Spotify is rate limiting requests.", Math.ceil(remaining / 1000));
  }

  private ensureClientId(): void {
    if (!this.config.clientId) {
      throw new Error("SPOTIFY_CLIENT_ID is required. Add it to your .env file.");
    }
  }
}

// Do not expose upstream response bodies, which can contain request details,
// to either the player or a log captured by the launcher.
export function spotifyErrorMessage(status: number) {
  switch (status) {
    case 400: return "Spotify did not accept this request.";
    case 401: return "Reconnect Spotify to continue.";
    case 403: return "Spotify did not allow this action. Check account permissions or choose another device.";
    case 404: return "Spotify could not find this item or device.";
    case 429: return "Spotify is rate limiting requests.";
    default: return "Spotify could not complete the request.";
  }
}

export class SpotifyApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly retryAfter?: number,
  ) {
    super(`Spotify API error ${status}: ${message}`);
    this.name = "SpotifyApiError";
  }
}

// Spotify can grant OAuth consent before it checks a Personal app's user list.
// Keep this separate from the ordinary 403s that trigger playlist and device fallbacks.
export class SpotifyInviteRequired extends Error {
  readonly code = "spotify_invite_required";
  readonly status = 412;

  constructor() {
    super("This Spotify account needs an invite. Try the account you were invited with or ask the app owner to add you in Spotify’s User Management.");
    this.name = "SpotifyInviteRequired";
  }
}

function toStoredTokens(
  payload: TokenResponse,
  existingRefreshToken?: string,
  existingScope?: string,
): StoredTokens {
  if (!payload || typeof payload.access_token !== "string" || !payload.access_token ||
      !Number.isFinite(payload.expires_in) || payload.expires_in <= 0 ||
      (payload.scope != null && typeof payload.scope !== "string")) {
    throw new SpotifyApiError(502, "Spotify did not return complete sign-in details.");
  }
  const refreshToken = payload.refresh_token ?? existingRefreshToken;

  if (typeof refreshToken !== "string" || !refreshToken) {
    throw new Error("Spotify did not return a refresh token.");
  }

  return {
    accessToken: payload.access_token,
    refreshToken,
    tokenType: payload.token_type,
    // Spotify may omit `scope` from a refresh response when it is unchanged. Preserve the grant
    // recorded with the refresh token so later native-import readiness checks remain accurate.
    scope: payload.scope ?? existingScope ?? "",
    expiresAt: Date.now() + payload.expires_in * 1000,
  };
}

async function readSpotifyResponse<T>(response: Response, source: "api" | "token"): Promise<T> {
  const text = await response.text();
  let payload: any = null;

  if (text) {
    try {
      payload = JSON.parse(text);
    } catch {
      if (response.ok) return null as T;
      // Spotify's registration error may be plain text instead of a JSON envelope.
    }
  }

  if (!response.ok) {
    if (source === "api" && response.status === 403) {
      const message = payload?.error?.message ?? text;
      if (typeof message === "string" &&
          /^Check settings on (?:https:\/\/)?developer\.spotify\.com\/dashboard, the user may not be registered\.$/.test(message.trim())) {
        throw new SpotifyInviteRequired();
      }
    }
    if (payload?.error === "invalid_grant") throw new SpotifyApiError(401, "Reconnect Spotify to continue.");
    throw new SpotifyApiError(response.status, spotifyErrorMessage(response.status));
  }

  return payload as T;
}
