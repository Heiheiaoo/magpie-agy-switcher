// 100% 官方 agy CLI 封装：
// - 查额度只跑 `agy usage --json`
// - 查 AI 积分只跑 `agy -p /credits --output-format json`
// - 查 PRO/ULTRA/FREE 档位只做 `agy acp` 的 `initialize + session/new + session/close` 握手（不发任何 prompt）
// - 登录只跑 `agy acp --login`
// 绝不私自拿 token 直调 Google Code Assist 内部接口！

import { spawn, execFile } from "node:child_process";
import { promisify } from "node:util";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { randomBytes } from "node:crypto";
import { buildAgyStoredJson, parseAgyStoredJson } from "./keyring.mjs";
import { normalizeTier } from "./store.mjs";

const execFileAsync = promisify(execFile);

export const TIER_MAP = {
  "g1-ultra-tier": "ULTRA",
  "g1-pro-tier": "PRO",
  "free-tier": "FREE",
  "standard-tier": "FREE",
  "legacy-tier": "FREE",
};

export function findAgyBinary(customPath) {
  const candidates = [
    customPath,
    process.env.AGY_PATH,
    path.join(os.homedir(), ".local", "bin", "agy"),
    "/opt/homebrew/bin/agy",
    "/usr/local/bin/agy",
    path.join(os.homedir(), ".local", "share", "magpie-agy-cli", "agy"),
  ].filter(Boolean);

  for (const c of candidates) {
    try {
      fs.accessSync(c, fs.constants.X_OK);
      return c;
    } catch {}
  }
  return "agy";
}

export async function getAgyVersion(customPath) {
  const bin = findAgyBinary(customPath);
  try {
    const { stdout } = await execFileAsync(bin, ["--version"], {
      timeout: 8000,
      env: { ...process.env, AGY_CLI_DISABLE_AUTO_UPDATE: "true" },
    });
    const m = String(stdout || "").match(/(\d+\.\d+\.\d+)/);
    return { bin, version: m ? m[1] : String(stdout || "").trim(), ok: true };
  } catch (err) {
    return { bin, version: "", ok: false, error: err?.message || "未找到 agy CLI" };
  }
}

export function tokenFileInHome(homeDir) {
  return path.join(homeDir, ".gemini", "antigravity-cli", "antigravity-oauth-token");
}

export function writeAccountTokenToHome(homeDir, account) {
  const file = tokenFileInHome(homeDir);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const content = buildAgyStoredJson(account);
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, content, { mode: 0o600 });
  try { fs.chmodSync(tmp, 0o600); } catch {}
  fs.renameSync(tmp, file);
  return file;
}

export function readAccountTokenFromHome(homeDir) {
  const file = tokenFileInHome(homeDir);
  try {
    const raw = fs.readFileSync(file, "utf8");
    return parseAgyStoredJson(raw);
  } catch {
    return null;
  }
}

export function buildIsolatedEnv(homeDir, proxy) {
  const env = {
    ...process.env,
    HOME: homeDir,
    ...(process.platform === "win32" ? { USERPROFILE: homeDir } : {}),
    // 强制 agy 使用隔离 home 下的文件凭据，绝不触碰或污染系统钥匙串
    SSH_CONNECTION: "127.0.0.1 0 127.0.0.1 0",
    AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1",
    AGY_CLI_DISABLE_AUTO_UPDATE: "true",
  };
  // 去掉可能干扰 Google 账号登录的 API Key 环境变量
  for (const k of ["GEMINI_API_KEY", "GOOGLE_API_KEY", "AGY_ADC_AUTH", "GOOGLE_GENAI_USE_VERTEXAI"]) {
    delete env[k];
  }
  const cleanProxy = String(proxy || "").trim();
  if (cleanProxy === "direct") {
    for (const k of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy"]) {
      delete env[k];
    }
  } else if (cleanProxy) {
    env.HTTP_PROXY = cleanProxy;
    env.HTTPS_PROXY = cleanProxy;
    env.ALL_PROXY = cleanProxy;
    env.http_proxy = cleanProxy;
    env.https_proxy = cleanProxy;
    env.all_proxy = cleanProxy;
  }
  return env;
}

function stripDiagnostics(text) {
  return String(text || "")
    .split(/\r?\n/)
    .filter((line) => !/^\s*[IWEF]\d{4}\s+\d{2}:\d{2}:\d{2}\.\d+\s+\d+\s+[^\]]+\]/.test(line))
    .join("\n")
    .trim();
}

function extractFirstJson(text) {
  const cleaned = stripDiagnostics(text);
  const start = cleaned.indexOf("{");
  if (start < 0) return null;
  const end = cleaned.lastIndexOf("}");
  if (end <= start) return null;
  try {
    return JSON.parse(cleaned.slice(start, end + 1));
  } catch {
    return null;
  }
}

export function classifyAgyError(text) {
  const s = String(text || "");
  if (/This service has been disabled in this account for violation of Terms of Service/i.test(s)) {
    return { status: "forbidden", message: "账号已被 Google 停用（Terms of Service 403）" };
  }
  if (/valid license of this product|\(#3501\)/i.test(s)) {
    return { status: "forbidden", message: "无 Antigravity 许可（403 #3501）" };
  }
  if (/verification required|verify your account|VALIDATION_REQUIRED/i.test(s)) {
    const urlMatch = s.match(/https:\/\/(?:accounts\.google\.com|support\.google\.com|myaccount\.google\.com)[^\s"'<>]+/);
    return {
      status: "verification",
      message: "需要完成 Google 账号验证",
      verifyUrl: urlMatch ? urlMatch[0] : "",
    };
  }
  if (/not currently available in your location|unsupported (?:country|region)/i.test(s)) {
    return { status: "region", message: "当前地区不可用（请检查代理节点地区）" };
  }
  if (/invalid_grant|authentication expired|please log back in|UNAUTHENTICATED|not logged in/i.test(s)) {
    return { status: "expired", message: "登录凭据已失效，请重新登录" };
  }
  if (/timeout|timed out|deadline exceeded/i.test(s)) {
    return { status: "error", message: "agy 查询超时（请检查网络或代理）" };
  }
  const last = stripDiagnostics(s).split(/\r?\n/).filter(Boolean).at(-1) || "刷新失败";
  return { status: "error", message: last.slice(0, 240) };
}

function normalizeResetTime(raw) {
  if (!raw || typeof raw !== "string") return null;
  const t = Date.parse(raw);
  if (!Number.isFinite(t) || t <= 86400_000) return null; // 1970-01-01 表示已重置
  return new Date(t).toISOString();
}

export function parseAgyUsageJson(json) {
  const groups = json?.command?.data?.groups;
  if (!Array.isArray(groups) || groups.length === 0) {
    throw new Error("agy usage 未返回配额分组数据");
  }
  const result = {
    gemini5h: null,
    geminiWeekly: null,
    claude5h: null,
    claudeWeekly: null,
    groups: [],
  };

  for (const g of groups) {
    const gName = String(g?.name || "");
    const gLower = gName.toLowerCase();
    const isGemini = gLower.includes("gemini");
    const isClaude = gLower.includes("claude") || gLower.includes("3p") || gLower.includes("gpt");
    const buckets = Array.isArray(g?.buckets) ? g.buckets : [];

    const mappedBuckets = [];
    for (const b of buckets) {
      const id = String(b?.id || "").toLowerCase();
      const win = String(b?.window || "").toLowerCase();
      const frac = typeof b?.remaining_fraction === "number" ? b.remaining_fraction : null;
      const remaining = frac === null ? null : Math.max(0, Math.min(100, Math.round(frac * 100)));
      const resetTime = normalizeResetTime(b?.reset_time);
      const entry = {
        id: b?.id || "",
        window: win,
        remaining,
        remainingFraction: frac,
        resetTime,
      };
      mappedBuckets.push(entry);

      if (id === "gemini-5h" || (isGemini && win === "5h")) {
        result.gemini5h = entry;
      } else if (id === "gemini-weekly" || (isGemini && (win === "weekly" || win === "7d"))) {
        result.geminiWeekly = entry;
      } else if (id === "3p-5h" || (isClaude && win === "5h")) {
        result.claude5h = entry;
      } else if (id === "3p-weekly" || (isClaude && (win === "weekly" || win === "7d"))) {
        result.claudeWeekly = entry;
      }
    }
    result.groups.push({ name: gName, description: g?.description || "", buckets: mappedBuckets });
  }
  return result;
}

function runCommand(bin, args, { env, cwd, timeoutMs = 45_000 }) {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, {
      cwd: cwd || os.tmpdir(),
      env,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    let done = false;
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      try { child.kill("SIGKILL"); } catch {}
      reject(new Error(`timeout after ${Math.round(timeoutMs / 1000)}s`));
    }, timeoutMs);
    child.stdout.on("data", (d) => {
      if (stdout.length < 512 * 1024) stdout += d.toString("utf8");
    });
    child.stderr.on("data", (d) => {
      if (stderr.length < 256 * 1024) stderr += d.toString("utf8");
    });
    child.on("error", (err) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

// 轻量官方 agy acp 握手：仅读 _meta.antigravity.tier.id，不发任何模型 prompt
export async function probeTierViaAcp({ bin, env, timeoutMs = 25_000 }) {
  const workspace = await fsp.mkdtemp(path.join(os.tmpdir(), "magpie-agy-tier-"));
  let child = null;
  let timer = null;
  try {
    return await new Promise((resolve) => {
      let settled = false;
      const finish = (val) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try { child?.stdin?.end(); } catch {}
        try { child?.kill("SIGTERM"); } catch {}
        resolve(val);
      };
      timer = setTimeout(() => finish({ rawTier: "", tier: "UNKNOWN" }), timeoutMs);

      child = spawn(bin, ["acp", "--disable-telemetry"], {
        cwd: workspace,
        env,
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      });

      let buf = "";
      let nextId = 1;
      const pending = new Map();

      const sendReq = (method, params) => {
        const id = nextId++;
        const msg = JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n";
        return new Promise((res, rej) => {
          pending.set(id, { res, rej });
          try {
            child.stdin.write(msg);
          } catch (e) {
            pending.delete(id);
            rej(e);
          }
        });
      };

      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk) => {
        buf += chunk;
        let idx;
        while ((idx = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, idx).trim();
          buf = buf.slice(idx + 1);
          if (!line.startsWith("{")) continue;
          let msg;
          try { msg = JSON.parse(line); } catch { continue; }
          if (msg.id !== undefined && pending.has(msg.id)) {
            const p = pending.get(msg.id);
            pending.delete(msg.id);
            if (msg.error) p.rej(new Error(msg.error.message || "ACP error"));
            else p.res(msg.result);
          }
        }
      });

      child.on("error", () => finish({ rawTier: "", tier: "UNKNOWN" }));
      child.on("close", () => finish({ rawTier: "", tier: "UNKNOWN" }));

      (async () => {
        try {
          const init = await sendReq("initialize", {
            protocolVersion: 1,
            clientInfo: { name: "magpie-agy-switcher", version: "0.1.0" },
            clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
          });
          const session = await sendReq("session/new", { cwd: workspace, mcpServers: [] });
          const rawTier = String(session?._meta?.antigravity?.tier?.id || "").trim();
          const tier = TIER_MAP[rawTier] || normalizeTier(rawTier);
          const caps = init?.agentCapabilities || {};
          if (session?.sessionId && (caps.sessionCapabilities?.close || caps.session_capabilities?.close)) {
            await sendReq("session/close", { sessionId: session.sessionId }).catch(() => {});
          }
          finish({ rawTier, tier });
        } catch {
          finish({ rawTier: "", tier: "UNKNOWN" });
        }
      })();
    });
  } finally {
    await fsp.rm(workspace, { recursive: true, force: true }).catch(() => {});
  }
}

// 智能档位复查判断：仅在档位未知或配额窗口结构与已记录档位矛盾时，才补跑一次 `agy acp` 握手
// （实测 PRO/ULTRA 账号均有 5h / Claude 窗口，FREE 账号仅剩 Gemini 周窗口）
export function shouldProbeTierSmart(account, parsed) {
  const curTier = String(account?.tier || "UNKNOWN").toUpperCase();
  const has5h = Boolean(parsed?.gemini5h || parsed?.claude5h);
  const hasClaude = Boolean(parsed?.claude5h || parsed?.claudeWeekly);
  if (!curTier || curTier === "UNKNOWN") return true;
  if ((curTier === "PRO" || curTier === "ULTRA") && !has5h && !hasClaude) return true;
  if (curTier === "FREE" && (has5h || hasClaude)) return true;
  return false;
}

export async function refreshAccountViaAgy(account, {
  homeDir,
  agyPath,
  proxy,
  checkCredits = true,
  checkTier = true,
  tierMode = "",
} = {}) {
  const bin = findAgyBinary(agyPath);
  writeAccountTokenToHome(homeDir, account);
  const env = buildIsolatedEnv(homeDir, proxy);
  const now = new Date().toISOString();

  // 1. 主配额查询：官方 `agy usage --json`
  let usageRun;
  try {
    usageRun = await runCommand(bin, ["usage", "--json"], { env, timeoutMs: 45_000 });
  } catch (err) {
    const info = classifyAgyError(err?.message || "");
    return {
      ok: false,
      quota: {
        ...(account.quota || {}),
        status: info.status,
        error: info.message,
        verifyUrl: info.verifyUrl || "",
        refreshedAt: now,
      },
      renewedToken: readAccountTokenFromHome(homeDir),
    };
  }

  const combined = `${usageRun.stdout}\n${usageRun.stderr}`;
  const usageJson = extractFirstJson(usageRun.stdout);
  if (!usageJson || usageJson.status === "ERROR" || !usageJson?.command?.data?.groups) {
    const info = classifyAgyError(usageJson?.response || usageJson?.error || combined);
    return {
      ok: false,
      quota: {
        ...(account.quota || {}),
        status: info.status,
        error: info.message,
        verifyUrl: info.verifyUrl || "",
        refreshedAt: now,
      },
      renewedToken: readAccountTokenFromHome(homeDir),
    };
  }

  let parsed;
  try {
    parsed = parseAgyUsageJson(usageJson);
  } catch (err) {
    return {
      ok: false,
      quota: {
        ...(account.quota || {}),
        status: "error",
        error: err.message,
        refreshedAt: now,
      },
      renewedToken: readAccountTokenFromHome(homeDir),
    };
  }

  // 2. 可选：官方 `agy -p /credits --output-format json` 读取 AI 积分
  let credits = account.quota?.credits ?? null;
  if (checkCredits) {
    try {
      const cr = await runCommand(
        bin,
        ["-p", "/credits", "--output-format", "json", "--print-timeout", "12s"],
        { env, timeoutMs: 18_000 }
      );
      const cj = extractFirstJson(cr.stdout);
      if (typeof cj?.command?.data?.remaining_credits === "number") {
        credits = cj.command.data.remaining_credits;
      }
    } catch {}
  }

  // 3. 可选：官方 `agy acp` 握手读取 PRO/ULTRA/FREE 真实档位（无 prompt，不激活 5h 倒计时）
  const effectiveTierMode =
    tierMode === "smart" || tierMode === "always" || tierMode === "never"
      ? tierMode
      : (checkTier ? "always" : "never");
  const needTierProbe =
    effectiveTierMode === "always" ||
    (effectiveTierMode === "smart" && shouldProbeTierSmart(account, parsed));

  let rawTier = account.rawTier || "";
  let tier = account.tier || "UNKNOWN";
  if (needTierProbe) {
    const probed = await probeTierViaAcp({ bin, env, timeoutMs: 20_000 });
    if (probed.rawTier) {
      rawTier = probed.rawTier;
      tier = probed.tier;
    }
  }

  // 读回 agy 顺带续期后的最新 token
  const renewedToken = readAccountTokenFromHome(homeDir);

  return {
    ok: true,
    tier,
    rawTier,
    tierChecked: needTierProbe,
    renewedToken,
    quota: {
      gemini5h: parsed.gemini5h,
      geminiWeekly: parsed.geminiWeekly,
      claude5h: parsed.claude5h,
      claudeWeekly: parsed.claudeWeekly,
      groups: parsed.groups,
      credits,
      status: "ok",
      error: "",
      verifyUrl: "",
      refreshedAt: now,
    },
  };
}

// ---- 官方 `agy acp --login` 交互登录会话管理 ------------------------------------

const loginSessions = new Map();
const GOOGLE_URL_RE = /https:\/\/accounts\.google\.com\/[^\s"'<>]+/;

export async function startAgyLogin({ homeDir, agyPath, proxy } = {}) {
  // 清理过期登录会话
  const now = Date.now();
  for (const [id, sess] of loginSessions) {
    if (now - sess.createdAt > 15 * 60_000) {
      try { sess.child.kill("SIGTERM"); } catch {}
      loginSessions.delete(id);
    }
  }

  const bin = findAgyBinary(agyPath);
  const env = buildIsolatedEnv(homeDir, proxy);
  const sessionId = `login_${randomBytes(6).toString("hex")}`;

  return new Promise((resolve, reject) => {
    const child = spawn(bin, ["acp", "--login"], {
      cwd: os.tmpdir(),
      env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });

    let out = "";
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { child.kill("SIGTERM"); } catch {}
      reject(new Error("等待 agy 打印 Google 登录链接超时"));
    }, 25_000);

    const onData = (chunk) => {
      out += chunk.toString("utf8");
      if (!settled) {
        const m = GOOGLE_URL_RE.exec(out);
        if (m) {
          settled = true;
          clearTimeout(timer);
          loginSessions.set(sessionId, {
            id: sessionId,
            child,
            homeDir,
            createdAt: Date.now(),
            exited: false,
            exitCode: null,
            output: () => out,
          });
          resolve({ sessionId, url: m[0] });
        }
      }
    };

    child.stdout.on("data", onData);
    child.stderr.on("data", onData);
    child.on("error", (err) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(new Error(`启动 agy 登录失败: ${err.message}`));
      }
    });
    child.on("close", (code) => {
      const s = loginSessions.get(sessionId);
      if (s) {
        s.exited = true;
        s.exitCode = code;
      }
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(new Error(`agy 登录进程提前退出 (${code}): ${stripDiagnostics(out).slice(-200)}`));
      }
    });
  });
}

export async function finishAgyLogin(sessionId, codeOrUrl) {
  const sess = loginSessions.get(sessionId);
  if (!sess) throw new Error("登录会话不存在或已过期，请重新点击登录");

  const input = String(codeOrUrl || "").trim();
  if (!input) throw new Error("请输入 Google 登录完成后页面上的授权码或完整回调链接");

  return new Promise((resolve, reject) => {
    let settled = false;
    const done = (err, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      loginSessions.delete(sessionId);
      if (err) reject(err);
      else resolve(val);
    };

    const timer = setTimeout(() => {
      try { sess.child.kill("SIGTERM"); } catch {}
      done(new Error("等待 agy 完成授权超时（45秒），请检查网络或代理"));
    }, 45_000);

    const onClose = (code) => {
      const stored = readAccountTokenFromHome(sess.homeDir);
      if (stored && stored.refreshToken) {
        done(null, stored);
      } else {
        done(new Error(`登录未完成（exit ${code}）: ${stripDiagnostics(sess.output()).slice(-240)}`));
      }
    };

    if (sess.exited) {
      onClose(sess.exitCode);
      return;
    }
    sess.child.once("close", onClose);
    try {
      sess.child.stdin.write(input + "\n");
      sess.child.stdin.end();
    } catch (err) {
      done(new Error(`提交授权码失败: ${err.message}`));
    }
  });
}

export function cancelAgyLogin(sessionId) {
  const sess = loginSessions.get(sessionId);
  if (!sess) return;
  try { sess.child.kill("SIGTERM"); } catch {}
  loginSessions.delete(sessionId);
}
