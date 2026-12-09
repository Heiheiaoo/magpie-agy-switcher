// 本地加密权限（0600）原子存储：管理账号、分组、回收站、切换历史与设置。
// 所有数据仅保存在本机，永不上传任何外部服务。

import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { randomBytes } from "node:crypto";

export function defaultDataDir(configDir) {
  if (process.env.MAGPIE_AGY_SWITCHER_DIR) return process.env.MAGPIE_AGY_SWITCHER_DIR;
  if (configDir) return path.join(configDir, "agy-switcher");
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

export function newId(prefix = "acc") {
  return `${prefix}_${randomBytes(8).toString("hex")}`;
}

export function newHomeId() {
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

function writeJsonAtomic(file, value, mode = 0o600) {
  ensureDir(path.dirname(file));
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + "\n", { mode });
  try { fs.chmodSync(tmp, mode); } catch {}
  fs.renameSync(tmp, file);
}

export const DEFAULT_SETTINGS = {
  autoRestartDesktop: true,
  checkTierOnRefresh: true,
  checkCreditsOnRefresh: true,
  refreshConcurrency: 2,
  globalProxy: "",
  privacyMask: false,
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
    list.unshift({
      id: newId("sw"),
      at: new Date().toISOString(),
      ...entry,
    });
    if (list.length > 300) list.length = 300;
    writeJsonAtomic(files.history, list, 0o600);
    return list[0];
  }

  function clearHistory() {
    writeJsonAtomic(files.history, [], 0o600);
  }

  function getSettings() {
    const raw = readJson(files.settings, {});
    return { ...DEFAULT_SETTINGS, ...(raw && typeof raw === "object" ? raw : {}) };
  }

  function saveSettings(patch) {
    const cur = getSettings();
    const p = patch && typeof patch === "object" ? patch : {};
    const next = {
      autoRestartDesktop: p.autoRestartDesktop !== undefined ? Boolean(p.autoRestartDesktop) : cur.autoRestartDesktop,
      checkTierOnRefresh: p.checkTierOnRefresh !== undefined ? Boolean(p.checkTierOnRefresh) : cur.checkTierOnRefresh,
      checkCreditsOnRefresh: p.checkCreditsOnRefresh !== undefined ? Boolean(p.checkCreditsOnRefresh) : cur.checkCreditsOnRefresh,
      refreshConcurrency: Math.max(
        1,
        Math.min(5, Number(p.refreshConcurrency !== undefined ? p.refreshConcurrency : cur.refreshConcurrency) || 2)
      ),
      globalProxy: p.globalProxy !== undefined ? String(p.globalProxy || "").trim() : cur.globalProxy,
      privacyMask: p.privacyMask !== undefined ? Boolean(p.privacyMask) : cur.privacyMask,
      agyPath: p.agyPath !== undefined ? String(p.agyPath || "").trim() : cur.agyPath,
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

  function findAccount(idOrEmail) {
    const key = String(idOrEmail || "").trim();
    const lower = key.toLowerCase();
    return getAccounts().find((a) => a.id === key || normalizeEmail(a.email) === lower) || null;
  }

  function upsertAccount(record) {
    const accounts = getAccounts();
    const emailNorm = normalizeEmail(record.email);
    if (!emailNorm) throw new Error("账号缺少有效的邮箱地址");
    const idx = accounts.findIndex((a) => (record.id && a.id === record.id) || normalizeEmail(a.email) === emailNorm);
    const now = new Date().toISOString();
    if (idx >= 0) {
      const existing = accounts[idx];
      const mergedToken = {
        ...(existing.token || {}),
        ...(record.token || {}),
      };
      if (!mergedToken.refresh_token && existing.token?.refresh_token) {
        mergedToken.refresh_token = existing.token.refresh_token;
      }
      const next = {
        ...existing,
        ...record,
        id: existing.id,
        email: record.email || existing.email,
        homeId: existing.homeId || record.homeId || newHomeId(),
        token: mergedToken,
        tier: record.tier && record.tier !== "UNKNOWN" ? normalizeTier(record.tier) : (existing.tier || "UNKNOWN"),
        rawTier: record.rawTier || existing.rawTier || "",
        tags: Array.isArray(record.tags) ? [...new Set(record.tags.map((t) => String(t).trim()).filter(Boolean))] : (existing.tags || []),
        groupId: record.groupId !== undefined ? record.groupId : (existing.groupId || ""),
        note: record.note !== undefined ? String(record.note) : (existing.note || ""),
        proxy: record.proxy !== undefined ? String(record.proxy).trim() : (existing.proxy || ""),
        quota: record.quota !== undefined ? { ...(existing.quota || {}), ...record.quota } : existing.quota,
        updatedAt: now,
      };
      accounts[idx] = next;
      saveAccounts(accounts);
      return { account: next, created: false };
    }
    const created = {
      id: record.id || newId("acc"),
      email: String(record.email).trim(),
      name: String(record.name || "").trim(),
      note: String(record.note || "").trim(),
      tier: normalizeTier(record.tier || record.rawTier),
      rawTier: String(record.rawTier || "").trim(),
      groupId: String(record.groupId || "").trim(),
      tags: Array.isArray(record.tags) ? [...new Set(record.tags.map((t) => String(t).trim()).filter(Boolean))] : [],
      proxy: String(record.proxy || "").trim(),
      homeId: record.homeId || newHomeId(),
      token: record.token || {},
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
    if (patch.note !== undefined) next.note = String(patch.note).trim();
    if (patch.name !== undefined) next.name = String(patch.name).trim();
    if (patch.groupId !== undefined) next.groupId = String(patch.groupId || "").trim();
    if (patch.proxy !== undefined) next.proxy = String(patch.proxy || "").trim();
    if (patch.tier !== undefined) next.tier = normalizeTier(patch.tier);
    if (patch.rawTier !== undefined) next.rawTier = String(patch.rawTier || "").trim();
    if (Array.isArray(patch.tags)) {
      next.tags = [...new Set(patch.tags.map((t) => String(t).trim()).filter(Boolean))];
    }
    if (patch.quota !== undefined) {
      next.quota = patch.quota ? { ...(prev.quota || {}), ...patch.quota } : null;
    }
    if (patch.token !== undefined) {
      next.token = { ...(prev.token || {}), ...patch.token };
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
      note: acc.note || "",
      tier: normalizeTier(acc.tier || acc.rawTier),
      rawTier: acc.rawTier || "",
      groupId: acc.groupId || "",
      tags: Array.isArray(acc.tags) ? acc.tags : [],
      proxy: acc.proxy || "",
      hasRefreshToken: Boolean(acc.token?.refresh_token),
      projectId: acc.token?.project_id || "",
      quota: acc.quota || null,
      lastSwitchedAt: acc.lastSwitchedAt || null,
      createdAt: acc.createdAt || null,
      updatedAt: acc.updatedAt || null,
      active,
    };
  }

  return {
    dir,
    homesDir,
    files,
    getAccounts,
    saveAccounts,
    getGroups,
    saveGroups,
    getRecycleBin,
    saveRecycleBin,
    getHistory,
    appendHistory,
    clearHistory,
    getSettings,
    saveSettings,
    homePathOf,
    removeHome,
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
