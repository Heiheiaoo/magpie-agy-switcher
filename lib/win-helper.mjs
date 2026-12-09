// Windows 常驻无窗口 PowerShell 辅助管道：
// - 启动时仅执行一次 Add-Type 编译（~1s），后续凭据读写、进程检测、优雅关闭与 Start-Process 拉起均降为毫秒级（1-20ms）
// - 全部参数与凭据严格经 stdin JSON 传递，永不进入命令行参数，零 shell 拼接
// - 非 Windows 平台永不启动；进程退出或服务关闭时自动清理

import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

function resolvePowerShellExe() {
  const root = process.env.SystemRoot || process.env.WINDIR;
  if (root) {
    const full = path.win32.join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    try {
      if (fs.existsSync(full)) return full;
    } catch {}
  }
  return "powershell.exe";
}

export function encodePowerShellCommand(script) {
  const normalized = String(script || "").replace(/\r?\n/g, "\r\n");
  return Buffer.from(normalized, "utf16le").toString("base64");
}

const WIN_WORKER_CS = `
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

const WIN_WORKER_SCRIPT = `$ErrorActionPreference = 'Stop'
$utf8NoBom = New-Object System.Text.UTF8Encoding $false
[Console]::InputEncoding = $utf8NoBom
[Console]::OutputEncoding = $utf8NoBom
Add-Type -TypeDefinition @'
${WIN_WORKER_CS}
'@

function Send-Resp($obj) {
  $json = $obj | ConvertTo-Json -Compress -Depth 6
  [Console]::Out.WriteLine($json)
  [Console]::Out.Flush()
}

while ($true) {
  $line = [Console]::In.ReadLine()
  if ($null -eq $line) { break }
  $line = $line.Trim()
  if (-not $line) { continue }
  $req = $null
  try {
    $req = $line | ConvertFrom-Json
  } catch {
    Send-Resp @{ id = ''; ok = $false; error = 'invalid json' }
    continue
  }
  $id = [string]$req.id
  $op = [string]$req.op
  try {
    if ($op -eq 'credRead') {
      $r = [MagpieAgySwitcher.WinCred]::ReadBase64([string]$req.target)
      if ($r -eq 'MISSING') {
        Send-Resp @{ id = $id; ok = $true; status = 'MISSING' }
      } elseif ($r.StartsWith('OK ')) {
        Send-Resp @{ id = $id; ok = $true; status = 'OK'; b64 = $r.Substring(3) }
      } else {
        Send-Resp @{ id = $id; ok = $false; error = $r }
      }
    } elseif ($op -eq 'credWrite') {
      $r = [MagpieAgySwitcher.WinCred]::WriteBase64([string]$req.target, [string]$req.user, [string]$req.b64)
      if ($r -eq 'OK') {
        Send-Resp @{ id = $id; ok = $true }
      } else {
        Send-Resp @{ id = $id; ok = $false; error = $r }
      }
    } elseif ($op -eq 'detect') {
      $agProcs = @([System.Diagnostics.Process]::GetProcessesByName('Antigravity'))
      $agyProcs = @([System.Diagnostics.Process]::GetProcessesByName('agy'))
      $rows = New-Object System.Collections.ArrayList
      foreach ($p in $agProcs) {
        try {
          $exe = ''
          $hasWin = $false
          try { $exe = [string]$p.MainModule.FileName } catch {}
          try { $hasWin = ($p.MainWindowHandle -ne [IntPtr]::Zero) } catch {}
          [void]$rows.Add(@{
            ProcessId = $p.Id
            ParentProcessId = 0
            Name = 'Antigravity.exe'
            ExecutablePath = $exe
            CommandLine = ''
            HasWindow = $hasWin
          })
        } finally {
          try { $p.Dispose() } catch {}
        }
      }
      if ($agyProcs.Count -gt 0) {
        $idFilter = (@($agyProcs | ForEach-Object { "ProcessId=$($_.Id)" }) -join ' OR ')
        $cimList = @()
        try { $cimList = @(Get-CimInstance Win32_Process -Filter $idFilter -ErrorAction SilentlyContinue) } catch {}
        $byId = @{}
        foreach ($c in $cimList) { $byId[[int]$c.ProcessId] = $c }
        foreach ($p in $agyProcs) {
          try {
            $c = $byId[$p.Id]
            [void]$rows.Add(@{
              ProcessId = $p.Id
              ParentProcessId = if ($c) { [int]$c.ParentProcessId } else { 0 }
              Name = 'agy.exe'
              ExecutablePath = if ($c) { [string]$c.ExecutablePath } else { '' }
              CommandLine = if ($c) { [string]$c.CommandLine } else { '' }
              HasWindow = $false
            })
          } finally {
            try { $p.Dispose() } catch {}
          }
        }
      }
      Send-Resp @{ id = $id; ok = $true; rows = [object[]]$rows.ToArray() }
    } elseif ($op -eq 'quit') {
      $ids = @($req.pids | ForEach-Object { [int]$_ })
      foreach ($pidVal in $ids) {
        $p = $null
        try {
          $p = [System.Diagnostics.Process]::GetProcessById($pidVal)
          if ($p -and $p.MainWindowHandle -ne [IntPtr]::Zero) { [void]$p.CloseMainWindow() }
        } catch {} finally {
          if ($p) { try { $p.Dispose() } catch {} }
        }
      }
      Send-Resp @{ id = $id; ok = $true }
    } elseif ($op -eq 'launch') {
      $exe = [string]$req.exe
      if (-not $exe -or -not (Test-Path -LiteralPath $exe)) { throw 'Antigravity.exe not found' }
      $wd = [System.IO.Path]::GetDirectoryName($exe)
      $rawArgs = @($req.args | Where-Object { $_ -ne $null -and [string]$_ -ne '' })
      if ($rawArgs.Count -gt 0) {
        $quoted = @($rawArgs | ForEach-Object {
          $s = [string]$_
          if ($s -match '[\\s"]') { '"' + (($s -replace '(\\\\*)\\"', '$1$1\\"') -replace '(\\\\+)$', '$1$1') + '"' } else { $s }
        })
        Start-Process -FilePath $exe -WorkingDirectory $wd -ArgumentList $quoted
      } else {
        Start-Process -FilePath $exe -WorkingDirectory $wd
      }
      Send-Resp @{ id = $id; ok = $true }
    } elseif ($op -eq 'findReg') {
      $roots = @(
        'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*',
        'HKLM:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*',
        'HKLM:\\Software\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*'
      )
      $found = ''
      $items = @()
      try { $items = @(Get-ItemProperty $roots -ErrorAction SilentlyContinue) } catch {}
      foreach ($item in $items) {
        $dn = [string]$item.DisplayName
        if (-not $dn -or $dn -notmatch 'Antigravity' -or $dn -match 'Manager') { continue }
        $cands = @()
        if ($item.InstallLocation) { $cands += (Join-Path ([string]$item.InstallLocation).Trim('"') 'Antigravity.exe') }
        if ($item.DisplayIcon) {
          $ic = ([string]$item.DisplayIcon).Split(',')[0].Trim().Trim('"')
          if ($ic -match 'Antigravity\\.exe$') { $cands += $ic }
        }
        foreach ($c in $cands) {
          if ($c -and (Test-Path -LiteralPath $c)) { $found = $c; break }
        }
        if ($found) { break }
      }
      Send-Resp @{ id = $id; ok = $true; path = $found }
    } else {
      Send-Resp @{ id = $id; ok = $false; error = "unknown op: $op" }
    }
  } catch {
    Send-Resp @{ id = $id; ok = $false; error = $_.Exception.Message }
  }
}
`;

const WIN_WORKER_ENCODED = encodePowerShellCommand(WIN_WORKER_SCRIPT);

let worker = null;
let workerBuf = "";
let nextReqId = 1;
let queue = Promise.resolve();
let activePending = null;
let exitHookInstalled = false;

function resetWorker(reason) {
  const cur = worker;
  worker = null;
  workerBuf = "";
  if (activePending) {
    const p = activePending;
    activePending = null;
    clearTimeout(p.timer);
    p.reject(new Error(reason || "Windows PowerShell 辅助进程已退出"));
  }
  if (cur) {
    try { cur.stdin?.end(); } catch {}
    try { cur.kill(); } catch {}
  }
}

function ensureWorker() {
  if (worker && !worker.killed && worker.exitCode === null) return worker;
  const child = spawn(
    resolvePowerShellExe(),
    ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", WIN_WORKER_ENCODED],
    { stdio: ["pipe", "pipe", "pipe"], windowsHide: true }
  );
  try { child.unref(); } catch {}
  worker = child;
  workerBuf = "";

  let stderrTail = "";
  child.stderr.on("data", (d) => {
    stderrTail = (stderrTail + d.toString("utf8")).slice(-512);
  });

  child.stdout.on("data", (d) => {
    workerBuf += d.toString("utf8");
    let nl;
    while ((nl = workerBuf.indexOf("\n")) >= 0) {
      const line = workerBuf.slice(0, nl).trim();
      workerBuf = workerBuf.slice(nl + 1);
      if (!line || !line.startsWith("{")) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      if (activePending && String(msg.id || "") === activePending.id) {
        const p = activePending;
        activePending = null;
        clearTimeout(p.timer);
        p.resolve(msg);
      }
    }
  });

  child.on("error", (err) => {
    if (worker === child) resetWorker(`启动 powershell.exe 失败: ${err.message}`);
  });
  child.on("close", (code) => {
    if (worker === child) resetWorker(`powershell.exe 退出 (${code})${stderrTail ? `: ${stderrTail.trim()}` : ""}`);
  });

  if (!exitHookInstalled) {
    exitHookInstalled = true;
    process.once("exit", () => closeWinHelper());
  }
  return child;
}

export function callWinHelper(payload, { timeoutMs = 15_000 } = {}) {
  const run = () =>
    new Promise((resolve, reject) => {
      let child;
      try {
        child = ensureWorker();
      } catch (err) {
        reject(err);
        return;
      }
      const id = String(nextReqId++);
      const timer = setTimeout(() => {
        if (activePending && activePending.id === id) {
          resetWorker(`Windows 辅助调用超时 (${payload.op})`);
        }
      }, timeoutMs);
      activePending = { id, resolve, reject, timer };
      try {
        child.stdin.write(JSON.stringify({ ...payload, id }) + "\n", "utf8");
      } catch (err) {
        resetWorker(`写入 PowerShell 管道失败: ${err.message}`);
      }
    });

  const result = queue.then(run, run);
  queue = result.catch(() => {});
  return result;
}

export function warmWinHelper() {
  if (process.platform !== "win32") return;
  try {
    ensureWorker();
  } catch {}
}

export function closeWinHelper() {
  resetWorker("helper closed");
}
