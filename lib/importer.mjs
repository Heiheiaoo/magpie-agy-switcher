// 只读本机一键迁移（Antigravity-Manager + cockpit-tools 分组 + Magpie agy-cli）
// 以及手动 JSON / Refresh Token 导入与单账号 / 批量分享导出。
// 绝不修改或删除原工具的任何文件！

import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { normalizeEmail, normalizeTier } from "./store.mjs";
import {
  hasFileTokenSlot,
  parseAgyStoredJson,
  readDesktopFileTokenSlot,
  readFileTokenSlot,
  resolveCredentialSlotPaths,
} from "./keyring.mjs";

const execFileAsync = promisify(execFile);

function sqliteQueryJson(dbPath, sql) {
  return execFileAsync("sqlite3", ["-readonly", "-json", dbPath, sql], {
    timeout: 8000,
    maxBuffer: 4 * 1024 * 1024,
    windowsHide: true,
  })
    .then(({ stdout }) => {
      const s = String(stdout || "").trim();
      return s ? JSON.parse(s) : [];
    })
    .catch(() => []);
}

function mapAntigravityToolsQuota(rawQuota) {
  if (!rawQuota || typeof rawQuota !== "object") return null;
  const groups = Array.isArray(rawQuota.quota_groups) ? rawQuota.quota_groups : [];
  let gemini5h = null;
  let geminiWeekly = null;
  let claude5h = null;
  let claudeWeekly = null;

  for (const g of groups) {
    const gName = String(g?.display_name || g?.name || "").toLowerCase();
    const isGemini = gName.includes("gemini");
    const isClaude = gName.includes("claude") || gName.includes("gpt") || gName.includes("3p");
    const buckets = Array.isArray(g?.buckets) ? g.buckets : [];
    for (const b of buckets) {
      const id = String(b?.bucket_id || b?.id || "").toLowerCase();
      const win = String(b?.window || "").toLowerCase();
      const pct = typeof b?.percentage === "number"
        ? Math.max(0, Math.min(100, Math.round(b.percentage)))
        : (typeof b?.remaining_fraction === "number"
            ? Math.max(0, Math.min(100, Math.round(b.remaining_fraction * 100)))
            : null);
      const resetRaw = b?.reset_time || b?.resetTime || null;
      const ts = resetRaw ? Date.parse(resetRaw) : NaN;
      const resetTime = Number.isFinite(ts) && ts > 86400_000 ? new Date(ts).toISOString() : null;
      const item = { id, window: win, remaining: pct, resetTime };
      if (id.includes("gemini-5h") || (isGemini && win.includes("5"))) gemini5h = item;
      else if (id.includes("gemini-week") || (isGemini && (win.includes("week") || win.includes("7")))) geminiWeekly = item;
      else if (id.includes("3p-5h") || (isClaude && win.includes("5"))) claude5h = item;
      else if (id.includes("3p-week") || (isClaude && (win.includes("week") || win.includes("7")))) claudeWeekly = item;
    }
  }

  const lastUpdated = rawQuota.last_updated
    ? new Date(Number(rawQuota.last_updated) > 1e12 ? Number(rawQuota.last_updated) : Number(rawQuota.last_updated) * 1000).toISOString()
    : null;

  return {
    gemini5h,
    geminiWeekly,
    claude5h,
    claudeWeekly,
    credits: typeof rawQuota.credits === "number" ? rawQuota.credits : 0,
    status: rawQuota.is_forbidden ? "forbidden" : "ok",
    error: rawQuota.is_forbidden ? "403 Forbidden（导入快照）" : "",
    refreshedAt: lastUpdated,
  };
}

export async function detectLocalSources() {
  const home = os.homedir();
  const agToolsDir = path.join(home, ".antigravity_tools", "accounts");
  const cockpitGroupsDb = path.join(home, ".antigravity_cockpit", "account_groups.sqlite");
  const cockpitAccDb = path.join(home, ".antigravity_cockpit", "antigravity_accounts.sqlite");
  const stateBase = process.env.XDG_STATE_HOME || path.join(home, ".local", "state");
  const magpieAgyDir = path.join(stateBase, "magpie-agy-bridge", "accounts");

  let agToolsCount = 0;
  try {
    agToolsCount = fs.readdirSync(agToolsDir).filter((f) => f.endsWith(".json")).length;
  } catch {}

  let cockpitGroupNames = [];
  if (fs.existsSync(cockpitGroupsDb)) {
    const rows = await sqliteQueryJson(
      cockpitGroupsDb,
      `SELECT name_key FROM account_groups WHERE scope='account_groups.json' AND source=0 ORDER BY position ASC;`
    );
    cockpitGroupNames = rows.map((r) => r.name_key).filter(Boolean);
  }

  let magpieAgyCount = 0;
  try {
    for (const d of fs.readdirSync(magpieAgyDir)) {
      if (hasFileTokenSlot(path.join(magpieAgyDir, d))) {
        magpieAgyCount++;
      }
    }
  } catch {}

  const slotPaths = resolveCredentialSlotPaths(home);
  const desktopFallbackFiles = [];
  for (const [label, filePath] of [
    ["unified", slotPaths.desktopUnifiedFile],
    ["legacy", slotPaths.desktopLegacyFile],
  ]) {
    try {
      if (fs.existsSync(filePath)) {
        const parsed = parseAgyStoredJson(fs.readFileSync(filePath, "utf8"));
        if (parsed?.email && parsed?.refreshToken) desktopFallbackFiles.push(label);
      }
    } catch {}
  }

  return {
    antigravityTools: { available: agToolsCount > 0, count: agToolsCount, path: agToolsDir },
    cockpitGroups: { available: cockpitGroupNames.length > 0, groups: cockpitGroupNames, hasSummaries: fs.existsSync(cockpitAccDb) },
    magpieAgyCli: { available: magpieAgyCount > 0, count: magpieAgyCount, path: magpieAgyDir },
    desktopFallback: {
      available: desktopFallbackFiles.length > 0,
      count: desktopFallbackFiles.length,
      slots: desktopFallbackFiles,
      path: slotPaths.desktopLegacyFile,
    },
  };
}

export async function importFromLocalSources(store, keyring, { sources, skipRecycleBin = true } = {}) {
  const home = os.homedir();
  const agToolsDir = path.join(home, ".antigravity_tools", "accounts");
  const cockpitGroupsDb = path.join(home, ".antigravity_cockpit", "account_groups.sqlite");
  const cockpitAccDb = path.join(home, ".antigravity_cockpit", "antigravity_accounts.sqlite");
  const stateBase = process.env.XDG_STATE_HOME || path.join(home, ".local", "state");
  const magpieAgyDir = path.join(stateBase, "magpie-agy-bridge", "accounts");

  const selected = Array.isArray(sources) ? new Set(sources.map((s) => String(s || "").trim())) : null;
  const want = (key) => !selected || selected.has(key);
  const recycleEmailSet = skipRecycleBin
    ? new Set(store.getRecycleBin().map((a) => normalizeEmail(a.email)).filter(Boolean))
    : new Set();

  let imported = 0;
  let updated = 0;
  let skippedDeleted = 0;
  let groupsImported = 0;
  let groupsAssigned = 0;
  const emailToGroupId = new Map();
  const touchedAccounts = new Map();
  const trackTouched = (acc) => {
    if (acc?.id) touchedAccounts.set(acc.id, acc);
  };

  // 1. 从 cockpit-tools 只读导入分组映射
  if (want("cockpitGroups") && fs.existsSync(cockpitGroupsDb) && fs.existsSync(cockpitAccDb)) {
    const summaries = await sqliteQueryJson(cockpitAccDb, `SELECT account_id, email FROM summaries;`);
    const idToEmail = new Map(summaries.map((s) => [s.account_id, normalizeEmail(s.email)]));

    const groups = await sqliteQueryJson(
      cockpitGroupsDb,
      `SELECT position, name_key FROM account_groups WHERE scope='account_groups.json' AND source=0 ORDER BY position ASC;`
    );
    const posToGroupId = new Map();
    for (const g of groups) {
      if (!g.name_key) continue;
      const before = store.getGroups().length;
      const created = store.createGroup(g.name_key);
      if (store.getGroups().length > before) groupsImported++;
      posToGroupId.set(g.position, created.id);
    }

    const members = await sqliteQueryJson(
      cockpitGroupsDb,
      `SELECT position, account_key FROM group_members WHERE scope='account_groups.json' AND source=0 ORDER BY position ASC, member_position ASC;`
    );
    for (const m of members) {
      const email = idToEmail.get(m.account_key);
      const gid = posToGroupId.get(m.position);
      if (email && gid && !emailToGroupId.has(email)) {
        emailToGroupId.set(email, gid);
      }
    }
  }

  // 2. 从 ~/.antigravity_tools/accounts/*.json 只读导入账号与缓存配额
  if (want("antigravityTools") && fs.existsSync(agToolsDir)) {
    const files = fs.readdirSync(agToolsDir).filter((f) => f.endsWith(".json")).sort();
    for (const f of files) {
      let data;
      try {
        data = JSON.parse(fs.readFileSync(path.join(agToolsDir, f), "utf8"));
      } catch {
        continue;
      }
      const email = String(data?.email || "").trim();
      const tok = data?.token || {};
      if (!email || !tok.refresh_token) continue;

      const emailNorm = normalizeEmail(email);
      const rawTier = String(data?.quota?.raw_tier || data?.quota?.subscription_tier || "").trim();
      const tier = normalizeTier(rawTier);
      const mappedQuota = mapAntigravityToolsQuota(data?.quota);
      if (data?.banned) {
        if (mappedQuota) {
          mappedQuota.status = "forbidden";
          mappedQuota.error = "账号已标记封禁（导入快照）";
        }
      } else if (data?.validation_blocked) {
        if (mappedQuota) {
          mappedQuota.status = "verification";
          mappedQuota.error = "需要 Google 验证（导入快照）";
        }
      }

      const existing = store.findAccount(email);
      if (!existing && recycleEmailSet.has(emailNorm)) {
        skippedDeleted++;
        continue;
      }
      const groupId = existing?.groupId || emailToGroupId.get(emailNorm) || "";
      const res = store.upsertAccount({
        email,
        name: data.name || "",
        tier,
        rawTier,
        groupId,
        token: {
          access_token: tok.access_token || "",
          refresh_token: tok.refresh_token || "",
          token_type: tok.token_type || "Bearer",
          id_token: tok.id_token || "",
          project_id: tok.project_id || "",
          expires_in: tok.expires_in,
          expiry_timestamp: tok.expiry_timestamp,
        },
        quota: existing?.quota?.refreshedAt ? existing.quota : mappedQuota,
        lastSwitchedAt: data.last_used
          ? new Date(Number(data.last_used) > 1e12 ? Number(data.last_used) : Number(data.last_used) * 1000).toISOString()
          : undefined,
      });
      if (res.created) imported++;
      else updated++;
      trackTouched(res.account);
    }
  }

  // 3. 从 Magpie agy-cli 隔离目录补充导入
  if (want("magpieAgyCli") && fs.existsSync(magpieAgyDir)) {
    for (const d of fs.readdirSync(magpieAgyDir)) {
      const homePath = path.join(magpieAgyDir, d);
      if (!hasFileTokenSlot(homePath)) continue;
      let parsed;
      try {
        const raw = readFileTokenSlot(homePath);
        parsed = raw ? parseAgyStoredJson(raw) : null;
      } catch {
        continue;
      }
      if (!parsed?.email || !parsed?.refreshToken) continue;
      const emailNorm = normalizeEmail(parsed.email);
      const existing = store.findAccount(parsed.email);
      if (!existing && recycleEmailSet.has(emailNorm)) {
        skippedDeleted++;
        continue;
      }
      const groupId = existing?.groupId || emailToGroupId.get(emailNorm) || "";
      const res = store.upsertAccount({
        email: parsed.email,
        groupId,
        token: {
          ...parsed.obj.token,
          ...(parsed.obj.id_token ? { id_token: parsed.obj.id_token } : {}),
          ...(parsed.writerId ? { writer_id: parsed.writerId } : {}),
          ...(parsed.scope ? { scope: parsed.scope } : {}),
          unified: Boolean(parsed.unified),
        },
      });
      if (res.created) imported++;
      else updated++;
      trackTouched(res.account);
    }
  }

  // 3b. 从 Antigravity 桌面回退文件（~/.gemini/jetski-standalone-oauth-token*）只读导入
  if (want("desktopFallback")) {
    for (const forceUnified of [true, false]) {
      let parsed = null;
      try {
        const raw = readDesktopFileTokenSlot(home, forceUnified);
        parsed = raw ? parseAgyStoredJson(raw) : null;
      } catch {
        parsed = null;
      }
      if (!parsed?.email || !parsed?.refreshToken) continue;
      const emailNorm = normalizeEmail(parsed.email);
      const existing = store.findAccount(parsed.email);
      if (!existing && recycleEmailSet.has(emailNorm)) {
        skippedDeleted++;
        continue;
      }
      const groupId = existing?.groupId || emailToGroupId.get(emailNorm) || "";
      const res = store.upsertAccount({
        email: parsed.email,
        groupId,
        token: {
          ...parsed.obj.token,
          ...(parsed.obj.id_token ? { id_token: parsed.obj.id_token } : {}),
          ...(parsed.writerId ? { writer_id: parsed.writerId } : {}),
          ...(parsed.scope ? { scope: parsed.scope } : {}),
          unified: Boolean(parsed.unified || forceUnified),
        },
      });
      if (res.created) imported++;
      else updated++;
      trackTouched(res.account);
    }
  }

  // 4. 顺带导入当前系统钥匙串里正在登录的账号（仅全量迁移或显式指定 keyring 时）
  if (keyring && (!selected || selected.has("keyring"))) {
    try {
      const raw = await keyring.read();
      const parsed = raw ? parseAgyStoredJson(raw) : null;
      if (parsed?.email && parsed?.refreshToken) {
        const emailNorm = normalizeEmail(parsed.email);
        const existing = store.findAccount(parsed.email);
        if (!existing && recycleEmailSet.has(emailNorm)) {
          skippedDeleted++;
        } else {
          const groupId = existing?.groupId || emailToGroupId.get(emailNorm) || "";
          const res = store.upsertAccount({
            email: parsed.email,
            groupId,
            token: {
              ...parsed.obj.token,
              ...(parsed.obj.id_token ? { id_token: parsed.obj.id_token } : {}),
              ...(parsed.writerId ? { writer_id: parsed.writerId } : {}),
              ...(parsed.scope ? { scope: parsed.scope } : {}),
              unified: Boolean(parsed.unified),
            },
          });
          if (res.created) imported++;
          trackTouched(res.account);
        }
      }
    } catch {}
  }

  // 5. 若已有账号尚未分组但 cockpit 分组表里有记录，补齐分组
  if (emailToGroupId.size > 0) {
    for (const acc of store.getAccounts()) {
      if (!acc.groupId) {
        const gid = emailToGroupId.get(normalizeEmail(acc.email));
        if (gid) {
          store.patchAccount(acc.id, { groupId: gid });
          groupsAssigned++;
        }
      }
    }
  }

  const needRefreshIds = [...touchedAccounts.values()]
    .filter((a) => a.token?.refresh_token && !a.quota?.refreshedAt)
    .map((a) => a.id);

  return { imported, updated, skippedDeleted, groupsImported, groupsAssigned, needRefreshIds, total: store.getAccounts().length };
}

export function parseManualImportInput(rawText) {
  const text = String(rawText || "").trim();
  if (!text) throw new Error("请输入 JSON 内容或 Refresh Token");

  const entries = [];
  const pushObj = (obj) => {
    if (!obj || typeof obj !== "object") return;
    if (Array.isArray(obj)) {
      obj.forEach(pushObj);
      return;
    }
    if (Array.isArray(obj.accounts)) {
      obj.accounts.forEach(pushObj);
      return;
    }
    const tok = obj.token && typeof obj.token === "object" ? obj.token : obj;
    const refresh = String(tok.refresh_token || obj.refreshToken || obj.refresh || "").trim();
    if (!refresh) return;
    const email = String(obj.email || obj.id_token_email || obj.accountId || "").trim();
    entries.push({
      email,
      name: String(obj.name || "").trim(),
      tier: normalizeTier(obj.tier || obj.rawTier || obj.quota?.raw_tier || obj.quota?.subscription_tier),
      rawTier: String(obj.rawTier || obj.quota?.raw_tier || "").trim(),
      token: {
        refresh_token: refresh,
        access_token: String(tok.access_token || obj.accessToken || ""),
        token_type: String(tok.token_type || "Bearer"),
        id_token: String(tok.id_token || obj.id_token || ""),
        project_id: String(tok.project_id || obj.project_id || ""),
        expiry: String(tok.expiry || ""),
        ...(tok.expiry_timestamp ? { expiry_timestamp: tok.expiry_timestamp } : {}),
        ...(obj.unified || tok.unified ? { unified: true } : {}),
      },
    });
  };

  if (text.startsWith("{") || text.startsWith("[")) {
    try {
      pushObj(JSON.parse(text));
      if (entries.length) return entries;
    } catch (err) {
      throw new Error(`JSON 解析失败: ${err.message}`);
    }
  }

  // 按行解析纯 refresh_token 或 `email,refresh_token` / `email refresh_token`
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const parts = line.split(/[\s,;|]+/).filter(Boolean);
    if (parts.length >= 2 && parts[0].includes("@") && parts[1].startsWith("1//")) {
      entries.push({ email: parts[0], token: { refresh_token: parts[1], token_type: "Bearer" } });
    } else if (parts[0].startsWith("1//")) {
      entries.push({ email: "", token: { refresh_token: parts[0], token_type: "Bearer" } });
    }
  }

  if (!entries.length) {
    throw new Error("未识别到有效的账号 JSON 或 Refresh Token（通常以 1// 开头）");
  }
  return entries;
}

export function buildExportPayload(accounts) {
  const list = Array.isArray(accounts) ? accounts : [accounts];
  const items = list.map((a) => ({
    email: a.email,
    refresh_token: a.token?.refresh_token || "",
    ...(a.token?.unified ? { unified: true } : {}),
  }));
  return {
    filename: items.length === 1 ? `${items[0].email}.json` : `antigravity-accounts-${items.length}.json`,
    mime: "application/json; charset=utf-8",
    content: JSON.stringify(items, null, 2) + "\n",
  };
}
