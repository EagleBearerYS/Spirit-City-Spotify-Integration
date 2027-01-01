import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

// Windows scanners can briefly open a freshly written file without delete sharing.
// Retry only the file operation, never a Spotify action. Preserve the old file on failure.
export async function withFileRetry(action: () => Promise<void>) {
  for (let attempt = 0; ; attempt++) {
    try { return await action(); }
    catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (attempt >= 4 || !code || !["EPERM", "EACCES", "EBUSY"].includes(code)) throw error;
      await delay(25 * 2 ** attempt);
    }
  }
}

// Readers always see a complete file, including when the SDK and native player refresh together.
export async function writeJson(file: string, value: unknown, original?: string): Promise<void> {
  await writeText(file, JSON.stringify(value, null, 2), original);
}

export async function writeText(file: string, value: string, original?: string): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const temp = file + "." + randomUUID() + ".tmp";
  try {
    await fs.writeFile(temp, value, { mode: 0o600, flag: "wx" });
    await withFileRetry(async () => {
      if (original !== undefined && await fs.readFile(file, "utf8") !== original)
        throw new Error("The saved file changed during the update.");
      await fs.rename(temp, file);
    });
  } finally {
    await withFileRetry(() => fs.rm(temp, { force: true }));
  }
}
