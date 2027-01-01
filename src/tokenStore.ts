import fs from "node:fs/promises";
import { withFileRetry, writeJson } from "./atomicJson.js";
import { installedSignIn, type SignInProtection } from "./windowsSignIn.js";

const windowsFormat = "windows-current-user-v1";
const maxBytes = 128 * 1024;

function isGrant(tokens: unknown): tokens is StoredTokens {
  const record = tokens as Partial<StoredTokens> | null;
  return typeof record?.accessToken === "string" && !!record.accessToken &&
    typeof record.refreshToken === "string" && !!record.refreshToken &&
    Number.isFinite(record.expiresAt) && (record.scope == null || typeof record.scope === "string");
}

export type StoredTokens = {
  accessToken: string;
  refreshToken: string;
  tokenType: string;
  scope: string;
  expiresAt: number;
};

export class TokenStore {
  private pending: Promise<void> = Promise.resolve();
  private cached?: { payload: string; tokens: StoredTokens };

  constructor(private readonly filePath: string,
    private readonly protection: SignInProtection | undefined = installedSignIn(filePath)) {}

  // Include first-read migration in the same queue as sign-out. An upgrade must
  // never restore a grant after the account was disconnected.
  private ordered<T>(job: () => Promise<T>) {
    const result = this.pending.then(job);
    this.pending = result.then(() => {}, () => {});
    return result;
  }

  read(): Promise<StoredTokens | null> {
    return this.ordered(() => this.load());
  }

  private async load(): Promise<StoredTokens | null> {
    try {
      const file = await fs.lstat(this.filePath);
      if (!file.isFile() || file.size > maxBytes) return null;
      const raw = await fs.readFile(this.filePath, "utf8");
      const record = JSON.parse(raw.replace(/^\uFEFF/, ""));
      const sealed = record?.format === windowsFormat;
      let tokens = record;
      if (sealed) {
        if (!this.protection || typeof record.payload !== "string" || !record.payload) return null;
        if (this.cached && this.cached.payload === record.payload) return { ...this.cached.tokens };
        const json = await this.protection.open(record.payload);
        if (!json) return null;
        tokens = JSON.parse(json);
      }
      // A truncated file from a previous installation should lead to the
      // connection screen. Leave it untouched until sign-in actually succeeds.
      if (!isGrant(tokens)) return null;
      const valid = { ...tokens, scope: tokens.scope ?? "" };
      if (sealed) this.cached = { payload: record.payload, tokens: valid };
      else if (this.protection) await this.save(valid, raw);
      return { ...valid };
    } catch (error) {
      if (error instanceof SyntaxError || (error as NodeJS.ErrnoException).code === "ENOENT") {
        return null;
      }

      throw error;
    }
  }

  write(tokens: StoredTokens): Promise<void> {
    return this.ordered(() => this.save(tokens));
  }

  private async save(tokens: StoredTokens, migrating?: string) {
    if (Buffer.byteLength(JSON.stringify(tokens, null, 2)) > maxBytes) throw new Error("Sign-in data is too large.");
    if (!this.protection) return writeJson(this.filePath, tokens);
    const payload = await this.protection.protect(JSON.stringify(tokens));
    const sealed = { format: windowsFormat, payload };
    if (Buffer.byteLength(JSON.stringify(sealed, null, 2)) > maxBytes) throw new Error("Protected sign-in data is too large.");
    await writeJson(this.filePath, sealed, migrating);
    this.cached = { payload, tokens: { ...tokens } };
  }

  clear(): Promise<void> {
    return this.ordered(async () => {
      this.cached = undefined;
      try {
        const file = await fs.lstat(this.filePath);
        if (!file.isFile() || file.size > maxBytes) throw new Error("Unexpected sign-in file.");
        const raw = await fs.readFile(this.filePath, "utf8");
        const record = JSON.parse(raw.replace(/^\uFEFF/, ""));
        if (!isGrant(record) && !(record?.format === windowsFormat && typeof record.payload === "string"))
          throw new Error("Unexpected sign-in file.");
        await withFileRetry(async () => {
          if (await fs.readFile(this.filePath, "utf8") !== raw) throw new Error("The saved sign-in changed.");
          await fs.unlink(this.filePath);
        });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT")
          throw new Error("Could not remove the saved sign-in. Check the Spirit Sync folder.");
      }
    });
  }
}
