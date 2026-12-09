// 系统钥匙串（macOS Keychain / Linux Secret Service / 文件兜底）安全读写。
// 严格遵循 Magpie 原生切号规范：
// - 只读写 go-keyring 项 (service="gemini", account="antigravity")
// - macOS 使用 `security -i` + `add-generic-password -U` 原地更新，保留 ACL，不弹权限框
// - 不碰设备 ID（storage.json），不碰旧版 IDE 的 state.vscdb

import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";

const execFileAsync = promisify(execFile);

export const AGY_KEY_SERVICE = "gemini";
export const AGY_KEY_USER = "antigravity";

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

export function parseJwtEmail(idToken) {
  if (!idToken || typeof idToken !== "string") return "";
  const parts = idToken.split(".");
  if (parts.length < 2) return "";
  try {
    const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
    return typeof payload?.email === "string" ? payload.email.trim() : "";
  } catch {
    return "";
  }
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
    };
  } catch {
    return null;
  }
}

export function buildAgyStoredJson(account) {
  const tok = account?.token || {};
  let expiry = String(tok.expiry || "").trim();
  if (!expiry && tok.expiry_timestamp) {
    const ts = Number(tok.expiry_timestamp);
    if (Number.isFinite(ts) && ts > 0) {
      expiry = new Date(ts > 1e12 ? ts : ts * 1000).toISOString();
    }
  }
  if (!expiry) expiry = "2000-01-01T00:00:00Z";

  const payload = {
    auth_method: "consumer",
    ...(account.email ? { id_token_email: account.email } : {}),
    ...(tok.id_token ? { id_token: tok.id_token } : {}),
    token: {
      access_token: String(tok.access_token || ""),
      token_type: String(tok.token_type || "Bearer"),
      refresh_token: String(tok.refresh_token || ""),
      expiry,
      ...(Number.isFinite(Number(tok.expires_in)) ? { expires_in: Number(tok.expires_in) } : {}),
    },
  };
  return JSON.stringify(payload);
}

export function createSystemKeyring() {
  const platform = process.platform;

  if (platform === "darwin") {
    return {
      where: "macOS 钥匙串",
      async read() {
        try {
          const { stdout } = await execFileAsync(
            "security",
            ["find-generic-password", "-s", AGY_KEY_SERVICE, "-a", AGY_KEY_USER, "-w"],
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
      },
      async write(jsonValue) {
        const enc = encodeKeyringValue(jsonValue);
        const line = `add-generic-password -U -s '${AGY_KEY_SERVICE}' -a '${AGY_KEY_USER}' -w '${enc}'\n`;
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
      },
    };
  }

  // Linux / WSL 文件回退
  const fallbackFile = path.join(os.homedir(), ".gemini", "antigravity-cli", "antigravity-oauth-token");
  return {
    where: fallbackFile,
    async read() {
      try {
        return decodeKeyringValue(fs.readFileSync(fallbackFile, "utf8"));
      } catch (err) {
        if (err?.code === "ENOENT") return null;
        throw err;
      }
    },
    async write(jsonValue) {
      fs.mkdirSync(path.dirname(fallbackFile), { recursive: true, mode: 0o700 });
      const tmp = `${fallbackFile}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, jsonValue, { mode: 0o600 });
      fs.renameSync(tmp, fallbackFile);
    },
  };
}
