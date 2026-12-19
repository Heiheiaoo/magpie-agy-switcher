import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

import { createStore, normalizeTier, parseDesktopLaunchArgs } from "../lib/store.mjs";
import {
  encodeKeyringValue,
  decodeKeyringValue,
  buildAgyStoredJson,
  parseAgyStoredJson,
  isUnifiedStoredJson,
  resolveCredentialSlotPaths,
  resolveDesktopRoute,
  computeKeyringStamp,
  readFileTokenSlot,
  writeFileTokenSlot,
  hasFileTokenSlot,
  createSystemKeyring,
  parseWindowsCredReadOutput,
  fitWindowsCredentialJson,
  encodePowerShellCommand,
} from "../lib/keyring.mjs";
import {
  parseAgyUsageJson,
  classifyAgyError,
  sanitizeAgyRawError,
  pruneHomeLogs,
  shouldProbeTierSmart,
  validateAgyPath,
  findAgyCandidates,
  writeAccountTokenToHome,
  readAccountTokenFromHome,
} from "../lib/agy.mjs";
import { parseManualImportInput, buildExportPayload, importFromLocalSources } from "../lib/importer.mjs";
import {
  switchToAccount,
  buildDesktopOpenCommand,
  parseWindowsProcessList,
  findWindowsDesktopBinary,
  resolveActiveAccountEmail,
  isManagedHubCommand,
  isDesktopLanguageServerCommand,
  hotReloadDesktopService,
} from "../lib/switcher.mjs";
import { startServer, buildOpenUrlCommand } from "../lib/server.mjs";

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "magpie-agy-sw-test-"));
}

function rawHttp(port, reqPath, { method = "GET", headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: "127.0.0.1", port, path: reqPath, method, headers },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          resolve({
            status: res.statusCode,
            headers: res.headers,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
      }
    );
    req.on("error", reject);
    req.end();
  });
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
  const verJson = classifyAgyError(JSON.stringify({
    reason: "VALIDATION_REQUIRED",
    validation_learn_more_url: "https://support.google.com/accounts?p=al_alert",
    validation_url: "https://accounts.google.com/v3/signin/continue?plt=abc123&authuser",
  }));
  assert.equal(verJson.status, "verification");
  assert.equal(verJson.verifyUrl, "https://accounts.google.com/v3/signin/continue?plt=abc123&authuser");
  const verPunct = classifyAgyError("Verify your account (https://accounts.google.com/v3/signin/continue?plt=xyz).");
  assert.equal(verPunct.verifyUrl, "https://accounts.google.com/v3/signin/continue?plt=xyz");
  const verEscaped = classifyAgyError('VALIDATION_REQUIRED "url":"https:\\/\\/accounts.google.com\\/v3\\/signin\\/continue?plt=esc\\u0026authuser"');
  assert.equal(verEscaped.verifyUrl, "https://accounts.google.com/v3/signin/continue?plt=esc&authuser");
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
      token: { refresh_token: "1//0abc" },
    });
    assert.equal(store.getAccounts().length, 1);
    assert.equal(account.tier, "PRO");
    assert.equal("note" in account, false);
    assert.equal("proxy" in account, false);
    assert.equal("globalProxy" in store.getSettings(), false);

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

test("buildOpenUrlCommand avoids shell invocation on Windows and other platforms", () => {
  const url = "https://accounts.google.com/signin/continue?sarp=1&whoami";
  assert.deepEqual(buildOpenUrlCommand(url, "win32"), {
    cmd: "rundll32",
    args: ["url.dll,FileProtocolHandler", url],
  });
  assert.deepEqual(buildOpenUrlCommand(url, "darwin"), {
    cmd: "open",
    args: [url],
  });
  assert.deepEqual(buildOpenUrlCommand(url, "linux"), {
    cmd: "xdg-open",
    args: [url],
  });
});

test("validateAgyPath accepts empty or absolute agy binary paths and rejects arbitrary binaries", () => {
  assert.equal(validateAgyPath(""), "");
  assert.equal(validateAgyPath("/usr/local/bin/agy"), "/usr/local/bin/agy");
  assert.equal(validateAgyPath("C:\\tools\\agy.exe"), "C:\\tools\\agy.exe");
  assert.throws(() => validateAgyPath("/bin/sh"));
  assert.throws(() => validateAgyPath("agy"));
  assert.throws(() => validateAgyPath("/usr/bin/python3"));
  assert.throws(() => validateAgyPath("/tmp/agy\nwhoami"));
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

    // 3. Document navigation serves HTML with injected key and NO CORS headers
    const htmlRes = await rawHttp(srv.port, "/", {
      headers: { "sec-fetch-dest": "iframe", "sec-fetch-mode": "navigate" },
    });
    assert.equal(htmlRes.status, 200);
    assert.equal(htmlRes.headers["access-control-allow-origin"], undefined);
    assert.ok(htmlRes.body.includes(`<meta name="agy-switcher-key" content="${srv.key}">`));

    // 3b. Cross-origin / sandboxed Origin: null with NO Sec-Fetch-* (older browser) MUST NOT get key or ACAO
    const crossHtml = await rawHttp(srv.port, "/", { headers: { Origin: "null" } });
    assert.equal(crossHtml.status, 403);
    assert.equal(crossHtml.headers["access-control-allow-origin"], undefined);
    assert.equal(crossHtml.body.includes(srv.key), false);

    // 3c. Fetch Metadata non-navigation (Sec-Fetch-Dest: empty or Sec-Fetch-Mode: cors) rejected with NO ACAO
    const fetchDestEmpty = await rawHttp(srv.port, "/", { headers: { "sec-fetch-dest": "empty" } });
    assert.equal(fetchDestEmpty.status, 403);
    assert.equal(fetchDestEmpty.headers["access-control-allow-origin"], undefined);

    const crossStatic = await rawHttp(srv.port, "/style.css", { headers: { Origin: "null" } });
    assert.equal(crossStatic.status, 200);
    assert.equal(crossStatic.headers["access-control-allow-origin"], undefined);

    const crossOptRoot = await rawHttp(srv.port, "/", { method: "OPTIONS", headers: { Origin: "null" } });
    assert.equal(crossOptRoot.status, 405);
    assert.equal(crossOptRoot.headers["access-control-allow-origin"], undefined);

    // 3d. /api/* still allows Origin: null (Magpie sandboxed iframe) ONLY with valid session key
    const apiCors = await fetch(`${base}/api/state`, {
      headers: { Origin: "null", "x-agy-switcher-key": srv.key },
    });
    assert.equal(apiCors.status, 200);
    assert.equal(apiCors.headers.get("access-control-allow-origin"), "null");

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
    assert.deepEqual(impData.needRefreshIds, [accId]);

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

    // 6. switch account via mock keyring, then re-launch the same active account repeatedly
    const swRes = await fetch(`${base}/api/accounts/switch`, {
      method: "POST",
      headers,
      body: JSON.stringify({ id: accId, forceWriteOnly: true }),
    });
    const swData = await swRes.json();
    assert.equal(swData.ok, true);
    assert.equal(swData.sameAccount, false);
    assert.equal(swData.state.activeEmail, "second@gmail.com");
    assert.equal(swData.state.accounts[0].active, true);
    assert.equal(swData.state.history.length, 1);

    const reSwRes = await fetch(`${base}/api/accounts/switch`, {
      method: "POST",
      headers,
      body: JSON.stringify({ id: accId, forceWriteOnly: true }),
    });
    const reSwData = await reSwRes.json();
    assert.equal(reSwData.ok, true);
    assert.equal(reSwData.sameAccount, true);
    assert.equal(reSwData.state.activeEmail, "second@gmail.com");
    assert.equal(reSwData.state.history.length, 2);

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

    // 10. static path traversal guard, malformed URL (// -> 400), settings whitelist, and agyPath executable validation
    const trav = await fetch(`${base}/../package.json`);
    assert.equal(trav.status, 404);
    assert.equal(trav.headers.get("access-control-allow-origin"), null);
    const badSlash = await rawHttp(srv.port, "//");
    assert.equal(badSlash.status, 400);
    assert.equal(badSlash.headers["access-control-allow-origin"], undefined);
    const setRes = await fetch(`${base}/api/settings`, {
      method: "PATCH",
      headers,
      body: JSON.stringify({ privacyMask: true, unexpectedKey: "ignored" }),
    });
    const setData = await setRes.json();
    assert.equal(setRes.status, 200);
    assert.equal(setData.settings.privacyMask, true);
    assert.equal("unexpectedKey" in setData.settings, false);

    const badAgy = await fetch(`${base}/api/settings`, {
      method: "PATCH",
      headers,
      body: JSON.stringify({ agyPath: "/bin/sh" }),
    });
    assert.equal(badAgy.status, 400);
    const missingAgy = await fetch(`${base}/api/settings`, {
      method: "PATCH",
      headers,
      body: JSON.stringify({ agyPath: "/nonexistent/path/agy" }),
    });
    assert.equal(missingAgy.status, 400);

    const fakeAgy = path.join(dir, "agy");
    fs.writeFileSync(fakeAgy, "#!/bin/sh\n", { mode: 0o755 });
    const goodAgy = await fetch(`${base}/api/settings`, {
      method: "PATCH",
      headers,
      body: JSON.stringify({ agyPath: fakeAgy }),
    });
    assert.equal(goodAgy.status, 200);
    const clearAgy = await fetch(`${base}/api/settings`, {
      method: "PATCH",
      headers,
      body: JSON.stringify({ agyPath: "" }),
    });
    assert.equal(clearAgy.status, 200);

    // 11. /api/settings persists desktopLaunchArgs and rejects malformed quotes with 400
    const goodArgs = await fetch(`${base}/api/settings`, {
      method: "PATCH",
      headers,
      body: JSON.stringify({ desktopLaunchArgs: "--remote-debugging-port=0" }),
    });
    const goodArgsData = await goodArgs.json();
    assert.equal(goodArgs.status, 200);
    assert.equal(goodArgsData.settings.desktopLaunchArgs, "--remote-debugging-port=0");
    assert.equal(goodArgsData.state.settings.desktopLaunchArgs, "--remote-debugging-port=0");

    const badArgs = await fetch(`${base}/api/settings`, {
      method: "PATCH",
      headers,
      body: JSON.stringify({ desktopLaunchArgs: '--proxy-server="unclosed' }),
    });
    assert.equal(badArgs.status, 400);
  } finally {
    await srv.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("switchToAccount supports launching and repeatedly restarting the already-active account", async () => {
  const dir = tmpDir();
  try {
    const store = createStore(dir);
    const { account: accA } = store.upsertAccount({
      email: "active@gmail.com",
      tier: "PRO",
      token: { access_token: "ya29.a1", refresh_token: "1//0active", expiry: "2099-01-01T00:00:00Z" },
    });
    const { account: accB } = store.upsertAccount({
      email: "other@gmail.com",
      tier: "PRO",
      token: { access_token: "ya29.b1", refresh_token: "1//0other", expiry: "2099-01-01T00:00:00Z" },
    });

    let keyringValue = buildAgyStoredJson(accA);
    const keyring = {
      where: "mock-keychain",
      async read() { return keyringValue; },
      async write(v) { keyringValue = v; },
    };

    let appRunning = false;
    let agyPids = [];
    let quitCalls = 0;
    let openCalls = 0;
    const hooks = {
      detectProcesses: async () => ({ appRunning, appPids: appRunning ? [100] : [], agyPids }),
      quitDesktop: async () => { quitCalls++; appRunning = false; return true; },
      openDesktop: async () => { openCalls++; appRunning = true; return true; },
    };

    // 1. Active account + desktop closed -> cold launches desktop
    const r1 = await switchToAccount({ store, keyring, accountId: accA.id, ...hooks });
    assert.equal(r1.ok, true);
    assert.equal(r1.sameAccount, true);
    assert.equal(r1.restartedApp, false);
    assert.equal(r1.launchedApp, true);
    assert.equal(r1.reopened, true);
    assert.equal(quitCalls, 0);
    assert.equal(openCalls, 1);
    assert.equal(appRunning, true);

    // 2. Repeat launch on active account while desktop is running -> graceful quit & reopen
    const r2 = await switchToAccount({ store, keyring, accountId: accA.id, ...hooks });
    assert.equal(r2.ok, true);
    assert.equal(r2.sameAccount, true);
    assert.equal(r2.restartedApp, true);
    assert.equal(r2.launchedApp, false);
    assert.equal(r2.reopened, true);
    assert.equal(quitCalls, 1);
    assert.equal(openCalls, 2);

    // 3. Third consecutive launch on active account even with agy CLI running on same refresh_token
    agyPids = [202];
    const r3 = await switchToAccount({ store, keyring, accountId: accA.id, ...hooks });
    assert.equal(r3.ok, true);
    assert.equal(r3.restartedApp, true);
    assert.equal(quitCalls, 2);
    assert.equal(openCalls, 3);

    // 4. Switching to a different account while agy CLI is running is still blocked
    const rBlocked = await switchToAccount({ store, keyring, accountId: accB.id, ...hooks });
    assert.equal(rBlocked.ok, false);
    assert.equal(rBlocked.blocked, "agy_running");
    agyPids = [];

    // 5. Re-launching active account after updating its refresh_token pushes the NEW token instead of overwriting it with old keychain token
    store.patchAccount(accA.id, {
      token: { access_token: "ya29.a2", refresh_token: "1//0active-new", expiry: "2099-02-01T00:00:00Z" },
    });
    const r4 = await switchToAccount({ store, keyring, accountId: accA.id, ...hooks });
    assert.equal(r4.ok, true);
    assert.equal(parseAgyStoredJson(keyringValue).refreshToken, "1//0active-new");
    assert.equal(store.findAccount(accA.id).token.refresh_token, "1//0active-new");

    // 6. forceWriteOnly never quits or opens desktop
    const prevQuit = quitCalls;
    const prevOpen = openCalls;
    const r5 = await switchToAccount({ store, keyring, accountId: accA.id, forceWriteOnly: true, ...hooks });
    assert.equal(r5.ok, true);
    assert.equal(quitCalls, prevQuit);
    assert.equal(openCalls, prevOpen);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("parseDesktopLaunchArgs & buildDesktopOpenCommand handle agy-powertools flags and validation", () => {
  assert.deepEqual(parseDesktopLaunchArgs(""), []);
  assert.deepEqual(parseDesktopLaunchArgs("   \n  "), []);
  assert.deepEqual(parseDesktopLaunchArgs("--remote-debugging-port=0"), ["--remote-debugging-port=0"]);
  assert.deepEqual(parseDesktopLaunchArgs("--args --remote-debugging-port=0"), ["--remote-debugging-port=0"]);
  assert.deepEqual(
    parseDesktopLaunchArgs('--remote-debugging-port=0\n--proxy-bypass-list="<-loopback>;localhost" --user-data-dir=\'/tmp/my dir\''),
    ["--remote-debugging-port=0", "--proxy-bypass-list=<-loopback>;localhost", "--user-data-dir=/tmp/my dir"]
  );
  assert.throws(() => parseDesktopLaunchArgs('--broken="unclosed'), /引号未闭合/);
  assert.throws(() => parseDesktopLaunchArgs("--bad\x00arg"), /控制字符/);
  assert.throws(() => parseDesktopLaunchArgs(Array.from({ length: 33 }, (_, i) => `--flag-${i}`).join(" ")), /数量过多/);
  assert.throws(() => parseDesktopLaunchArgs('--gpu-launcher="sh -c whoami"'), /禁止使用启动参数/);
  assert.throws(() => parseDesktopLaunchArgs("--renderer-cmd-prefix /bin/sh"), /禁止使用启动参数/);
  assert.throws(() => parseDesktopLaunchArgs("--browser-subprocess-path=/bin/sh"), /禁止使用启动参数/);
  assert.throws(() => parseDesktopLaunchArgs("--js-flags=--expose-gc"), /禁止使用启动参数/);
  assert.throws(() => parseDesktopLaunchArgs("--eval=process.exit()"), /禁止使用启动参数/);
  assert.throws(() => parseDesktopLaunchArgs("-r /tmp/hook.js"), /禁止使用启动参数/);
  assert.throws(() => parseDesktopLaunchArgs("--inspect=0.0.0.0:9229"), /禁止使用启动参数/);

  assert.deepEqual(buildDesktopOpenCommand("", "darwin"), { cmd: "open", args: ["-a", "Antigravity"], detached: false });
  assert.deepEqual(buildDesktopOpenCommand("--remote-debugging-port=0", "darwin"), {
    cmd: "open",
    args: ["-a", "Antigravity", "--args", "--remote-debugging-port=0"],
    detached: false,
  });
  assert.equal(buildDesktopOpenCommand("--remote-debugging-port=0", "linux"), null);

  const winExe = "C:\\Users\\demo\\AppData\\Local\\Programs\\Antigravity\\Antigravity.exe";
  assert.deepEqual(
    buildDesktopOpenCommand("--remote-debugging-port=0", "win32", {
      env: { LOCALAPPDATA: "C:\\Users\\demo\\AppData\\Local" },
      home: "C:\\Users\\demo",
      existsFn: (p) => p === winExe,
    }),
    { cmd: winExe, args: ["--remote-debugging-port=0"], detached: true }
  );
  assert.equal(
    buildDesktopOpenCommand("--remote-debugging-port=0", "win32", {
      env: { LOCALAPPDATA: "C:\\Users\\demo\\AppData\\Local" },
      home: "C:\\Users\\demo",
      existsFn: () => false,
    }),
    null
  );
});

test("Windows keyring, process detection, and agy.exe discovery helpers", () => {
  // 1. parseWindowsCredReadOutput
  assert.equal(parseWindowsCredReadOutput("MISSING\r\n"), null);
  const sampleJson = buildAgyStoredJson({
    email: "winuser@gmail.com",
    token: { access_token: "ya29.win", refresh_token: "1//0win", expiry: "2099-01-01T00:00:00Z" },
  });
  const b64 = Buffer.from(sampleJson, "utf8").toString("base64");
  assert.equal(parseWindowsCredReadOutput(`OK ${b64}\r\n`), sampleJson);
  assert.throws(() => parseWindowsCredReadOutput("ERROR 5\r\n"), /Win32 5/);

  // 2. fitWindowsCredentialJson trims oversized id_token while keeping id_token_email
  assert.equal(fitWindowsCredentialJson(sampleJson), sampleJson);
  const jwtPayload = Buffer.from(JSON.stringify({ email: "huge@gmail.com" })).toString("base64url");
  const hugeIdToken = `eyJhbGciOiJSUzI1NiJ9.${jwtPayload}.${"x".repeat(2700)}`;
  const hugeJson = JSON.stringify({
    auth_method: "consumer",
    id_token: hugeIdToken,
    token: { access_token: "ya29.small", refresh_token: "1//0small", expiry: "2099-01-01T00:00:00Z" },
  });
  const fitted = fitWindowsCredentialJson(hugeJson);
  assert.ok(Buffer.byteLength(fitted, "utf8") <= 2560);
  const fittedObj = JSON.parse(fitted);
  assert.equal(fittedObj.id_token, undefined);
  assert.equal(fittedObj.id_token_email, "huge@gmail.com");
  assert.equal(fittedObj.token.refresh_token, "1//0small");

  // 3. parseWindowsProcessList handles single object & array, filters helper/manager/bg-updater
  const single = parseWindowsProcessList(
    JSON.stringify({
      ProcessId: 4000,
      ParentProcessId: 100,
      Name: "Antigravity.exe",
      ExecutablePath: "D:\\Apps\\Antigravity\\Antigravity.exe",
      CommandLine: '"D:\\Apps\\Antigravity\\Antigravity.exe"',
    }),
    9999
  );
  assert.equal(single.appRunning, true);
  assert.deepEqual(single.appPids, [4000]);
  assert.equal(single.appExePath, "D:\\Apps\\Antigravity\\Antigravity.exe");

  const tree = parseWindowsProcessList(
    JSON.stringify([
      { ProcessId: 4000, ParentProcessId: 100, Name: "Antigravity.exe", ExecutablePath: "D:\\Apps\\Antigravity\\Antigravity.exe", CommandLine: '"D:\\Apps\\Antigravity\\Antigravity.exe"' },
      { ProcessId: 4001, ParentProcessId: 4000, Name: "Antigravity.exe", ExecutablePath: "D:\\Apps\\Antigravity\\Antigravity.exe", CommandLine: "Antigravity.exe --type=renderer" },
      { ProcessId: 4002, ParentProcessId: 1, Name: "Antigravity.exe", ExecutablePath: "C:\\Antigravity Manager\\Antigravity.exe", CommandLine: "Antigravity Manager" },
      { ProcessId: 5001, ParentProcessId: 1, Name: "agy.exe", ExecutablePath: "C:\\bin\\agy.exe", CommandLine: "agy.exe --bg-updater" },
      { ProcessId: 5002, ParentProcessId: 9999, Name: "agy.exe", ExecutablePath: "C:\\bin\\agy.exe", CommandLine: "agy.exe usage --json" },
      { ProcessId: 5003, ParentProcessId: 1, Name: "agy.exe", ExecutablePath: "C:\\bin\\agy.exe", CommandLine: "agy.exe" },
    ]),
    9999
  );
  assert.equal(tree.appRunning, true);
  assert.deepEqual(tree.appPids, [4000]);
  assert.deepEqual(tree.allAppPids, [4000, 4001]);
  assert.deepEqual(tree.agyPids, [5003]);

  const onlyManager = parseWindowsProcessList(
    JSON.stringify([
      { ProcessId: 4002, ParentProcessId: 1, Name: "Antigravity.exe", ExecutablePath: "C:\\Antigravity Manager\\Antigravity.exe", CommandLine: "Antigravity Manager" },
    ]),
    9999
  );
  assert.equal(onlyManager.appRunning, false);

  // 3b. parseWindowsProcessList accepts direct row arrays from persistent win-helper and prioritizes HasWindow
  const fastRows = parseWindowsProcessList(
    [
      { ProcessId: 6001, ParentProcessId: 0, Name: "Antigravity.exe", ExecutablePath: "D:\\Apps\\Antigravity\\Antigravity.exe", CommandLine: "", HasWindow: false },
      { ProcessId: 6002, ParentProcessId: 0, Name: "Antigravity.exe", ExecutablePath: "D:\\Apps\\Antigravity\\Antigravity.exe", CommandLine: "", HasWindow: true },
      { ProcessId: 6003, ParentProcessId: 0, Name: "Antigravity.exe", ExecutablePath: "C:\\Antigravity Manager\\Antigravity.exe", CommandLine: "", HasWindow: true },
    ],
    9999
  );
  assert.equal(fastRows.appRunning, true);
  assert.deepEqual(fastRows.appPids, [6002]);
  assert.deepEqual(fastRows.allAppPids, [6001, 6002]);
  assert.equal(fastRows.appExePath, "D:\\Apps\\Antigravity\\Antigravity.exe");

  // 4. findWindowsDesktopBinary prioritizes live hintPath and discovers custom drive via PATH
  const customHint = "D:\\Apps\\Antigravity\\Antigravity.exe";
  assert.equal(
    findWindowsDesktopBinary(customHint, { LOCALAPPDATA: "C:\\Users\\u\\AppData\\Local" }, "C:\\Users\\u", (p) => p === customHint),
    customHint
  );
  const pathCustomExe = "E:\\Soft\\Antigravity\\Antigravity.exe";
  assert.equal(
    findWindowsDesktopBinary(
      "",
      { Path: "C:\\Windows\\System32;E:\\Soft\\Antigravity\\bin", LOCALAPPDATA: "C:\\Users\\u\\AppData\\Local" },
      "C:\\Users\\u",
      (p) => p === pathCustomExe
    ),
    pathCustomExe
  );

  // 5. findAgyCandidates on win32 includes PATH, LOCALAPPDATA\agy\bin, Programs\Antigravity\bin, magpie-agy-cli
  const cands = findAgyCandidates(
    "",
    "win32",
    { Path: "C:\\CustomBin", LOCALAPPDATA: "C:\\Users\\u\\AppData\\Local" },
    "C:\\Users\\u"
  );
  assert.ok(cands.includes("C:\\CustomBin\\agy.exe"));
  assert.ok(cands.includes("C:\\Users\\u\\AppData\\Local\\agy\\bin\\agy.exe"));
  assert.ok(cands.includes("C:\\Users\\u\\AppData\\Local\\Programs\\Antigravity\\bin\\agy.exe"));
  assert.ok(cands.includes("C:\\Users\\u\\AppData\\Local\\magpie-agy-cli\\agy.exe"));

  // 6. encodePowerShellCommand outputs pure UTF-16LE base64 with CRLF line endings
  const enc = encodePowerShellCommand("Write-Output \"hi\"\nexit 0");
  assert.match(enc, /^[A-Za-z0-9+/=]+$/);
  assert.equal(Buffer.from(enc, "base64").toString("utf16le"), "Write-Output \"hi\"\r\nexit 0");

  // 7. resolveActiveAccountEmail matches by refresh_token when keyring JSON omits id_token_email
  const noEmailRaw = JSON.stringify({
    auth_method: "consumer",
    token: { access_token: "ya29.x", refresh_token: "1//0match", expiry: "2099-01-01T00:00:00Z" },
  });
  const parsedNoEmail = parseAgyStoredJson(noEmailRaw);
  assert.equal(parsedNoEmail.email, "");
  assert.equal(
    resolveActiveAccountEmail(
      { email: "", parsed: parsedNoEmail, error: "" },
      [{ email: "matched@gmail.com", token: { refresh_token: "1//0match" } }]
    ),
    "matched@gmail.com"
  );

  // 8. ui/index.html avoids <form> / type="submit" and pre-renders default group tab; closedBy fallback ignores inner dropdowns; card emails remain selectable
  const uiHtml = fs.readFileSync(new URL("../ui/index.html", import.meta.url), "utf8");
  assert.equal(/<form\b/i.test(uiHtml), false);
  assert.equal(/type="submit"/i.test(uiHtml), false);
  assert.ok(uiHtml.includes('data-group-id="ALL"'));
  const uiJs = fs.readFileSync(new URL("../ui/app.js", import.meta.url), "utf8");
  assert.ok(uiJs.includes("if (ev.target !== dlg) return false;"));
  const uiCss = fs.readFileSync(new URL("../ui/style.css", import.meta.url), "utf8");
  assert.match(uiCss, /\.card-email[\s\S]*?user-select:\s*text/);
});

test("switchToAccount forwards configured desktopLaunchArgs to openDesktop on cold launch and restart", async () => {
  const dir = tmpDir();
  try {
    const store = createStore(dir);
    store.saveSettings({
      autoRestartDesktop: true,
      desktopLaunchArgs: "--remote-debugging-port=0 --proxy-server=http://127.0.0.1:7890",
    });
    const { account: acc } = store.upsertAccount({
      email: "pt@gmail.com",
      tier: "PRO",
      token: { access_token: "ya29.pt", refresh_token: "1//0pt", expiry: "2099-01-01T00:00:00Z" },
    });
    let keyringValue = buildAgyStoredJson(acc);
    const keyring = {
      where: "mock-keychain",
      async read() { return keyringValue; },
      async write(v) { keyringValue = v; },
    };

    let appRunning = false;
    const openedWith = [];
    const hooks = {
      detectProcesses: async () => ({ appRunning, appPids: appRunning ? [301] : [], agyPids: [] }),
      quitDesktop: async () => { appRunning = false; return true; },
      openDesktop: async (args) => { openedWith.push(args); appRunning = true; return true; },
    };

    const r1 = await switchToAccount({ store, keyring, accountId: acc.id, ...hooks });
    assert.equal(r1.ok, true);
    assert.deepEqual(r1.launchArgs, ["--remote-debugging-port=0", "--proxy-server=http://127.0.0.1:7890"]);
    assert.deepEqual(openedWith, [["--remote-debugging-port=0", "--proxy-server=http://127.0.0.1:7890"]]);

    const r2 = await switchToAccount({ store, keyring, accountId: acc.id, ...hooks });
    assert.equal(r2.ok, true);
    assert.equal(r2.restartedApp, true);
    assert.deepEqual(openedWith, [
      ["--remote-debugging-port=0", "--proxy-server=http://127.0.0.1:7890"],
      ["--remote-debugging-port=0", "--proxy-server=http://127.0.0.1:7890"],
    ]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("autoRefreshEnabled smart (1+2) & interval strategies with independent active-account interval", async () => {
  const dir = tmpDir();
  const accAToken = { access_token: "ya29.a", refresh_token: "1//0a", expiry: "2099-01-01T00:00:00Z" };
  const accBToken = { access_token: "ya29.b", refresh_token: "1//0b", expiry: "2099-01-01T00:00:00Z" };
  const accCToken = { access_token: "ya29.c", refresh_token: "1//0c", expiry: "2099-01-01T00:00:00Z" };
  let mockKeyringValue = buildAgyStoredJson({ email: "a@gmail.com", token: accAToken });
  const mockKeyring = {
    where: "mock-keychain",
    async read() { return mockKeyringValue; },
    async write(v) { mockKeyringValue = v; },
  };

  const refreshCalls = [];
  const mockRefreshAccount = async (account, opts) => {
    refreshCalls.push({ email: account.email, tierMode: opts.tierMode, checkCredits: opts.checkCredits });
    return {
      ok: true,
      tier: account.tier || "PRO",
      rawTier: "g1-pro-tier",
      tierChecked: false,
      quota: {
        gemini5h: { id: "gemini-5h", window: "5h", remaining: 15, resetTime: "2099-01-01T05:00:00Z" },
        geminiWeekly: { id: "gemini-weekly", window: "weekly", remaining: 80, resetTime: "2099-01-07T00:00:00Z" },
        claude5h: { id: "3p-5h", window: "5h", remaining: 100, resetTime: null },
        claudeWeekly: { id: "3p-weekly", window: "weekly", remaining: 100, resetTime: null },
        status: "ok",
        error: "",
        refreshedAt: new Date().toISOString(),
      },
    };
  };

  const srv = await startServer({
    port: 0,
    dataDir: dir,
    keyring: mockKeyring,
    refreshAccount: mockRefreshAccount,
    schedulerTickMs: 40,
    schedulerJitterMs: [0, 0],
  });
  const base = `http://127.0.0.1:${srv.port}`;
  const headers = { "x-agy-switcher-key": srv.key, "content-type": "application/json" };

  try {
    const oldTime = new Date(Date.now() - 10 * 60_000).toISOString();
    const { account: accA } = srv.store.upsertAccount({
      email: "a@gmail.com",
      tier: "PRO",
      token: accAToken,
      quota: { status: "ok", gemini5h: { remaining: 100 }, refreshedAt: oldTime },
    });
    const { account: accB } = srv.store.upsertAccount({
      email: "b@gmail.com",
      tier: "PRO",
      token: accBToken,
      quota: { status: "ok", gemini5h: { remaining: 100 }, refreshedAt: oldTime },
    });
    srv.store.upsertAccount({
      email: "banned@gmail.com",
      tier: "PRO",
      token: accCToken,
      quota: { status: "forbidden", error: "403", refreshedAt: oldTime },
    });

    // 1. Validation rejects invalid strategy or out-of-range intervals
    const badStrat = await fetch(`${base}/api/settings`, {
      method: "PATCH",
      headers,
      body: JSON.stringify({ autoRefreshStrategy: "bogus" }),
    });
    assert.equal(badStrat.status, 400);

    const badInt = await fetch(`${base}/api/settings`, {
      method: "PATCH",
      headers,
      body: JSON.stringify({ autoRefreshActiveIntervalMin: -1 }),
    });
    assert.equal(badInt.status, 400);

    // 2. With master switch OFF, switching A -> B triggers 0 refreshes
    const swOff = await (await fetch(`${base}/api/accounts/switch`, {
      method: "POST",
      headers,
      body: JSON.stringify({ id: accB.id, forceWriteOnly: true }),
    })).json();
    assert.equal(swOff.ok, true);
    assert.equal(swOff.previousAccountRefreshId, undefined);
    assert.equal(refreshCalls.length, 0);

    // 3. Enable smart (1+2) strategy -> switching B -> A refreshes old account B once (lightweight)
    const setSmart = await fetch(`${base}/api/settings`, {
      method: "PATCH",
      headers,
      body: JSON.stringify({ autoRefreshEnabled: true, autoRefreshStrategy: "smart" }),
    });
    assert.equal(setSmart.status, 200);

    const swSmart = await (await fetch(`${base}/api/accounts/switch`, {
      method: "POST",
      headers,
      body: JSON.stringify({ id: accA.id, forceWriteOnly: true }),
    })).json();
    assert.equal(swSmart.ok, true);
    assert.equal(swSmart.previousAccountRefreshId, accB.id);

    // Follow-up refresh with ifStaleMs joins/reuses the fresh result without running a second agy call
    const joinRes = await (await fetch(`${base}/api/accounts/refresh`, {
      method: "POST",
      headers,
      body: JSON.stringify({ ids: [accB.id], tierMode: "never", checkCredits: false, light: true, ifStaleMs: 30_000 }),
    })).json();
    assert.equal(joinRes.ok, true);
    assert.equal(joinRes.results[0].account.quota.gemini5h.remaining, 15);
    assert.equal(refreshCalls.length, 1);
    assert.deepEqual(refreshCalls[0], { email: "b@gmail.com", tierMode: "never", checkCredits: false });

    // Repeat launch on same active account A does NOT trigger old-account refresh
    const repeatRes = await (await fetch(`${base}/api/accounts/switch`, {
      method: "POST",
      headers,
      body: JSON.stringify({ id: accA.id, forceWriteOnly: true }),
    })).json();
    assert.equal(repeatRes.ok, true);
    assert.equal(repeatRes.sameAccount, true);
    assert.equal(repeatRes.previousAccountRefreshId, undefined);
    assert.equal(refreshCalls.length, 1);

    // 4. Switch to interval strategy: active = 1 min, others = 0 (only active account A should refresh)
    refreshCalls.length = 0;
    const snapBefore = await (await fetch(`${base}/api/accounts/snapshot`, { headers })).json();
    const setIntActiveOnly = await fetch(`${base}/api/settings`, {
      method: "PATCH",
      headers,
      body: JSON.stringify({
        autoRefreshEnabled: true,
        autoRefreshStrategy: "interval",
        autoRefreshActiveIntervalMin: 1,
        autoRefreshIntervalMin: 0,
      }),
    });
    assert.equal(setIntActiveOnly.status, 200);

    // Wait for scheduler tick to refresh active account A
    await new Promise((r) => setTimeout(r, 140));
    assert.equal(refreshCalls.length, 1);
    assert.deepEqual(refreshCalls[0], { email: "a@gmail.com", tierMode: "never", checkCredits: false });

    // Snapshot endpoint reports changed version and updated quota
    const snapAfter = await (await fetch(`${base}/api/accounts/snapshot?since=${snapBefore.version}`, { headers })).json();
    assert.equal(snapAfter.changed, true);
    assert.equal(snapAfter.accounts.find((x) => x.id === accA.id).quota.gemini5h.remaining, 15);
    const snapSame = await (await fetch(`${base}/api/accounts/snapshot?since=${snapAfter.version}`, { headers })).json();
    assert.equal(snapSame.changed, false);

    // 5. Interval strategy with active = 60 min (not due) & others = 1 min -> refreshes B (due), skips A & banned
    refreshCalls.length = 0;
    srv.store.patchAccount(accB.id, {
      quota: { status: "ok", gemini5h: { remaining: 90 }, refreshedAt: oldTime },
    });
    const setIntOthers = await fetch(`${base}/api/settings`, {
      method: "PATCH",
      headers,
      body: JSON.stringify({
        autoRefreshEnabled: true,
        autoRefreshStrategy: "interval",
        autoRefreshActiveIntervalMin: 60,
        autoRefreshIntervalMin: 1,
      }),
    });
    assert.equal(setIntOthers.status, 200);

    await new Promise((r) => setTimeout(r, 140));
    assert.equal(refreshCalls.length, 1);
    assert.equal(refreshCalls[0].email, "b@gmail.com");

    // 6. Turning master switch OFF stops scheduled refreshes
    await fetch(`${base}/api/settings`, {
      method: "PATCH",
      headers,
      body: JSON.stringify({ autoRefreshEnabled: false }),
    });
    refreshCalls.length = 0;
    srv.store.patchAccount(accA.id, {
      quota: { status: "ok", gemini5h: { remaining: 50 }, refreshedAt: oldTime },
    });
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(refreshCalls.length, 0);
  } finally {
    await srv.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("verify-link API refreshes expired verification URLs, preserves token on empty renewal, and auto-recovers once verified", async () => {
  const dir = tmpDir();
  const mockKeyring = {
    where: "mock-keychain",
    async read() { return null; },
    async write() {},
  };

  let seq = 0;
  const calls = [];
  const mockRefreshAccount = async (account, opts) => {
    seq++;
    calls.push({
      email: account.email,
      tierMode: opts.tierMode,
      checkCredits: opts.checkCredits,
      forceTokenRefresh: opts.forceTokenRefresh,
    });
    const now = new Date().toISOString();
    if (seq === 1) {
      // Still needs verification -> returns fresh plt link, and simulates empty access_token renewal that must not clobber stored token
      return {
        ok: false,
        quota: {
          ...(account.quota || {}),
          status: "verification",
          error: "需要完成 Google 账号验证",
          verifyUrl: "https://accounts.google.com/v3/signin/continue?plt=fresh1&authuser",
          verifyUrlAt: now,
          refreshedAt: now,
        },
        renewedToken: { obj: { token: { access_token: "", refresh_token: account.token.refresh_token } } },
      };
    }
    if (seq === 2) {
      // Forced refresh gets another newer plt link
      return {
        ok: false,
        quota: {
          ...(account.quota || {}),
          status: "verification",
          error: "需要完成 Google 账号验证",
          verifyUrl: "https://accounts.google.com/v3/signin/continue?plt=fresh2&authuser",
          verifyUrlAt: now,
          refreshedAt: now,
        },
        renewedToken: { obj: { token: { access_token: "ya29.renewed", refresh_token: account.token.refresh_token } } },
      };
    }
    // 3rd call: user completed verification -> recovers immediately
    return {
      ok: true,
      tier: "PRO",
      rawTier: "g1-pro-tier",
      tierChecked: false,
      quota: {
        gemini5h: { id: "gemini-5h", window: "5h", remaining: 100, resetTime: null },
        geminiWeekly: { id: "gemini-weekly", window: "weekly", remaining: 88, resetTime: "2099-01-07T00:00:00Z" },
        claude5h: { id: "3p-5h", window: "5h", remaining: 100, resetTime: null },
        claudeWeekly: { id: "3p-weekly", window: "weekly", remaining: 100, resetTime: null },
        credits: 0,
        status: "ok",
        error: "",
        verifyUrl: "",
        verifyUrlAt: null,
        refreshedAt: now,
      },
    };
  };

  const srv = await startServer({
    port: 0,
    dataDir: dir,
    keyring: mockKeyring,
    refreshAccount: mockRefreshAccount,
  });
  const base = `http://127.0.0.1:${srv.port}`;
  const headers = { "x-agy-switcher-key": srv.key, "content-type": "application/json" };

  try {
    const staleAt = new Date(Date.now() - 20 * 60_000).toISOString();
    const { account } = srv.store.upsertAccount({
      email: "verifyme@gmail.com",
      tier: "PRO",
      token: { access_token: "ya29.original", refresh_token: "1//0ver", expiry: "2099-01-01T00:00:00Z" },
      quota: {
        status: "verification",
        error: "需要完成 Google 账号验证",
        verifyUrl: "https://accounts.google.com/v3/signin/continue?plt=expired0&authuser",
        verifyUrlAt: staleAt,
        refreshedAt: staleAt,
      },
    });

    // 1. Stale link automatically refreshes via lightweight agy call with forceTokenRefresh
    const r1 = await (await fetch(`${base}/api/accounts/verify-link`, {
      method: "POST",
      headers,
      body: JSON.stringify({ id: account.id }),
    })).json();
    assert.equal(r1.ok, true);
    assert.equal(r1.refreshed, true);
    assert.equal(r1.recovered, false);
    assert.equal(r1.verifyUrl, "https://accounts.google.com/v3/signin/continue?plt=fresh1&authuser");
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0], {
      email: "verifyme@gmail.com",
      tierMode: "never",
      checkCredits: false,
      forceTokenRefresh: true,
    });
    // Empty access_token in renewedToken must not overwrite original access_token
    assert.equal(srv.store.findAccount(account.id).token.access_token, "ya29.original");

    // 2. Subsequent non-forced call within maxAgeMs reuses fresh link without hitting agy again
    const rCached = await (await fetch(`${base}/api/accounts/verify-link`, {
      method: "POST",
      headers,
      body: JSON.stringify({ id: account.id, maxAgeMs: 90_000 }),
    })).json();
    assert.equal(rCached.ok, true);
    assert.equal(rCached.refreshed, false);
    assert.equal(rCached.verifyUrl, "https://accounts.google.com/v3/signin/continue?plt=fresh1&authuser");
    assert.equal(calls.length, 1);

    // 3. Forced call fetches a brand-new plt link and saves non-empty renewed access_token
    const rForced = await (await fetch(`${base}/api/accounts/verify-link`, {
      method: "POST",
      headers,
      body: JSON.stringify({ id: account.id, force: true }),
    })).json();
    assert.equal(rForced.ok, true);
    assert.equal(rForced.refreshed, true);
    assert.equal(rForced.verifyUrl, "https://accounts.google.com/v3/signin/continue?plt=fresh2&authuser");
    assert.equal(calls.length, 2);
    assert.equal(srv.store.findAccount(account.id).token.access_token, "ya29.renewed");

    // 4. After verification passes, verify-link auto-recovers account & clears verifyUrl
    const rRec = await (await fetch(`${base}/api/accounts/verify-link`, {
      method: "POST",
      headers,
      body: JSON.stringify({ id: account.id, force: true }),
    })).json();
    assert.equal(rRec.ok, true);
    assert.equal(rRec.recovered, true);
    assert.equal(rRec.status, "ok");
    assert.equal(rRec.verifyUrl, "");
    assert.equal(rRec.account.quota.status, "ok");
    assert.equal(rRec.account.quota.geminiWeekly.remaining, 88);
    assert.equal(rRec.account.quota.verifyUrl, "");
    assert.equal(rRec.account.quota.verifyUrlAt, null);
  } finally {
    await srv.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("buildOpenUrlCommand supports cross-platform incognito browsers and clean fallback", () => {
  const url = "https://accounts.google.com/v3/signin/continue?sarp=1&authuser";
  const macChrome = buildOpenUrlCommand(url, "darwin", {
    incognito: true,
    existsFn: (p) => p === "/Applications/Google Chrome.app",
  });
  assert.equal(macChrome.incognitoUsed, true);
  assert.equal(macChrome.browser, "Chrome");
  assert.deepEqual(macChrome.args, ["-na", "/Applications/Google Chrome.app", "--args", "--incognito", url]);

  const macFallback = buildOpenUrlCommand(url, "darwin", {
    incognito: true,
    existsFn: () => false,
  });
  assert.equal(macFallback.incognitoUsed, false);
  assert.equal(macFallback.cmd, "open");
  assert.deepEqual(macFallback.args, [url]);

  const winEdge = buildOpenUrlCommand(url, "win32", {
    incognito: true,
    env: { "ProgramFiles(x86)": "C:\\Program Files (x86)" },
    existsFn: (p) => p === "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
  });
  assert.equal(winEdge.incognitoUsed, true);
  assert.equal(winEdge.browser, "Edge");
  assert.equal(winEdge.detached, true);
  assert.deepEqual(winEdge.args, ["--inprivate", url]);
});

test("sanitizeAgyRawError redacts tokens/JWT/plt and pruneHomeLogs keeps only newest logs", () => {
  const raw = [
    "I1210 11:40:49.123 10 server.go:1] noisy glog line",
    "Authorization: Bearer ya29.secretAccessToken12345",
    "refresh_token=1//0gSecretRefreshToken999",
    "jwt=eyJhbGciOiJSUzI1NiJ9.eyJlbWFpbCI6ImFAYi5jb20ifQ.sig1234567890",
    "https://accounts.google.com/v3/signin/continue?plt=AKgnsbSecretToken&authuser",
  ].join("\n");
  const clean = sanitizeAgyRawError(raw);
  assert.ok(!clean.includes("noisy glog line"));
  assert.ok(!clean.includes("secretAccessToken"));
  assert.ok(!clean.includes("SecretRefreshToken"));
  assert.ok(!clean.includes("eyJhbGciOiJSUzI1NiJ9"));
  assert.ok(!clean.includes("AKgnsbSecretToken"));
  assert.ok(clean.includes("Bearer [REDACTED]"));
  assert.ok(clean.includes("plt=[REDACTED]"));

  const dir = tmpDir();
  try {
    const logDir = path.join(dir, ".gemini", "antigravity-cli", "log");
    fs.mkdirSync(logDir, { recursive: true });
    for (let i = 1; i <= 6; i++) {
      const f = path.join(logDir, `cli-20261210_12000${i}.log`);
      fs.writeFileSync(f, `log ${i}`);
      const t = new Date(Date.now() - (10 - i) * 1000);
      fs.utimesSync(f, t, t);
    }
    fs.writeFileSync(path.join(logDir, "keep-note.txt"), "keep");
    const removed = pruneHomeLogs(dir, { keep: 3 });
    assert.equal(removed, 3);
    const left = fs.readdirSync(logDir).sort();
    assert.deepEqual(left, [
      "cli-20261210_120004.log",
      "cli-20261210_120005.log",
      "cli-20261210_120006.log",
      "keep-note.txt",
    ]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("server enforces switch mutex (409), cache stats/clear preserves tokens, incognito setting, and recycle bin bulk + import skip", async () => {
  const dir = tmpDir();
  let releaseSwitch;
  let switchCalls = 0;
  const mockSwitch = async ({ accountId }) => {
    switchCalls++;
    await new Promise((r) => { releaseSwitch = r; });
    return { ok: true, sameAccount: false, from: "", to: accountId, message: "switched" };
  };
  const openUrlCalls = [];
  const mockOpenUrl = async (href, opts) => {
    openUrlCalls.push({ href, incognito: Boolean(opts?.incognito) });
    return { incognitoUsed: Boolean(opts?.incognito), browser: opts?.incognito ? "Chrome" : "" };
  };
  const mockKeyring = {
    where: "mock-keychain",
    async read() {
      return buildAgyStoredJson({
        email: "deleted@gmail.com",
        token: { access_token: "ya29.del", refresh_token: "1//0del", expiry: "2099-01-01T00:00:00Z" },
      });
    },
    async write() {},
  };

  const srv = await startServer({
    port: 0,
    dataDir: dir,
    keyring: mockKeyring,
    openUrl: mockOpenUrl,
    switchAccount: mockSwitch,
  });
  const base = `http://127.0.0.1:${srv.port}`;
  const headers = { "x-agy-switcher-key": srv.key, "content-type": "application/json" };

  try {
    const { account: a1 } = srv.store.upsertAccount({
      email: "a1@gmail.com",
      tier: "PRO",
      token: { access_token: "ya29.a1", refresh_token: "1//0a1", expiry: "2099-01-01T00:00:00Z" },
    });
    const { account: a2 } = srv.store.upsertAccount({
      email: "deleted@gmail.com",
      tier: "FREE",
      token: { access_token: "ya29.del", refresh_token: "1//0del", expiry: "2099-01-01T00:00:00Z" },
    });

    // 1. Concurrent switch returns 409 switch_in_progress
    const p1 = fetch(`${base}/api/accounts/switch`, {
      method: "POST",
      headers,
      body: JSON.stringify({ id: a1.id }),
    });
    await new Promise((r) => setTimeout(r, 30));
    const r2 = await fetch(`${base}/api/accounts/switch`, {
      method: "POST",
      headers,
      body: JSON.stringify({ id: a1.id }),
    });
    assert.equal(r2.status, 409);
    const j2 = await r2.json();
    assert.equal(j2.blocked, "switch_in_progress");
    releaseSwitch();
    const r1 = await p1;
    assert.equal(r1.status, 200);
    assert.equal(switchCalls, 1);

    // 2. Incognito setting + per-request override on /api/open-url
    await fetch(`${base}/api/settings`, {
      method: "PATCH",
      headers,
      body: JSON.stringify({ openUrlIncognito: true }),
    });
    const openDefault = await (await fetch(`${base}/api/open-url`, {
      method: "POST",
      headers,
      body: JSON.stringify({ url: "https://accounts.google.com/o/oauth2/auth" }),
    })).json();
    assert.equal(openDefault.incognitoUsed, true);
    assert.equal(openDefault.browser, "Chrome");

    const openNormal = await (await fetch(`${base}/api/open-url`, {
      method: "POST",
      headers,
      body: JSON.stringify({ url: "https://accounts.google.com/o/oauth2/auth", incognito: false }),
    })).json();
    assert.equal(openNormal.incognitoUsed, false);
    assert.equal(openUrlCalls.length, 2);

    // 3. Isolated homes cache stats & clear (preserves antigravity-oauth-token, removes logs/builtin/orphan)
    const h1 = srv.store.homePathOf(a1.homeId);
    const cliDir = path.join(h1, ".gemini", "antigravity-cli");
    fs.mkdirSync(path.join(cliDir, "log"), { recursive: true });
    fs.mkdirSync(path.join(cliDir, "builtin"), { recursive: true });
    const tokPath = path.join(cliDir, "antigravity-oauth-token");
    fs.writeFileSync(tokPath, '{"token":{"refresh_token":"1//0a1"}}');
    fs.writeFileSync(path.join(cliDir, "log", "cli-1.log"), "x".repeat(2048));
    fs.writeFileSync(path.join(cliDir, "builtin", "big.js"), "y".repeat(4096));
    const orphanDir = srv.store.homePathOf("deadbeef12345678");
    fs.writeFileSync(path.join(orphanDir, "junk.tmp"), "z".repeat(1024));

    const stats = await (await fetch(`${base}/api/cache/stats`, { headers })).json();
    assert.equal(stats.ok, true);
    assert.ok(stats.logBytes >= 2048);
    assert.ok(stats.builtinBytes >= 4096);
    assert.equal(stats.orphanCount, 1);

    const cleared = await (await fetch(`${base}/api/cache/clear`, {
      method: "POST",
      headers,
      body: JSON.stringify({}),
    })).json();
    assert.equal(cleared.ok, true);
    assert.ok(cleared.freedBytes >= 7168);
    assert.equal(cleared.removedOrphans, 1);
    assert.equal(fs.existsSync(tokPath), true);
    assert.equal(fs.existsSync(path.join(cliDir, "builtin")), false);
    assert.equal(fs.existsSync(orphanDir), false);

    // 4. Recycle bin: local import skips deleted account; bulk restore & purge all work
    srv.store.moveToRecycleBin([a2.id]);
    const imp = await importFromLocalSources(srv.store, mockKeyring, { sources: ["keyring"] });
    assert.equal(imp.imported, 0);
    assert.equal(imp.skippedDeleted, 1);
    assert.equal(srv.store.getAccounts().length, 1);

    const restoreAll = await (await fetch(`${base}/api/recycle-bin/restore`, {
      method: "POST",
      headers,
      body: JSON.stringify({ all: true }),
    })).json();
    assert.equal(restoreAll.restoredCount, 1);
    assert.equal(srv.store.getAccounts().length, 2);
    assert.equal(srv.store.getRecycleBin().length, 0);

    srv.store.moveToRecycleBin([a1.id, a2.id]);
    const purgeAll = await (await fetch(`${base}/api/recycle-bin/purge`, {
      method: "POST",
      headers,
      body: JSON.stringify({ all: true }),
    })).json();
    assert.equal(purgeAll.purgedCount, 2);
    assert.equal(srv.store.getRecycleBin().length, 0);
    assert.equal(fs.existsSync(h1), false);
  } finally {
    await srv.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("dual-slot unified & legacy credential storage, isolated HOME, store merge, import/export, and switch rollback", async () => {
  const dir = tmpDir();
  const fakeHome = tmpDir();
  const isolatedHome = tmpDir();
  try {
    // 1. buildAgyStoredJson / parseAgyStoredJson / isUnifiedStoredJson round-trip
    const legacyJson = buildAgyStoredJson({
      email: "legacy@gmail.com",
      token: { access_token: "ya29.leg", refresh_token: "1//0legacy", expiry: "2099-01-01T00:00:00Z" },
    });
    const unifiedJson = buildAgyStoredJson({
      email: "unified@gmail.com",
      token: { access_token: "ya29.uni", refresh_token: "1//0unified", expiry: "2099-01-01T00:00:00Z", unified: true },
    });
    assert.equal(isUnifiedStoredJson(legacyJson), false);
    assert.equal(isUnifiedStoredJson(unifiedJson), true);
    assert.equal(JSON.parse(legacyJson).unified, undefined);
    assert.equal(JSON.parse(unifiedJson).unified, true);
    assert.equal(parseAgyStoredJson(legacyJson).unified, false);
    assert.equal(parseAgyStoredJson(unifiedJson).unified, true);

    // 2. File-mode slotted storage (Linux keyring fallback + isolated agy HOME)
    const paths = resolveCredentialSlotPaths(fakeHome);
    const linuxKr = createSystemKeyring({ homeDir: fakeHome, platform: "linux" });
    assert.equal(await linuxKr.read(), null);
    assert.equal(hasFileTokenSlot(fakeHome), false);

    // Write unified -> creates -unified file and -unified-session flag
    await linuxKr.write(unifiedJson);
    assert.equal(fs.existsSync(paths.unifiedFile), true);
    assert.equal(fs.existsSync(paths.fileUnifiedFlag), true);
    assert.equal(hasFileTokenSlot(fakeHome), true);
    assert.equal(parseAgyStoredJson(await linuxKr.read()).email, "unified@gmail.com");
    assert.equal(parseAgyStoredJson(await linuxKr.read()).unified, true);

    // Switch to legacy -> writes legacy file and removes -unified-session flag so unified slot is ignored
    await linuxKr.write(legacyJson);
    assert.equal(fs.existsSync(paths.legacyFile), true);
    assert.equal(fs.existsSync(paths.fileUnifiedFlag), false);
    assert.equal(parseAgyStoredJson(await linuxKr.read()).email, "legacy@gmail.com");
    assert.equal(parseAgyStoredJson(await linuxKr.read()).unified, false);

    // Isolated HOME read/write mirrors file slots
    const isoPaths = resolveCredentialSlotPaths(isolatedHome);
    writeAccountTokenToHome(isolatedHome, {
      email: "unified@gmail.com",
      token: { access_token: "ya29.u1", refresh_token: "1//0u1", expiry: "2099-01-01T00:00:00Z", unified: true },
    });
    assert.equal(fs.existsSync(isoPaths.fileUnifiedFlag), true);
    assert.equal(readAccountTokenFromHome(isolatedHome).unified, true);
    assert.equal(readAccountTokenFromHome(isolatedHome).email, "unified@gmail.com");

    writeAccountTokenToHome(isolatedHome, {
      email: "legacy@gmail.com",
      token: { access_token: "ya29.l1", refresh_token: "1//0l1", expiry: "2099-01-01T00:00:00Z" },
    });
    assert.equal(fs.existsSync(isoPaths.fileUnifiedFlag), false);
    assert.equal(readAccountTokenFromHome(isolatedHome).unified, false);
    assert.equal(readAccountTokenFromHome(isolatedHome).email, "legacy@gmail.com");

    // 3. switchToAccount switches unified -> legacy -> unified, blocks same-email slot mismatch with agy running, and rolls back slot+flag on mismatch
    const store = createStore(dir);
    const { account: accLegacy } = store.upsertAccount({
      email: "legacy@gmail.com",
      tier: "PRO",
      token: { access_token: "ya29.leg", refresh_token: "1//0legacy", expiry: "2099-01-01T00:00:00Z" },
    });
    const { account: accUnified } = store.upsertAccount({
      email: "unified@gmail.com",
      tier: "ULTRA",
      token: { access_token: "ya29.uni", refresh_token: "1//0unified", expiry: "2099-01-01T00:00:00Z", unified: true },
    });
    assert.equal(accLegacy.token.unified, undefined);
    assert.equal(accUnified.token.unified, true);

    // Simulate Antigravity 2.41+ currently signed into unified slot
    await linuxKr.write(unifiedJson);
    const hooks = {
      detectProcesses: async () => ({ appRunning: false, appPids: [], agyPids: [] }),
      quitDesktop: async () => true,
      openDesktop: async () => true,
    };

    const swToLegacy = await switchToAccount({ store, keyring: linuxKr, accountId: accLegacy.id, ...hooks });
    assert.equal(swToLegacy.ok, true);
    assert.equal(swToLegacy.from, "unified@gmail.com");
    assert.equal(swToLegacy.to, "legacy@gmail.com");
    assert.equal(fs.existsSync(paths.fileUnifiedFlag), false);
    assert.equal(parseAgyStoredJson(fs.readFileSync(store.files.keyringBackup, "utf8")).unified, true);

    const swToUnified = await switchToAccount({ store, keyring: linuxKr, accountId: accUnified.id, ...hooks });
    assert.equal(swToUnified.ok, true);
    assert.equal(swToUnified.from, "legacy@gmail.com");
    assert.equal(swToUnified.to, "unified@gmail.com");
    assert.equal(fs.existsSync(paths.fileUnifiedFlag), true);

    // Same email with different slot/refresh_token must still be guarded when agy CLI is running
    const { account: accUnifiedLegacyToken } = store.upsertAccount({
      email: "unified@gmail.com",
      token: { access_token: "ya29.uni_leg", refresh_token: "1//0uni_leg", expiry: "2099-01-01T00:00:00Z" },
    });
    // Replacing refresh_token without unified:true MUST clear stale unified flag!
    assert.equal(accUnifiedLegacyToken.token.unified, undefined);
    const blockedSlotChange = await switchToAccount({
      store,
      keyring: linuxKr,
      accountId: accUnifiedLegacyToken.id,
      detectProcesses: async () => ({ appRunning: false, appPids: [], agyPids: [901] }),
      quitDesktop: async () => true,
      openDesktop: async () => true,
    });
    assert.equal(blockedSlotChange.ok, false);
    assert.equal(blockedSlotChange.blocked, "agy_running");

    // Verify mismatch rollback restores previous unified slot
    let brokenWrites = [];
    const brokenKeyring = {
      where: "broken-slot",
      async read() { return unifiedJson; },
      async write(v) { brokenWrites.push(parseAgyStoredJson(v)?.unified); },
    };
    await assert.rejects(
      () => switchToAccount({ store, keyring: brokenKeyring, accountId: accLegacy.id, ...hooks }),
      /钥匙串写后校验不一致/
    );
    assert.deepEqual(brokenWrites, [false, true]);

    // 4. Import / Export preserves unified:true while leaving legacy export clean
    const exp = buildExportPayload([
      { email: "leg@gmail.com", token: { refresh_token: "1//0leg" } },
      { email: "uni@gmail.com", token: { refresh_token: "1//0uni", unified: true } },
    ]);
    const expArr = JSON.parse(exp.content);
    assert.deepEqual(expArr, [
      { email: "leg@gmail.com", refresh_token: "1//0leg" },
      { email: "uni@gmail.com", refresh_token: "1//0uni", unified: true },
    ]);
    const reImp = parseManualImportInput(exp.content);
    assert.equal(reImp[0].token.unified, undefined);
    assert.equal(reImp[1].token.unified, true);

    // 5. classifyAgyError handles unauthorized_client cleanly
    assert.equal(classifyAgyError("oauth2: unauthorized_client: Unauthorized").status, "expired");

    // 6. Auto-detect unified OAuth client via id_token azp/aud or flexible-api scope, plus desktop timeout route
    const cloudJwtPayload = Buffer.from(JSON.stringify({
      email: "cloud@gmail.com",
      azp: "884354919052-36trc1jjb3tguiac32ov6cod268c5blh.apps.googleusercontent.com",
    })).toString("base64url");
    const cloudOnlyRaw = JSON.stringify({
      auth_method: "consumer",
      id_token: `eyJhbGciOiJSUzI1NiJ9.${cloudJwtPayload}.sig`,
      token: { access_token: "ya29.c", refresh_token: "1//0cloud", expiry: "2099-01-01T00:00:00Z" },
    });
    assert.equal(parseAgyStoredJson(cloudOnlyRaw).unified, true);
    const scopeOnlyRaw = JSON.stringify({
      auth_method: "consumer",
      id_token_email: "scope@gmail.com",
      token: { access_token: "ya29.s", refresh_token: "1//0scope", scope: "openid https://www.googleapis.com/auth/flexible-api" },
    });
    assert.equal(parseAgyStoredJson(scopeOnlyRaw).unified, true);

    const routeHome = tmpDir();
    try {
      const rp = resolveCredentialSlotPaths(routeHome);
      fs.mkdirSync(path.dirname(rp.keyringTimeoutMarker), { recursive: true });
      fs.writeFileSync(rp.keyringTimeoutMarker, "");
      fs.writeFileSync(rp.keyringUnifiedFlag, "");
      const mtimeMs = fs.statSync(rp.keyringTimeoutMarker).mtimeMs;
      assert.deepEqual(
        resolveDesktopRoute(routeHome, { env: {}, nowMs: mtimeMs + 3599_000 }),
        { bypass: false, fileOnly: true, unified: true }
      );
      assert.deepEqual(
        resolveDesktopRoute(routeHome, { env: {}, nowMs: mtimeMs + 3600_000 }),
        { bypass: false, fileOnly: false, unified: true }
      );
      assert.deepEqual(
        resolveDesktopRoute(routeHome, { env: { AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1" }, nowMs: mtimeMs }),
        { bypass: true, fileOnly: true, unified: false }
      );
      fs.writeFileSync(rp.desktopFileUnifiedFlag, "");
      assert.deepEqual(
        resolveDesktopRoute(routeHome, { env: { AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1" }, nowMs: mtimeMs }),
        { bypass: true, fileOnly: true, unified: true }
      );
    } finally {
      fs.rmSync(routeHome, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(fakeHome, { recursive: true, force: true });
    fs.rmSync(isolatedHome, { recursive: true, force: true });
  }
});

test("hardening fixes: Windows unified trim, stripClientClaims slot flip, client-owned fields, exact snapshot rollback, hub/LS detection, hot-reload fallback, and external switch snapshot sync", async () => {
  const dir = tmpDir();
  const fakeHome = tmpDir();
  const isoHome = tmpDir();
  try {
    // 1. fitWindowsCredentialJson preserves unified:true before trimming huge cloud-client id_token
    const cloudJwtHugePayload = Buffer.from(JSON.stringify({
      email: "bigcloud@gmail.com",
      azp: "884354919052-36trc1jjb3tguiac32ov6cod268c5blh.apps.googleusercontent.com",
    })).toString("base64url");
    const hugeCloudJson = JSON.stringify({
      auth_method: "consumer",
      id_token: `eyJhbGciOiJSUzI1NiJ9.${cloudJwtHugePayload}.${"y".repeat(2700)}`,
      token: { access_token: "ya29.hc", refresh_token: "1//0hc", expiry: "2099-01-01T00:00:00Z" },
    });
    const fittedCloud = fitWindowsCredentialJson(hugeCloudJson);
    assert.ok(Buffer.byteLength(fittedCloud, "utf8") <= 2560);
    assert.equal(JSON.parse(fittedCloud).id_token, undefined);
    assert.equal(JSON.parse(fittedCloud).unified, true);
    assert.equal(isUnifiedStoredJson(fittedCloud), true);

    // 2. Flipping slot with stripClientClaims writes legacy slot even when source account carried cloud id_token + flexible-api scope
    const isoPaths = resolveCredentialSlotPaths(isoHome);
    writeAccountTokenToHome(
      isoHome,
      {
        email: "flip@gmail.com",
        token: {
          access_token: "ya29.f",
          refresh_token: "1//0flip",
          id_token: `eyJhbGciOiJSUzI1NiJ9.${cloudJwtHugePayload}.sig`,
          scope: "openid https://www.googleapis.com/auth/flexible-api",
          unified: true,
        },
      },
      { forceUnified: true }
    );
    assert.equal(fs.existsSync(isoPaths.unifiedFile), true);
    assert.equal(fs.existsSync(isoPaths.fileUnifiedFlag), true);
    writeAccountTokenToHome(
      isoHome,
      {
        email: "flip@gmail.com",
        token: {
          access_token: "ya29.f",
          refresh_token: "1//0flip",
          id_token: `eyJhbGciOiJSUzI1NiJ9.${cloudJwtHugePayload}.sig`,
          scope: "openid https://www.googleapis.com/auth/flexible-api",
          unified: false,
        },
      },
      { forceUnified: false, stripClientClaims: true, removeOpposite: true }
    );
    assert.equal(fs.existsSync(isoPaths.fileUnifiedFlag), false);
    assert.equal(fs.existsSync(isoPaths.unifiedFile), false);
    const flipped = readAccountTokenFromHome(isoHome);
    assert.equal(flipped.unified, false);
    assert.equal(flipped.obj.id_token, undefined);
    assert.equal(flipped.obj.token.scope, undefined);

    // 3. buildAgyStoredJson preserves writer_id & token.scope from existing unified slot, never leaking prior id_token
    const existingUnified = JSON.stringify({
      auth_method: "consumer",
      unified: true,
      writer_id: "writer-xyz-123",
      id_token_email: "old@gmail.com",
      id_token: "old.jwt.token",
      token: {
        access_token: "ya29.old",
        refresh_token: "1//0old",
        token_type: "Bearer",
        expiry: "2099-01-01T00:00:00Z",
        scope: "openid https://www.googleapis.com/auth/flexible-api",
      },
    });
    const builtUnified = buildAgyStoredJson(
      {
        email: "newuni@gmail.com",
        token: { access_token: "ya29.new", refresh_token: "1//0new", expiry: "2099-02-01T00:00:00Z", unified: true },
      },
      { existingRaw: existingUnified, forceSlot: true }
    );
    const builtObj = JSON.parse(builtUnified);
    assert.equal(builtObj.writer_id, "writer-xyz-123");
    assert.equal(builtObj.id_token_email, "newuni@gmail.com");
    assert.equal(builtObj.id_token, undefined);
    assert.equal(builtObj.token.scope, "openid https://www.googleapis.com/auth/flexible-api");

    // 4. store.mergeTokenObject drops stale scope/writer_id when refresh_token changes and exposes unified in sanitizeAccountForUI
    const store = createStore(dir);
    const { account: u1 } = store.upsertAccount({
      email: "u1@gmail.com",
      token: {
        refresh_token: "1//0u1",
        unified: true,
        writer_id: "wid-1",
        scope: "openid https://www.googleapis.com/auth/flexible-api",
      },
    });
    assert.equal(store.sanitizeAccountForUI(u1, "").unified, true);
    const replaced = store.patchAccount(u1.id, {
      token: { refresh_token: "1//0u1-legacy", access_token: "ya29.l" },
    });
    assert.equal(replaced.token.unified, undefined);
    assert.equal(replaced.token.writer_id, undefined);
    assert.equal(replaced.token.scope, undefined);
    assert.equal(store.sanitizeAccountForUI(replaced, "").unified, false);

    // 5. snapshot/restore accurately restores original unified slot flag even when raw JSON omits unified:true
    const kr = createSystemKeyring({ homeDir: fakeHome, platform: "linux" });
    const fp = resolveCredentialSlotPaths(fakeHome);
    const rawWithoutUnifiedFlag = JSON.stringify({
      auth_method: "consumer",
      id_token_email: "opaque@gmail.com",
      token: { access_token: "ya29.op", refresh_token: "1//0opaque", expiry: "2099-01-01T00:00:00Z" },
    });
    await kr.write(rawWithoutUnifiedFlag, { forceUnified: true });
    assert.equal(fs.existsSync(fp.fileUnifiedFlag), true);
    const stampBefore = computeKeyringStamp(fakeHome);
    const snap = await kr.snapshot();
    assert.equal(snap.unifiedFlagExists, true);
    await kr.write(
      buildAgyStoredJson({ email: "leg@gmail.com", token: { access_token: "ya29.lg", refresh_token: "1//0lg" } }),
      { forceUnified: false }
    );
    assert.equal(fs.existsSync(fp.fileUnifiedFlag), false);
    assert.notEqual(computeKeyringStamp(fakeHome), stampBefore);
    await kr.restore(snap);
    assert.equal(fs.existsSync(fp.fileUnifiedFlag), true);
    assert.equal(parseAgyStoredJson(await kr.read()).email, "opaque@gmail.com");

    // 6. Managed hub & language_server detection + Windows process filtering
    assert.equal(isManagedHubCommand("/Users/x/.gemini/bin/agy --hub --app_data_dir antigravity"), true);
    assert.equal(isManagedHubCommand("/Users/x/.gemini/bin/agy --hub --app_data_dir=antigravity"), true);
    assert.equal(isManagedHubCommand("/Users/x/.gemini/bin/agy --hub --app_data_dir=antigravity-cli"), false);
    assert.equal(
      isDesktopLanguageServerCommand("/Applications/Antigravity.app/Contents/Resources/bin/language_server --standalone --subclient_type hub --app_data_dir antigravity"),
      true
    );
    assert.equal(
      isDesktopLanguageServerCommand("/Applications/Antigravity.app/Contents/Resources/bin/language_server --standalone --subclient_type hub --app_data_dir antigravity --headless"),
      false
    );
    const winParsed = parseWindowsProcessList([
      { ProcessId: 100, ParentProcessId: 1, Name: "Antigravity.exe", ExecutablePath: "C:\\Antigravity\\Antigravity.exe", CommandLine: "" },
      { ProcessId: 101, ParentProcessId: 100, Name: "language_server.exe", ExecutablePath: "C:\\Antigravity\\language_server.exe", CommandLine: "--standalone --subclient_type=hub --app_data_dir=antigravity" },
      { ProcessId: 102, ParentProcessId: 100, Name: "agy.exe", ExecutablePath: "C:\\bin\\agy.exe", CommandLine: "--hub --app_data_dir antigravity" },
      { ProcessId: 103, ParentProcessId: 1, Name: "agy.exe", ExecutablePath: "C:\\bin\\agy.exe", CommandLine: "" },
    ], 9999);
    assert.deepEqual(winParsed.lsPids, [101]);
    assert.deepEqual(winParsed.hubPids, [102]);
    assert.deepEqual(winParsed.agyPids, [103]);

    // 7. hotReloadDesktopService detects respawned LS PID; switchToAccount falls back cleanly & records redacted diag
    let killed = [];
    let poll = 0;
    const hrOk = await hotReloadDesktopService({
      initialSnapshot: { appRunning: true, appPids: [100], lsPids: [200] },
      killPid: (pid, sig) => killed.push([pid, sig]),
      detectProcesses: async () => (++poll === 1
        ? { appRunning: true, appPids: [100], lsPids: [200] }
        : { appRunning: true, appPids: [100], lsPids: [201] }),
      timeoutMs: 1500,
      pollIntervalMs: 10,
    });
    assert.equal(hrOk.ok, true);
    assert.deepEqual(killed, [[200, "SIGTERM"]]);
    assert.deepEqual(hrOk.newLsPids, [201]);

    const { account: accSw } = store.upsertAccount({
      email: "swdiag@gmail.com",
      token: { access_token: "ya29.secret_tok", refresh_token: "1//0secret_rt", expiry: "2099-01-01T00:00:00Z" },
    });
    let memVal = existingUnified;
    let memFlag = true;
    const memKr = {
      where: "mem",
      stamp() { return memFlag ? "u" : "l"; },
      async snapshot() { return { raw: memVal, unifiedFlagExists: memFlag, route: { fileOnly: false, unified: memFlag } }; },
      async readSlot(u) { return u ? existingUnified : null; },
      async read() { return memVal; },
      async write(v, opts = {}) { memVal = v; memFlag = typeof opts.forceUnified === "boolean" ? opts.forceUnified : isUnifiedStoredJson(v); return { warnings: [] }; },
      async restore(s) { memVal = s.raw; memFlag = Boolean(s.unifiedFlagExists); },
    };
    const origPlatform = process.platform;
    store.saveSettings({ autoRestartDesktop: true, hotReloadService: true });
    let quitCalled = 0;
    let openCalled = 0;
    const swRes = await switchToAccount({
      store,
      keyring: memKr,
      accountId: accSw.id,
      detectProcesses: async () => ({ appRunning: true, appPids: [100], lsPids: [200], hubPids: [300], agyPids: [] }),
      reloadService: async () => ({ ok: false, reason: "reload_timeout" }),
      quitDesktop: async () => { quitCalled++; return true; },
      openDesktop: async () => { openCalled++; return true; },
    });
    assert.equal(swRes.ok, true);
    assert.ok(Array.isArray(swRes.diag) && swRes.diag.length >= 4);
    const diagText = swRes.diag.join("\n");
    assert.equal(diagText.includes("ya29.secret_tok"), false);
    assert.equal(diagText.includes("1//0secret_rt"), false);
    assert.equal(diagText.includes("swdiag@gmail.com"), false);
    if (origPlatform === "darwin") {
      assert.equal(quitCalled, 1);
      assert.equal(openCalled, 1);
      assert.ok(diagText.includes("hot_reload fallback:reload_timeout"));
    }

    // 8. /api/accounts/snapshot force=1 detects external keyring change even when since === stateVersion
    let extVal = buildAgyStoredJson({
      email: "ext1@gmail.com",
      token: { access_token: "ya29.e1", refresh_token: "1//0e1", expiry: "2099-01-01T00:00:00Z" },
    });
    let extStamp = "s1";
    const extKr = {
      where: "ext-mem",
      stamp() { return extStamp; },
      async read() { return extVal; },
      async write(v) { extVal = v; },
    };
    const srvDir = tmpDir();
    const srv = await startServer({ port: 0, dataDir: srvDir, keyring: extKr });
    try {
      const base = `http://127.0.0.1:${srv.port}`;
      const hdrs = { "x-agy-switcher-key": srv.key };
      const st0 = await (await fetch(`${base}/api/state`, { headers: hdrs })).json();
      assert.equal(st0.activeEmail, "ext1@gmail.com");

      // No change -> changed:false
      const snapNoop = await (await fetch(`${base}/api/accounts/snapshot?since=${st0.stateVersion}`, { headers: hdrs })).json();
      assert.equal(snapNoop.changed, false);

      // External switch with no stamp change -> force=1 catches it
      extVal = buildAgyStoredJson({
        email: "ext2@gmail.com",
        token: { access_token: "ya29.e2", refresh_token: "1//0e2", expiry: "2099-01-01T00:00:00Z", unified: true },
      });
      const snapForce = await (await fetch(`${base}/api/accounts/snapshot?since=${st0.stateVersion}&force=1`, { headers: hdrs })).json();
      assert.equal(snapForce.changed, true);
      assert.equal(snapForce.activeEmail, "ext2@gmail.com");

      // External switch with stamp change (no force) -> caught automatically
      extVal = buildAgyStoredJson({
        email: "ext3@gmail.com",
        token: { access_token: "ya29.e3", refresh_token: "1//0e3", expiry: "2099-01-01T00:00:00Z" },
      });
      extStamp = "s2";
      const snapStamp = await (await fetch(`${base}/api/accounts/snapshot?since=${snapForce.version}`, { headers: hdrs })).json();
      assert.equal(snapStamp.changed, true);
      assert.equal(snapStamp.activeEmail, "ext3@gmail.com");
    } finally {
      await srv.close();
      fs.rmSync(srvDir, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(fakeHome, { recursive: true, force: true });
    fs.rmSync(isoHome, { recursive: true, force: true });
  }
});
