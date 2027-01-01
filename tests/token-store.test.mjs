import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile, rm, unlink } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { TokenStore } from "../dist/tokenStore.js";
import { withFileRetry } from "../dist/atomicJson.js";

const credentials = { accessToken: "fixture-access", refreshToken: "fixture-refresh",
  tokenType: "Bearer", scope: "library", expiresAt: 1234 };

async function fixture(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "spirit-grant-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, "grant.json");
  let opens = 0, seals = 0;
  const vault = {
    protect: async () => "example-" + ++seals,
    open: async payload => {
      opens++;
      return payload === "example-1" ? JSON.stringify(credentials) : null;
    },
  };
  return { file, vault, counts: () => [opens, seals] };
}

test("a legacy sign-in migrates only once and each protected process reads Windows once", async t => {
  const { file, vault, counts } = await fixture(t);
  await writeFile(file, "\uFEFF" + JSON.stringify(credentials));
  const store = new TokenStore(file, vault);
  const reads = await Promise.all(Array.from({ length: 12 }, () => store.read()));
  for (const record of reads) assert.deepEqual(record, credentials);
  reads[0].accessToken = "edited";
  assert.deepEqual(await store.read(), credentials);
  assert.deepEqual(counts(), [0, 1]);
  const disk = await readFile(file, "utf8");
  assert.ok(!disk.includes(credentials.refreshToken));
  const next = new TokenStore(file, vault);
  await Promise.all([next.read(), next.read()]);
  assert.deepEqual(counts(), [1, 1]);
  await unlink(file);
  assert.equal(await next.read(), null, "cache cannot revive a missing login");
});

test("a sign-out during migration cannot restore a session", async t => {
  const { file, vault } = await fixture(t);
  await writeFile(file, JSON.stringify(credentials));
  const store = new TokenStore(file, vault);
  await Promise.all([store.read(), store.clear()]);
  assert.equal(await store.read(), null);
  await store.clear();
});

test("a protection error never falls back to plain storage or replaces existing credentials", async t => {
  const { file, vault } = await fixture(t);
  const store = new TokenStore(file, vault);
  await store.write(credentials);
  const bytes = await readFile(file, "utf8");
  vault.protect = async () => { throw new Error("Not available"); };
  await assert.rejects(store.write(credentials));
  assert.equal(await readFile(file, "utf8"), bytes);
  vault.open = async () => null;
  assert.equal(await new TokenStore(file, vault).read(), null);
  assert.equal(await readFile(file, "utf8"), bytes);
});

test("a changed record is never overwritten by migration or cleared as sign-in data", async t => {
  const { file, vault } = await fixture(t);
  await writeFile(file, JSON.stringify(credentials));
  vault.protect = async () => { await writeFile(file, '{"unrelated":"keep"}'); return "example-1"; };
  const store = new TokenStore(file, vault);
  await assert.rejects(store.read(), /changed/);
  await assert.rejects(store.clear());
  assert.equal(await readFile(file, "utf8"), '{"unrelated":"keep"}');
});

test("oversized credentials cannot overwrite a readable record during migration", async t => {
  const { file, vault } = await fixture(t);
  await writeFile(file, JSON.stringify(credentials));
  vault.protect = async () => "A".repeat(128 * 1024 - 2);
  await assert.rejects(new TokenStore(file, vault).read(), /too large/);
  assert.equal(await readFile(file, "utf8"), JSON.stringify(credentials));
});

test("temporary Windows file locks retry without repeating a user action", async () => {
  let calls = 0;
  await withFileRetry(async () => {
    if (++calls < 3) throw Object.assign(new Error("busy"), { code:"EPERM" });
  });
  assert.equal(calls, 3);
  await assert.rejects(withFileRetry(async () => {
    calls++;
    throw Object.assign(new Error("full"), { code:"ENOSPC" });
  }), /full/);
  assert.equal(calls, 4);
});
