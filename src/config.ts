import path from "node:path";
import fs from "node:fs";

import dotenv from "dotenv";

const loadedEnvFiles: string[] = [];

loadEnvFiles();

export type AppConfig = {
  port: number;
  host: string;
  clientId: string;
  clientSecretProvided: boolean;
  spotifyUser: string;
  spotifyDeviceName: string;
  spotifyPlaybackMode: SpotifyPlaybackMode;
  redirectUri: string;
  tokenStorePath: string;
  nativeExportPath: string;
  clientSetupPath?: string;
  scopes: string[];
  loadedEnvFiles: string[];
};

export type SpotifyPlaybackMode = "device" | "remote" | "auto";

const DEFAULT_PORT = 8012;
const DEFAULT_HOST = "127.0.0.1";
const DEFAULT_SPOTIFY_DEVICE_NAME = "Spirit Sync";
const DEFAULT_SPOTIFY_PLAYBACK_MODE: SpotifyPlaybackMode = "remote";

const connectScopes = [
  "user-read-playback-state",
  "user-modify-playback-state",
  // Reading the playlist/album to mirror natively, and Liked Songs as the fallback source.
  "playlist-read-private",
  "playlist-read-collaborative",
  "user-library-read",
];

// Ordinary Connect control only needs playback state, control and library reads.
// Ask for SDK permissions only when the user has enabled that device.
export function playbackScopes(mode: SpotifyPlaybackMode) {
  return mode === "remote" ? [...connectScopes] :
    [...connectScopes, "streaming", "user-read-email", "user-read-private"];
}

export function loadConfig(): AppConfig {
  const port = Number(process.env.PORT ?? DEFAULT_PORT);
  const host = DEFAULT_HOST;
  const clientId = firstDefined(
    process.env.SPOTIFY_CLIENT_ID,
    process.env.ClientID,
    process.env.CLIENT_ID,
  ) || publisherClientId();
  const clientSecret = firstDefined(
    process.env.SPOTIFY_CLIENT_SECRET,
    process.env.ClientSecret,
    process.env.CLIENT_SECRET,
  );
  const spotifyUser = firstDefined(
    process.env.SPOTIFY_USER,
    process.env.SpotifyUser,
    process.env.SPOTIFY_USERNAME,
  );
  const spotifyDeviceName =
    firstDefined(
      process.env.SPOTIFY_DEVICE_NAME,
      process.env.SpotifyDeviceName,
    ) || DEFAULT_SPOTIFY_DEVICE_NAME;
  const spotifyPlaybackMode = parsePlaybackMode(
    firstDefined(
      process.env.SPOTIFY_PLAYBACK_MODE,
      process.env.SpotifyPlaybackMode,
    ),
  );
  const redirectUri =
    process.env.SPOTIFY_REDIRECT_URI?.trim() ??
    `http://${DEFAULT_HOST}:${port}/auth/callback`;
  const tokenStorePath = path.resolve(
    process.cwd(),
    process.env.TOKEN_STORE_PATH?.trim() || ".spotify-tokens.json",
  );
  const nativeExportPath = path.resolve(
    process.cwd(),
    process.env.SPIRIT_SYNC_NATIVE_EXPORT_PATH?.trim() ||
      path.join(path.dirname(tokenStorePath), ".spirit-sync-native-export.json"),
  );

  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("PORT must be a valid TCP port between 1 and 65535.");
  }

  if (redirectUri !== `http://127.0.0.1:${port}/auth/callback`) {
    throw new Error("SPOTIFY_REDIRECT_URI must use the configured port on http://127.0.0.1 and /auth/callback.");
  }

  return {
    port,
    host,
    clientId,
    clientSecretProvided: Boolean(clientSecret),
    spotifyUser,
    spotifyDeviceName,
    spotifyPlaybackMode,
    redirectUri,
    tokenStorePath,
    nativeExportPath,
    clientSetupPath: installedSettingsPath(),
    scopes: playbackScopes(spotifyPlaybackMode),
    loadedEnvFiles,
  };
}

// Only an explicitly provisioned release places this file beside the compiled
// module. Never look for it in the working directory or a build environment.
function publisherClientId(): string {
  const file = new URL("./spotify-client-id.txt", import.meta.url);
  try {
    const before = fs.lstatSync(file, { bigint: true });
    if (!before.isFile() || before.size !== 32n) return "";
    const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
    try {
      const opened = fs.fstatSync(fd, { bigint: true });
      if (!opened.isFile() || opened.size !== 32n || opened.dev !== before.dev || opened.ino !== before.ino) return "";
      const bytes = Buffer.alloc(32);
      if (fs.readSync(fd, bytes) !== bytes.length) return "";
      // latin1 preserves the high bit, unlike Node's ASCII decoder.
      const value = bytes.toString("latin1");
      return /^[0-9a-fA-F]{32}$/.test(value) ? value : "";
    } finally { fs.closeSync(fd); }
  } catch { return ""; } // A missing or invalid registration leaves manual setup available.
}

function installedSettingsPath(): string | undefined {
  const game = process.env.SPIRIT_CITY_INSTALL_DIR?.trim();
  const settings = process.env.SPIRIT_SYNC_ENV_PATH?.trim();
  if (!game || !settings || !path.isAbsolute(game)) return;
  const file = path.resolve(game, "spirit-sync.env");
  try {
    if (path.relative(file, settings) || path.relative(path.join(game, "SpiritSync"), process.cwd())) return;
    if (fs.lstatSync(file).isFile() && fs.statSync(file).size < 64 * 1024) return file;
  } catch { /* Use the manual setup instructions for missing or unreadable settings. */ }
}

function loadEnvFiles(): void {
  const cwd = process.cwd();
  const baseEnvPath = path.resolve(cwd, ".env");
  loadEnvFile(baseEnvPath);

  const candidates = [path.resolve(cwd, "spirit-sync.env")];

  const installDir = process.env.SPIRIT_CITY_INSTALL_DIR?.trim();
  if (installDir) {
    candidates.push(path.resolve(installDir, "spirit-sync.env"));
  }

  const explicitEnvPath = process.env.SPIRIT_SYNC_ENV_PATH?.trim();
  if (explicitEnvPath) {
    candidates.push(path.resolve(explicitEnvPath));
  }

  for (const candidate of unique(candidates)) {
    loadEnvFile(candidate);
  }
}

function loadEnvFile(envPath: string): void {
  if (!fs.existsSync(envPath)) {
    return;
  }

  dotenv.config({ path: envPath, quiet: true });
  loadedEnvFiles.push(envPath);
}

function firstDefined(...values: Array<string | undefined>): string {
  return values.map((value) => value?.trim() ?? "").find(Boolean) ?? "";
}

function parsePlaybackMode(value: string): SpotifyPlaybackMode {
  const normalized = value.toLocaleLowerCase();

  if (normalized === "device" || normalized === "remote" || normalized === "auto") {
    return normalized;
  }

  return DEFAULT_SPOTIFY_PLAYBACK_MODE;
}

function unique(values: string[]): string[] {
  return [...new Set(values)];
}
