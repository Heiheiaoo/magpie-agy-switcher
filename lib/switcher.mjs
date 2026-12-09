// 安全切号引擎（仅针对 Antigravity 桌面端 & agy CLI）：
// 1. 读当前钥匙串并先写入 0600 备份；同步保留旧号续期后的 token
// 2. 检测正在运行的 Antigravity Desktop 和用户终端 agy 进程
// 3. 目标号若 token 过期，先在隔离目录通过官方 `agy usage --json` 续期
// 4. 若桌面端在运行且开启自动重启：优雅退出 -> 写入钥匙串 -> 读回校验 -> 自动重新打开 Antigravity.app
// 5. 写入或校验失败时自动回滚旧钥匙串

import { execFile } from "node:child_process";
import { promisify } from "node:util";
import fs from "node:fs";
import { buildAgyStoredJson, parseAgyStoredJson } from "./keyring.mjs";
import { refreshAccountViaAgy } from "./agy.mjs";
import { normalizeEmail } from "./store.mjs";

const execFileAsync = promisify(execFile);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function detectRunningProcesses() {
  if (process.platform !== "darwin" && process.platform !== "linux") {
    return { appRunning: false, appPids: [], agyPids: [] };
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
    return { appRunning: appPids.length > 0, appPids, agyPids };
  } catch {
    return { appRunning: false, appPids: [], agyPids: [] };
  }
}

async function quitAntigravityDesktop(timeoutMs = 9000) {
  if (process.platform !== "darwin") return false;
  try {
    await execFileAsync("osascript", ["-e", 'tell application "Antigravity" to quit'], { timeout: 5000 });
  } catch {}
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const status = await detectRunningProcesses();
    if (!status.appRunning) return true;
    await sleep(300);
  }
  return false;
}

async function reopenAntigravityDesktop() {
  if (process.platform !== "darwin") return false;
  try {
    await execFileAsync("open", ["-a", "Antigravity"], { timeout: 8000 });
    return true;
  } catch {
    return false;
  }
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

function isTokenExpiredSoon(token) {
  if (!token?.access_token) return true;
  let ts = 0;
  if (token.expiry) ts = Date.parse(token.expiry);
  else if (token.expiry_timestamp) {
    const n = Number(token.expiry_timestamp);
    ts = n > 1e12 ? n : n * 1000;
  }
  if (!Number.isFinite(ts) || ts <= 0) return true;
  return ts - Date.now() < 2 * 60_000;
}

export async function switchToAccount({
  store,
  keyring,
  accountId,
  restartDesktop,
  forceWriteOnly = false,
}) {
  const settings = store.getSettings();
  const shouldRestart = restartDesktop !== undefined ? Boolean(restartDesktop) : settings.autoRestartDesktop;
  let target = store.findAccount(accountId);
  if (!target) throw new Error("目标账号不存在");
  if (!target.token?.refresh_token) throw new Error("目标账号缺少 refresh_token，无法切换，请重新登录");

  // 1. 先读当前钥匙串，保留备份 & 把当前账号最新的 token 写回本地 store
  const currentRaw = await keyring.read();
  const currentParsed = currentRaw ? parseAgyStoredJson(currentRaw) : null;
  if (currentRaw) {
    fs.writeFileSync(store.files.keyringBackup, currentRaw, { mode: 0o600 });
    try { fs.chmodSync(store.files.keyringBackup, 0o600); } catch {}
  }
  if (currentParsed?.email && currentParsed?.refreshToken) {
    const existing = store.findAccount(currentParsed.email);
    if (existing) {
      store.patchAccount(existing.id, {
        token: {
          ...(existing.token || {}),
          ...currentParsed.obj.token,
          ...(currentParsed.obj.id_token ? { id_token: currentParsed.obj.id_token } : {}),
        },
      });
    }
  }

  // 2. 检测正在运行的进程
  const running = await detectRunningProcesses();
  if (running.agyPids.length > 0 && !forceWriteOnly) {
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
    const effectiveProxy = target.proxy || settings.globalProxy;
    const res = await refreshAccountViaAgy(target, {
      homeDir,
      agyPath: settings.agyPath,
      proxy: effectiveProxy,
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
        message: "Antigravity 桌面端正在运行：运行中的桌面端会持有旧登录并可能写回钥匙串。建议允许自动重启 Antigravity，或先手动退出桌面端后再切换。",
      };
    }
    const closed = await quitAntigravityDesktop(9000);
    if (!closed) {
      return {
        ok: false,
        blocked: "app_still_open",
        running: await detectRunningProcesses(),
        message: "尝试优雅退出 Antigravity 桌面端超时（可能存在未关闭弹窗），未修改钥匙串，请手动退出后再切换。",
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
    if (restartedApp) await reopenAntigravityDesktop();
    throw err;
  }

  // 6. 自动重新打开 Antigravity 桌面端
  let reopened = false;
  if (restartedApp) {
    reopened = await reopenAntigravityDesktop();
  }

  const now = new Date().toISOString();
  store.patchAccount(target.id, { lastSwitchedAt: now });
  store.appendHistory({
    from: currentParsed?.email || "",
    to: target.email,
    restartedApp: restartedApp && reopened,
  });

  return {
    ok: true,
    from: currentParsed?.email || "",
    to: target.email,
    restartedApp,
    reopened,
    message: restartedApp
      ? (reopened ? `已切换到 ${target.email}，并已自动重启 Antigravity 桌面端` : `已切换到 ${target.email}（请手动重新打开 Antigravity）`)
      : `已将钥匙串切换到 ${target.email}${running.appRunning ? "（桌面端仍在运行，重启后生效）" : ""}`,
  };
}
