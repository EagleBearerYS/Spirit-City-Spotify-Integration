import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFile, lstat, mkdir, mkdtemp, rm, symlink, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const id = "aB2f".repeat(8);
const name = "spotify-client-id.txt";

async function fixture(t) {
  // Resolve dependencies from the checkout but never read the checkout's .env,
  // existing configuration, or a developer's build-time environment.
  const parent = fileURLToPath(new URL("../artifacts", import.meta.url));
  await mkdir(parent, { recursive: true });
  assert.ok((await lstat(parent)).isDirectory());
  const cwd = await mkdtemp(path.join(parent, "publisher-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const dist = path.join(cwd, "dist");
  await mkdir(dist);
  await copyFile(new URL("../dist/config.js", import.meta.url), path.join(dist, "config.js"));
  const load = (env = {}) => execFileSync(process.execPath, ["--input-type=module", "--eval",
    'import { loadConfig } from "./dist/config.js"; process.stdout.write(loadConfig().clientId);',
  ], { cwd, env, windowsHide: true, encoding: "utf8" });
  return { cwd, file: path.join(dist, name), load };
}

test("standard builds ignore publisher variables and neighboring registrations", async t => {
  const { cwd, load } = await fixture(t);
  await writeFile(path.join(cwd, name), id);
  await writeFile(path.join(cwd, ".env"), "SPIRIT_SYNC_PUBLISHER_CLIENT_ID=" + id);
  assert.equal(load(), "");
  assert.equal(load({ SPIRIT_SYNC_PUBLISHER_CLIENT_ID: id }), "");
});

test("the packaged registration fills a blank setting and never overrides a local app", async t => {
  const { cwd, file, load } = await fixture(t);
  await writeFile(file, id);
  await writeFile(path.join(cwd, "spirit-sync.env"), 'ClientID=""\n');
  assert.equal(load(), id);
  for (const key of ["ClientID", "CLIENT_ID", "SPOTIFY_CLIENT_ID"]) {
    assert.equal(load({ [key]: "local-test-app" }), "local-test-app");
    await writeFile(path.join(cwd, "spirit-sync.env"), key + "=configured-test-app\n");
    assert.equal(load(), "configured-test-app");
    await writeFile(path.join(cwd, "spirit-sync.env"), 'ClientID=""\n');
  }
});

test("the packaged registration must be exactly 32 plain hexadecimal bytes", async t => {
  const { file, load } = await fixture(t);
  for (const body of ["", id.slice(1), id + "\n", "z".repeat(32), Buffer.alloc(32, 0xb1), id.repeat(4096)]) {
    await writeFile(file, body);
    assert.equal(load(), "");
  }
  await unlink(file);
  await mkdir(file);
  assert.equal(load(), "");
});

test("the bridge never follows a linked publisher registration", async t => {
  const { cwd, file, load } = await fixture(t);
  const other = path.join(cwd, "other.txt");
  await writeFile(other, id);
  try { await symlink(other, file, "file"); }
  catch (error) {
    if (process.platform !== "win32" || error.code !== "EPERM") throw error;
    return t.skip("Creating a file symlink requires Windows Developer Mode or permission.");
  }
  assert.equal(load(), "");
});
