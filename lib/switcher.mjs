// 安全切号与启动引擎（仅针对 Antigravity 桌面端 & agy CLI）：
// 1. 读当前钥匙串并先写入 0600 备份；同步保留旧号续期后的 token
// 2. 检测正在运行的 Antigravity Desktop 和用户终端 agy 进程
// 3. 目标号若 token 过期，先在隔离目录通过官方 `agy usage --json` 续期
// 4. 开启自动启动/重启时：桌面端运行中则优雅退出 -> 写入钥匙串 -> 读回校验 -> 自动启动/重新打开 Antigravity.app
// 5. 写入或校验失败时自动回滚旧钥匙串

import { execFile } from "node:child_process";
import { promisify } from "node:util";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildAgyStoredJson, parseAgyStoredJson } from "./keyring.mjs";
import { refreshAccountViaAgy } from "./agy.mjs";
import { normalizeEmail, parseDesktopLaunchArgs, writeFileAtomic } from "./store.mjs";
import { callWinHelper } from "./win-helper.mjs";

const execFileAsync = promisify(execFile);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let cachedWinDesktopPath = "";

export function isManagedHubCommand(cmdLower) {
  const s = String(cmdLower || "").toLowerCase();
  const hasHubFlag = /(?:^|\s)--hub(?:\s|$)/.test(s);
  const hasAntigravityDataDir = /(?:^|\s)--app_data_dir(?:=|\s+)(?:["']?)antigravity(?:["']?)(?:\s|$)/.test(s);
  return hasHubFlag && hasAntigravityDataDir;
}

export function isDesktopLanguageServerCommand(cmdLower) {
  const s = String(cmdLower || "").toLowerCase();
  if (!s.includes("language_server")) return false;
  if (s.includes("--persistent_mode") || s.includes("--headless")) return false;
  const hasStandalone = /(?:^|\s)--standalone(?:\s|$)/.test(s);
  const hasHubSubclient = /(?:^|\s)--subclient_type(?:=|\s+)(?:["']?)hub(?:["']?)(?:\s|$)/.test(s);
  const hasAntigravityDataDir = /(?:^|\s)--app_data_dir(?:=|\s+)(?:["']?)antigravity(?:["']?)(?:\s|$)/.test(s);
  return hasStandalone && hasHubSubclient && hasAntigravityDataDir;
}

function extractRestartDebugArgs(cmd) {
  const out = [];
  const s = String(cmd || "");
  const mPort = s.match(/(?:^|\s)(--remote-debugging-port=\d+)(?:\s|$)/);
  if (mPort) out.push(mPort[1]);
  return out;
}

export function parseWindowsProcessList(jsonOrRows, selfPid = process.pid) {
  let raw = jsonOrRows;
  if (typeof raw === "string") {
    const s = raw.trim();
    if (!s) return { appRunning: false, appPids: [], allAppPids: [], lsPids: [], hubPids: [], agyPids: [], appExePath: "" };
    try {
      raw = JSON.parse(s);
    } catch {
      return { appRunning: false, appPids: [], allAppPids: [], lsPids: [], hubPids: [], agyPids: [], appExePath: "" };
    }
  }
  const rows = Array.isArray(raw) ? raw : (raw && typeof raw === "object" ? [raw] : []);
  const appRows = [];
  const lsPids = [];
  const hubPids = [];
  const agyPids = [];
  let appExePath = "";

  for (const row of rows) {
    const pid = Number(row?.ProcessId);
    const ppid = Number(row?.ParentProcessId) || 0;
    if (!Number.isInteger(pid) || pid <= 0) continue;
    if (pid === selfPid || ppid === selfPid) continue;
    const name = String(row?.Name || "").trim().toLowerCase();
    const exe = String(row?.ExecutablePath || "").trim();
    const cmd = String(row?.CommandLine || "").trim();
    const lowerCmd = `${exe} ${cmd}`.toLowerCase();

    if (name === "antigravity.exe" && !lowerCmd.includes("antigravity manager")) {
      appRows.push({ pid, ppid, exe, lowerCmd, hasWindow: Boolean(row?.HasWindow) });
      if (!appExePath && exe && path.win32.basename(exe).toLowerCase() === "antigravity.exe") {
        appExePath = exe;
      }
      continue;
    }
    if (name.startsWith("language_server") && isDesktopLanguageServerCommand(lowerCmd)) {
      lsPids.push(pid);
      continue;
    }
    if (name === "agy.exe" && !lowerCmd.includes("--bg-updater")) {
      if (isManagedHubCommand(lowerCmd)) {
        hubPids.push(pid);
      } else {
        agyPids.push(pid);
      }
    }
  }

  const allAppSet = new Set(appRows.map((r) => r.pid));
  const windowedPids = appRows.filter((r) => r.hasWindow).map((r) => r.pid);
  const mainAppPids = windowedPids.length
    ? windowedPids
    : appRows
        .filter((r) => !r.lowerCmd.includes("--type=") && !r.lowerCmd.includes("--crashpad-handler") && !allAppSet.has(r.ppid))
        .map((r) => r.pid);
  const allAppPids = appRows.map((r) => r.pid);
  const appPids = mainAppPids.length ? mainAppPids : allAppPids;
  return { appRunning: allAppPids.length > 0, appPids, allAppPids, lsPids, hubPids, agyPids, appExePath };
}

export async function detectRunningProcesses() {
  if (process.platform === "win32") {
    try {
      const resp = await callWinHelper({ op: "detect", selfPid: process.pid }, { timeoutMs: 15_000 });
      if (!resp?.ok) return { appRunning: false, appPids: [], allAppPids: [], lsPids: [], hubPids: [], agyPids: [], appExePath: "" };
      const parsed = parseWindowsProcessList(resp.rows || [], process.pid);
      if (parsed.appExePath) cachedWinDesktopPath = parsed.appExePath;
      return parsed;
    } catch {
      return { appRunning: false, appPids: [], allAppPids: [], lsPids: [], hubPids: [], agyPids: [], appExePath: "" };
    }
  }
  if (process.platform !== "darwin" && process.platform !== "linux") {
    return { appRunning: false, appPids: [], lsPids: [], hubPids: [], agyPids: [], appExePath: "", detectedDebugArgs: [] };
  }
  try {
    const { stdout } = await execFileAsync("ps", ["-axo", "pid=,ppid=,command="], {
      timeout: 5000,
      maxBuffer: 2 * 1024 * 1024,
    });
    const appPids = [];
    const lsCandidates = [];
    const hubPids = [];
    const agyPids = [];
    const detectedDebugArgs = [];
    const selfPid = process.pid;

    for (const rawLine of stdout.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line) continue;
      const m = line.match(/^(\d+)\s+(\d+)\s+(.+)$/);
      if (!m) continue;
      const pid = Number(m[1]);
      const ppid = Number(m[2]);
      const cmd = m[3];
      if (pid === selfPid || ppid === selfPid) continue;
      const lower = cmd.toLowerCase();

      // Antigravity.app 主进程（排除 --type= 子进程、排除 Antigravity Manager.app）
      if (
        lower.includes("/antigravity.app/contents/macos/antigravity") &&
        !lower.includes("--type=")
      ) {
        appPids.push(pid);
        for (const a of extractRestartDebugArgs(cmd)) {
          if (!detectedDebugArgs.includes(a)) detectedDebugArgs.push(a);
        }
        continue;
      }

      // Antigravity.app 托管的 language_server 子进程（用于可选免重启热重载校验）
      if (
        lower.includes("/antigravity.app/contents/resources/bin/language_server") &&
        isDesktopLanguageServerCommand(lower)
      ) {
        lsCandidates.push({ pid, ppid });
        continue;
      }

      // 用户独立运行的 agy CLI（排除 --bg-updater 后台更新器、排除受托管的 --hub --app_data_dir antigravity）
      const firstToken = cmd.split(/\s+/)[0].replace(/^["']|["']$/g, "");
      const base = firstToken.split("/").pop()?.toLowerCase();
      if (base === "agy" && !lower.includes("--bg-updater")) {
        if (isManagedHubCommand(lower)) {
          hubPids.push(pid);
        } else {
          agyPids.push(pid);
        }
      }
    }
    const appPidSet = new Set(appPids);
    const lsPids = lsCandidates.filter((c) => appPidSet.has(c.ppid)).map((c) => c.pid);
    return { appRunning: appPids.length > 0, appPids, lsPids, hubPids, agyPids, appExePath: "", detectedDebugArgs };
  } catch {
    return { appRunning: false, appPids: [], lsPids: [], hubPids: [], agyPids: [], appExePath: "", detectedDebugArgs: [] };
  }
}

export async function hotReloadDesktopService({
  initialSnapshot,
  detectProcesses = detectRunningProcesses,
  killPid = (pid, sig = "SIGTERM") => process.kill(pid, sig),
  timeoutMs = 8000,
  pollIntervalMs = 300,
} = {}) {
  const initialAppPids = Array.isArray(initialSnapshot?.appPids) ? initialSnapshot.appPids : [];
  const initialLsPids = Array.isArray(initialSnapshot?.lsPids) ? initialSnapshot.lsPids : [];
  if (!initialSnapshot?.appRunning || initialAppPids.length !== 1 || initialLsPids.length !== 1) {
    return { ok: false, reason: "unsupported_topology" };
  }
  const rootPid = initialAppPids[0];
  const oldLsPid = initialLsPids[0];
  try {
    killPid(oldLsPid, "SIGTERM");
  } catch (err) {
    return { ok: false, reason: `signal_failed:${err?.code || "err"}` };
  }
  const deadline = Date.now() + Math.max(1000, Number(timeoutMs) || 8000);
  while (Date.now() < deadline) {
    await sleep(pollIntervalMs);
    const cur = await detectProcesses();
    if (!cur?.appRunning || !Array.isArray(cur.appPids) || !cur.appPids.includes(rootPid)) {
      return { ok: false, reason: "desktop_exited" };
    }
    const nextLs = Array.isArray(cur.lsPids) ? cur.lsPids : [];
    if (nextLs.length > 0 && !nextLs.includes(oldLsPid)) {
      return { ok: true, oldLsPid, newLsPids: nextLs };
    }
  }
  return { ok: false, reason: "reload_timeout" };
}

async function quitAntigravityDesktop(timeoutMs = 9000, initialSnapshot = null) {
  if (process.platform === "darwin") {
    try {
      await execFileAsync("osascript", ["-e", 'tell application "Antigravity" to quit'], { timeout: 5000 });
    } catch {}
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const status = await detectRunningProcesses();
      if (!status.appRunning) {
        // 给 LaunchServices 短暂缓冲，避免紧接着执行 `open -a Antigravity --args ...` 时参数被吞掉
        await sleep(300);
        return true;
      }
      await sleep(300);
    }
    return false;
  }

  if (process.platform === "win32") {
    const initial = initialSnapshot && initialSnapshot.appRunning ? initialSnapshot : await detectRunningProcesses();
    if (!initial.appRunning) return true;
    const targetPids = [...new Set(initial.appPids.filter((n) => Number.isInteger(n) && n > 0))];
    if (!targetPids.length) return true;

    // 阶段 1：毫秒级常驻管道发送 CloseMainWindow + 无 /F 的 taskkill 优雅关闭，1.5 秒内每 100ms 快速检测
    await callWinHelper({ op: "quit", pids: targetPids }, { timeoutMs: 4000 }).catch(() => {});
    try {
      await execFileAsync(
        "taskkill",
        targetPids.flatMap((pid) => ["/PID", String(pid)]),
        { timeout: 3000, windowsHide: true }
      );
    } catch {}

    const graceDeadline = Date.now() + Math.min(1500, Math.floor(timeoutMs * 0.3));
    while (Date.now() < graceDeadline) {
      const status = await detectRunningProcesses();
      if (!status.appRunning) {
        await sleep(200);
        return true;
      }
      await sleep(100);
    }

    // 阶段 2：Electron/Antigravity 常驻后台或托盘子进程未完全退出时，按精确 Antigravity.exe PID 清理进程树
    const still = await detectRunningProcesses();
    if (!still.appRunning) {
      await sleep(200);
      return true;
    }
    const forcePids = [...new Set([...still.appPids, ...(still.allAppPids || [])].filter((n) => Number.isInteger(n) && n > 0))];
    if (forcePids.length) {
      try {
        await execFileAsync(
          "taskkill",
          ["/T", "/F", ...forcePids.flatMap((pid) => ["/PID", String(pid)])],
          { timeout: 5000, windowsHide: true }
        );
      } catch {}
    }

    const finalDeadline = Date.now() + Math.max(3000, timeoutMs - 1200);
    while (Date.now() < finalDeadline) {
      const status = await detectRunningProcesses();
      if (!status.appRunning) {
        await sleep(200);
        return true;
      }
      await sleep(100);
    }
    return false;
  }

  return false;
}

export function findWindowsDesktopBinary(
  hintPath = "",
  env = process.env,
  home = os.homedir(),
  existsFn = (p) => fs.existsSync(p)
) {
  const getEnv = (name) => {
    const k = Object.keys(env || {}).find((x) => x.toUpperCase() === name.toUpperCase());
    return k ? String(env[k] || "") : "";
  };
  const candidates = [];
  const pushValid = (val) => {
    const s = String(val || "").trim();
    if (
      s &&
      !/[\r\n\0]/.test(s) &&
      path.win32.basename(s).toLowerCase() === "antigravity.exe" &&
      !s.toLowerCase().includes("antigravity manager") &&
      !candidates.includes(s)
    ) {
      candidates.push(s);
    }
  };
  pushValid(hintPath);

  const localAppData = getEnv("LOCALAPPDATA") || path.win32.join(home, "AppData", "Local");
  const progFiles = getEnv("ProgramFiles") || "C:\\Program Files";
  const progFilesX86 = getEnv("ProgramFiles(x86)") || "C:\\Program Files (x86)";
  pushValid(path.win32.join(localAppData, "Programs", "Antigravity", "Antigravity.exe"));
  pushValid(path.win32.join(localAppData, "Programs", "Google Antigravity", "Antigravity.exe"));
  pushValid(path.win32.join(localAppData, "Google", "Antigravity", "Antigravity.exe"));
  pushValid(path.win32.join(localAppData, "Antigravity", "Antigravity.exe"));
  pushValid(path.win32.join(progFiles, "Antigravity", "Antigravity.exe"));
  pushValid(path.win32.join(progFiles, "Google", "Antigravity", "Antigravity.exe"));
  pushValid(path.win32.join(progFilesX86, "Antigravity", "Antigravity.exe"));

  // 从 PATH 里的 Antigravity\bin 目录反推上级目录的 Antigravity.exe（支持自定义盘符安装）
  const searchPath = getEnv("PATH");
  if (searchPath) {
    for (const rawDir of searchPath.split(";")) {
      const dir = rawDir.trim().replace(/^"|"$/g, "");
      if (!dir || !/antigravity/i.test(dir)) continue;
      pushValid(path.win32.join(dir, "Antigravity.exe"));
      pushValid(path.win32.join(path.win32.dirname(dir), "Antigravity.exe"));
    }
  }

  for (const c of candidates) {
    try {
      if (existsFn(c)) return c;
    } catch {}
  }
  return "";
}

async function lookupWindowsDesktopInRegistry() {
  if (cachedWinDesktopPath && fs.existsSync(cachedWinDesktopPath)) return cachedWinDesktopPath;
  try {
    const resp = await callWinHelper({ op: "findReg" }, { timeoutMs: 6000 });
    const p = String(resp?.path || "").trim();
    if (
      resp?.ok &&
      p &&
      path.win32.basename(p).toLowerCase() === "antigravity.exe" &&
      !p.toLowerCase().includes("antigravity manager")
    ) {
      cachedWinDesktopPath = p;
      return p;
    }
  } catch {}
  return "";
}

export function buildDesktopOpenCommand(launchArgs = "", platform = process.platform, opts = {}) {
  const extra = Array.isArray(launchArgs) ? launchArgs : parseDesktopLaunchArgs(launchArgs);
  if (platform === "darwin") {
    const args = extra.length ? ["-a", "Antigravity", "--args", ...extra] : ["-a", "Antigravity"];
    return { cmd: "open", args, detached: false };
  }
  if (platform === "win32") {
    const exe = opts.desktopPath || findWindowsDesktopBinary(opts.hintPath, opts.env, opts.home, opts.existsFn);
    if (!exe) return null;
    return { cmd: exe, args: extra, detached: true };
  }
  return null;
}

async function reopenAntigravityDesktop(launchArgs = "", hintPath = "") {
  let resolvedHint = hintPath || cachedWinDesktopPath;
  if (process.platform === "win32" && !findWindowsDesktopBinary(resolvedHint)) {
    resolvedHint = await lookupWindowsDesktopInRegistry();
  }
  const spec = buildDesktopOpenCommand(launchArgs, process.platform, { hintPath: resolvedHint });
  if (!spec) return false;
  if (process.platform === "win32") {
    cachedWinDesktopPath = spec.cmd;
    try {
      const resp = await callWinHelper({ op: "launch", exe: spec.cmd, args: spec.args }, { timeoutMs: 8000 });
      return Boolean(resp?.ok);
    } catch {
      return false;
    }
  }
  try {
    await execFileAsync(spec.cmd, spec.args, { timeout: 8000 });
    return true;
  } catch {
    return false;
  }
}

export function resolveActiveAccountEmail(activeState, accounts = []) {
  if (activeState?.email) return activeState.email;
  const rt = String(activeState?.parsed?.refreshToken || "").trim();
  if (rt) {
    const hit = (accounts || []).find((a) => String(a?.token?.refresh_token || "").trim() === rt);
    if (hit?.email) return hit.email;
  }
  return "";
}

export async function getActiveKeyringState(keyring) {
  try {
    const raw = await keyring.read();
    if (!raw) return { email: "", parsed: null, error: "" };
    const parsed = parseAgyStoredJson(raw);
    return { email: parsed?.email || "", parsed, error: "" };
  } catch (err) {
    return { email: "", parsed: null, error: err?.message || "读取钥匙串失败" };
  }
}

function tokenExpiryMs(token) {
  if (!token?.access_token) return 0;
  let ts = 0;
  if (token.expiry) ts = Date.parse(token.expiry);
  else if (token.expiry_timestamp) {
    const n = Number(token.expiry_timestamp);
    ts = n > 1e12 ? n : n * 1000;
  }
  return Number.isFinite(ts) && ts > 0 ? ts : 0;
}

function isTokenExpiredSoon(token) {
  const ts = tokenExpiryMs(token);
  if (!ts) return true;
  return ts - Date.now() < 2 * 60_000;
}

export async function switchToAccount({
  store,
  keyring,
  accountId,
  restartDesktop,
  forceWriteOnly = false,
  detectProcesses = detectRunningProcesses,
  quitDesktop = quitAntigravityDesktop,
  openDesktop = reopenAntigravityDesktop,
  reloadService = hotReloadDesktopService,
}) {
  const startedAt = Date.now();
  const diag = [];
  const logDiag = (step, detail = "") => {
    const dt = Date.now() - startedAt;
    diag.push(`+${dt}ms ${step}${detail ? ` ${detail}` : ""}`.slice(0, 240));
  };

  const settings = store.getSettings();
  const shouldRestart = restartDesktop !== undefined ? Boolean(restartDesktop) : settings.autoRestartDesktop;
  const configuredLaunchArgs = parseDesktopLaunchArgs(settings.desktopLaunchArgs);
  const wantHotReload = Boolean(settings.hotReloadService) && process.platform === "darwin" && !forceWriteOnly;
  let target = store.findAccount(accountId);
  if (!target) throw new Error("目标账号不存在");
  if (!target.token?.refresh_token) throw new Error("目标账号缺少 refresh_token，无法切换，请重新登录");

  // 1. 先快照当前钥匙串与标记文件状态，原子写入 0600 备份；仅在 refresh_token 与槽位类型均一致且更鲜时回写本地 store
  const prevSnapshot = typeof keyring.snapshot === "function" ? await keyring.snapshot() : null;
  const currentRaw = prevSnapshot ? prevSnapshot.raw : await keyring.read();
  const currentParsed = currentRaw ? parseAgyStoredJson(currentRaw) : null;
  const currentSlot = prevSnapshot ? (prevSnapshot.unifiedFlagExists ? "unified" : "legacy") : (currentParsed?.unified ? "unified" : "legacy");
  logDiag("read_current", `slot=${currentSlot} fileOnly=${prevSnapshot?.route?.fileOnly ? 1 : 0} present=${Boolean(currentRaw)}`);
  if (currentRaw) {
    writeFileAtomic(store.files.keyringBackup, currentRaw, 0o600);
  }
  const sameAccount = Boolean(
    (currentParsed?.email && normalizeEmail(currentParsed.email) === normalizeEmail(target.email)) ||
    (currentParsed?.refreshToken && currentParsed.refreshToken === target.token.refresh_token)
  );
  if (currentParsed?.email && currentParsed?.refreshToken) {
    const existing = store.findAccount(currentParsed.email);
    const sameRefresh =
      !existing?.token?.refresh_token ||
      (existing.token.refresh_token === currentParsed.refreshToken &&
        Boolean(existing.token.unified) === Boolean(currentParsed.unified));
    if (existing && sameRefresh && tokenExpiryMs(currentParsed.obj.token) >= tokenExpiryMs(existing.token)) {
      const patched = store.patchAccount(existing.id, {
        token: {
          ...(existing.token || {}),
          ...currentParsed.obj.token,
          ...(currentParsed.obj.id_token ? { id_token: currentParsed.obj.id_token } : {}),
          ...(currentParsed.writerId ? { writer_id: currentParsed.writerId } : {}),
          ...(currentParsed.scope ? { scope: currentParsed.scope } : {}),
          unified: Boolean(currentParsed.unified),
        },
      });
      if (patched && existing.id === target.id) {
        target = patched;
      }
    }
  }

  // 2. 检测正在运行的进程（当前账号且 refresh_token 与槽位类型均未变化时允许重复启动，不被终端 agy 误拦截）
  const running = await detectProcesses();
  const launchArgs = configuredLaunchArgs.length
    ? configuredLaunchArgs
    : (Array.isArray(running.detectedDebugArgs) ? running.detectedDebugArgs : []);
  logDiag(
    "detect",
    `app=${running.appRunning ? 1 : 0} ls=${running.lsPids?.length || 0} hub=${running.hubPids?.length || 0} agy=${running.agyPids?.length || 0}`
  );
  const sameRefreshInKeyring = Boolean(
    sameAccount &&
    currentParsed?.refreshToken &&
    currentParsed.refreshToken === target.token.refresh_token &&
    Boolean(currentParsed.unified) === Boolean(target.token?.unified)
  );
  if (running.agyPids.length > 0 && !forceWriteOnly && !sameRefreshInKeyring) {
    logDiag("blocked", "agy_running");
    return {
      ok: false,
      blocked: "agy_running",
      running,
      diag,
      message: `检测到正在运行的 agy CLI 进程（PID: ${running.agyPids.join(", ")}），请先退出终端里的 agy 再切号，以免运行中的进程写回旧账号。`,
    };
  }

  // 3. 目标账号若 access_token 已过期，先通过官方 `agy usage --json` 在隔离目录续期（不碰钥匙串）
  if (isTokenExpiredSoon(target.token)) {
    logDiag("renew", "start");
    const homeDir = store.homePathOf(target.homeId);
    const res = await refreshAccountViaAgy(target, {
      homeDir,
      agyPath: settings.agyPath,
      checkCredits: false,
      checkTier: false,
    });
    if (res.renewedToken?.obj?.token?.access_token) {
      target = store.patchAccount(target.id, {
        token: {
          ...(target.token || {}),
          ...res.renewedToken.obj.token,
          refresh_token: res.renewedToken.obj.token.refresh_token || target.token?.refresh_token || "",
          ...(res.renewedToken.obj.id_token ? { id_token: res.renewedToken.obj.id_token } : {}),
          ...(res.renewedToken.writerId ? { writer_id: res.renewedToken.writerId } : {}),
          ...(res.renewedToken.scope ? { scope: res.renewedToken.scope } : {}),
          unified: Boolean(res.renewedToken.unified),
        },
        ...(res.ok ? { quota: res.quota } : {}),
      });
      logDiag("renew", `ok slot=${res.renewedToken.unified ? "unified" : "legacy"}`);
    } else if (!res.ok && res.quota?.status === "expired") {
      logDiag("renew", "expired");
      throw new Error(`${target.email} 的登录凭据已失效（invalid_grant），请重新登录`);
    } else {
      logDiag("renew", `skip status=${res.quota?.status || "unknown"}`);
    }
  }

  // 4. 若 Antigravity 桌面端正在运行：按设置决定热重载、优雅退出或提醒用户确认
  const canTryHotReload = Boolean(
    wantHotReload &&
    shouldRestart &&
    running.appRunning &&
    Array.isArray(running.appPids) &&
    running.appPids.length === 1 &&
    Array.isArray(running.lsPids) &&
    running.lsPids.length === 1
  );
  let restartedApp = false;
  if (running.appRunning && !forceWriteOnly && !canTryHotReload) {
    if (!shouldRestart) {
      logDiag("blocked", "app_running");
      return {
        ok: false,
        blocked: "app_running",
        running,
        diag,
        message: sameAccount
          ? "Antigravity 桌面端正在运行：建议自动重启 Antigravity 以重新加载当前账号，或仅写入钥匙串后手动重启。"
          : "Antigravity 桌面端正在运行：运行中的桌面端会持有旧登录并可能写回钥匙串。建议允许自动重启 Antigravity，或先手动退出桌面端后再切换。",
      };
    }
    const closed = await quitDesktop(9000, running);
    logDiag("quit_desktop", `ok=${closed ? 1 : 0}`);
    if (!closed) {
      return {
        ok: false,
        blocked: "app_still_open",
        running: await detectProcesses(),
        diag,
        message: sameAccount
          ? "尝试优雅退出 Antigravity 桌面端超时（可能存在未关闭弹窗），未修改钥匙串，请手动退出后再启动。"
          : "尝试优雅退出 Antigravity 桌面端超时（可能存在未关闭弹窗），未修改钥匙串，请手动退出后再切换。",
      };
    }
    restartedApp = true;
  }

  // 5. 写入目标账号到系统钥匙串（写入 unified 时保留客户端自有 writer_id / scope）并读回校验；失败精确回滚原槽位与标记文件
  const targetUnified = Boolean(target.token?.unified);
  let existingUnifiedRaw = null;
  if (targetUnified) {
    if (typeof keyring.readSlot === "function") {
      try { existingUnifiedRaw = await keyring.readSlot(true); } catch {}
    } else if (currentParsed?.unified) {
      existingUnifiedRaw = currentRaw;
    }
  }
  const payload = buildAgyStoredJson(target, {
    existingRaw: existingUnifiedRaw,
    forceSlot: targetUnified,
  });
  let rolledBack = false;
  const rollback = async () => {
    if (rolledBack) return;
    rolledBack = true;
    try {
      if (prevSnapshot && typeof keyring.restore === "function") {
        await keyring.restore(prevSnapshot);
        logDiag("rollback", `restored_slot=${prevSnapshot.unifiedFlagExists ? "unified" : "legacy"}`);
      } else if (currentRaw) {
        await keyring.write(currentRaw);
        logDiag("rollback", "restored_raw");
      }
    } catch (rbErr) {
      logDiag("rollback", `failed:${rbErr?.code || "err"}`);
    }
  };

  try {
    const writeMeta = await keyring.write(payload, { forceUnified: targetUnified });
    if (writeMeta?.warnings?.length) {
      logDiag("write_warn", writeMeta.warnings.join(","));
    }
    const verifyRaw = await keyring.read();
    const verify = parseAgyStoredJson(verifyRaw);
    const matched = Boolean(
      verify &&
      normalizeEmail(verify.email) === normalizeEmail(target.email) &&
      verify.refreshToken === target.token.refresh_token &&
      Boolean(verify.unified) === targetUnified
    );
    logDiag("write_verify", `slot=${targetUnified ? "unified" : "legacy"} bytes=${Buffer.byteLength(payload, "utf8")} matched=${matched ? 1 : 0}`);
    if (!matched) {
      throw new Error("钥匙串写后校验不一致，已自动回滚为原账号");
    }
  } catch (err) {
    await rollback();
    if (restartedApp) await openDesktop(launchArgs, running.appExePath || "");
    throw err;
  }

  // 6. 可选免重启热重载 language_server；失败自动回退为优雅重启桌面端
  let hotReloaded = false;
  let reopened = false;
  if (canTryHotReload) {
    const hr = await reloadService({ initialSnapshot: running, detectProcesses });
    logDiag("hot_reload", hr?.ok ? `ok newLs=${(hr.newLsPids || []).join(",")}` : `fallback:${hr?.reason || "fail"}`);
    if (hr?.ok) {
      hotReloaded = true;
    } else {
      const closed = await quitDesktop(9000, running);
      logDiag("quit_desktop", `fallback_ok=${closed ? 1 : 0}`);
      if (closed) {
        restartedApp = true;
        reopened = await openDesktop(launchArgs, running.appExePath || "");
        logDiag("open_desktop", `ok=${reopened ? 1 : 0}`);
      } else {
        logDiag("open_desktop", "manual_restart_needed");
      }
    }
  } else {
    const shouldLaunchDesktop = !forceWriteOnly && shouldRestart;
    if (restartedApp || shouldLaunchDesktop) {
      reopened = await openDesktop(launchArgs, running.appExePath || "");
      logDiag("open_desktop", `ok=${reopened ? 1 : 0} args=${launchArgs.length}`);
    }
  }
  const launchedApp = !hotReloaded && !restartedApp && reopened;

  const now = new Date().toISOString();
  store.patchAccount(target.id, { lastSwitchedAt: now });
  store.appendHistory({
    from: currentParsed?.email || "",
    to: target.email,
    restartedApp: restartedApp && reopened,
    launchedApp,
    hotReloaded,
    targetSlot: targetUnified ? "unified" : "legacy",
    diag,
  });

  let message;
  if (hotReloaded) {
    message = sameAccount
      ? `已保留窗口热重载 ${target.email} 的 Antigravity 后台服务`
      : `已切换到 ${target.email}，并保留窗口热重载了后台服务`;
  } else if (restartedApp) {
    if (reopened) {
      message = sameAccount
        ? `已使用 ${target.email} 重新启动 Antigravity 桌面端`
        : `已切换到 ${target.email}，并已自动重启 Antigravity 桌面端`;
    } else {
      message = sameAccount
        ? `已重新写入 ${target.email} 凭据（请手动重新打开 Antigravity）`
        : `已切换到 ${target.email}（请手动重新打开 Antigravity）`;
    }
  } else if (launchedApp) {
    message = sameAccount
      ? `已使用 ${target.email} 启动 Antigravity 桌面端`
      : `已切换到 ${target.email}，并已启动 Antigravity 桌面端`;
  } else {
    message = sameAccount
      ? `已重新写入当前账号 ${target.email} 到钥匙串${running.appRunning ? "（桌面端仍在运行，重启后生效）" : ""}`
      : `已将钥匙串切换到 ${target.email}${running.appRunning ? "（桌面端仍在运行，重启后生效）" : ""}`;
  }

  return {
    ok: true,
    sameAccount,
    from: currentParsed?.email || "",
    to: target.email,
    restartedApp,
    launchedApp,
    hotReloaded,
    reopened,
    launchArgs,
    diag,
    message,
  };
}
