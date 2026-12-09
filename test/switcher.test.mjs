import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { createStore, normalizeTier } from "../lib/store.mjs";
import { encodeKeyringValue, decodeKeyringValue, buildAgyStoredJson, parseAgyStoredJson } from "../lib/keyring.mjs";
import { parseAgyUsageJson, classifyAgyError, shouldProbeTierSmart } from "../lib/agy.mjs";
import { parseManualImportInput, buildExportPayload } from "../lib/importer.mjs";
import { startServer } from "../lib/server.mjs";

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "magpie-agy-sw-test-"));
}

test("normalizeTier maps ULTRA / PRO / FREE / UNKNOWN cleanly", () => {
  assert.equal(normalizeTier("g1-ultra-tier"), "ULTRA");
  assert.equal(normalizeTier("Google AI Pro"), "PRO");
  assert.equal(normalizeTier("g1-pro-tier"), "PRO");
  assert.equal(normalizeTier("free-tier"), "FREE");
  assert.equal(normalizeTier("standard-tier"), "FREE");
  assert.equal(normalizeTier(""), "UNKNOWN");
});

test("keyring encode/decode & stored JSON round-trip", () => {
  const json = buildAgyStoredJson({
    email: "alice@gmail.com",
    token: {
      access_token: "ya29.test",
      refresh_token: "1//0refresh_test",
      expiry: "2026-12-08T12:00:00Z",
    },
  });
  const encoded = encodeKeyringValue(json);
  assert.ok(encoded.startsWith("go-keyring-base64:"));
  const decoded = decodeKeyringValue(encoded);
  const parsed = parseAgyStoredJson(decoded);
  assert.equal(parsed.email, "alice@gmail.com");
  assert.equal(parsed.refreshToken, "1//0refresh_test");
  assert.equal(parsed.obj.auth_method, "consumer");
});

test("parseAgyUsageJson parses exact agy 1.5.25 usage --json structure", () => {
  const sample = {
    status: "SUCCESS",
    command: {
      name: "usage",
      data: {
        groups: [
          {
            name: "Gemini Models",
            buckets: [
              { id: "gemini-weekly", window: "weekly", remaining_fraction: 0.8656, reset_time: "2026-12-13T02:50:16Z" },
              { id: "gemini-5h", window: "5h", remaining_fraction: 0.9098, reset_time: "2026-12-08T06:58:51Z" },
            ],
          },
          {
            name: "Claude and GPT models",
            buckets: [
              { id: "3p-weekly", window: "weekly", remaining_fraction: 1, reset_time: "1970-01-01T00:00:00Z" },
              { id: "3p-5h", window: "5h", remaining_fraction: 1, reset_time: "1970-01-01T00:00:00Z" },
            ],
          },
        ],
      },
    },
  };
  const parsed = parseAgyUsageJson(sample);
  assert.equal(parsed.gemini5h.remaining, 91);
  assert.equal(parsed.geminiWeekly.remaining, 87);
  assert.equal(parsed.claude5h.remaining, 100);
  assert.equal(parsed.claude5h.resetTime, null);
  assert.equal(parsed.claudeWeekly.remaining, 100);
  assert.equal(parsed.claudeWeekly.resetTime, null);
});

test("classifyAgyError detects TOS ban, verification, license #3501, and expired", () => {
  assert.equal(classifyAgyError("PERMISSION_DENIED: This service has been disabled in this account for violation of Terms of Service.").status, "forbidden");
  assert.equal(classifyAgyError("You do not have a valid license of this product (#3501)").status, "forbidden");
  const ver = classifyAgyError("Verification Required: https://accounts.google.com/verify?x=1");
  assert.equal(ver.status, "verification");
  assert.equal(ver.verifyUrl, "https://accounts.google.com/verify?x=1");
  assert.equal(classifyAgyError("invalid_grant").status, "expired");
});

test("shouldProbeTierSmart detects dropped PRO, upgraded FREE, and unknown tier cleanly", () => {
  const proBuckets = { gemini5h: { remaining: 100 }, geminiWeekly: { remaining: 100 }, claude5h: null, claudeWeekly: null };
  const freeBuckets = { gemini5h: null, geminiWeekly: { remaining: 100 }, claude5h: null, claudeWeekly: null };

  // PRO intact -> skip extra acp probe
  assert.equal(shouldProbeTierSmart({ tier: "PRO" }, proBuckets), false);
  // PRO dropped to weekly-only -> probe acp to confirm downgrade
  assert.equal(shouldProbeTierSmart({ tier: "PRO" }, freeBuckets), true);
  // ULTRA dropped to weekly-only -> probe acp
  assert.equal(shouldProbeTierSmart({ tier: "ULTRA" }, freeBuckets), true);
  // FREE intact -> skip extra acp probe
  assert.equal(shouldProbeTierSmart({ tier: "FREE" }, freeBuckets), false);
  // FREE gained 5h window -> probe acp to confirm upgrade
  assert.equal(shouldProbeTierSmart({ tier: "FREE" }, proBuckets), true);
  // UNKNOWN -> always probe acp
  assert.equal(shouldProbeTierSmart({ tier: "UNKNOWN" }, freeBuckets), true);
  assert.equal(shouldProbeTierSmart({}, proBuckets), true);
});

test("parseManualImportInput and buildExportPayload support single & batch formats", () => {
  const entries = parseManualImportInput(`
    # comment
    a@gmail.com 1//0tokA
    1//0tokB
  `);
  assert.equal(entries.length, 2);
  assert.equal(entries[0].email, "a@gmail.com");
  assert.equal(entries[0].token.refresh_token, "1//0tokA");
  assert.equal(entries[1].email, "");
  assert.equal(entries[1].token.refresh_token, "1//0tokB");

  const oneJson = buildExportPayload([{ email: "a@gmail.com", tier: "PRO", token: { refresh_token: "1//0tokA" } }]);
  const arr = JSON.parse(oneJson.content);
  assert.deepEqual(arr, [{ email: "a@gmail.com", refresh_token: "1//0tokA" }]);

  const reParsed = parseManualImportInput(oneJson.content);
  assert.equal(reParsed[0].email, "a@gmail.com");
  assert.equal(reParsed[0].token.refresh_token, "1//0tokA");
});

test("store CRUD: groups, accounts, recycle bin restore & purge", () => {
  const dir = tmpDir();
  try {
    const store = createStore(dir);
    const g = store.createGroup("Work");
    const { account } = store.upsertAccount({
      email: "user1@gmail.com",
      tier: "PRO",
      groupId: g.id,
      note: "主力",
      token: { refresh_token: "1//0abc" },
    });
    assert.equal(store.getAccounts().length, 1);
    assert.equal(account.tier, "PRO");

    store.moveToRecycleBin([account.id]);
    assert.equal(store.getAccounts().length, 0);
    assert.equal(store.getRecycleBin().length, 1);

    store.restoreFromRecycleBin([account.id]);
    assert.equal(store.getAccounts().length, 1);
    assert.equal(store.getRecycleBin().length, 0);

    store.deleteGroup(g.id);
    assert.equal(store.getAccounts()[0].groupId, "");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("HTTP server enforces Host/Key guards and handles full API workflow", async () => {
  const dir = tmpDir();
  let mockKeyringValue = buildAgyStoredJson({
    email: "first@gmail.com",
    token: { access_token: "ya29.1", refresh_token: "1//0first", expiry: "2099-01-01T00:00:00Z" },
  });
  const mockKeyring = {
    where: "mock-keychain",
    async read() { return mockKeyringValue; },
    async write(v) { mockKeyringValue = v; },
  };

  const openedUrls = [];
  const srv = await startServer({
    port: 0,
    dataDir: dir,
    keyring: mockKeyring,
    openUrl: async (href) => { openedUrls.push(href); },
  });
  const base = `http://127.0.0.1:${srv.port}`;

  try {
    // 1. ping works without key
    const ping = await fetch(`${base}/api/ping`);
    assert.equal(ping.status, 200);

    // 2. /api/state rejected without key
    const unauth = await fetch(`${base}/api/state`);
    assert.equal(unauth.status, 401);

    // 3. HTML serves injected key in <meta name="agy-switcher-key">
    const htmlRes = await fetch(`${base}/`);
    assert.equal(htmlRes.status, 200);
    const html = await htmlRes.text();
    assert.ok(html.includes(`<meta name="agy-switcher-key" content="${srv.key}">`));

    const headers = { "x-agy-switcher-key": srv.key, "content-type": "application/json" };

    // 4. create group + import account + switch (forceWriteOnly so test won't touch live Antigravity)
    const gRes = await fetch(`${base}/api/groups`, { method: "POST", headers, body: JSON.stringify({ name: "Team A" }) });
    const gData = await gRes.json();
    assert.equal(gData.ok, true);

    const impRes = await fetch(`${base}/api/accounts/import`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        groupId: gData.group.id,
        text: JSON.stringify({
          email: "second@gmail.com",
          tier: "PRO",
          token: { access_token: "ya29.2", refresh_token: "1//0second", expiry: "2099-01-01T00:00:00Z" },
        }),
      }),
    });
    const impData = await impRes.json();
    assert.equal(impData.imported, 1);
    const accId = impData.state.accounts[0].id;

    // 5. export single account
    const expRes = await fetch(`${base}/api/accounts/export`, {
      method: "POST",
      headers,
      body: JSON.stringify({ ids: [accId], format: "json" }),
    });
    const expData = await expRes.json();
    assert.equal(expData.ok, true);
    assert.deepEqual(JSON.parse(expData.content), [
      { email: "second@gmail.com", refresh_token: "1//0second" },
    ]);

    // 6. switch account via mock keyring
    const swRes = await fetch(`${base}/api/accounts/switch`, {
      method: "POST",
      headers,
      body: JSON.stringify({ id: accId, forceWriteOnly: true }),
    });
    const swData = await swRes.json();
    assert.equal(swData.ok, true);
    assert.equal(swData.state.activeEmail, "second@gmail.com");
    assert.equal(swData.state.accounts[0].active, true);
    assert.equal(swData.state.history.length, 1);

    // 7. /api/open-url allows Google HTTPS links and blocks arbitrary/non-HTTPS URLs
    const goodOpen = await fetch(`${base}/api/open-url`, {
      method: "POST",
      headers,
      body: JSON.stringify({ url: "https://accounts.google.com/v3/signin/continue?foo=1" }),
    });
    assert.equal(goodOpen.status, 200);
    assert.deepEqual(openedUrls, ["https://accounts.google.com/v3/signin/continue?foo=1"]);

    const badHost = await fetch(`${base}/api/open-url`, {
      method: "POST",
      headers,
      body: JSON.stringify({ url: "https://evil.example.com/phish" }),
    });
    assert.equal(badHost.status, 400);

    const badProto = await fetch(`${base}/api/open-url`, {
      method: "POST",
      headers,
      body: JSON.stringify({ url: "file:///etc/passwd" }),
    });
    assert.equal(badProto.status, 400);

    // 8. /api/groups/reorder persists new group order without dropping any group
    const g2Res = await fetch(`${base}/api/groups`, {
      method: "POST",
      headers,
      body: JSON.stringify({ name: "Team B" }),
    });
    const g2Data = await g2Res.json();
    const g3Res = await fetch(`${base}/api/groups`, {
      method: "POST",
      headers,
      body: JSON.stringify({ name: "Team C" }),
    });
    const g3Data = await g3Res.json();
    const reRes = await fetch(`${base}/api/groups/reorder`, {
      method: "POST",
      headers,
      body: JSON.stringify({ ids: [g3Data.group.id, gData.group.id] }),
    });
    const reData = await reRes.json();
    assert.equal(reRes.status, 200);
    assert.deepEqual(
      reData.state.groups.map((g) => g.name),
      ["Team C", "Team A", "Team B"]
    );

    // 9. /api/accounts/import-local rejects empty sources array with 400
    const emptyImp = await fetch(`${base}/api/accounts/import-local`, {
      method: "POST",
      headers,
      body: JSON.stringify({ sources: [] }),
    });
    assert.equal(emptyImp.status, 400);

    // 10. static path traversal guard and settings whitelist
    const trav = await fetch(`${base}/../package.json`);
    assert.equal(trav.status, 404);
    const setRes = await fetch(`${base}/api/settings`, {
      method: "PATCH",
      headers,
      body: JSON.stringify({ privacyMask: true, unexpectedKey: "ignored" }),
    });
    const setData = await setRes.json();
    assert.equal(setRes.status, 200);
    assert.equal(setData.settings.privacyMask, true);
    assert.equal("unexpectedKey" in setData.settings, false);
  } finally {
    await srv.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
