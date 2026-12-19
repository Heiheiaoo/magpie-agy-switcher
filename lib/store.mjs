// 本地加密权限（0600）原子存储：管理账号、分组、回收站、切换历史与设置。
// 所有数据仅保存在本机，永不上传任何外部服务。

import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { randomBytes } from "node:crypto";

export function defaultDataDir(configDir) {
  if (process.env.MAGPIE_AGY_SWITCHER_DIR) return process.env.MAGPIE_AGY_SWITCHER_DIR;
  if (configDir) return path.join(configDir, "agy-switcher");
  if (process.platform === "win32" && process.env.APPDATA) {
    return path.join(process.env.APPDATA, "magpie", "agy-switcher");
  }
  const xdg = process.env.XDG_CONFIG_HOME;
  const base = xdg && path.isAbsolute(xdg) ? path.join(xdg, "magpie") : path.join(os.homedir(), ".config", "magpie");
  return path.join(base, "agy-switcher");
}

export function normalizeTier(raw) {
  const s = String(raw || "").trim().toLowerCase();
  if (!s) return "UNKNOWN";
  if (s.includes("ultra")) return "ULTRA";
  if (s.includes("pro")) return "PRO";
  if (s.includes("free") || s.includes("standard") || s.includes("basic") || s.includes("legacy")) return "FREE";
  return "UNKNOWN";
}

export function normalizeEmail(email) {
  return String(email || "").trim().toLowerCase();
}

function newId(prefix = "acc") {
  return `${prefix}_${randomBytes(8).toString("hex")}`;
}

function newHomeId() {
  return randomBytes(8).toString("hex");
}

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
}

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return fallback;
  }
}

export function writeFileAtomic(file, rawContent, mode = 0o600) {
  ensureDir(path.dirname(file));
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  fs.writeFileSync(tmp, rawContent, { mode });
  try { fs.chmodSync(tmp, mode); } catch {}
  fs.renameSync(tmp, file);
}

function writeJsonAtomic(file, value, mode = 0o600) {
  writeFileAtomic(file, JSON.stringify(value, null, 2) + "\n", mode);
}

const BLOCKED_LAUNCH_FLAGS = new Set([
  "--gpu-launcher",
  "--renderer-cmd-prefix",
  "--utility-cmd-prefix",
  "--ppapi-plugin-launcher",
  "--browser-subprocess-path",
  "--js-flags",
  "--eval",
  "-e",
  "--print",
  "-p",
  "--require",
  "-r",
  "--import",
  "--loader",
  "--experimental-loader",
  "--inspect",
  "--inspect-brk",
  "--inspect-wait",
  "--inspect-port",
  "--inspect-publish-uid",
]);

export function parseDesktopLaunchArgs(raw) {
  const text = String(raw ?? "").trim();
  if (!text) return [];
  if (text.length > 2048) throw new Error("启动参数过长（最多 2048 字符）");
  if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(text)) {
    throw new Error("启动参数不能包含控制字符");
  }
  const tokens = [];
  let cur = "";
  let quote = "";
  let inToken = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      if (ch === "\\" && quote === '"' && i + 1 < text.length) {
        const next = text[i + 1];
        if (next === '"' || next === "\\" || next === "$" || next === "`") {
          cur += next;
          i++;
          continue;
        }
      }
      if (ch === quote) {
        quote = "";
      } else {
        cur += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      inToken = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (inToken) {
        if (cur) tokens.push(cur);
        cur = "";
        inToken = false;
      }
      continue;
    }
    if (ch === "\\" && i + 1 < text.length && !/[\r\n]/.test(text[i + 1])) {
      cur += text[++i];
      inToken = true;
      continue;
    }
    cur += ch;
    inToken = true;
  }
  if (quote) throw new Error("启动参数引号未闭合，请检查引号配对");
  if (inToken && cur) tokens.push(cur);
  if (tokens[0] === "--args") tokens.shift();
  if (tokens.length > 32) throw new Error("启动参数数量过多（最多 32 项）");
  for (const tok of tokens) {
    const flag = tok.split("=", 1)[0].toLowerCase();
    if (BLOCKED_LAUNCH_FLAGS.has(flag)) {
      throw new Error(`出于安全原因，禁止使用启动参数 ${flag}`);
    }
  }
  return tokens;
}

const AUTO_REFRESH_STRATEGIES = new Set(["smart", "interval"]);

function parseRefreshIntervalMinutes(val, label) {
  const n = Number(val);
  if (!Number.isFinite(n) || !Number.isInteger(n) || n < 0 || n > 1440) {
    throw new Error(`${label}需为 0–1440 的整数（分钟）`);
  }
  return n;
}

const DEFAULT_SETTINGS = {
  autoRestartDesktop: true,
  hotReloadService: false,
  desktopLaunchArgs: "",
  autoRefreshEnabled: false,
  autoRefreshStrategy: "smart",
  autoRefreshIntervalMin: 60,
  autoRefreshActiveIntervalMin: 10,
  checkTierOnRefresh: true,
  checkCreditsOnRefresh: true,
  refreshConcurrency: 2,
  privacyMask: false,
  openUrlIncognito: false,
  agyPath: "",
};

export function createStore(dataDir) {
  const dir = dataDir || defaultDataDir();
  ensureDir(dir);
  const homesDir = path.join(dir, "homes");
  ensureDir(homesDir);

  const files = {
    accounts: path.join(dir, "accounts.json"),
    groups: path.join(dir, "groups.json"),
    recycleBin: path.join(dir, "recycle-bin.json"),
    history: path.join(dir, "history.json"),
    settings: path.join(dir, "settings.json"),
    keyringBackup: path.join(dir, "keyring-backup.json"),
  };

  function getAccounts() {
    const list = readJson(files.accounts, []);
    return Array.isArray(list) ? list : [];
  }

  function saveAccounts(list) {
    writeJsonAtomic(files.accounts, list, 0o600);
  }

  function getGroups() {
    const list = readJson(files.groups, []);
    return Array.isArray(list) ? list : [];
  }

  function saveGroups(list) {
    writeJsonAtomic(files.groups, list, 0o600);
  }

  function getRecycleBin() {
    const list = readJson(files.recycleBin, []);
    return Array.isArray(list) ? list : [];
  }

  function saveRecycleBin(list) {
    writeJsonAtomic(files.recycleBin, list, 0o600);
  }

  function getHistory() {
    const list = readJson(files.history, []);
    return Array.isArray(list) ? list : [];
  }

  function appendHistory(entry) {
    const list = getHistory();
    const safeEntry = entry && typeof entry === "object" ? { ...entry } : {};
    if (Array.isArray(safeEntry.diag)) {
      safeEntry.diag = safeEntry.diag
        .slice(0, 20)
        .map((line) => String(line ?? "").replace(/[\r\n]+/g, " ").slice(0, 240))
        .filter(Boolean);
    } else {
      delete safeEntry.diag;
    }
    list.unshift({
      id: newId("sw"),
      at: new Date().toISOString(),
      ...safeEntry,
    });
    if (list.length > 300) list.length = 300;
    writeJsonAtomic(files.history, list, 0o600);
    return list[0];
  }

  function getSettings() {
    const raw = readJson(files.settings, {});
    const merged = { ...DEFAULT_SETTINGS, ...(raw && typeof raw === "object" ? raw : {}) };
    delete merged.globalProxy;
    return merged;
  }

  function saveSettings(patch) {
    const cur = getSettings();
    const p = patch && typeof patch === "object" ? patch : {};
    const agyPathRaw = p.agyPath !== undefined ? String(p.agyPath || "").trim() : cur.agyPath;
    if (agyPathRaw) {
      if (/[\r\n\0]/.test(agyPathRaw)) throw new Error("agy 路径不能包含换行或空字符");
      const isAbs = path.isAbsolute(agyPathRaw) || /^[a-zA-Z]:[\\/]/.test(agyPathRaw);
      const base = path.win32.basename(agyPathRaw).toLowerCase();
      if (!isAbs || (base !== "agy" && base !== "agy.exe")) {
        throw new Error("agy 路径必须指向名为 agy 的可执行文件绝对路径");
      }
    }
    const desktopLaunchArgsRaw = p.desktopLaunchArgs !== undefined
      ? String(p.desktopLaunchArgs || "").replace(/\r\n?/g, "\n").trim()
      : cur.desktopLaunchArgs;
    parseDesktopLaunchArgs(desktopLaunchArgsRaw);
    const autoRefreshStrategyRaw = p.autoRefreshStrategy !== undefined
      ? String(p.autoRefreshStrategy || "").trim().toLowerCase()
      : cur.autoRefreshStrategy;
    if (!AUTO_REFRESH_STRATEGIES.has(autoRefreshStrategyRaw)) {
      throw new Error("刷新策略无效，仅支持 smart 或 interval");
    }
    const autoRefreshIntervalMin = p.autoRefreshIntervalMin !== undefined
      ? parseRefreshIntervalMinutes(p.autoRefreshIntervalMin, "其他账号刷新间隔")
      : cur.autoRefreshIntervalMin;
    const autoRefreshActiveIntervalMin = p.autoRefreshActiveIntervalMin !== undefined
      ? parseRefreshIntervalMinutes(p.autoRefreshActiveIntervalMin, "当前账号刷新间隔")
      : cur.autoRefreshActiveIntervalMin;
    const next = {
      autoRestartDesktop: p.autoRestartDesktop !== undefined ? Boolean(p.autoRestartDesktop) : cur.autoRestartDesktop,
      hotReloadService: p.hotReloadService !== undefined ? Boolean(p.hotReloadService) : cur.hotReloadService,
      desktopLaunchArgs: desktopLaunchArgsRaw,
      autoRefreshEnabled: p.autoRefreshEnabled !== undefined ? Boolean(p.autoRefreshEnabled) : cur.autoRefreshEnabled,
      autoRefreshStrategy: autoRefreshStrategyRaw,
      autoRefreshIntervalMin,
      autoRefreshActiveIntervalMin,
      checkTierOnRefresh: p.checkTierOnRefresh !== undefined ? Boolean(p.checkTierOnRefresh) : cur.checkTierOnRefresh,
      checkCreditsOnRefresh: p.checkCreditsOnRefresh !== undefined ? Boolean(p.checkCreditsOnRefresh) : cur.checkCreditsOnRefresh,
      refreshConcurrency: Math.max(
        1,
        Math.min(5, Number(p.refreshConcurrency !== undefined ? p.refreshConcurrency : cur.refreshConcurrency) || 2)
      ),
      privacyMask: p.privacyMask !== undefined ? Boolean(p.privacyMask) : cur.privacyMask,
      openUrlIncognito: p.openUrlIncognito !== undefined ? Boolean(p.openUrlIncognito) : cur.openUrlIncognito,
      agyPath: agyPathRaw,
    };
    writeJsonAtomic(files.settings, next, 0o600);
    return next;
  }

  function homePathOf(homeId) {
    if (!homeId || !/^[a-z0-9]{8,32}$/.test(homeId)) return null;
    const full = path.join(homesDir, homeId);
    ensureDir(full);
    return full;
  }

  function removeHome(homeId) {
    if (!homeId || !/^[a-z0-9]{8,32}$/.test(homeId)) return;
    try { fs.rmSync(path.join(homesDir, homeId), { recursive: true, force: true }); } catch {}
  }

  function calcPathBytes(target) {
    let st;
    try {
      st = fs.lstatSync(target);
    } catch {
      return 0;
    }
    if (st.isSymbolicLink()) return 0;
    if (st.isFile()) return st.size;
    if (!st.isDirectory()) return 0;
    let total = 0;
    let entries = [];
    try {
      entries = fs.readdirSync(target);
    } catch {
      return 0;
    }
    for (const name of entries) {
      total += calcPathBytes(path.join(target, name));
    }
    return total;
  }

  function getKnownHomeIds() {
    const ids = new Set();
    for (const acc of getAccounts()) {
      if (acc?.homeId) ids.add(acc.homeId);
    }
    for (const acc of getRecycleBin()) {
      if (acc?.homeId) ids.add(acc.homeId);
    }
    return ids;
  }

  const SAFE_CACHE_REL_PATHS = [
    { rel: "log", group: "log" },
    { rel: "cli.log", group: "log" },
    { rel: "builtin", group: "builtin" },
    { rel: "cache", group: "other" },
    { rel: "conversation_summaries.db", group: "other" },
    { rel: "conversation_summaries.db-wal", group: "other" },
    { rel: "conversation_summaries.db-shm", group: "other" },
  ];

  function getHomesCacheStats() {
    const known = getKnownHomeIds();
    let entries = [];
    try {
      entries = fs.readdirSync(homesDir, { withFileTypes: true });
    } catch {
      entries = [];
    }
    let totalBytes = 0;
    let cacheBytes = 0;
    let logBytes = 0;
    let builtinBytes = 0;
    let orphanBytes = 0;
    let orphanCount = 0;
    let homeCount = 0;

    for (const ent of entries) {
      if (!ent.isDirectory()) continue;
      homeCount++;
      const hPath = path.join(homesDir, ent.name);
      const hTotal = calcPathBytes(hPath);
      totalBytes += hTotal;
      if (!known.has(ent.name)) {
        orphanCount++;
        orphanBytes += hTotal;
        cacheBytes += hTotal;
        continue;
      }
      const cliDir = path.join(hPath, ".gemini", "antigravity-cli");
      for (const item of SAFE_CACHE_REL_PATHS) {
        const b = calcPathBytes(path.join(cliDir, item.rel));
        if (!b) continue;
        cacheBytes += b;
        if (item.group === "log") logBytes += b;
        else if (item.group === "builtin") builtinBytes += b;
      }
    }
    return {
      totalBytes,
      cacheBytes,
      logBytes,
      builtinBytes,
      orphanBytes,
      orphanCount,
      homeCount,
    };
  }

  function clearHomesCache({ excludeHomeIds = [] } = {}) {
    const known = getKnownHomeIds();
    const excluded = new Set(excludeHomeIds);
    let entries = [];
    try {
      entries = fs.readdirSync(homesDir, { withFileTypes: true });
    } catch {
      entries = [];
    }
    let freedBytes = 0;
    let cleanedHomes = 0;
    let removedOrphans = 0;

    for (const ent of entries) {
      if (!ent.isDirectory()) continue;
      const homeId = ent.name;
      if (excluded.has(homeId)) continue;
      const hPath = path.join(homesDir, homeId);
      if (!known.has(homeId)) {
        const b = calcPathBytes(hPath);
        try {
          fs.rmSync(hPath, { recursive: true, force: true });
          freedBytes += b;
          removedOrphans++;
        } catch {}
        continue;
      }
      const cliDir = path.join(hPath, ".gemini", "antigravity-cli");
      let homeFreed = 0;
      for (const item of SAFE_CACHE_REL_PATHS) {
        const target = path.join(cliDir, item.rel);
        const b = calcPathBytes(target);
        if (!b) continue;
        try {
          fs.rmSync(target, { recursive: true, force: true });
          homeFreed += b;
        } catch {}
      }
      if (homeFreed > 0) {
        freedBytes += homeFreed;
        cleanedHomes++;
      }
    }
    return {
      freedBytes,
      cleanedHomes,
      removedOrphans,
      after: getHomesCacheStats(),
    };
  }

  function findAccount(idOrEmail) {
    const key = String(idOrEmail || "").trim();
    const lower = key.toLowerCase();
    return getAccounts().find((a) => a.id === key || normalizeEmail(a.email) === lower) || null;
  }

function mergeTokenObject(prevToken, nextToken) {
  const prev = prevToken && typeof prevToken === "object" ? prevToken : {};
  const next = nextToken && typeof nextToken === "object" ? nextToken : {};
  const merged = { ...prev, ...next };
  if (!merged.refresh_token && prev.refresh_token) {
    merged.refresh_token = prev.refresh_token;
  }
  const refreshChanged = Boolean(
    next.refresh_token && prev.refresh_token && next.refresh_token !== prev.refresh_token
  );
  if (refreshChanged) {
    if (next.scope === undefined) delete merged.scope;
    if (next.writer_id === undefined) delete merged.writer_id;
  }
  if (next.unified !== undefined) {
    if (next.unified) merged.unified = true;
    else delete merged.unified;
  } else if (refreshChanged) {
    delete merged.unified;
  } else if (merged.unified) {
    merged.unified = true;
  } else {
    delete merged.unified;
  }
  if (!merged.scope) delete merged.scope;
  if (!merged.writer_id) delete merged.writer_id;
  return merged;
}

  function upsertAccount(record) {
    const accounts = getAccounts();
    const emailNorm = normalizeEmail(record.email);
    if (!emailNorm) throw new Error("账号缺少有效的邮箱地址");
    const idx = accounts.findIndex((a) => (record.id && a.id === record.id) || normalizeEmail(a.email) === emailNorm);
    const now = new Date().toISOString();
    if (idx >= 0) {
      const existing = accounts[idx];
      const mergedToken = mergeTokenObject(existing.token, record.token);
      const next = {
        ...existing,
        ...record,
        id: existing.id,
        email: record.email || existing.email,
        homeId: existing.homeId || record.homeId || newHomeId(),
        token: mergedToken,
        tier: record.tier && record.tier !== "UNKNOWN" ? normalizeTier(record.tier) : (existing.tier || "UNKNOWN"),
        rawTier: record.rawTier || existing.rawTier || "",
        groupId: record.groupId !== undefined ? record.groupId : (existing.groupId || ""),
        quota: record.quota !== undefined ? { ...(existing.quota || {}), ...record.quota } : existing.quota,
        updatedAt: now,
      };
      delete next.note;
      delete next.proxy;
      delete next.tags;
      accounts[idx] = next;
      saveAccounts(accounts);
      return { account: next, created: false };
    }
    const created = {
      id: record.id || newId("acc"),
      email: String(record.email).trim(),
      name: String(record.name || "").trim(),
      tier: normalizeTier(record.tier || record.rawTier),
      rawTier: String(record.rawTier || "").trim(),
      groupId: String(record.groupId || "").trim(),
      homeId: record.homeId || newHomeId(),
      token: mergeTokenObject({}, record.token),
      quota: record.quota || null,
      lastSwitchedAt: record.lastSwitchedAt || null,
      createdAt: record.createdAt || now,
      updatedAt: now,
    };
    accounts.push(created);
    saveAccounts(accounts);
    return { account: created, created: true };
  }

  function patchAccount(id, patch) {
    const accounts = getAccounts();
    const idx = accounts.findIndex((a) => a.id === id);
    if (idx < 0) return null;
    const prev = accounts[idx];
    const next = { ...prev, updatedAt: new Date().toISOString() };
    delete next.note;
    delete next.proxy;
    delete next.tags;
    if (patch.name !== undefined) next.name = String(patch.name).trim();
    if (patch.groupId !== undefined) next.groupId = String(patch.groupId || "").trim();
    if (patch.tier !== undefined) next.tier = normalizeTier(patch.tier);
    if (patch.rawTier !== undefined) next.rawTier = String(patch.rawTier || "").trim();
    if (patch.quota !== undefined) {
      next.quota = patch.quota ? { ...(prev.quota || {}), ...patch.quota } : null;
    }
    if (patch.token !== undefined) {
      next.token = mergeTokenObject(prev.token, patch.token);
    }
    if (patch.lastSwitchedAt !== undefined) next.lastSwitchedAt = patch.lastSwitchedAt;
    accounts[idx] = next;
    saveAccounts(accounts);
    return next;
  }

  function moveToRecycleBin(ids) {
    const idSet = new Set(Array.isArray(ids) ? ids : [ids]);
    const accounts = getAccounts();
    const bin = getRecycleBin();
    const kept = [];
    const moved = [];
    const now = new Date().toISOString();
    for (const acc of accounts) {
      if (idSet.has(acc.id)) {
        const entry = { ...acc, deletedAt: now };
        bin.unshift(entry);
        moved.push(entry);
      } else {
        kept.push(acc);
      }
    }
    if (moved.length) {
      saveAccounts(kept);
      saveRecycleBin(bin);
    }
    return moved;
  }

  function restoreFromRecycleBin(ids) {
    const idSet = new Set(Array.isArray(ids) ? ids : [ids]);
    const bin = getRecycleBin();
    const remaining = [];
    const restored = [];
    for (const item of bin) {
      if (idSet.has(item.id)) {
        const clean = { ...item };
        delete clean.deletedAt;
        upsertAccount(clean);
        restored.push(clean);
      } else {
        remaining.push(item);
      }
    }
    if (restored.length) saveRecycleBin(remaining);
    return restored;
  }

  function purgeFromRecycleBin(ids) {
    const idSet = new Set(Array.isArray(ids) ? ids : [ids]);
    const bin = getRecycleBin();
    const remaining = [];
    let purged = 0;
    for (const item of bin) {
      if (idSet.has(item.id)) {
        removeHome(item.homeId);
        purged++;
      } else {
        remaining.push(item);
      }
    }
    if (purged) saveRecycleBin(remaining);
    return purged;
  }

  function createGroup(name) {
    const clean = String(name || "").trim();
    if (!clean) throw new Error("分组名称不能为空");
    const groups = getGroups();
    const existing = groups.find((g) => g.name.toLowerCase() === clean.toLowerCase());
    if (existing) return existing;
    const g = { id: newId("grp"), name: clean, createdAt: new Date().toISOString() };
    groups.push(g);
    saveGroups(groups);
    return g;
  }

  function renameGroup(id, name) {
    const clean = String(name || "").trim();
    if (!clean) throw new Error("分组名称不能为空");
    const groups = getGroups();
    const idx = groups.findIndex((g) => g.id === id);
    if (idx < 0) throw new Error("分组不存在");
    groups[idx] = { ...groups[idx], name: clean };
    saveGroups(groups);
    return groups[idx];
  }

  function reorderGroups(orderedIds) {
    const groups = getGroups();
    if (!Array.isArray(orderedIds) || groups.length <= 1) return groups;
    const byId = new Map(groups.map((g) => [g.id, g]));
    const next = [];
    const seen = new Set();
    for (const rawId of orderedIds) {
      const id = String(rawId || "");
      if (byId.has(id) && !seen.has(id)) {
        seen.add(id);
        next.push(byId.get(id));
      }
    }
    for (const g of groups) {
      if (!seen.has(g.id)) next.push(g);
    }
    saveGroups(next);
    return next;
  }

  function deleteGroup(id) {
    const groups = getGroups();
    const next = groups.filter((g) => g.id !== id);
    if (next.length === groups.length) return false;
    saveGroups(next);
    const accounts = getAccounts();
    let changed = false;
    for (const acc of accounts) {
      if (acc.groupId === id) {
        acc.groupId = "";
        changed = true;
      }
    }
    if (changed) saveAccounts(accounts);
    return true;
  }

  function sanitizeAccountForUI(acc, activeEmail) {
    const active = Boolean(activeEmail && normalizeEmail(acc.email) === normalizeEmail(activeEmail));
    return {
      id: acc.id,
      email: acc.email,
      name: acc.name || "",
      tier: normalizeTier(acc.tier || acc.rawTier),
      rawTier: acc.rawTier || "",
      groupId: acc.groupId || "",
      hasRefreshToken: Boolean(acc.token?.refresh_token),
      unified: Boolean(acc.token?.unified),
      projectId: acc.token?.project_id || "",
      quota: acc.quota || null,
      lastSwitchedAt: acc.lastSwitchedAt || null,
      createdAt: acc.createdAt || null,
      updatedAt: acc.updatedAt || null,
      active,
    };
  }

  return {
    files,
    getAccounts,
    getGroups,
    getRecycleBin,
    getHistory,
    appendHistory,
    getSettings,
    saveSettings,
    homePathOf,
    removeHome,
    getHomesCacheStats,
    clearHomesCache,
    findAccount,
    upsertAccount,
    patchAccount,
    moveToRecycleBin,
    restoreFromRecycleBin,
    purgeFromRecycleBin,
    createGroup,
    renameGroup,
    reorderGroups,
    deleteGroup,
    sanitizeAccountForUI,
  };
}
