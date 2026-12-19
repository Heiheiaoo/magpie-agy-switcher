// 本地安全 HTTP 页面服务：
// - 仅绑定 127.0.0.1，防 DNS 重绑定（校验 Host）
// - 每次启动生成随机口令注入 HTML，所有 /api 请求必须携带 X-Agy-Switcher-Key
// - 兼容 Magpie 沙盒框架（Origin: null）和独立浏览器访问

import { createServer } from "node:http";
import { execFile, spawn } from "node:child_process";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";
import { existsSync, readFileSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createStore, defaultDataDir, normalizeTier, normalizeEmail } from "./store.mjs";
import { createSystemKeyring } from "./keyring.mjs";
import {
  getAgyVersion,
  validateAgyPath,
  refreshAccountViaAgy,
  startAgyLogin,
  finishAgyLogin,
  cancelAgyLogin,
  getActiveLoginHomeIds,
} from "./agy.mjs";
import { detectRunningProcesses, getActiveKeyringState, resolveActiveAccountEmail, switchToAccount } from "./switcher.mjs";
import { closeWinHelper, warmWinHelper } from "./win-helper.mjs";
import {
  detectLocalSources,
  importFromLocalSources,
  parseManualImportInput,
  buildExportPayload,
} from "./importer.mjs";

const here = fileURLToPath(new URL(".", import.meta.url));
const UI_ROOT = path.join(here, "..", "ui");
const DEFAULT_PORT = 37429;

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".json": "application/json; charset=utf-8",
};

async function readJsonBody(req, maxBytes = 4 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(new Error("请求体过大"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      const text = Buffer.concat(chunks).toString("utf8").trim();
      if (!text) return resolve({});
      try {
        resolve(JSON.parse(text));
      } catch {
        reject(new Error("无效的 JSON 请求体"));
      }
    });
    req.on("error", reject);
  });
}

function validateExternalUrl(raw) {
  const text = String(raw || "").trim();
  if (!text || /[\r\n\0]/.test(text)) {
    throw new Error("链接格式无效");
  }
  let parsed;
  try {
    parsed = new URL(text);
  } catch {
    throw new Error("链接格式无效");
  }
  if (parsed.protocol !== "https:") {
    throw new Error("仅允许打开 HTTPS 链接");
  }
  if (parsed.username || parsed.password) {
    throw new Error("链接不能包含凭据信息");
  }
  const host = parsed.hostname.toLowerCase();
  const allowed =
    host === "google.com" ||
    host.endsWith(".google.com") ||
    host === "antigravity.google" ||
    host.endsWith(".google");
  if (!allowed) {
    throw new Error("仅允许打开 Google 官方域名链接");
  }
  return parsed.href;
}

function findIncognitoBrowserSpec(href, platform, { existsFn = existsSync, env = process.env, home = os.homedir() } = {}) {
  const safeExists = (p) => {
    try { return Boolean(p && existsFn(p)); } catch { return false; }
  };
  if (platform === "darwin") {
    const apps = [
      { browser: "Chrome", app: "/Applications/Google Chrome.app", flag: "--incognito" },
      { browser: "Chrome", app: path.posix.join(home, "Applications", "Google Chrome.app"), flag: "--incognito" },
      { browser: "Edge", app: "/Applications/Microsoft Edge.app", flag: "--inprivate" },
      { browser: "Edge", app: path.posix.join(home, "Applications", "Microsoft Edge.app"), flag: "--inprivate" },
      { browser: "Brave", app: "/Applications/Brave Browser.app", flag: "--incognito" },
      { browser: "Chromium", app: "/Applications/Chromium.app", flag: "--incognito" },
      { browser: "Firefox", app: "/Applications/Firefox.app", flag: "--private-window" },
    ];
    for (const item of apps) {
      if (safeExists(item.app)) {
        return {
          cmd: "open",
          args: ["-na", item.app, "--args", item.flag, href],
          detached: false,
          incognitoUsed: true,
          browser: item.browser,
        };
      }
    }
    return null;
  }

  if (platform === "win32") {
    const getEnv = (name) => {
      const k = Object.keys(env || {}).find((x) => x.toUpperCase() === name.toUpperCase());
      return k ? String(env[k] || "") : "";
    };
    const pf = getEnv("ProgramFiles") || "C:\\Program Files";
    const pf86 = getEnv("ProgramFiles(x86)") || "C:\\Program Files (x86)";
    const localAppData = getEnv("LOCALAPPDATA") || path.win32.join(home, "AppData", "Local");
    const candidates = [
      { browser: "Chrome", exe: path.win32.join(pf, "Google", "Chrome", "Application", "chrome.exe"), flag: "--incognito" },
      { browser: "Chrome", exe: path.win32.join(pf86, "Google", "Chrome", "Application", "chrome.exe"), flag: "--incognito" },
      { browser: "Chrome", exe: path.win32.join(localAppData, "Google", "Chrome", "Application", "chrome.exe"), flag: "--incognito" },
      { browser: "Edge", exe: path.win32.join(pf86, "Microsoft", "Edge", "Application", "msedge.exe"), flag: "--inprivate" },
      { browser: "Edge", exe: path.win32.join(pf, "Microsoft", "Edge", "Application", "msedge.exe"), flag: "--inprivate" },
      { browser: "Brave", exe: path.win32.join(pf, "BraveSoftware", "Brave-Browser", "Application", "brave.exe"), flag: "--incognito" },
      { browser: "Brave", exe: path.win32.join(localAppData, "BraveSoftware", "Brave-Browser", "Application", "brave.exe"), flag: "--incognito" },
      { browser: "Firefox", exe: path.win32.join(pf, "Mozilla Firefox", "firefox.exe"), flag: "-private-window" },
      { browser: "Firefox", exe: path.win32.join(pf86, "Mozilla Firefox", "firefox.exe"), flag: "-private-window" },
    ];
    for (const item of candidates) {
      if (safeExists(item.exe)) {
        return {
          cmd: item.exe,
          args: [item.flag, href],
          detached: true,
          incognitoUsed: true,
          browser: item.browser,
        };
      }
    }
    return null;
  }

  const dirs = String(env?.PATH || "/usr/local/bin:/usr/bin:/bin")
    .split(":")
    .map((d) => d.trim())
    .filter(Boolean);
  const linuxBins = [
    { browser: "Chrome", bin: "google-chrome", flag: "--incognito" },
    { browser: "Chrome", bin: "google-chrome-stable", flag: "--incognito" },
    { browser: "Chromium", bin: "chromium", flag: "--incognito" },
    { browser: "Chromium", bin: "chromium-browser", flag: "--incognito" },
    { browser: "Edge", bin: "microsoft-edge", flag: "--inprivate" },
    { browser: "Brave", bin: "brave-browser", flag: "--incognito" },
    { browser: "Firefox", bin: "firefox", flag: "--private-window" },
  ];
  for (const item of linuxBins) {
    for (const dir of dirs) {
      const full = path.posix.join(dir, item.bin);
      if (safeExists(full)) {
        return {
          cmd: full,
          args: [item.flag, href],
          detached: true,
          incognitoUsed: true,
          browser: item.browser,
        };
      }
    }
  }
  return null;
}

export function buildOpenUrlCommand(href, platform = process.platform, opts = {}) {
  if (opts?.incognito) {
    const inc = findIncognitoBrowserSpec(href, platform, opts);
    if (inc) return inc;
    const base = buildOpenUrlCommand(href, platform);
    return { ...base, detached: false, incognitoUsed: false, browser: "" };
  }
  if (platform === "darwin") return { cmd: "open", args: [href] };
  if (platform === "win32") return { cmd: "rundll32", args: ["url.dll,FileProtocolHandler", href] };
  return { cmd: "xdg-open", args: [href] };
}

function defaultOpenUrl(href, { incognito = false } = {}) {
  const spec = buildOpenUrlCommand(href, process.platform, { incognito });
  if (spec.detached) {
    return new Promise((resolve, reject) => {
      let settled = false;
      try {
        const child = spawn(spec.cmd, spec.args, {
          detached: true,
          stdio: "ignore",
          windowsHide: true,
        });
        child.once("error", (err) => {
          if (settled) return;
          settled = true;
          reject(err);
        });
        child.once("spawn", () => {
          if (settled) return;
          settled = true;
          try { child.unref(); } catch {}
          resolve({ incognitoUsed: Boolean(spec.incognitoUsed), browser: spec.browser || "" });
        });
      } catch (err) {
        if (!settled) {
          settled = true;
          reject(err);
        }
      }
    });
  }
  return new Promise((resolve, reject) => {
    execFile(spec.cmd, spec.args, { timeout: 10000, windowsHide: true }, (err) => {
      if (err) reject(err);
      else resolve({ incognitoUsed: Boolean(spec.incognitoUsed), browser: spec.browser || "" });
    });
  });
}

export async function startServer({
  port = DEFAULT_PORT,
  configDir,
  dataDir,
  keyring: customKeyring,
  openUrl = defaultOpenUrl,
  refreshAccount = refreshAccountViaAgy,
  switchAccount = switchToAccount,
  schedulerTickMs = 30_000,
  schedulerJitterMs = [1200, 2800],
} = {}) {
  const store = createStore(dataDir || defaultDataDir(configDir));
  const keyring = customKeyring || createSystemKeyring();
  const KEY = randomBytes(24).toString("base64url");

  let actualPort = 0;
  let OWN = new Set();
  let HOSTS = new Set();

  const bindOrigin = (p) => {
    actualPort = p;
    OWN = new Set([`http://127.0.0.1:${p}`, `http://localhost:${p}`]);
    HOSTS = new Set([`127.0.0.1:${p}`, `localhost:${p}`]);
  };

  const hostAllowed = (req) => HOSTS.has(String(req.headers.host || "").toLowerCase());
  const originAllowed = (req) => {
    const o = req.headers.origin;
    return o === undefined || o === "null" || OWN.has(o);
  };
  const corsHeaders = (req) => {
    const o = req.headers.origin;
    const h = { vary: "Origin" };
    if (o === "null") h["access-control-allow-origin"] = "null";
    else if (o && OWN.has(o)) h["access-control-allow-origin"] = o;
    return h;
  };
  const keyOk = (req) => {
    const got = Buffer.from(String(req.headers["x-agy-switcher-key"] || ""));
    const want = Buffer.from(KEY);
    return got.length === want.length && timingSafeEqual(got, want);
  };

  const send = (res, status, body, type = "application/json; charset=utf-8", { cors = false } = {}) => {
    const payload = typeof body === "string" || body instanceof Uint8Array ? body : JSON.stringify(body);
    res.writeHead(status, {
      "content-type": type,
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      ...(cors ? corsHeaders(res.req) : {}),
    });
    res.end(payload);
  };
  const sendApi = (res, status, body, type = "application/json; charset=utf-8") =>
    send(res, status, body, type, { cors: true });

  // 防止同一账号并发重复刷额度；切号全局单飞互斥防并发写钥匙串
  const refreshing = new Map();
  let switchingInFlight = null;
  let lastActiveEmail = "";
  let lastKeyringStamp = typeof keyring.stamp === "function" ? keyring.stamp() : "";
  let stateVersion = 1;
  let schedulerTimer = null;
  let schedulerRunning = false;
  let closed = false;
  const lastAutoAttempt = new Map();
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  function bumpStateVersion() {
    stateVersion++;
  }

  function stopAutoRefreshScheduler() {
    if (schedulerTimer) {
      clearInterval(schedulerTimer);
      schedulerTimer = null;
    }
  }

  async function doRefreshOne(id, opts = {}) {
    if (refreshing.has(id)) return refreshing.get(id);
    const ifStaleMs = Number(opts.ifStaleMs) || 0;
    if (ifStaleMs > 0) {
      const cached = store.findAccount(id);
      if (cached?.quota?.refreshedAt) {
        const age = Date.now() - Date.parse(cached.quota.refreshedAt);
        if (Number.isFinite(age) && age >= 0 && age < ifStaleMs) {
          return {
            ok: !cached.quota.status || cached.quota.status === "ok",
            account: cached,
            tierChecked: false,
            prevTier: cached.tier || "UNKNOWN",
            nextTier: cached.tier || "UNKNOWN",
            prevStatus: cached.quota.status || "",
            nextStatus: cached.quota.status || "",
            verifyUrl: cached.quota.verifyUrl || "",
            verifyUrlAt: cached.quota.verifyUrlAt || null,
            error: cached.quota.error || "",
            skippedFresh: true,
          };
        }
      }
    }
    const task = (async () => {
      const account = store.findAccount(id);
      if (!account) throw new Error("账号不存在");
      const settings = store.getSettings();
      const homeDir = store.homePathOf(account.homeId);
      const checkCredits = typeof opts.checkCredits === "boolean"
        ? opts.checkCredits
        : settings.checkCreditsOnRefresh;
      const tierMode =
        opts.tierMode === "smart" || opts.tierMode === "always" || opts.tierMode === "never"
          ? opts.tierMode
          : (settings.checkTierOnRefresh ? "always" : "never");
      const prevTier = account.tier || "UNKNOWN";
      const prevStatus = account.quota?.status || "";

      const result = await refreshAccount(account, {
        homeDir,
        agyPath: settings.agyPath,
        checkCredits,
        tierMode,
        forceTokenRefresh: Boolean(opts.forceTokenRefresh),
      });

      const patch = { quota: result.quota };
      if (result.ok) {
        if (result.tier && result.tier !== "UNKNOWN") patch.tier = result.tier;
        if (result.rawTier) patch.rawTier = result.rawTier;
      }
      if (result.renewedToken?.obj?.token?.access_token) {
        patch.token = {
          ...(account.token || {}),
          ...result.renewedToken.obj.token,
          refresh_token: result.renewedToken.obj.token.refresh_token || account.token?.refresh_token || "",
          ...(result.renewedToken.obj.id_token ? { id_token: result.renewedToken.obj.id_token } : {}),
          ...(result.renewedToken.writerId ? { writer_id: result.renewedToken.writerId } : {}),
          ...(result.renewedToken.scope ? { scope: result.renewedToken.scope } : {}),
          unified: Boolean(result.renewedToken.unified),
        };
      }
      const updated = store.patchAccount(account.id, patch);
      bumpStateVersion();
      return {
        ok: result.ok,
        account: updated,
        tierChecked: Boolean(result.tierChecked),
        prevTier,
        nextTier: updated?.tier || prevTier,
        prevStatus,
        nextStatus: updated?.quota?.status || "",
        verifyUrl: updated?.quota?.verifyUrl || "",
        verifyUrlAt: updated?.quota?.verifyUrlAt || null,
        error: result.quota?.error || "",
      };
    })().finally(() => {
      refreshing.delete(id);
    });
    refreshing.set(id, task);
    return task;
  }

  async function runAutoRefreshTick() {
    if (closed || schedulerRunning) return;
    const settings = store.getSettings();
    if (!settings.autoRefreshEnabled || settings.autoRefreshStrategy !== "interval") {
      stopAutoRefreshScheduler();
      return;
    }
    const activeMin = Number(settings.autoRefreshActiveIntervalMin) || 0;
    const otherMin = Number(settings.autoRefreshIntervalMin) || 0;
    if (activeMin <= 0 && otherMin <= 0) return;

    schedulerRunning = true;
    try {
      const active = await getActiveKeyringState(keyring);
      const accounts = store.getAccounts();
      const activeEmail = resolveActiveAccountEmail(active, accounts);
      lastActiveEmail = activeEmail;
      const activeEmailNorm = activeEmail ? normalizeEmail(activeEmail) : "";
      const now = Date.now();
      const dueActive = [];
      const dueOthers = [];

      for (const acc of accounts) {
        if (!acc.token?.refresh_token) continue;
        if (refreshing.has(acc.id)) continue;
        const st = acc.quota?.status || "";
        if (st && st !== "ok" && st !== "error") continue;
        const isActive = Boolean(activeEmailNorm && normalizeEmail(acc.email) === activeEmailNorm);
        const intervalMin = isActive ? activeMin : otherMin;
        if (intervalMin <= 0) continue;
        const lastRef = acc.quota?.refreshedAt ? (Date.parse(acc.quota.refreshedAt) || 0) : 0;
        const lastTry = lastAutoAttempt.get(acc.id) || 0;
        const lastTs = Math.max(lastRef, lastTry);
        if (now - lastTs >= intervalMin * 60_000) {
          if (isActive) dueActive.push(acc);
          else dueOthers.push({ acc, lastTs });
        }
      }

      dueOthers.sort((a, b) => a.lastTs - b.lastTs);
      const batch = [...dueActive, ...dueOthers.slice(0, 2).map((x) => x.acc)];

      for (let i = 0; i < batch.length; i++) {
        if (closed) break;
        const latestSettings = store.getSettings();
        if (!latestSettings.autoRefreshEnabled || latestSettings.autoRefreshStrategy !== "interval") {
          stopAutoRefreshScheduler();
          break;
        }
        const acc = batch[i];
        lastAutoAttempt.set(acc.id, Date.now());
        await doRefreshOne(acc.id, { tierMode: "never", checkCredits: false }).catch(() => {});
        if (i + 1 < batch.length && !closed) {
          const [minJ, maxJ] = Array.isArray(schedulerJitterMs) ? schedulerJitterMs : [1200, 2800];
          const delay = minJ + Math.floor(Math.random() * Math.max(0, maxJ - minJ + 1));
          if (delay > 0) await sleep(delay);
        }
      }
    } finally {
      schedulerRunning = false;
    }
  }

  function syncAutoRefreshScheduler({ runImmediately = false } = {}) {
    if (closed) return;
    const settings = store.getSettings();
    const activeMin = Number(settings.autoRefreshActiveIntervalMin) || 0;
    const otherMin = Number(settings.autoRefreshIntervalMin) || 0;
    if (!settings.autoRefreshEnabled || settings.autoRefreshStrategy !== "interval" || (activeMin <= 0 && otherMin <= 0)) {
      stopAutoRefreshScheduler();
      return;
    }
    if (!schedulerTimer) {
      schedulerTimer = setInterval(() => {
        runAutoRefreshTick().catch(() => {});
      }, Math.max(20, Number(schedulerTickMs) || 30_000));
      if (typeof schedulerTimer.unref === "function") schedulerTimer.unref();
    }
    if (runImmediately) {
      runAutoRefreshTick().catch(() => {});
    }
  }

  function maybeScheduleOldAccountRefresh(fromEmail, targetId, { allowDuringForceWrite = false, forceWriteOnly = false } = {}) {
    if (closed) return "";
    if (forceWriteOnly && !allowDuringForceWrite) return "";
    const settings = store.getSettings();
    if (!settings.autoRefreshEnabled) return "";
    if (!fromEmail) return "";
    const prevAcc = store.findAccount(fromEmail);
    if (!prevAcc || prevAcc.id === targetId || !prevAcc.token?.refresh_token) return "";
    const st = prevAcc.quota?.status || "";
    if (st && st !== "ok" && st !== "error") return "";
    const lastRef = prevAcc.quota?.refreshedAt ? (Date.parse(prevAcc.quota.refreshedAt) || 0) : 0;
    if (lastRef > 0 && Date.now() - lastRef < 30_000) return "";
    doRefreshOne(prevAcc.id, { tierMode: "never", checkCredits: false }).catch(() => {});
    return prevAcc.id;
  }

  let agyInfoCache = { at: 0, agyPath: "", value: null };
  let localSourcesCache = { at: 0, value: null };

  async function getAgyVersionCached(agyPath) {
    const key = String(agyPath || "");
    if (agyInfoCache.value && agyInfoCache.agyPath === key && Date.now() - agyInfoCache.at < 60_000) {
      return agyInfoCache.value;
    }
    const value = await getAgyVersion(key);
    agyInfoCache = { at: Date.now(), agyPath: key, value };
    return value;
  }

  async function getLocalSourcesCached() {
    if (localSourcesCache.value && Date.now() - localSourcesCache.at < 30_000) {
      return localSourcesCache.value;
    }
    const value = await detectLocalSources();
    localSourcesCache = { at: Date.now(), value };
    return value;
  }

  async function buildState() {
    const settings = store.getSettings();
    const [active, running, agyInfo, localSources] = await Promise.all([
      getActiveKeyringState(keyring),
      detectRunningProcesses(),
      getAgyVersionCached(settings.agyPath),
      getLocalSourcesCached(),
    ]);
    const rawAccounts = store.getAccounts();
    const activeEmail = resolveActiveAccountEmail(active, rawAccounts);
    lastActiveEmail = activeEmail;
    if (typeof keyring.stamp === "function") lastKeyringStamp = keyring.stamp();
    const accounts = rawAccounts.map((a) => store.sanitizeAccountForUI(a, activeEmail));
    return {
      activeEmail,
      keyringError: active.error,
      keyringWhere: keyring.where,
      capabilities: {
        hotReloadService: process.platform === "darwin",
      },
      running,
      agy: agyInfo,
      localSources,
      accounts,
      groups: store.getGroups(),
      recycleBin: store.getRecycleBin().map((a) => ({
        ...store.sanitizeAccountForUI(a, ""),
        deletedAt: a.deletedAt || null,
      })),
      history: store.getHistory(),
      settings: store.getSettings(),
      stateVersion,
    };
  }

  const server = createServer(async (req, res) => {
    let isApi = false;
    try {
      if (!hostAllowed(req)) {
        send(res, 403, { error: "forbidden host" });
        return;
      }

      let url;
      try {
        url = new URL(req.url || "/", `http://127.0.0.1:${actualPort}`);
      } catch {
        send(res, 400, { error: "invalid url" });
        return;
      }
      const p = url.pathname;
      isApi = p.startsWith("/api/");

      if (isApi) {
        if (!originAllowed(req)) {
          send(res, 403, { error: "forbidden origin" });
          return;
        }
        if (req.method === "OPTIONS") {
          res.writeHead(204, {
            ...corsHeaders(req),
            "access-control-allow-methods": "GET, POST, PATCH, DELETE, OPTIONS",
            "access-control-allow-headers": "content-type, x-agy-switcher-key",
            "access-control-max-age": "86400",
          });
          res.end();
          return;
        }

        // 健康探针（无需 key）
        if (p === "/api/ping" && req.method === "GET") {
          sendApi(res, 200, { ok: true, service: "magpie-agy-switcher" });
          return;
        }

        // 所有其他 /api 路由必须带 per-boot 口令
        if (!keyOk(req)) {
          sendApi(res, 401, { error: "missing or invalid session key" });
          return;
        }

        if (p === "/api/state" && req.method === "GET") {
          sendApi(res, 200, await buildState());
          return;
        }

        if (p === "/api/accounts/snapshot" && req.method === "GET") {
          const since = Number(url.searchParams.get("since") || 0);
          const forceCheck = url.searchParams.get("force") === "1";
          const curStamp = typeof keyring.stamp === "function" ? keyring.stamp() : "";
          const stampChanged = Boolean(curStamp && curStamp !== lastKeyringStamp);
          if (!forceCheck && !stampChanged && since > 0 && since === stateVersion) {
            sendApi(res, 200, { ok: true, changed: false, version: stateVersion });
            return;
          }
          const active = await getActiveKeyringState(keyring);
          const rawAccounts = store.getAccounts();
          const activeEmail = resolveActiveAccountEmail(active, rawAccounts);
          const emailChanged = normalizeEmail(activeEmail) !== normalizeEmail(lastActiveEmail);
          lastActiveEmail = activeEmail;
          if (curStamp) lastKeyringStamp = curStamp;
          if (emailChanged) bumpStateVersion();
          if (!emailChanged && since > 0 && since === stateVersion) {
            sendApi(res, 200, { ok: true, changed: false, version: stateVersion });
            return;
          }
          const accounts = rawAccounts.map((a) => store.sanitizeAccountForUI(a, activeEmail));
          sendApi(res, 200, {
            ok: true,
            changed: true,
            version: stateVersion,
            activeEmail,
            accounts,
          });
          return;
        }

        // ---- 账号管理 ----
        if (p === "/api/accounts/import-local" && req.method === "POST") {
          const body = await readJsonBody(req).catch(() => ({}));
          let sources;
          if (Array.isArray(body.sources)) {
            sources = body.sources.map((s) => String(s || "").trim()).filter(Boolean);
            if (!sources.length) {
              sendApi(res, 400, { error: "请至少选择一个要导入的来源" });
              return;
            }
          }
          const result = await importFromLocalSources(store, keyring, { sources });
          localSourcesCache = { at: 0, value: null };
          bumpStateVersion();
          sendApi(res, 200, { ok: true, ...result, state: await buildState() });
          return;
        }

        if (p === "/api/accounts/import" && req.method === "POST") {
          const body = await readJsonBody(req);
          const entries = parseManualImportInput(body.text);
          const groupId = String(body.groupId || "").trim();
          const settings = store.getSettings();
          let imported = 0;
          let updated = 0;
          const warnings = [];
          const needRefreshIds = [];

          for (const entry of entries) {
            let email = entry.email;
            let token = entry.token;
            // 纯 refresh_token 无邮箱时，用隔离目录跑一次官方 agy usage --json 让 agy 解析邮箱与额度
            let probedQuota = null;
            let probedTier = entry.tier;
            let probedRawTier = entry.rawTier;

            if (!email) {
              const tmpHome = store.homePathOf(`imp${randomBytes(6).toString("hex")}`);
              try {
                const probe = await refreshAccountViaAgy(
                  { email: "", token, homeId: path.basename(tmpHome) },
                  {
                    homeDir: tmpHome,
                    agyPath: settings.agyPath,
                    checkCredits: false,
                    checkTier: true,
                  }
                );
                if (probe.renewedToken?.email) {
                  email = probe.renewedToken.email;
                  token = {
                    ...token,
                    ...probe.renewedToken.obj.token,
                    ...(probe.renewedToken.obj.id_token ? { id_token: probe.renewedToken.obj.id_token } : {}),
                    ...(probe.renewedToken.writerId ? { writer_id: probe.renewedToken.writerId } : {}),
                    ...(probe.renewedToken.scope ? { scope: probe.renewedToken.scope } : {}),
                    unified: Boolean(probe.renewedToken.unified),
                  };
                }
                if (probe.ok) {
                  probedQuota = probe.quota;
                  probedTier = probe.tier;
                  probedRawTier = probe.rawTier;
                }
              } finally {
                store.removeHome(path.basename(tmpHome));
              }
            }
            if (!email) {
              warnings.push("有一条仅含 Refresh Token 的记录无法通过 agy 识别邮箱，已跳过");
              continue;
            }
            const resUp = store.upsertAccount({
              ...entry,
              email,
              token,
              groupId: groupId || undefined,
              tier: probedTier,
              rawTier: probedRawTier,
              ...(probedQuota ? { quota: probedQuota } : {}),
            });
            if (resUp.created) imported++;
            else updated++;
            if (resUp.account?.id && resUp.account.token?.refresh_token && !resUp.account.quota?.refreshedAt) {
              needRefreshIds.push(resUp.account.id);
            }
          }
          if (imported || updated) bumpStateVersion();
          sendApi(res, 200, { ok: true, imported, updated, needRefreshIds, warnings, state: await buildState() });
          return;
        }

        if (p === "/api/accounts/login/start" && req.method === "POST") {
          await readJsonBody(req);
          const settings = store.getSettings();
          const homeId = randomBytes(8).toString("hex");
          const homeDir = store.homePathOf(homeId);
          let sess;
          try {
            sess = await startAgyLogin({
              homeDir,
              agyPath: settings.agyPath,
            });
          } catch (err) {
            store.removeHome(homeId);
            throw err;
          }
          sess.homeId = homeId;
          sendApi(res, 200, { ok: true, sessionId: sess.sessionId, url: sess.url, homeId });
          return;
        }

        if (p === "/api/accounts/login/finish" && req.method === "POST") {
          const body = await readJsonBody(req);
          const stored = await finishAgyLogin(body.sessionId, body.code);
          if (!stored?.email) throw new Error("agy 登录完成但未能读取到 Google 邮箱");
          const loginGroupId = String(body.groupId || "").trim();
          const { account } = store.upsertAccount({
            email: stored.email,
            groupId: loginGroupId || undefined,
            homeId: body.homeId,
            token: {
              ...stored.obj.token,
              ...(stored.obj.id_token ? { id_token: stored.obj.id_token } : {}),
              ...(stored.writerId ? { writer_id: stored.writerId } : {}),
              ...(stored.scope ? { scope: stored.scope } : {}),
              unified: Boolean(stored.unified),
            },
          });
          // 重复登录已有账号时保留其原 homeId，清理本次登录临时创建的空隔离目录
          if (body.homeId && account.homeId !== body.homeId) {
            store.removeHome(body.homeId);
          }
          // 非阻塞落盘：立刻返回并关闭登录弹窗，由前端在卡片上异步刷新额度与档位
          bumpStateVersion();
          sendApi(res, 200, {
            ok: true,
            accountId: account.id,
            email: account.email,
            needRefresh: true,
            state: await buildState(),
          });
          return;
        }

        if (p === "/api/accounts/login/cancel" && req.method === "POST") {
          const body = await readJsonBody(req);
          cancelAgyLogin(body.sessionId);
          if (body.homeId) store.removeHome(body.homeId);
          sendApi(res, 200, { ok: true });
          return;
        }

        if (p === "/api/accounts/refresh" && req.method === "POST") {
          const body = await readJsonBody(req);
          const ids = Array.isArray(body.ids) ? body.ids : (body.id ? [body.id] : []);
          if (!ids.length) {
            sendApi(res, 400, { error: "请指定要刷新的账号" });
            return;
          }
          const refreshOpts = {
            ...(typeof body.checkCredits === "boolean" ? { checkCredits: body.checkCredits } : {}),
            ...(typeof body.tierMode === "string" ? { tierMode: body.tierMode } : {}),
            ...(Number(body.ifStaleMs) > 0 ? { ifStaleMs: Number(body.ifStaleMs) } : {}),
          };
          const light = Boolean(body.light);
          const concurrency = store.getSettings().refreshConcurrency || 2;
          const results = [];
          let cursor = 0;
          const worker = async () => {
            while (cursor < ids.length) {
              const id = ids[cursor++];
              try {
                const r = await doRefreshOne(id, refreshOpts);
                results.push({
                  id,
                  ok: r.ok,
                  error: r.error,
                  tierChecked: r.tierChecked,
                  prevTier: r.prevTier,
                  nextTier: r.nextTier,
                  prevStatus: r.prevStatus,
                  nextStatus: r.nextStatus,
                  verifyUrl: r.verifyUrl || "",
                  verifyUrlAt: r.verifyUrlAt || null,
                  ...(light && r.account
                    ? { account: store.sanitizeAccountForUI(r.account, lastActiveEmail) }
                    : {}),
                });
              } catch (err) {
                results.push({ id, ok: false, error: err?.message || "刷新失败" });
              }
            }
          };
          await Promise.all(Array.from({ length: Math.min(concurrency, ids.length) }, worker));
          if (light) {
            sendApi(res, 200, { ok: true, results });
          } else {
            sendApi(res, 200, { ok: true, results, state: await buildState() });
          }
          return;
        }

        // ---- 获取/刷新 Google 验证链接（过期自动重取，若已过验证则自动恢复配额） ----
        if (p === "/api/accounts/verify-link" && req.method === "POST") {
          const body = await readJsonBody(req);
          const id = String(body.id || "").trim();
          if (!id) {
            sendApi(res, 400, { error: "请指定账号" });
            return;
          }
          const account = store.findAccount(id);
          if (!account) {
            sendApi(res, 404, { error: "账号不存在" });
            return;
          }
          const force = Boolean(body.force);
          const rawMaxAge = Number(body.maxAgeMs);
          const maxAgeMs = Number.isFinite(rawMaxAge)
            ? Math.max(0, Math.min(300_000, rawMaxAge))
            : 90_000;
          const q = account.quota || {};
          if (!force && q.status === "verification" && q.verifyUrl) {
            const ts = Date.parse(q.verifyUrlAt || q.refreshedAt || "");
            const age = Number.isFinite(ts) ? Date.now() - ts : Infinity;
            if (age >= 0 && age < maxAgeMs) {
              sendApi(res, 200, {
                ok: true,
                status: "verification",
                verifyUrl: q.verifyUrl,
                verifyUrlAt: q.verifyUrlAt || q.refreshedAt || null,
                refreshed: false,
                recovered: false,
                stateVersion,
                account: store.sanitizeAccountForUI(account, lastActiveEmail),
              });
              return;
            }
          }

          const r = await doRefreshOne(account.id, {
            tierMode: "never",
            checkCredits: false,
            forceTokenRefresh: true,
          });
          const sanitized = r.account ? store.sanitizeAccountForUI(r.account, lastActiveEmail) : null;
          if (r.ok) {
            sendApi(res, 200, {
              ok: true,
              status: "ok",
              verifyUrl: "",
              verifyUrlAt: null,
              refreshed: true,
              recovered: true,
              stateVersion,
              account: sanitized,
            });
            return;
          }
          if (r.nextStatus === "verification" && r.verifyUrl) {
            sendApi(res, 200, {
              ok: true,
              status: "verification",
              verifyUrl: r.verifyUrl,
              verifyUrlAt: r.verifyUrlAt || null,
              refreshed: true,
              recovered: false,
              stateVersion,
              account: sanitized,
            });
            return;
          }
          sendApi(res, 200, {
            ok: false,
            status: r.nextStatus || "error",
            error: r.error || "未能获取验证链接",
            verifyUrl: r.verifyUrl || "",
            verifyUrlAt: r.verifyUrlAt || null,
            refreshed: true,
            recovered: false,
            stateVersion,
            account: sanitized,
          });
          return;
        }

        if (p === "/api/accounts/switch" && req.method === "POST") {
          const body = await readJsonBody(req);
          if (switchingInFlight) {
            sendApi(res, 409, {
              ok: false,
              blocked: "switch_in_progress",
              error: "正在切换账号中，请等待当前切号完成",
            });
            return;
          }
          const forceWriteOnly = Boolean(body.forceWriteOnly);
          switchingInFlight = { accountId: body.id, startedAt: Date.now() };
          let result;
          try {
            result = await switchAccount({
              store,
              keyring,
              accountId: body.id,
              restartDesktop: body.restartDesktop,
              forceWriteOnly,
            });
          } finally {
            switchingInFlight = null;
          }
          let previousAccountRefreshId = "";
          if (result.ok && !result.sameAccount) {
            bumpStateVersion();
            previousAccountRefreshId = maybeScheduleOldAccountRefresh(result.from, body.id, {
              forceWriteOnly,
              allowDuringForceWrite: refreshAccount !== refreshAccountViaAgy,
            });
          }
          sendApi(res, 200, {
            ...result,
            ...(previousAccountRefreshId ? { previousAccountRefreshId } : {}),
            state: await buildState(),
          });
          return;
        }

        if (p === "/api/accounts/export" && req.method === "POST") {
          const body = await readJsonBody(req);
          const ids = Array.isArray(body.ids) ? body.ids : (body.id ? [body.id] : []);
          const all = body.fromRecycleBin ? store.getRecycleBin() : store.getAccounts();
          const picked = ids.length ? all.filter((a) => ids.includes(a.id)) : all;
          if (!picked.length) {
            sendApi(res, 404, { error: "未找到要导出的账号" });
            return;
          }
          const exported = buildExportPayload(picked);
          sendApi(res, 200, { ok: true, count: picked.length, ...exported });
          return;
        }

        if (p === "/api/accounts/batch" && req.method === "POST") {
          const body = await readJsonBody(req);
          const ids = Array.isArray(body.ids) ? body.ids : [];
          if (!ids.length) {
            sendApi(res, 400, { error: "未选择账号" });
            return;
          }
          if (body.action === "group") {
            for (const id of ids) store.patchAccount(id, { groupId: String(body.groupId || "") });
          } else if (body.action === "delete") {
            store.moveToRecycleBin(ids);
          } else {
            sendApi(res, 400, { error: "不支持的批量操作" });
            return;
          }
          bumpStateVersion();
          sendApi(res, 200, { ok: true, state: await buildState() });
          return;
        }

        const accMatch = p.match(/^\/api\/accounts\/([^/]+)$/);
        if (accMatch) {
          const id = decodeURIComponent(accMatch[1]);
          if (req.method === "PATCH") {
            const body = await readJsonBody(req);
            const updated = store.patchAccount(id, body);
            if (!updated) {
              sendApi(res, 404, { error: "账号不存在" });
              return;
            }
            bumpStateVersion();
            sendApi(res, 200, { ok: true, state: await buildState() });
            return;
          }
          if (req.method === "DELETE") {
            store.moveToRecycleBin([id]);
            bumpStateVersion();
            sendApi(res, 200, { ok: true, state: await buildState() });
            return;
          }
        }

        // ---- 分组管理 ----
        if (p === "/api/groups" && req.method === "POST") {
          const body = await readJsonBody(req);
          const group = store.createGroup(body.name);
          bumpStateVersion();
          sendApi(res, 200, { ok: true, group, state: await buildState() });
          return;
        }
        if (p === "/api/groups/reorder" && req.method === "POST") {
          const body = await readJsonBody(req);
          if (!Array.isArray(body.ids)) {
            sendApi(res, 400, { error: "缺少分组排序数组 ids" });
            return;
          }
          store.reorderGroups(body.ids);
          bumpStateVersion();
          sendApi(res, 200, { ok: true, state: await buildState() });
          return;
        }
        const grpMatch = p.match(/^\/api\/groups\/([^/]+)$/);
        if (grpMatch) {
          const id = decodeURIComponent(grpMatch[1]);
          if (req.method === "PATCH") {
            const body = await readJsonBody(req);
            const group = store.renameGroup(id, body.name);
            bumpStateVersion();
            sendApi(res, 200, { ok: true, group, state: await buildState() });
            return;
          }
          if (req.method === "DELETE") {
            store.deleteGroup(id);
            bumpStateVersion();
            sendApi(res, 200, { ok: true, state: await buildState() });
            return;
          }
        }

        // ---- 回收站 ----
        if (p === "/api/recycle-bin/restore" && req.method === "POST") {
          const body = await readJsonBody(req);
          const ids = body.all
            ? store.getRecycleBin().map((a) => a.id)
            : (Array.isArray(body.ids) ? body.ids : (body.id ? [body.id] : []));
          const restored = store.restoreFromRecycleBin(ids);
          if (restored.length) bumpStateVersion();
          sendApi(res, 200, { ok: true, restoredCount: restored.length, state: await buildState() });
          return;
        }
        if (p === "/api/recycle-bin/purge" && req.method === "POST") {
          const body = await readJsonBody(req);
          const ids = body.all
            ? store.getRecycleBin().map((a) => a.id)
            : (Array.isArray(body.ids) ? body.ids : (body.id ? [body.id] : []));
          const purged = store.purgeFromRecycleBin(ids);
          if (purged) bumpStateVersion();
          sendApi(res, 200, { ok: true, purgedCount: purged, state: await buildState() });
          return;
        }

        // ---- 隔离目录缓存统计与安全清理（绝不删除账号凭据） ----
        if (p === "/api/cache/stats" && req.method === "GET") {
          sendApi(res, 200, { ok: true, ...store.getHomesCacheStats() });
          return;
        }
        if (p === "/api/cache/clear" && req.method === "POST") {
          const excludeHomeIds = new Set(getActiveLoginHomeIds());
          for (const accId of refreshing.keys()) {
            const acc = store.findAccount(accId);
            if (acc?.homeId) excludeHomeIds.add(acc.homeId);
          }
          const result = store.clearHomesCache({ excludeHomeIds });
          sendApi(res, 200, { ok: true, ...result });
          return;
        }

        // ---- 安全拉起系统默认/无痕浏览器打开 Google 验证/登录链接（突破 Magpie iframe 禁止弹窗限制） ----
        if (p === "/api/open-url" && req.method === "POST") {
          const body = await readJsonBody(req);
          let safeHref;
          try {
            safeHref = validateExternalUrl(body.url);
          } catch (err) {
            sendApi(res, 400, { error: err?.message || "无效链接" });
            return;
          }
          const useIncognito = typeof body.incognito === "boolean"
            ? body.incognito
            : Boolean(store.getSettings().openUrlIncognito);
          const openRes = await openUrl(safeHref, { incognito: useIncognito });
          sendApi(res, 200, {
            ok: true,
            url: safeHref,
            requestedIncognito: useIncognito,
            incognitoUsed: Boolean(openRes?.incognitoUsed),
            browser: String(openRes?.browser || ""),
          });
          return;
        }

        // ---- 设置 ----
        if (p === "/api/settings" && req.method === "PATCH") {
          const body = await readJsonBody(req);
          if (body.agyPath !== undefined) {
            try {
              body.agyPath = validateAgyPath(body.agyPath, { checkExists: true });
            } catch (err) {
              sendApi(res, 400, { error: err?.message || "agy 路径无效" });
              return;
            }
          }
          let settings;
          try {
            settings = store.saveSettings(body);
          } catch (err) {
            sendApi(res, 400, { error: err?.message || "设置参数无效" });
            return;
          }
          lastAutoAttempt.clear();
          agyInfoCache = { at: 0, agyPath: "", value: null };
          bumpStateVersion();
          syncAutoRefreshScheduler();
          sendApi(res, 200, { ok: true, settings, state: await buildState() });
          return;
        }

        sendApi(res, 404, { error: "not found" });
        return;
      }

      // ---- 静态 UI 托管（绝不发送 Access-Control-Allow-Origin） ----
      if (req.method !== "GET" && req.method !== "HEAD") {
        send(res, 405, { error: "method not allowed" });
        return;
      }

      if (p === "/" || p === "/index.html") {
        // 仅允许普通浏览器文档导航访问首页（不附带 CORS 头，拒绝带 Origin 的跨站 fetch 与非导航 Fetch Metadata）
        if (req.headers.origin !== undefined) {
          send(res, 403, { error: "navigation only" });
          return;
        }
        const fetchDest = String(req.headers["sec-fetch-dest"] || "").toLowerCase();
        if (fetchDest && fetchDest !== "document" && fetchDest !== "iframe") {
          send(res, 403, { error: "navigation only" });
          return;
        }
        const fetchMode = String(req.headers["sec-fetch-mode"] || "").toLowerCase();
        if (fetchMode && fetchMode !== "navigate" && fetchMode !== "nested-navigate") {
          send(res, 403, { error: "navigation only" });
          return;
        }
        let html = await readFile(path.join(UI_ROOT, "index.html"), "utf8");
        html = html.replace("__AGY_SWITCHER_TOKEN_PLACEHOLDER__", KEY);
        send(res, 200, html, "text/html; charset=utf-8");
        return;
      }

      const rel = path.normalize(p).replace(/^(\.\.[/\\])+/, "").replace(/^[/\\]+/, "");
      const targetFile = path.resolve(UI_ROOT, rel);
      if (
        !targetFile.startsWith(UI_ROOT + path.sep) ||
        !existsSync(targetFile) ||
        !statSync(targetFile).isFile()
      ) {
        send(res, 404, "Not Found", "text/plain; charset=utf-8");
        return;
      }
      const ext = path.extname(targetFile);
      const data = readFileSync(targetFile);
      send(res, 200, data, MIME[ext] || "application/octet-stream");
    } catch (err) {
      send(res, 500, { error: err?.message || String(err) }, "application/json; charset=utf-8", { cors: isApi });
    }
  });

  const probe = async (p) => {
    try {
      const r = await fetch(`http://127.0.0.1:${p}/api/ping`, { signal: AbortSignal.timeout(800) });
      if (!r.ok) return null;
      const j = await r.json();
      return j && j.service === "magpie-agy-switcher" ? j : null;
    } catch {
      return null;
    }
  };

  const isAddrInUse = (e) =>
    e?.code === "EADDRINUSE" || e?.code === "EACCES" || /in use|EADDRINUSE/i.test(String(e?.message || ""));

  const bindOnce = (p) =>
    new Promise((resolve, reject) => {
      let settled = false;
      const cleanup = () => {
        server.removeListener("listening", onOk);
        server.removeListener("error", onErr);
      };
      const onOk = () => {
        if (settled) return;
        settled = true;
        cleanup();
        const addr = server.address();
        bindOrigin(typeof addr === "object" && addr ? addr.port : p);
        resolve(true);
      };
      const onErr = (e) => {
        if (settled) return;
        settled = true;
        cleanup();
        if (isAddrInUse(e)) resolve(false);
        else reject(e);
      };
      server.once("listening", onOk);
      server.once("error", onErr);
      try {
        server.listen(p, "127.0.0.1");
      } catch (e) {
        onErr(e);
      }
    });

  // 短暂端口竞争（例如 CLI 与桌面端先后重启插件宿主）时后台等待旧实例退出后无缝接管
  let takeoverStopped = false;
  const takeover = (p) => {
    (async () => {
      while (!takeoverStopped) {
        await sleep(800);
        if (takeoverStopped) return;
        try {
          if (await bindOnce(p)) {
            syncAutoRefreshScheduler();
            if (process.platform === "win32" && !customKeyring) warmWinHelper();
            return;
          }
        } catch {
          return;
        }
      }
    })();
  };

  const deadline = Date.now() + 15_000;
  let foreignSince = 0;
  for (;;) {
    if (await bindOnce(port)) break;
    const st = await probe(port);
    if (st) {
      await sleep(1200);
      const again = await probe(port);
      if (again) {
        bindOrigin(port);
        takeover(port);
        return {
          server,
          port,
          key: KEY,
          store,
          reused: true,
          close: () => {
            closed = true;
            takeoverStopped = true;
            stopAutoRefreshScheduler();
            closeWinHelper();
            return new Promise((r) => (server.listening ? server.close(() => r()) : r()));
          },
        };
      }
      continue;
    }
    if (!foreignSince) foreignSince = Date.now();
    if (Date.now() - foreignSince > 4000 || Date.now() >= deadline) {
      throw new Error(`端口 ${port} 被其他程序占用，请在插件选项中修改 port`);
    }
    await sleep(150);
  }

  syncAutoRefreshScheduler();
  if (process.platform === "win32" && !customKeyring) warmWinHelper();

  return {
    server,
    port: actualPort,
    key: KEY,
    store,
    reused: false,
    close: () => {
      closed = true;
      takeoverStopped = true;
      stopAutoRefreshScheduler();
      closeWinHelper();
      return new Promise((r) => (server.listening ? server.close(() => r()) : r()));
    },
  };
}
