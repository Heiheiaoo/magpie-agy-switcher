// 安全切号与启动引擎（仅针对 Antigravity 桌面端 & agy CLI）：
// 1. 读当前钥匙串并先写入 0600 备份；同步保留旧号续期后的 token
// 2. 检测正在运行的 Antigravity Desktop 和用户终端 agy 进程
// 3. 目标号若 token 过期，先在隔离目录通过官方 `agy usage --json` 续期
// 4. 开启自动启动/重启时：桌面端运行中则优雅退出 -> 写入钥匙串 -> 读回校验 -> 自动启动/重新打开 Antigravity.app
// 5. 写入或校验失败时自动回滚旧钥匙串

import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildAgyStoredJson, parseAgyStoredJson, encodePowerShellCommand } from "./keyring.mjs";
import { refreshAccountViaAgy } from "./agy.mjs";
import { normalizeEmail, parseDesktopLaunchArgs } from "./store.mjs";

const execFileAsync = promisify(execFile);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const WINDOWS_DETECT_SCRIPT = `$ErrorActionPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$list = @(Get-CimInstance Win32_Process | Where-Object { $_.Name -ieq 'Antigravity.exe' -or $_.Name -ieq 'agy.exe' } | Select-Object ProcessId,ParentProcessId,Name,ExecutablePath,CommandLine)
if ($list.Count -eq 0) { '[]' } else { $list | ConvertTo-Json -Compress }
`;

const WINDOWS_QUIT_SCRIPT = `$ErrorActionPreference = 'SilentlyContinue'
$procs = @(Get-Process -Name 'Antigravity' -ErrorAction SilentlyContinue)
foreach ($p in $procs) {
  if ($p.MainWindowHandle -ne 0) { [void]$p.CloseMainWindow() }
}
`;

const WINDOWS_DETECT_ENCODED = encodePowerShellCommand(WINDOWS_DETECT_SCRIPT);
const WINDOWS_QUIT_ENCODED = encodePowerShellCommand(WINDOWS_QUIT_SCRIPT);

export function parseWindowsProcessList(jsonText, selfPid = process.pid) {
  const s = String(jsonText || "").trim();
  if (!s) return { appRunning: false, appPids: [], agyPids: [], appExePath: "" };
  let raw;
  try {
    raw = JSON.parse(s);
  } catch {
    return { appRunning: false, appPids: [], agyPids: [], appExePath: "" };
  }
  const rows = Array.isArray(raw) ? raw : (raw && typeof raw === "object" ? [raw] : []);
  const appPids = [];
  const agyPids = [];
  let appExePath = "";

  for (const row of rows) {
    const pid = Number(row?.ProcessId);
    const ppid = Number(row?.ParentProcessId);
    if (!Number.isInteger(pid) || pid <= 0) continue;
    if (pid === selfPid || ppid === selfPid) continue;
    const name = String(row?.Name || "").trim().toLowerCase();
    const exe = String(row?.ExecutablePath || "").trim();
    const cmd = String(row?.CommandLine || "").trim();
    const lowerCmd = `${exe} ${cmd}`.toLowerCase();

    if (name === "antigravity.exe" && !lowerCmd.includes("antigravity manager") && !lowerCmd.includes("--type=")) {
      appPids.push(pid);
      if (!appExePath && exe && path.win32.basename(exe).toLowerCase() === "antigravity.exe") {
        appExePath = exe;
      }
      continue;
    }
    if (name === "agy.exe" && !lowerCmd.includes("--bg-updater")) {
      agyPids.push(pid);
    }
  }
  return { appRunning: appPids.length > 0, appPids, agyPids, appExePath };
}

export async function detectRunningProcesses() {
  if (process.platform === "win32") {
    try {
      const { stdout } = await execFileAsync(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-EncodedCommand", WINDOWS_DETECT_ENCODED],
        { timeout: 6000, maxBuffer: 2 * 1024 * 1024, windowsHide: true }
      );
      return parseWindowsProcessList(stdout, process.pid);
    } catch {
      return { appRunning: false, appPids: [], agyPids: [], appExePath: "" };
    }
  }
  if (process.platform !== "darwin" && process.platform !== "linux") {
    return { appRunning: false, appPids: [], agyPids: [], appExePath: "" };
  }
  try {
    const { stdout } = await execFileAsync("ps", ["-axo", "pid=,ppid=,command="], {
      timeout: 5000,
      maxBuffer: 2 * 1024 * 1024,
    });
    const appPids = [];
    const agyPids = [];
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
        continue;
      }

      // 用户独立运行的 agy CLI（排除 --bg-updater 后台更新器、排除我们自己或其他隔离 home 的进程）
      const firstToken = cmd.split(/\s+/)[0].replace(/^["']|["']$/g, "");
      const base = firstToken.split("/").pop()?.toLowerCase();
      if (base === "agy" && !lower.includes("--bg-updater")) {
        agyPids.push(pid);
      }
    }
    return { appRunning: appPids.length > 0, appPids, agyPids, appExePath: "" };
  } catch {
    return { appRunning: false, appPids: [], agyPids: [], appExePath: "" };
  }
}

async function quitAntigravityDesktop(timeoutMs = 9000) {
  if (process.platform === "darwin") {
    try {
      await execFileAsync("osascript", ["-e", 'tell application "Antigravity" to quit'], { timeout: 5000 });
    } catch {}
  } else if (process.platform === "win32") {
    try {
      await execFileAsync(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-EncodedCommand", WINDOWS_QUIT_ENCODED],
        { timeout: 6000, windowsHide: true }
      );
    } catch {}
  } else {
    return false;
  }
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const status = await detectRunningProcesses();
    if (!status.appRunning) {
      // 给系统窗口管理短暂缓冲，避免紧接着重新拉起时参数丢失
      await sleep(300);
      return true;
    }
    await sleep(300);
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
  const cleanHint = String(hintPath || "").trim();
  if (
    cleanHint &&
    !/[\r\n\0]/.test(cleanHint) &&
    path.win32.basename(cleanHint).toLowerCase() === "antigravity.exe" &&
    !cleanHint.toLowerCase().includes("antigravity manager")
  ) {
    candidates.push(cleanHint);
  }
  const localAppData = getEnv("LOCALAPPDATA") || path.win32.join(home, "AppData", "Local");
  const progFiles = getEnv("ProgramFiles") || "C:\\Program Files";
  const progFilesX86 = getEnv("ProgramFiles(x86)") || "C:\\Program Files (x86)";
  candidates.push(
    path.win32.join(localAppData, "Programs", "Antigravity", "Antigravity.exe"),
    path.win32.join(localAppData, "Antigravity", "Antigravity.exe"),
    path.win32.join(progFiles, "Antigravity", "Antigravity.exe"),
    path.win32.join(progFilesX86, "Antigravity", "Antigravity.exe")
  );
  for (const c of candidates) {
    try {
      if (existsFn(c)) return c;
    } catch {}
  }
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
  const spec = buildDesktopOpenCommand(launchArgs, process.platform, { hintPath });
  if (!spec) return false;
  if (spec.detached) {
    return new Promise((resolve) => {
      let settled = false;
      const done = (ok) => {
        if (settled) return;
        settled = true;
        resolve(ok);
      };
      try {
        const child = spawn(spec.cmd, spec.args, {
          detached: true,
          stdio: "ignore",
          windowsHide: false,
        });
        child.once("error", () => done(false));
        child.once("spawn", () => {
          try { child.unref(); } catch {}
          done(true);
        });
      } catch {
        done(false);
      }
    });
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
}) {
  const settings = store.getSettings();
  const shouldRestart = restartDesktop !== undefined ? Boolean(restartDesktop) : settings.autoRestartDesktop;
  const launchArgs = parseDesktopLaunchArgs(settings.desktopLaunchArgs);
  let target = store.findAccount(accountId);
  if (!target) throw new Error("目标账号不存在");
  if (!target.token?.refresh_token) throw new Error("目标账号缺少 refresh_token，无法切换，请重新登录");

  // 1. 先读当前钥匙串，保留备份 & 仅在 refresh_token 一致且钥匙串令牌更新时回写到本地 store
  const currentRaw = await keyring.read();
  const currentParsed = currentRaw ? parseAgyStoredJson(currentRaw) : null;
  if (currentRaw) {
    fs.writeFileSync(store.files.keyringBackup, currentRaw, { mode: 0o600 });
    try { fs.chmodSync(store.files.keyringBackup, 0o600); } catch {}
  }
  const sameAccount = Boolean(
    (currentParsed?.email && normalizeEmail(currentParsed.email) === normalizeEmail(target.email)) ||
    (currentParsed?.refreshToken && currentParsed.refreshToken === target.token.refresh_token)
  );
  if (currentParsed?.email && currentParsed?.refreshToken) {
    const existing = store.findAccount(currentParsed.email);
    const sameRefresh = !existing?.token?.refresh_token || existing.token.refresh_token === currentParsed.refreshToken;
    if (existing && sameRefresh && tokenExpiryMs(currentParsed.obj.token) >= tokenExpiryMs(existing.token)) {
      const patched = store.patchAccount(existing.id, {
        token: {
          ...(existing.token || {}),
          ...currentParsed.obj.token,
          ...(currentParsed.obj.id_token ? { id_token: currentParsed.obj.id_token } : {}),
        },
      });
      if (patched && existing.id === target.id) {
        target = patched;
      }
    }
  }

  // 2. 检测正在运行的进程（当前账号且 refresh_token 未变化时允许重复启动，不被终端 agy 误拦截）
  const running = await detectProcesses();
  const sameRefreshInKeyring = Boolean(
    sameAccount && currentParsed?.refreshToken && currentParsed.refreshToken === target.token.refresh_token
  );
  if (running.agyPids.length > 0 && !forceWriteOnly && !sameRefreshInKeyring) {
    return {
      ok: false,
      blocked: "agy_running",
      running,
      message: `检测到正在运行的 agy CLI 进程（PID: ${running.agyPids.join(", ")}），请先退出终端里的 agy 再切号，以免运行中的进程写回旧账号。`,
    };
  }

  // 3. 目标账号若 access_token 已过期，先通过官方 `agy usage --json` 在隔离目录续期（不碰钥匙串）
  if (isTokenExpiredSoon(target.token)) {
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
          ...(res.renewedToken.obj.id_token ? { id_token: res.renewedToken.obj.id_token } : {}),
        },
        ...(res.ok ? { quota: res.quota } : {}),
      });
    } else if (!res.ok && res.quota?.status === "expired") {
      throw new Error(`${target.email} 的登录凭据已失效（invalid_grant），请重新登录`);
    }
  }

  // 4. 若 Antigravity 桌面端正在运行：按设置优雅退出或提醒用户确认
  let restartedApp = false;
  if (running.appRunning && !forceWriteOnly) {
    if (!shouldRestart) {
      return {
        ok: false,
        blocked: "app_running",
        running,
        message: sameAccount
          ? "Antigravity 桌面端正在运行：建议自动重启 Antigravity 以重新加载当前账号，或仅写入钥匙串后手动重启。"
          : "Antigravity 桌面端正在运行：运行中的桌面端会持有旧登录并可能写回钥匙串。建议允许自动重启 Antigravity，或先手动退出桌面端后再切换。",
      };
    }
    const closed = await quitDesktop(9000);
    if (!closed) {
      return {
        ok: false,
        blocked: "app_still_open",
        running: await detectProcesses(),
        message: sameAccount
          ? "尝试优雅退出 Antigravity 桌面端超时（可能存在未关闭弹窗），未修改钥匙串，请手动退出后再启动。"
          : "尝试优雅退出 Antigravity 桌面端超时（可能存在未关闭弹窗），未修改钥匙串，请手动退出后再切换。",
      };
    }
    restartedApp = true;
  }

  // 5. 写入目标账号到系统钥匙串并读回校验；失败自动回滚
  const payload = buildAgyStoredJson(target);
  const rollback = async () => {
    if (!currentRaw) return;
    try { await keyring.write(currentRaw); } catch {}
  };

  try {
    await keyring.write(payload);
    const verifyRaw = await keyring.read();
    const verify = parseAgyStoredJson(verifyRaw);
    if (
      !verify ||
      normalizeEmail(verify.email) !== normalizeEmail(target.email) ||
      verify.refreshToken !== target.token.refresh_token
    ) {
      await rollback();
      throw new Error("钥匙串写后校验不一致，已自动回滚为原账号");
    }
  } catch (err) {
    await rollback();
    if (restartedApp) await openDesktop(launchArgs, running.appExePath || "");
    throw err;
  }

  // 6. 自动启动或重新打开 Antigravity 桌面端
  let reopened = false;
  const shouldLaunchDesktop = !forceWriteOnly && shouldRestart;
  if (restartedApp || shouldLaunchDesktop) {
    reopened = await openDesktop(launchArgs, running.appExePath || "");
  }
  const launchedApp = !restartedApp && reopened;

  const now = new Date().toISOString();
  store.patchAccount(target.id, { lastSwitchedAt: now });
  store.appendHistory({
    from: currentParsed?.email || "",
    to: target.email,
    restartedApp: restartedApp && reopened,
    launchedApp,
  });

  let message;
  if (restartedApp) {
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
    reopened,
    launchArgs,
    message,
  };
}
