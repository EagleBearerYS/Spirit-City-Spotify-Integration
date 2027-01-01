import fs from "node:fs/promises";
import dotenv from "dotenv";

import { writeText } from "./atomicJson.js";
import type { AppConfig } from "./config.js";
import { InputError } from "./playback.js";

// The installer chooses this path. A browser can fill an empty installation's public
// client ID, never supply a path, change a configured account or write a client secret.
export class ClientSetup {
  private saving = false;
  constructor(private readonly config: AppConfig) {}

  get available() { return !!this.config.clientSetupPath && !this.config.clientId && !this.saving; }

  async save(value: unknown) {
    const id = typeof value === "string" ? value.trim() : "";
    if (!/^[a-zA-Z0-9]{16,64}$/.test(id))
      throw new InputError("Paste the public Client ID shown in your Spotify app settings.");
    const file = this.config.clientSetupPath;
    if (!file || !this.available) throw new InputError("Client ID setup is unavailable.");
    this.saving = true;
    try {
      const stat = await fs.lstat(file);
      if (!stat.isFile() || stat.size > 65536) throw new InputError("Check spirit-sync.env and try again.");
      const original = await fs.readFile(file, "utf8");
      const settings = dotenv.parse(original);
      if ([settings.SPOTIFY_CLIENT_ID, settings.ClientID, settings.CLIENT_ID].some(value => value?.trim()))
        throw new InputError("The settings already include a Client ID. Restart Spirit Sync to use it.");
      const eol = original.includes("\r\n") ? "\r\n" : "\n";
      const blank = /^([ \t]*(?:SPOTIFY_CLIENT_ID|ClientID|CLIENT_ID)[ \t]*=[ \t]*)(?:""|'')?([ \t]*(?:#[^\r\n]*)?)$/gm;
      const next = blank.test(original)
        ? original.replace(blank, (_line, key, comment) => key + '"' + id + '"' + comment)
        : original + (original.endsWith("\n") ? "" : eol) + "SPOTIFY_CLIENT_ID=" + id + eol;
      if (await fs.readFile(file, "utf8") !== original)
        throw new InputError("The settings changed during setup. Try again.");
      await writeText(file, next, original);
      this.config.clientId = id;
    } finally {
      this.saving = false;
    }
  }
}
