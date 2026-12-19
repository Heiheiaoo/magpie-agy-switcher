// 系统钥匙串（macOS Keychain / Windows 凭据管理器 / Linux 文件兜底）安全读写。
// 严格遵循 go-keyring & Antigravity slottedTokenStorage 规范：
// - 兼容旧槽位 (service="gemini", account="antigravity") 与统一会话槽位 (service="gemini", account="antigravity-unified")
// - 按官方标记文件 ~/.gemini/antigravity-unified-session（文件模式下为 <tokenFile>-unified-session）路由读写，防止跨槽位残留导致切号不生效
// - macOS 对已有条目使用 `security -i` + `add-generic-password -U` 原地更新保留 ACL，新建条目附带 `-A` 对齐 go-keyring ACL
// - Windows 通过无窗口 PowerShell 调用 advapi32.dll CredReadW/CredWriteW 读写通用凭据 `gemini:antigravity` / `gemini:antigravity-unified`（凭据走 stdin，不进命令行）
// - 不碰设备 ID（storage.json），不碰旧版 IDE 的 state.vscdb

import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { callWinHelper, encodePowerShellCommand } from "./win-helper.mjs";

export { encodePowerShellCommand };

const execFileAsync = promisify(execFile);

const AGY_KEY_SERVICE = "gemini";
const AGY_KEY_USER = "antigravity";
const AGY_KEY_USER_UNIFIED = "antigravity-unified";
const WIN_CRED_TARGET = `${AGY_KEY_SERVICE}:${AGY_KEY_USER}`;
const WIN_CRED_TARGET_UNIFIED = `${AGY_KEY_SERVICE}:${AGY_KEY_USER_UNIFIED}`;
const WIN_CRED_MAX_BYTES = 2560;
const UNIFIED_OAUTH_CLIENT_ID = "884354919052-36trc1jjb3tguiac32ov6cod268c5blh.apps.googleusercontent.com";
const KEYRING_TIMEOUT_WINDOW_MS = 3600 * 1000;

export function resolveCredentialSlotPaths(homeDir = os.homedir()) {
  const base = homeDir || os.homedir();
  const geminiDir = path.join(base, ".gemini");
  const legacyFile = path.join(geminiDir, "antigravity-cli", "antigravity-oauth-token");
  const desktopLegacyFile = path.join(geminiDir, "jetski-standalone-oauth-token");
  return {
    keyringUnifiedFlag: path.join(geminiDir, `${AGY_KEY_USER}-unified-session`),
    keyringTimeoutMarker: path.join(geminiDir, "cache", "antigravity-keyring-unavailable"),
    legacyFile,
    unifiedFile: `${legacyFile}-unified`,
    fileUnifiedFlag: `${legacyFile}-unified-session`,
    desktopLegacyFile,
    desktopUnifiedFile: `${desktopLegacyFile}-unified`,
    desktopFileUnifiedFlag: `${desktopLegacyFile}-unified-session`,
  };
}

function isForceFileStorageEnv(env = process.env) {
  const raw = String(env?.AGY_CLI_FORCE_FILE_TOKEN_STORAGE || "").trim().toLowerCase();
  return raw === "1" || raw === "true";
}

function hasRecentKeyringTimeout(markerPath, nowMs = Date.now()) {
  try {
    const st = fs.statSync(markerPath);
    const age = nowMs - st.mtimeMs;
    return age >= 0 && age < KEYRING_TIMEOUT_WINDOW_MS;
  } catch {
    return false;
  }
}

export function resolveDesktopRoute(homeDir = os.homedir(), { env = process.env, nowMs = Date.now() } = {}) {
  const paths = resolveCredentialSlotPaths(homeDir);
  const bypass = isForceFileStorageEnv(env);
  const unified = bypass
    ? fs.existsSync(paths.desktopFileUnifiedFlag)
    : fs.existsSync(paths.keyringUnifiedFlag);
  const fileOnly = bypass || hasRecentKeyringTimeout(paths.keyringTimeoutMarker, nowMs);
  return { bypass, fileOnly, unified };
}

function writeFileAtomic(filePath, content, mode = 0o600) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, content, { mode });
  try { fs.chmodSync(tmp, mode); } catch {}
  fs.renameSync(tmp, filePath);
}

export function setUnifiedFlagFile(flagPath, enabled) {
  if (enabled) {
    fs.mkdirSync(path.dirname(flagPath), { recursive: true, mode: 0o700 });
    if (!fs.existsSync(flagPath)) {
      fs.writeFileSync(flagPath, "", { mode: 0o600 });
      try { fs.chmodSync(flagPath, 0o600); } catch {}
    }
  } else {
    fs.rmSync(flagPath, { force: true });
  }
}

function fileStatStamp(filePath) {
  try {
    const st = fs.statSync(filePath);
    return `1:${st.size}:${Math.trunc(st.mtimeMs)}`;
  } catch {
    return "0";
  }
}

export function computeKeyringStamp(homeDir = os.homedir(), { env = process.env, nowMs = Date.now() } = {}) {
  const paths = resolveCredentialSlotPaths(homeDir);
  const route = resolveDesktopRoute(homeDir, { env, nowMs });
  return [
    `fo=${route.fileOnly ? 1 : 0}`,
    `bp=${route.bypass ? 1 : 0}`,
    `uf=${fileStatStamp(paths.keyringUnifiedFlag)}`,
    `tm=${fileStatStamp(paths.keyringTimeoutMarker)}`,
    `dl=${fileStatStamp(paths.desktopLegacyFile)}`,
    `du=${fileStatStamp(paths.desktopUnifiedFile)}`,
    `df=${fileStatStamp(paths.desktopFileUnifiedFlag)}`,
    `cl=${fileStatStamp(paths.legacyFile)}`,
    `cu=${fileStatStamp(paths.unifiedFile)}`,
    `cf=${fileStatStamp(paths.fileUnifiedFlag)}`,
  ].join("|");
}

function readSlotPair(legacyPath, unifiedPath, flagPath, forceUnified = null) {
  const useUnified = typeof forceUnified === "boolean" ? forceUnified : fs.existsSync(flagPath);
  const activeFile = useUnified ? unifiedPath : legacyPath;
  try {
    return decodeKeyringValue(fs.readFileSync(activeFile, "utf8")) || null;
  } catch (err) {
    if (err?.code === "ENOENT") return null;
    throw err;
  }
}

function writeSlotPair(
  legacyPath,
  unifiedPath,
  flagPath,
  jsonValue,
  { updateFlag = true, forceUnified = null, removeOpposite = false } = {}
) {
  const unified = typeof forceUnified === "boolean" ? forceUnified : isUnifiedStoredJson(jsonValue);
  const targetFile = unified ? unifiedPath : legacyPath;
  const oppositeFile = unified ? legacyPath : unifiedPath;
  writeFileAtomic(targetFile, jsonValue, 0o600);
  if (removeOpposite) {
    try { fs.rmSync(oppositeFile, { force: true }); } catch {}
  }
  if (updateFlag) setUnifiedFlagFile(flagPath, unified);
  return targetFile;
}

export function hasFileTokenSlot(homeDir) {
  const paths = resolveCredentialSlotPaths(homeDir);
  const activeFile = fs.existsSync(paths.fileUnifiedFlag) ? paths.unifiedFile : paths.legacyFile;
  return fs.existsSync(activeFile);
}

export function readFileTokenSlot(homeDir, forceUnified = null) {
  const paths = resolveCredentialSlotPaths(homeDir);
  return readSlotPair(paths.legacyFile, paths.unifiedFile, paths.fileUnifiedFlag, forceUnified);
}

export function writeFileTokenSlot(homeDir, jsonValue, opts = {}) {
  const paths = resolveCredentialSlotPaths(homeDir);
  return writeSlotPair(paths.legacyFile, paths.unifiedFile, paths.fileUnifiedFlag, jsonValue, opts);
}

export function readDesktopFileTokenSlot(homeDir, forceUnified = null) {
  const paths = resolveCredentialSlotPaths(homeDir);
  return readSlotPair(paths.desktopLegacyFile, paths.desktopUnifiedFile, paths.desktopFileUnifiedFlag, forceUnified);
}

export function writeDesktopFileTokenSlot(homeDir, jsonValue, opts = {}) {
  const paths = resolveCredentialSlotPaths(homeDir);
  return writeSlotPair(paths.desktopLegacyFile, paths.desktopUnifiedFile, paths.desktopFileUnifiedFlag, jsonValue, opts);
}

export function parseWindowsCredReadOutput(stdout) {
  const lines = String(stdout || "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const last = lines[lines.length - 1] || "";
  if (last === "MISSING") return null;
  if (last.startsWith("OK ")) {
    const b64 = last.slice(3).trim();
    const raw = Buffer.from(b64, "base64").toString("utf8");
    return decodeKeyringValue(raw);
  }
  if (last.startsWith("ERROR ")) {
    throw new Error(`无法读取 Windows 凭据管理器 (Win32 ${last.slice(6).trim()})`);
  }
  throw new Error(`读取 Windows 凭据管理器返回异常: ${last || "空响应"}`);
}

export function fitWindowsCredentialJson(jsonValue) {
  const raw = String(jsonValue || "");
  if (Buffer.byteLength(raw, "utf8") <= WIN_CRED_MAX_BYTES) return raw;
  try {
    const obj = JSON.parse(raw);
    if (obj && typeof obj === "object" && obj.id_token) {
      // 删除 id_token 前固化 unified 客户端判定，防止后续按 azp/aud 识别失败错写槽位
      if (detectsUnifiedOAuthClient(obj)) {
        obj.unified = true;
      }
      if (!obj.id_token_email) {
        const email = parseJwtEmail(obj.id_token);
        if (email) obj.id_token_email = email;
      }
      delete obj.id_token;
      const compact = JSON.stringify(obj);
      if (Buffer.byteLength(compact, "utf8") <= WIN_CRED_MAX_BYTES) return compact;
    }
  } catch {}
  throw new Error(`凭据内容超过 Windows 凭据管理器 ${WIN_CRED_MAX_BYTES} 字节上限，无法写入`);
}

export function decodeKeyringValue(raw) {
  const v = String(raw || "").trim();
  if (!v) return "";
  if (v.startsWith("go-keyring-base64:")) {
    try {
      return Buffer.from(v.slice("go-keyring-base64:".length), "base64").toString("utf8");
    } catch {
      return v;
    }
  }
  if (v.startsWith("go-keyring-encoded:")) {
    try {
      return Buffer.from(v.slice("go-keyring-encoded:".length), "hex").toString("utf8");
    } catch {
      return v;
    }
  }
  // macOS security -w 在部分含非 ASCII 字节的旧条目上可能输出纯十六进制
  if (/^[0-9a-fA-F]+$/.test(v) && v.length % 2 === 0 && v.length >= 20) {
    try {
      const decoded = Buffer.from(v, "hex").toString("utf8");
      if (decoded.startsWith("go-keyring-base64:") || decoded.startsWith("{")) {
        return decodeKeyringValue(decoded);
      }
    } catch {}
  }
  return v;
}

export function encodeKeyringValue(jsonString) {
  return "go-keyring-base64:" + Buffer.from(String(jsonString), "utf8").toString("base64");
}

function parseJwtClaims(idToken) {
  if (!idToken || typeof idToken !== "string") return null;
  const parts = idToken.split(".");
  if (parts.length < 2) return null;
  try {
    const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
    return payload && typeof payload === "object" ? payload : null;
  } catch {
    return null;
  }
}

function parseJwtEmail(idToken) {
  const payload = parseJwtClaims(idToken);
  return typeof payload?.email === "string" ? payload.email.trim() : "";
}

export function detectsUnifiedOAuthClient(obj) {
  if (!obj || typeof obj !== "object") return false;
  if (obj.unified === true) return true;
  const claims = parseJwtClaims(obj.id_token || obj.token?.id_token);
  const clientId = String(claims?.azp || claims?.aud || "").trim();
  if (clientId === UNIFIED_OAUTH_CLIENT_ID) return true;
  const scope = String(obj.token?.scope || "").trim();
  if (scope && scope.split(/\s+/).includes("https://www.googleapis.com/auth/flexible-api")) {
    return true;
  }
  return false;
}

export function parseAgyStoredJson(raw) {
  if (!raw || typeof raw !== "string") return null;
  const decoded = decodeKeyringValue(raw);
  try {
    const obj = JSON.parse(decoded);
    if (!obj || typeof obj !== "object" || !obj.token || typeof obj.token !== "object") return null;
    const email = String(obj.id_token_email || parseJwtEmail(obj.id_token) || "").trim();
    return {
      raw: decoded,
      obj,
      email,
      refreshToken: String(obj.token.refresh_token || "").trim(),
      accessToken: String(obj.token.access_token || "").trim(),
      expiry: String(obj.token.expiry || "").trim(),
      scope: typeof obj.token.scope === "string" ? obj.token.scope.trim() : "",
      writerId: typeof obj.writer_id === "string" ? obj.writer_id.trim() : "",
      unified: detectsUnifiedOAuthClient(obj),
    };
  } catch {
    return null;
  }
}

export function isUnifiedStoredJson(raw) {
  return Boolean(parseAgyStoredJson(raw)?.unified);
}

export function buildAgyStoredJson(account, { existingRaw = null, forceSlot = null, stripClientClaims = false } = {}) {
  const tok = account?.token || {};
  let expiry = String(tok.expiry || "").trim();
  if (!expiry && tok.expiry_timestamp) {
    const ts = Number(tok.expiry_timestamp);
    if (Number.isFinite(ts) && ts > 0) {
      expiry = new Date(ts > 1e12 ? ts : ts * 1000).toISOString();
    }
  }
  if (!expiry) expiry = "2000-01-01T00:00:00Z";

  const unified = typeof forceSlot === "boolean"
    ? forceSlot
    : Boolean(tok.unified || account?.unified);

  let existingObj = null;
  if (unified && existingRaw && typeof existingRaw === "string") {
    const parsedExisting = parseAgyStoredJson(existingRaw);
    if (parsedExisting?.obj && typeof parsedExisting.obj === "object") {
      existingObj = parsedExisting.obj;
    }
  }

  const nextToken = {
    access_token: String(tok.access_token || ""),
    token_type: String(tok.token_type || "Bearer"),
    refresh_token: String(tok.refresh_token || ""),
    expiry,
    ...(Number.isFinite(Number(tok.expires_in)) ? { expires_in: Number(tok.expires_in) } : {}),
  };
  if (!stripClientClaims) {
    const scopeVal = String(tok.scope || (unified ? existingObj?.token?.scope : "") || "").trim();
    if (scopeVal) nextToken.scope = scopeVal;
  }

  // 写入 unified 槽位时保留客户端自有字段（如 writer_id），但绝不继承上一账号的 id_token / email / token
  const payload = unified && existingObj
    ? { ...existingObj }
    : {};
  delete payload.id_token;
  delete payload.id_token_email;
  delete payload.unified;
  payload.auth_method = "consumer";
  if (unified) payload.unified = true;
  if (account.email) payload.id_token_email = account.email;
  if (!stripClientClaims && tok.id_token) payload.id_token = tok.id_token;
  const writerId = unified
    ? String(tok.writer_id || account?.writer_id || existingObj?.writer_id || "").trim()
    : "";
  if (writerId) payload.writer_id = writerId;
  else delete payload.writer_id;
  payload.token = nextToken;
  return JSON.stringify(payload);
}

export function createSystemKeyring({ homeDir = os.homedir(), platform = process.platform, env = process.env } = {}) {
  const paths = resolveCredentialSlotPaths(homeDir);

  const syncExistingFallbackFiles = (jsonValue, { forceDesktopFile = false, forceUnified = null, throwOnForceError = false } = {}) => {
    const result = { desktopSynced: false, cliSynced: false, warnings: [] };
    try {
      const hasDesktopFallback =
        forceDesktopFile ||
        fs.existsSync(paths.desktopLegacyFile) ||
        fs.existsSync(paths.desktopUnifiedFile) ||
        fs.existsSync(paths.desktopFileUnifiedFlag);
      if (hasDesktopFallback) {
        writeDesktopFileTokenSlot(homeDir, jsonValue, { forceUnified });
        result.desktopSynced = true;
      }
    } catch (err) {
      if (throwOnForceError && forceDesktopFile) {
        throw new Error(`写入桌面回退凭据文件失败: ${err?.message || "未知错误"}`);
      }
      result.warnings.push(`desktop_fallback_sync_failed:${err?.code || "err"}`);
    }
    try {
      const hasCliFallback =
        fs.existsSync(paths.legacyFile) ||
        fs.existsSync(paths.unifiedFile) ||
        fs.existsSync(paths.fileUnifiedFlag);
      if (hasCliFallback) {
        writeFileTokenSlot(homeDir, jsonValue, { forceUnified });
        result.cliSynced = true;
      }
    } catch (err) {
      result.warnings.push(`cli_fallback_sync_failed:${err?.code || "err"}`);
    }
    return result;
  };

  if (platform === "darwin") {
    const readMacEntry = async (accountName) => {
      try {
        const { stdout } = await execFileAsync(
          "security",
          ["find-generic-password", "-s", AGY_KEY_SERVICE, "-a", accountName, "-w"],
          { timeout: 15_000, maxBuffer: 1024 * 1024 }
        );
        return decodeKeyringValue(stdout);
      } catch (err) {
        const msg = `${err?.stderr || ""} ${err?.message || ""}`;
        if (err?.code === 44 || /could not be found|SecKeychainSearchCopyNext/i.test(msg)) {
          return null;
        }
        throw new Error(`无法读取 macOS 钥匙串: ${msg.trim() || "未知错误"}`);
      }
    };

    const hasMacEntry = async (accountName) => {
      try {
        await execFileAsync(
          "security",
          ["find-generic-password", "-s", AGY_KEY_SERVICE, "-a", accountName],
          { timeout: 10_000, maxBuffer: 256 * 1024 }
        );
        return true;
      } catch {
        return false;
      }
    };

    const writeMacEntry = async (accountName, jsonValue) => {
      const enc = encodeKeyringValue(jsonValue);
      // 已有条目用 -U 原地更新保留原 ACL（切勿对已有条目传 -A/-T，否则会触发 SecKeychainItemSetAccess 弹窗）；
      // 仅首次新建条目附带 -A 对齐 go-keyring ACL
      const exists = await hasMacEntry(accountName);
      const aclFlag = exists ? "" : " -A";
      const line = `add-generic-password -U${aclFlag} -s '${AGY_KEY_SERVICE}' -a '${accountName}' -w '${enc}'\n`;
      return new Promise((resolve, reject) => {
        const child = spawn("security", ["-i"], { stdio: ["pipe", "pipe", "pipe"] });
        let stderr = "";
        const timer = setTimeout(() => {
          try { child.kill("SIGKILL"); } catch {}
          reject(new Error("写入 macOS 钥匙串超时"));
        }, 15_000);
        child.stderr.on("data", (d) => { stderr += d.toString("utf8"); });
        child.on("error", (err) => {
          clearTimeout(timer);
          reject(new Error(`调用 security 失败: ${err.message}`));
        });
        child.on("close", (code) => {
          clearTimeout(timer);
          if (code !== 0 || stderr.trim()) {
            reject(new Error(`写入 macOS 钥匙串失败: ${stderr.trim() || `exit ${code}`}`));
          } else {
            resolve();
          }
        });
        child.stdin.end(line);
      });
    };

    return {
      where: "macOS 钥匙串",
      stamp() {
        return computeKeyringStamp(homeDir, { env });
      },
      async snapshot() {
        const route = resolveDesktopRoute(homeDir, { env });
        const unifiedFlagExists = fs.existsSync(paths.keyringUnifiedFlag);
        const desktopFlagExists = fs.existsSync(paths.desktopFileUnifiedFlag);
        const raw = await this.read();
        return { raw, unifiedFlagExists, desktopFlagExists, route };
      },
      async readSlot(unified) {
        const route = resolveDesktopRoute(homeDir, { env });
        if (!route.fileOnly) {
          const kc = await readMacEntry(unified ? AGY_KEY_USER_UNIFIED : AGY_KEY_USER);
          if (kc) return kc;
        }
        return readDesktopFileTokenSlot(homeDir, Boolean(unified));
      },
      async read() {
        const route = resolveDesktopRoute(homeDir, { env });
        if (!route.fileOnly) {
          const kc = await readMacEntry(route.unified ? AGY_KEY_USER_UNIFIED : AGY_KEY_USER);
          if (kc) return kc;
        }
        return readDesktopFileTokenSlot(homeDir, route.unified);
      },
      async write(jsonValue, { forceUnified = null } = {}) {
        const route = resolveDesktopRoute(homeDir, { env });
        const unified = typeof forceUnified === "boolean" ? forceUnified : isUnifiedStoredJson(jsonValue);
        const targetUser = unified ? AGY_KEY_USER_UNIFIED : AGY_KEY_USER;
        if (!route.fileOnly) {
          await writeMacEntry(targetUser, jsonValue);
        }
        setUnifiedFlagFile(paths.keyringUnifiedFlag, unified);
        return syncExistingFallbackFiles(jsonValue, {
          forceDesktopFile: route.fileOnly,
          forceUnified: unified,
          throwOnForceError: route.fileOnly,
        });
      },
      async restore(snap) {
        if (!snap) return;
        const origUnified = Boolean(snap.unifiedFlagExists);
        if (snap.raw) {
          const route = resolveDesktopRoute(homeDir, { env });
          if (!route.fileOnly) {
            await writeMacEntry(origUnified ? AGY_KEY_USER_UNIFIED : AGY_KEY_USER, snap.raw);
          }
          syncExistingFallbackFiles(snap.raw, {
            forceDesktopFile: route.fileOnly,
            forceUnified: origUnified,
            throwOnForceError: false,
          });
        }
        setUnifiedFlagFile(paths.keyringUnifiedFlag, origUnified);
        if (typeof snap.desktopFlagExists === "boolean") {
          setUnifiedFlagFile(paths.desktopFileUnifiedFlag, snap.desktopFlagExists);
        }
      },
    };
  }

  if (platform === "win32") {
    return {
      where: "Windows 凭据管理器",
      stamp() {
        return computeKeyringStamp(homeDir, { env });
      },
      async snapshot() {
        const route = resolveDesktopRoute(homeDir, { env });
        const unifiedFlagExists = fs.existsSync(paths.keyringUnifiedFlag);
        const desktopFlagExists = fs.existsSync(paths.desktopFileUnifiedFlag);
        const raw = await this.read();
        return { raw, unifiedFlagExists, desktopFlagExists, route };
      },
      async readSlot(unified) {
        const route = resolveDesktopRoute(homeDir, { env });
        if (!route.fileOnly) {
          const target = unified ? WIN_CRED_TARGET_UNIFIED : WIN_CRED_TARGET;
          const resp = await callWinHelper({ op: "credRead", target }, { timeoutMs: 15_000 });
          if (!resp?.ok) {
            throw new Error(`无法读取 Windows 凭据管理器 (${resp?.error || "未知错误"})`);
          }
          if (resp.status === "OK") {
            const raw = Buffer.from(String(resp.b64 || ""), "base64").toString("utf8");
            return decodeKeyringValue(raw);
          }
        }
        try {
          return readDesktopFileTokenSlot(homeDir, Boolean(unified));
        } catch {
          return null;
        }
      },
      async read() {
        try {
          const route = resolveDesktopRoute(homeDir, { env });
          if (!route.fileOnly) {
            const target = route.unified ? WIN_CRED_TARGET_UNIFIED : WIN_CRED_TARGET;
            const resp = await callWinHelper({ op: "credRead", target }, { timeoutMs: 15_000 });
            if (!resp?.ok) {
              throw new Error(`无法读取 Windows 凭据管理器 (${resp?.error || "未知错误"})`);
            }
            if (resp.status === "OK") {
              const raw = Buffer.from(String(resp.b64 || ""), "base64").toString("utf8");
              return decodeKeyringValue(raw);
            }
          }
          // 优先检查桌面端回退文件（jetski-standalone-oauth-token*），再兜底检查 agy CLI 文件存储
          try {
            const desk = readDesktopFileTokenSlot(homeDir, route.unified);
            if (desk) return desk;
          } catch {}
          try {
            return readFileTokenSlot(homeDir, route.unified);
          } catch {
            return null;
          }
        } catch (err) {
          if (String(err?.message || "").includes("Windows 凭据管理器")) throw err;
          throw new Error(`无法读取 Windows 凭据管理器: ${err?.message || "未知错误"}`);
        }
      },
      async write(jsonValue, { forceUnified = null } = {}) {
        const route = resolveDesktopRoute(homeDir, { env });
        const fitted = route.fileOnly ? String(jsonValue || "") : fitWindowsCredentialJson(jsonValue);
        const unified = typeof forceUnified === "boolean" ? forceUnified : isUnifiedStoredJson(fitted);
        if (!route.fileOnly) {
          const target = unified ? WIN_CRED_TARGET_UNIFIED : WIN_CRED_TARGET;
          const user = unified ? AGY_KEY_USER_UNIFIED : AGY_KEY_USER;
          const b64 = Buffer.from(fitted, "utf8").toString("base64");
          const resp = await callWinHelper(
            { op: "credWrite", target, user, b64 },
            { timeoutMs: 15_000 }
          );
          if (!resp?.ok) {
            throw new Error(`写入 Windows 凭据管理器失败: ${resp?.error || "未知错误"}`);
          }
        }
        setUnifiedFlagFile(paths.keyringUnifiedFlag, unified);
        return syncExistingFallbackFiles(fitted, {
          forceDesktopFile: route.fileOnly,
          forceUnified: unified,
          throwOnForceError: route.fileOnly,
        });
      },
      async restore(snap) {
        if (!snap) return;
        const origUnified = Boolean(snap.unifiedFlagExists);
        if (snap.raw) {
          const route = resolveDesktopRoute(homeDir, { env });
          const fitted = route.fileOnly ? String(snap.raw) : fitWindowsCredentialJson(snap.raw);
          if (!route.fileOnly) {
            const target = origUnified ? WIN_CRED_TARGET_UNIFIED : WIN_CRED_TARGET;
            const user = origUnified ? AGY_KEY_USER_UNIFIED : AGY_KEY_USER;
            const b64 = Buffer.from(fitted, "utf8").toString("base64");
            await callWinHelper({ op: "credWrite", target, user, b64 }, { timeoutMs: 15_000 });
          }
          syncExistingFallbackFiles(fitted, {
            forceDesktopFile: route.fileOnly,
            forceUnified: origUnified,
            throwOnForceError: false,
          });
        }
        setUnifiedFlagFile(paths.keyringUnifiedFlag, origUnified);
        if (typeof snap.desktopFlagExists === "boolean") {
          setUnifiedFlagFile(paths.desktopFileUnifiedFlag, snap.desktopFlagExists);
        }
      },
    };
  }

  // Linux / WSL 文件回退（与 Antigravity slottedTokenStorage 文件模式对齐，同时镜像桌面回退文件）
  return {
    where: paths.legacyFile,
    stamp() {
      return computeKeyringStamp(homeDir, { env });
    },
    async snapshot() {
      const unifiedFlagExists = fs.existsSync(paths.fileUnifiedFlag);
      const desktopFlagExists = fs.existsSync(paths.desktopFileUnifiedFlag);
      const raw = await this.read();
      return { raw, unifiedFlagExists, desktopFlagExists, route: { bypass: true, fileOnly: true, unified: unifiedFlagExists } };
    },
    async readSlot(unified) {
      const cliVal = readFileTokenSlot(homeDir, Boolean(unified));
      if (cliVal) return cliVal;
      return readDesktopFileTokenSlot(homeDir, Boolean(unified));
    },
    async read() {
      const cliVal = readFileTokenSlot(homeDir);
      if (cliVal) return cliVal;
      return readDesktopFileTokenSlot(homeDir);
    },
    async write(jsonValue, { forceUnified = null } = {}) {
      const unified = typeof forceUnified === "boolean" ? forceUnified : isUnifiedStoredJson(jsonValue);
      writeFileTokenSlot(homeDir, jsonValue, { forceUnified: unified });
      const warnings = [];
      let desktopSynced = false;
      try {
        const hasDesktopFallback =
          fs.existsSync(paths.desktopLegacyFile) ||
          fs.existsSync(paths.desktopUnifiedFile) ||
          fs.existsSync(paths.desktopFileUnifiedFlag);
        if (hasDesktopFallback) {
          writeDesktopFileTokenSlot(homeDir, jsonValue, { forceUnified: unified });
          desktopSynced = true;
        }
      } catch (err) {
        warnings.push(`desktop_fallback_sync_failed:${err?.code || "err"}`);
      }
      return { desktopSynced, cliSynced: true, warnings };
    },
    async restore(snap) {
      if (!snap) return;
      const origUnified = Boolean(snap.unifiedFlagExists);
      if (snap.raw) {
        writeFileTokenSlot(homeDir, snap.raw, { forceUnified: origUnified });
        try {
          const hasDesktopFallback =
            fs.existsSync(paths.desktopLegacyFile) ||
            fs.existsSync(paths.desktopUnifiedFile) ||
            fs.existsSync(paths.desktopFileUnifiedFlag);
          if (hasDesktopFallback) {
            writeDesktopFileTokenSlot(homeDir, snap.raw, { forceUnified: origUnified });
          }
        } catch {}
      }
      setUnifiedFlagFile(paths.fileUnifiedFlag, origUnified);
      if (typeof snap.desktopFlagExists === "boolean") {
        setUnifiedFlagFile(paths.desktopFileUnifiedFlag, snap.desktopFlagExists);
      }
    },
  };
}
