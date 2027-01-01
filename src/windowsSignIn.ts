import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export type SignInProtection = {
  protect: (json: string) => Promise<string>;
  open: (payload: string) => Promise<string | null>;
};

const failure = () => new Error("Windows could not protect the Spotify sign-in. Repair Spirit Sync and try again.");

export function windowsSignIn(bridge: string): SignInProtection {
  function run(command: "protect-sign-in" | "open-sign-in", value: string) {
    return new Promise<string | null>((resolve, reject) => {
      const child = spawn(path.join(bridge, "SpiritCityRuntimePatch.exe"), [command], {
        cwd: bridge, windowsHide: true, stdio: ["pipe", "pipe", "ignore"], timeout: 10_000,
      });
      let result = "";
      child.stdout.setEncoding("utf8").on("data", part => {
        result += part;
        if (result.length >= 128 * 1024) child.kill();
      });
      child.once("error", () => reject(failure()));
      child.once("close", code => {
        if (code === 2 && command === "open-sign-in") return resolve(null);
        if (code !== 0 || !result || result.length >= 128 * 1024) return reject(failure());
        resolve(result);
      });
      child.stdin.on("error", () => reject(failure()));
      child.stdin.end(value);
    });
  }
  return {
    protect: async json => {
      const result = await run("protect-sign-in", json);
      if (!result || !/^[A-Za-z0-9+/]+=*$/.test(result)) throw failure();
      return result;
    },
    open: payload => run("open-sign-in", payload),
  };
}

export function installedSignIn(file: string) {
  const bridge = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  // Source-only development may use a JSON store on other platforms. A missing
  // runtime in an installation must fail closed instead of writing plain tokens.
  if (process.platform !== "win32" || !file ||
      (!process.env.SPIRIT_SYNC_OWNER_PID && !existsSync(path.join(bridge, ".installed-files.json")))) return;
  return windowsSignIn(bridge);
}
