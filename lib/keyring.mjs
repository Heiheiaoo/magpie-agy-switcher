// 系统钥匙串（macOS Keychain / Windows 凭据管理器 / Linux 文件兜底）安全读写。
// 严格遵循 go-keyring & Magpie 原生切号规范：
// - 只读写 go-keyring 项 (service="gemini", account="antigravity")
// - macOS 使用 `security -i` + `add-generic-password -U` 原地更新，保留 ACL，不弹权限框
// - Windows 通过无窗口 PowerShell 调用 advapi32.dll CredReadW/CredWriteW 读写通用凭据 `gemini:antigravity`（凭据走 stdin，不进命令行）
// - 不碰设备 ID（storage.json），不碰旧版 IDE 的 state.vscdb

import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";

const execFileAsync = promisify(execFile);

const AGY_KEY_SERVICE = "gemini";
const AGY_KEY_USER = "antigravity";
const WIN_CRED_TARGET = `${AGY_KEY_SERVICE}:${AGY_KEY_USER}`;
const WIN_CRED_MAX_BYTES = 2560;

const WINDOWS_CRED_TYPE_CS = `
using System;
using System.Runtime.InteropServices;
namespace MagpieAgySwitcher {
  [StructLayout(LayoutKind.Sequential)]
  public struct WIN_FILETIME {
    public uint dwLowDateTime;
    public uint dwHighDateTime;
  }
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  public struct CREDENTIAL {
    public uint Flags;
    public uint Type;
    public string TargetName;
    public string Comment;
    public WIN_FILETIME LastWritten;
    public uint CredentialBlobSize;
    public IntPtr CredentialBlob;
    public uint Persist;
    public uint AttributeCount;
    public IntPtr Attributes;
    public string TargetAlias;
    public string UserName;
  }
  public static class WinCred {
    [DllImport("advapi32.dll", EntryPoint = "CredReadW", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool CredRead(string target, uint type, uint flags, out IntPtr cred);
    [DllImport("advapi32.dll", EntryPoint = "CredWriteW", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool CredWrite(ref CREDENTIAL cred, uint flags);
    [DllImport("advapi32.dll", EntryPoint = "CredFree")]
    private static extern void CredFree(IntPtr cred);

    public static string ReadBase64(string target) {
      IntPtr p = IntPtr.Zero;
      if (!CredRead(target, 1, 0, out p)) {
        int err = Marshal.GetLastWin32Error();
        return err == 1168 ? "MISSING" : ("ERROR " + err);
      }
      try {
        var c = (CREDENTIAL)Marshal.PtrToStructure(p, typeof(CREDENTIAL));
        int size = (int)c.CredentialBlobSize;
        byte[] bytes = new byte[size > 0 ? size : 0];
        if (size > 0 && c.CredentialBlob != IntPtr.Zero) {
          Marshal.Copy(c.CredentialBlob, bytes, 0, size);
        }
        return "OK " + Convert.ToBase64String(bytes);
      } finally {
        CredFree(p);
      }
    }

    public static string WriteBase64(string target, string user, string b64) {
      byte[] bytes = string.IsNullOrEmpty(b64) ? new byte[0] : Convert.FromBase64String(b64);
      IntPtr blob = IntPtr.Zero;
      try {
        if (bytes.Length > 0) {
          blob = Marshal.AllocHGlobal(bytes.Length);
          Marshal.Copy(bytes, 0, blob, bytes.Length);
        }
        var c = new CREDENTIAL();
        c.Flags = 0;
        c.Type = 1;
        c.TargetName = target;
        c.UserName = user;
        c.CredentialBlobSize = (uint)bytes.Length;
        c.CredentialBlob = blob;
        c.Persist = 2;
        if (!CredWrite(ref c, 0)) {
          return "ERROR " + Marshal.GetLastWin32Error();
        }
        return "OK";
      } finally {
        if (blob != IntPtr.Zero) Marshal.FreeHGlobal(blob);
      }
    }
  }
}
`;

export function encodePowerShellCommand(script) {
  const normalized = String(script || "").replace(/\r?\n/g, "\r\n");
  return Buffer.from(normalized, "utf16le").toString("base64");
}

const WINDOWS_CRED_READ_SCRIPT = `$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
Add-Type -TypeDefinition @'
${WINDOWS_CRED_TYPE_CS}
'@
[MagpieAgySwitcher.WinCred]::ReadBase64('${WIN_CRED_TARGET}')
`;

const WINDOWS_CRED_WRITE_SCRIPT = `$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
Add-Type -TypeDefinition @'
${WINDOWS_CRED_TYPE_CS}
'@
$b64 = [Console]::In.ReadToEnd().Trim()
[MagpieAgySwitcher.WinCred]::WriteBase64('${WIN_CRED_TARGET}', '${AGY_KEY_USER}', $b64)
`;

const WINDOWS_CRED_READ_ENCODED = encodePowerShellCommand(WINDOWS_CRED_READ_SCRIPT);
const WINDOWS_CRED_WRITE_ENCODED = encodePowerShellCommand(WINDOWS_CRED_WRITE_SCRIPT);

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

function parseJwtEmail(idToken) {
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

  if (platform === "win32") {
    const psExe = "powershell.exe";
    const psBaseArgs = ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand"];
    const winFallbackFile = path.join(os.homedir(), ".gemini", "antigravity-cli", "antigravity-oauth-token");
    return {
      where: "Windows 凭据管理器",
      async read() {
        try {
          const { stdout } = await execFileAsync(
            psExe,
            [...psBaseArgs, WINDOWS_CRED_READ_ENCODED],
            { timeout: 15_000, maxBuffer: 1024 * 1024, windowsHide: true }
          );
          const credVal = parseWindowsCredReadOutput(stdout);
          if (credVal) return credVal;
          // 若 Windows 凭据管理器未命中，兜底只读检查 agy 文件存储
          try {
            const fileRaw = fs.readFileSync(winFallbackFile, "utf8");
            return decodeKeyringValue(fileRaw) || null;
          } catch {
            return null;
          }
        } catch (err) {
          if (String(err?.message || "").includes("Windows 凭据管理器")) throw err;
          const msg = `${err?.stderr || ""} ${err?.message || ""}`.trim();
          throw new Error(`无法读取 Windows 凭据管理器: ${msg || "未知错误"}`);
        }
      },
      async write(jsonValue) {
        const fitted = fitWindowsCredentialJson(jsonValue);
        const b64 = Buffer.from(fitted, "utf8").toString("base64");
        await new Promise((resolve, reject) => {
          const child = spawn(psExe, [...psBaseArgs, WINDOWS_CRED_WRITE_ENCODED], {
            stdio: ["pipe", "pipe", "pipe"],
            windowsHide: true,
          });
          let stdout = "";
          let stderr = "";
          const timer = setTimeout(() => {
            try { child.kill(); } catch {}
            reject(new Error("写入 Windows 凭据管理器超时"));
          }, 15_000);
          child.stdout.on("data", (d) => { stdout += d.toString("utf8"); });
          child.stderr.on("data", (d) => { stderr += d.toString("utf8"); });
          child.on("error", (err) => {
            clearTimeout(timer);
            reject(new Error(`调用 powershell 失败: ${err.message}`));
          });
          child.on("close", (code) => {
            clearTimeout(timer);
            const lines = stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
            const last = lines[lines.length - 1] || "";
            if (code !== 0 || last !== "OK") {
              const detail = last.startsWith("ERROR ")
                ? `Win32 ${last.slice(6).trim()}`
                : (stderr.trim() || last || `exit ${code}`);
              reject(new Error(`写入 Windows 凭据管理器失败: ${detail}`));
            } else {
              resolve();
            }
          });
          child.stdin.end(`${b64}\n`);
        });
        // 若本机同时存在文件存储凭据，保持同步更新避免读取冲突
        try {
          if (fs.existsSync(winFallbackFile)) {
            const tmp = `${winFallbackFile}.${process.pid}.tmp`;
            fs.writeFileSync(tmp, fitted, { mode: 0o600 });
            fs.renameSync(tmp, winFallbackFile);
          }
        } catch {}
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
