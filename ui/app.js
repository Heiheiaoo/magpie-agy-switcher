// AGY v4 — 原创 Magpie 原生无框双行轻顶栏 + 极紧凑 3 列卡片（全面兼容 sandbox="allow-scripts"）
(() => {
  const SESSION_KEY =
    document.querySelector('meta[name="agy-switcher-key"]')?.getAttribute("content") || "";
  const params = new URLSearchParams(location.search);

  const prefStore = (() => {
    const mem = new Map();
    return {
      get(key) {
        try { return localStorage.getItem(key); }
        catch { return mem.has(key) ? mem.get(key) : null; }
      },
      set(key, val) {
        const s = String(val);
        mem.set(key, s);
        try { localStorage.setItem(key, s); } catch {}
      },
    };
  })();

  let keyAccepted = false;
  function reloadForFreshKey() {
    const url = new URL(location.href);
    if (url.searchParams.has("reauth") && !keyAccepted) return false;
    url.searchParams.set("reauth", String(Date.now()));
    location.replace(url.href);
    return true;
  }

  const initTheme = params.get("theme");
  if (initTheme === "dark" || initTheme === "light") {
    document.documentElement.dataset.theme = initTheme;
  }
  const encodedTokens = params.get("tokens");
  if (encodedTokens) {
    try {
      const bin = atob(encodedTokens);
      const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
      const tokens = JSON.parse(new TextDecoder().decode(bytes));
      for (const [k, v] of Object.entries(tokens)) {
        if (typeof v !== "string" || !v.trim()) continue;
        document.documentElement.style.setProperty(k.startsWith("--") ? k : `--${k}`, v);
      }
    } catch {}
  }

  if (!("switch" in HTMLInputElement.prototype)) {
    document.documentElement.classList.add("no-native-switch");
  }

  const savedView = prefStore.get("agysw.view");
  const rawPageSize = prefStore.get("agysw.pageSize");
  const savedPageSize = rawPageSize === null ? NaN : Number(rawPageSize);
  const ui = {
    state: null,
    search: "",
    view: savedView === "list" ? "list" : "grid",
    tierFilter: "ALL",
    groupId: "ALL",
    sortBy: prefStore.get("agysw.sortBy") || "composite",
    sortAsc: prefStore.get("agysw.sortAsc") === "1",
    page: 1,
    pageSize: [12, 24, 48, 0].includes(savedPageSize) ? savedPageSize : 12,
    privacyMask: false,
    selected: new Set(),
    refreshingIds: new Set(),
    verifyingIds: new Set(),
    usedVerifyUrls: new Set(),
    copiedVerifyAt: new Map(),
    detailAccountId: "",
    recycleSearch: "",
    switchingId: "",
    patrol: null,
    refreshDraft: { fromSelected: false, scope: "all", skipAbnormal: false, mode: prefStore.get("agysw.refreshMode") === "always" ? "always" : "smart" },
    exportTargetIds: [],
    exportFromRecycleBin: false,
    editingId: "",
    loginSession: null,
    settingsStrategyDraft: "smart",
    stateVersion: 0,
  };

  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

  function esc(str) {
    return String(str ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function maskEmail(email) {
    if (!ui.privacyMask) return email;
    const [local, domain] = String(email || "").split("@");
    if (!domain) return "***";
    return `${local.slice(0, Math.min(3, local.length))}***@${domain}`;
  }

  function fmtShortTime(iso) {
    if (!iso) return "—";
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return "—";
    const p = (n) => String(n).padStart(2, "0");
    return `${p(d.getMonth() + 1)}/${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
  }

  function fmtDateTime(iso) {
    if (!iso) return "未记录";
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return "未记录";
    const p = (n) => String(n).padStart(2, "0");
    return `${d.getFullYear()}/${p(d.getMonth() + 1)}/${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
  }

  function fmtBytes(bytes) {
    const n = Number(bytes) || 0;
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
    if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
    return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  }

  function isLocalResetProjectionEnabled() {
    return Boolean(ui.state?.settings?.autoRefreshEnabled);
  }

  function resolveBucketState(acc, bucket) {
    const rawPct = bucket && typeof bucket.remaining === "number" ? bucket.remaining : null;
    if (rawPct === null) return { pct: null, rawPct: null, estimated: false, resetTime: null };
    const resetTime = bucket?.resetTime || null;
    if (
      isLocalResetProjectionEnabled() &&
      !acc?.active &&
      !isAbnormal(acc) &&
      rawPct < 100 &&
      resetTime
    ) {
      const resetMs = Date.parse(resetTime);
      const switchedMs = acc?.lastSwitchedAt ? Date.parse(acc.lastSwitchedAt) : 0;
      if (
        Number.isFinite(resetMs) &&
        resetMs > 86400_000 &&
        Date.now() >= resetMs &&
        (!Number.isFinite(switchedMs) || switchedMs <= resetMs)
      ) {
        return { pct: 100, rawPct, estimated: true, resetTime };
      }
    }
    return { pct: rawPct, rawPct, estimated: false, resetTime };
  }

  function bucketRemaining(acc, key) {
    return resolveBucketState(acc, acc?.quota?.[key]).pct;
  }

  function tierRank(tier) {
    if (tier === "ULTRA") return 4;
    if (tier === "PRO") return 3;
    if (tier === "FREE") return 2;
    return 1;
  }

  function compositeScore(acc) {
    const q = acc.quota || {};
    if (q.status && q.status !== "ok") return -2;
    const keys = ["gemini5h", "geminiWeekly", "claude5h", "claudeWeekly"];
    let total = 0;
    let count = 0;
    for (const k of keys) {
      const v = bucketRemaining(acc, k);
      if (v !== null) {
        total += v;
        count++;
      }
    }
    if (count === 0) return -1;
    // 按 4 窗口总剩余配额（缺省窗口按 0 算）为主，同分时 ULTRA > PRO > FREE
    return total * 10 + tierRank(acc.tier);
  }

  function bucketSortScore(acc, key) {
    if (isAbnormal(acc)) return -2;
    const v = bucketRemaining(acc, key);
    return v === null ? -1 : v;
  }

  function isAbnormal(acc) {
    return Boolean(acc.quota?.status && acc.quota.status !== "ok");
  }

  function tierLabel(tier) {
    if (tier === "ULTRA") return "ULTRA";
    if (tier === "PRO") return "PRO";
    if (tier === "FREE") return "FREE";
    return "未知";
  }

  function tierCls(tier) {
    if (tier === "ULTRA") return "ultra";
    if (tier === "PRO") return "pro";
    if (tier === "FREE") return "free";
    return "unknown";
  }

  let lastLiveMsg = "";
  function toast(msg, kind = "info") {
    const live = $("#live-status");
    if (live) {
      let announce = String(msg || "");
      if (announce && announce === lastLiveMsg) announce += "\u00A0";
      lastLiveMsg = announce;
      live.textContent = announce;
    }
    const host = $("#toast-host");
    const el = document.createElement("div");
    el.className = `toast ${kind}`;
    el.textContent = msg;
    host.appendChild(el);
    setTimeout(() => el.remove(), 3600);
  }

  async function api(path, { method = "GET", body } = {}) {
    const rel = String(path || "").replace(/^\/+/, "");
    const res = await fetch(rel, {
      method,
      headers: {
        "x-agy-switcher-key": SESSION_KEY,
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    if (res.status === 401 && reloadForFreshKey()) return new Promise(() => {});
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `请求失败 (${res.status})`);
    keyAccepted = true;
    return data;
  }

  async function copyText(text) {
    const val = String(text || "");
    if (!val) return false;
    try {
      await navigator.clipboard.writeText(val);
      return true;
    } catch {
      const prevFocus = document.activeElement;
      const ta = document.createElement("textarea");
      ta.value = val;
      ta.setAttribute("readonly", "");
      ta.style.cssText = "position:fixed;inset-block-start:0;opacity:0";
      document.body.appendChild(ta);
      ta.select();
      try {
        return document.execCommand("copy");
      } catch {
        return false;
      } finally {
        ta.remove();
        if (prevFocus && typeof prevFocus.focus === "function") {
          try { prevFocus.focus({ preventScroll: true }); } catch {}
        }
      }
    }
  }

  async function openExternalUrl(url, { incognito, successMsg = "已在系统默认浏览器打开链接", incognitoMsg = "" } = {}) {
    const href = String(url || "").trim();
    if (!href) return false;
    try {
      const payload = { url: href };
      if (typeof incognito === "boolean") payload.incognito = incognito;
      const res = await api("api/open-url", { method: "POST", body: payload });
      if (res?.incognitoUsed) {
        toast(incognitoMsg || `已在 ${res.browser || "无痕"} 无痕窗口打开链接`, "ok");
      } else if (res?.requestedIncognito) {
        toast("未检测到支持的无痕浏览器（Chrome/Edge/Brave/Firefox），已用默认浏览器打开", "warn");
      } else {
        toast(successMsg, "ok");
      }
      return true;
    } catch (err) {
      const copied = await copyText(href);
      toast(copied ? `拉起浏览器失败，已自动复制链接（${err.message}）` : `打开失败: ${err.message}`, "err");
      return false;
    }
  }

  const VERIFY_OPEN_FRESH_MS = 30_000;
  const VERIFY_COPY_FRESH_MS = 90_000;
  const VERIFY_URL_STALE_HINT_MS = 120_000;
  const VERIFY_OPENED_HINT_MS = 10 * 60_000;
  const VERIFY_COPY_REUSE_COOLDOWN_MS = 5_000;

  function getVerifyUrlTimestamp(acc) {
    const raw = acc?.quota?.verifyUrlAt || acc?.quota?.refreshedAt || "";
    const ts = raw ? Date.parse(raw) : NaN;
    return Number.isFinite(ts) ? ts : 0;
  }

  function isVerifyUrlFresh(acc, maxAgeMs = VERIFY_COPY_FRESH_MS, { checkCopied = false, rejectCopied = false } = {}) {
    const q = acc?.quota;
    if (!q || q.status !== "verification" || !q.verifyUrl) return false;
    if (ui.usedVerifyUrls.has(q.verifyUrl)) return false;
    const ts = getVerifyUrlTimestamp(acc);
    if (!ts) return false;
    const age = Date.now() - ts;
    if (age < 0 || age >= maxAgeMs) return false;
    const copiedAt = ui.copiedVerifyAt.get(q.verifyUrl) || 0;
    if (rejectCopied && copiedAt) return false;
    if (checkCopied && copiedAt && Date.now() - copiedAt >= VERIFY_COPY_REUSE_COOLDOWN_MS) return false;
    return true;
  }

  function getVerifyLinkState(acc) {
    if (!acc) return "missing";
    if (ui.verifyingIds.has(acc.id)) return "busy";
    const q = acc.quota || {};
    if (!q.verifyUrl) return "missing";
    const ts = getVerifyUrlTimestamp(acc);
    const age = ts ? Date.now() - ts : Infinity;
    if (ui.usedVerifyUrls.has(q.verifyUrl)) {
      return age >= 0 && age < VERIFY_OPENED_HINT_MS ? "opened" : "expired";
    }
    if (age >= 0 && age < VERIFY_URL_STALE_HINT_MS) return "fresh";
    return "expired";
  }

  function refreshOpenDetailIfMatching(id) {
    const dlg = $("#dialog-detail");
    if (dlg?.open && ui.detailAccountId === id) {
      renderDetailDialogBody(id);
    }
  }

  function syncPatrolReportVerifyState(id, { busy = false, recovered = false } = {}) {
    const dlg = $("#dialog-patrol-report");
    if (!dlg?.open) return;
    const body = $("#patrol-report-body");
    if (!body) return;
    for (const btn of $$("[data-verify-open], [data-verify-copy]", body)) {
      const targetId = btn.dataset.verifyOpen || btn.dataset.verifyCopy;
      if (targetId !== id) continue;
      if (recovered) {
        const item = btn.closest(".patrol-item");
        if (item) {
          const ops = $(".patrol-item-ops", item);
          const desc = $(".patrol-item-desc", item);
          if (desc) desc.textContent = "已通过验证，配额已自动刷新";
          if (ops) ops.innerHTML = `<span class="tier-tag pro">已恢复</span>`;
        }
        return;
      }
      if (busy) {
        btn.setAttribute("aria-busy", "true");
        btn.setAttribute("aria-disabled", "true");
        if (btn.hasAttribute("data-verify-open")) btn.textContent = "获取中…";
      } else {
        btn.removeAttribute("aria-busy");
        btn.removeAttribute("aria-disabled");
        if (btn.hasAttribute("data-verify-open")) btn.textContent = "验证";
      }
    }
  }

  async function handleAccountVerifyAction(id, mode = "open", { incognito } = {}) {
    if (!id) return;
    if (ui.verifyingIds.has(id) || ui.refreshingIds.has(id)) return;
    const acc = (ui.state?.accounts || []).find((a) => a.id === id);
    if (!acc) return;

    // 1. 「复制」且链接仍在新鲜期内且未被消耗：在同步用户手势内直接复制，避免 WebView 拦截异步剪贴板
    if (mode === "copy" && isVerifyUrlFresh(acc, VERIFY_COPY_FRESH_MS, { checkCopied: true })) {
      const url = acc.quota.verifyUrl;
      const ok = await copyText(url);
      if (ok) {
        ui.copiedVerifyAt.set(url, Date.now());
        toast("已复制最新验证链接（建议粘贴到无痕窗口登录该账号打开）", "ok");
      } else {
        toast("复制失败，请稍后重试", "err");
      }
      return;
    }

    // 2. 「验证」且链接刚在 30 秒内获取且未打开/复制过：直接打开，避免重复请求
    if (mode === "open" && isVerifyUrlFresh(acc, VERIFY_OPEN_FRESH_MS, { rejectCopied: true })) {
      const url = acc.quota.verifyUrl;
      ui.usedVerifyUrls.add(url);
      renderAccounts();
      refreshOpenDetailIfMatching(id);
      await openExternalUrl(url, {
        incognito,
        successMsg: "已在系统默认浏览器打开最新验证链接",
      });
      return;
    }

    // 3. 链接过期 / 缺失 / 已打开过 / 主动点击换新：先通过轻量官方 agy 重取最新验证链接（若已过验证则自动恢复）
    ui.verifyingIds.add(id);
    renderAccounts();
    refreshOpenDetailIfMatching(id);
    syncPatrolReportVerifyState(id, { busy: true });
    let recovered = false;
    try {
      const res = await api("api/accounts/verify-link", {
        method: "POST",
        body: { id, force: true },
      });
      if (typeof res.stateVersion === "number") ui.stateVersion = res.stateVersion;
      if (res.account) applyPatchedAccount(res.account);
      if (res.recovered) {
        recovered = true;
        toast("该账号已通过验证，配额已自动刷新", "ok");
        return;
      }
      if (res.ok && res.verifyUrl) {
        const freshUrl = res.verifyUrl;
        ui.usedVerifyUrls.delete(freshUrl);
        ui.copiedVerifyAt.delete(freshUrl);
        if (mode === "open") {
          ui.usedVerifyUrls.add(freshUrl);
          await openExternalUrl(freshUrl, {
            incognito,
            successMsg: "已获取最新验证链接并在系统浏览器打开",
          });
        } else if (mode === "copy") {
          const ok = await copyText(freshUrl);
          if (ok) {
            ui.copiedVerifyAt.set(freshUrl, Date.now());
            toast("已获取并复制最新验证链接（建议粘贴到无痕窗口登录该账号打开）", "ok");
          } else {
            toast("已更新最新验证链接，请再点一次「复制」", "warn");
          }
        } else {
          toast("已获取最新验证链接，请尽快点击验证或复制", "ok");
        }
        return;
      }
      toast(res.error || "获取验证链接失败，请检查网络或重新登录", "err");
    } catch (err) {
      toast(`获取验证链接失败: ${err.message}`, "err");
    } finally {
      ui.verifyingIds.delete(id);
      renderAll();
      refreshOpenDetailIfMatching(id);
      syncPatrolReportVerifyState(id, { busy: false, recovered });
    }
  }

  function wireDialogsAndToolbar() {
    for (const dlg of $$("dialog")) {
      dlg.addEventListener("click", (e) => {
        if (e.target.closest("[data-close]")) dlg.close("cancel");
      });
      dlg.addEventListener("close", () => {
        closeAllMenus();
        setTimeout(() => {
          if (document.activeElement instanceof HTMLButtonElement) {
            document.activeElement.blur();
          }
        }, 0);
      });
      if (!("closedBy" in HTMLDialogElement.prototype) && dlg.getAttribute("closedby") === "any") {
        let downOutside = false;
        const outside = (ev) => {
          if (ev.target !== dlg) return false;
          const r = dlg.getBoundingClientRect();
          return ev.clientX < r.left || ev.clientX > r.right || ev.clientY < r.top || ev.clientY > r.bottom;
        };
        dlg.addEventListener("pointerdown", (ev) => { downOutside = outside(ev); });
        dlg.addEventListener("pointerup", (ev) => { if (downOutside && outside(ev)) dlg.close("cancel"); });
      }
    }

    if (!("focusGroup" in HTMLElement.prototype)) {
      const bar = $('[role="toolbar"]');
      if (bar) {
        const getItems = () => $$("button", bar).filter((el) => !el.hidden);
        getItems().forEach((el, i) => { el.tabIndex = i === 0 ? 0 : -1; });
        bar.addEventListener("focusin", ({ target }) => {
          const items = getItems();
          if (items.includes(target)) items.forEach((el) => { el.tabIndex = el === target ? 0 : -1; });
        });
        bar.addEventListener("keydown", (ev) => {
          if (ev.key !== "ArrowLeft" && ev.key !== "ArrowRight" && ev.key !== "Home" && ev.key !== "End") return;
          const items = getItems();
          const idx = items.indexOf(ev.target);
          if (idx < 0) return;
          ev.preventDefault();
          const next = ev.key === "Home" ? 0
            : ev.key === "End" ? items.length - 1
            : (idx + (ev.key === "ArrowRight" ? 1 : -1) + items.length) % items.length;
          items[next]?.focus();
        });
      }
    }
  }

  function openModal(dlg) {
    if (!dlg.hasAttribute("tabindex")) dlg.setAttribute("tabindex", "-1");
    dlg.showModal();
    if (document.activeElement !== dlg) dlg.focus({ preventScroll: true });
  }

  function askConfirm(title, message, { okText = "继续", extraText = "" } = {}) {
    const dlg = $("#dialog-confirm");
    $("#confirm-title").textContent = title;
    $("#confirm-message").textContent = message;
    $("#confirm-ok-btn").textContent = okText;
    const extraBtn = $("#confirm-extra-btn");
    extraBtn.hidden = !extraText;
    if (extraText) extraBtn.textContent = extraText;

    return new Promise((resolve) => {
      const onClick = (e) => {
        const btn = e.target.closest("[data-confirm-val]");
        if (btn) dlg.close(btn.dataset.confirmVal);
      };
      const onClose = () => {
        dlg.removeEventListener("click", onClick);
        const val = dlg.returnValue || "cancel";
        dlg.returnValue = "";
        resolve(val);
      };
      dlg.addEventListener("click", onClick);
      dlg.addEventListener("close", onClose, { once: true });
      openModal(dlg);
    });
  }

  function accountCategory(acc) {
    if (isAbnormal(acc)) return "ABNORMAL";
    if (acc.tier === "ULTRA" || acc.tier === "PRO" || acc.tier === "FREE") return acc.tier;
    return "UNCHECKED";
  }

  function getFilteredAccounts() {
    const all = ui.state?.accounts || [];
    const q = ui.search.trim().toLowerCase();
    const list = all.filter((acc) => {
      if (ui.groupId !== "ALL" && acc.groupId !== ui.groupId) {
        return false;
      }
      if (ui.tierFilter !== "ALL" && accountCategory(acc) !== ui.tierFilter) {
        return false;
      }
      if (q) {
        const hay = `${acc.email} ${acc.name} ${acc.tier}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    const dir = ui.sortAsc ? 1 : -1;
    list.sort((a, b) => {
      if (a.active !== b.active) return a.active ? -1 : 1;
      let cmp = 0;
      switch (ui.sortBy) {
        case "email": cmp = a.email.localeCompare(b.email); break;
        case "gemini5h": cmp = bucketSortScore(a, "gemini5h") - bucketSortScore(b, "gemini5h"); break;
        case "geminiWeekly": cmp = bucketSortScore(a, "geminiWeekly") - bucketSortScore(b, "geminiWeekly"); break;
        case "claude5h": cmp = bucketSortScore(a, "claude5h") - bucketSortScore(b, "claude5h"); break;
        case "claudeWeekly": cmp = bucketSortScore(a, "claudeWeekly") - bucketSortScore(b, "claudeWeekly"); break;
        case "refreshedAt": cmp = (Date.parse(a.quota?.refreshedAt || 0) || 0) - (Date.parse(b.quota?.refreshedAt || 0) || 0); break;
        case "lastSwitchedAt": cmp = (Date.parse(a.lastSwitchedAt || 0) || 0) - (Date.parse(b.lastSwitchedAt || 0) || 0); break;
        default: cmp = compositeScore(a) - compositeScore(b); break;
      }
      if (cmp !== 0) return cmp * dir;
      if (ui.sortBy !== "composite" && ui.sortBy !== "email") {
        const tie = compositeScore(b) - compositeScore(a);
        if (tie !== 0) return tie;
      }
      return a.email.localeCompare(b.email);
    });
    return list;
  }

  const SORT_OPTIONS = [
    { value: "composite", label: "综合配额" },
    { value: "gemini5h", label: "Gemini 5h" },
    { value: "geminiWeekly", label: "Gemini 周" },
    { value: "claude5h", label: "Claude 5h" },
    { value: "claudeWeekly", label: "Claude 周" },
    { value: "refreshedAt", label: "刷新时间" },
    { value: "lastSwitchedAt", label: "切号时间" },
    { value: "email", label: "邮箱" },
  ];

  const PAGE_SIZE_OPTIONS = [
    { value: 12, label: "12 / 页" },
    { value: 24, label: "24 / 页" },
    { value: 48, label: "48 / 页" },
    { value: 0, label: "全部" },
  ];

  const CHECK_SVG = `<svg class="cmenu-check" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M3.5 8.5 6.6 11.5 12.8 4.8" stroke-linecap="round" stroke-linejoin="round"/></svg>`;

  function closeAllMenus(exceptMenu = null) {
    for (const m of $$(".cmenu")) {
      if (m === exceptMenu) continue;
      const trg = $(".cmenu-trigger", m);
      const pop = $(".cmenu-pop", m);
      if (trg) trg.setAttribute("aria-expanded", "false");
      if (pop) pop.hidden = true;
    }
  }

  function renderHeader() {
    const accounts = ui.state?.accounts || [];
    const groups = ui.state?.groups || [];

    // 1. 账号权益自定义磨砂下拉菜单（严格互斥分类，各项之和永远等于全部）
    const counts = { ALL: accounts.length, PRO: 0, FREE: 0, ULTRA: 0, ABNORMAL: 0, UNCHECKED: 0 };
    for (const a of accounts) {
      counts[accountCategory(a)]++;
    }
    const tiers = [
      { id: "ALL", label: "全部", count: counts.ALL },
      { id: "PRO", label: "PRO", count: counts.PRO },
      { id: "FREE", label: "FREE", count: counts.FREE },
    ];
    if (counts.ULTRA > 0) tiers.push({ id: "ULTRA", label: "ULTRA", count: counts.ULTRA });
    if (counts.ABNORMAL > 0) tiers.push({ id: "ABNORMAL", label: "异常", count: counts.ABNORMAL });
    if (counts.UNCHECKED > 0) tiers.push({ id: "UNCHECKED", label: "未检测", count: counts.UNCHECKED });
    if (!tiers.some((t) => t.id === ui.tierFilter)) ui.tierFilter = "ALL";

    const activeTier = tiers.find((t) => t.id === ui.tierFilter) || tiers[0];
    $("#tier-trigger-label").textContent = activeTier.id === "ALL" ? "全部权益" : activeTier.label;
    $("#tier-list").innerHTML = tiers
      .map((t) => `
        <button type="button" class="cmenu-item" role="option" data-tier-val="${t.id}" aria-selected="${t.id === ui.tierFilter}">
          <span>${esc(t.label)}</span>
          <span class="cmenu-right"><span class="cmenu-meta">${t.count}</span>${CHECK_SVG}</span>
        </button>
      `)
      .join("");

    // 2. 排序方式自定义磨砂下拉菜单
    const activeSort = SORT_OPTIONS.find((s) => s.value === ui.sortBy) || SORT_OPTIONS[0];
    $("#sort-trigger-label").textContent = activeSort.label;
    $("#sort-list").innerHTML = SORT_OPTIONS
      .map((s) => `
        <button type="button" class="cmenu-item" role="option" data-sort-val="${s.value}" aria-selected="${s.value === ui.sortBy}">
          <span>${esc(s.label)}</span>
          <span class="cmenu-right">${CHECK_SVG}</span>
        </button>
      `)
      .join("");

    // 3. 分组标签（居中显示；无「未分组」，无分组账号归在「全部」）
    const groupCounts = new Map();
    for (const a of accounts) {
      if (a.groupId) groupCounts.set(a.groupId, (groupCounts.get(a.groupId) || 0) + 1);
    }
    const gTabs = [
      { id: "ALL", name: "全部", count: accounts.length },
      ...groups.map((g) => ({ id: g.id, name: g.name, count: groupCounts.get(g.id) || 0 })),
    ];
    if (!gTabs.some((g) => g.id === ui.groupId)) ui.groupId = "ALL";

    $("#group-tabs").innerHTML = gTabs
      .map((g) => `
        <button type="button" class="group-tab" role="tab" data-group-id="${esc(g.id)}" aria-selected="${ui.groupId === g.id}">
          <span>${esc(g.name)}</span>${g.id === "ALL" ? "" : `<span class="cnt">${g.count}</span>`}
        </button>
      `)
      .join("");

    // 回收站计数
    const binCount = (ui.state?.recycleBin || []).length;
    const rc = $("#recycle-count");
    rc.textContent = String(binCount);
    rc.hidden = binCount === 0;

    for (const b of $$("[data-view]")) b.setAttribute("aria-pressed", String(b.dataset.view === ui.view));
    $("#sort-dir-icon").style.transform = ui.sortAsc ? "rotate(0deg)" : "rotate(180deg)";
    $("#btn-privacy").setAttribute("aria-pressed", String(ui.privacyMask));

    const banner = $("#env-banner");
    const ls = ui.state?.localSources;
    if (accounts.length === 0 && ls && (ls.antigravityTools?.available || ls.magpieAgyCli?.available)) {
      const cnt = ls.antigravityTools?.count || ls.magpieAgyCli?.count || 0;
      const gNames = (ls.cockpitGroups?.groups || []).join("、");
      banner.innerHTML = `
        <p>检测到本机已有 <strong>${cnt} 个 Antigravity 账号</strong>${gNames ? ` 与分组（${esc(gNames)}）` : ""}，可一键只读导入。</p>
        <button type="button" class="btn primary" id="banner-import-btn">一键导入</button>
      `;
      banner.hidden = false;
      $("#banner-import-btn")?.addEventListener("click", () => openAddDialog("local"));
    } else if (ui.state?.keyringError) {
      banner.innerHTML = `<p>无法读取本机凭据（${esc(ui.state.keyringWhere || "系统凭据")}）：${esc(ui.state.keyringError)}</p>`;
      banner.hidden = false;
    } else if (ui.state?.agy && !ui.state.agy.ok) {
      banner.innerHTML = `<p>未检测到本机 <code>agy</code> CLI（建议 <code>&gt;= 1.5.22</code>），手动刷新额度需要依赖官方 agy。</p>`;
      banner.hidden = false;
    } else {
      banner.hidden = true;
    }
  }

  function fmtFutureCountdown(iso) {
    if (!iso) return "";
    const ms = Date.parse(iso) - Date.now();
    if (!Number.isFinite(ms) || ms <= 60_000) return "";
    const mins = Math.floor(ms / 60_000);
    const days = Math.floor(mins / 1440);
    const hours = Math.floor((mins % 1440) / 60);
    const remMins = mins % 60;
    if (days > 0) return `${days}d ${hours}h`;
    if (hours > 0) return `${hours}h ${remMins}m`;
    return `${remMins}m`;
  }

  function renderQuotaRow(acc, family, winLabel, bucket, hasRefreshed) {
    const { pct, rawPct, estimated, resetTime } = resolveBucketState(acc, bucket);
    const fillCls = pct === null ? "empty" : pct < 20 ? "low" : pct < 60 ? "mid" : "";
    const width = pct === null ? 0 : pct;
    const pctStr = pct === null ? "—" : `${pct}%`;
    const futureRst = pct === null || estimated ? "" : fmtFutureCountdown(resetTime);
    const rstStr = pct === null ? "—" : (futureRst || (resetTime ? "已重置" : "—"));
    const tip = pct === null
      ? `${family} ${winLabel}：${hasRefreshed ? "此账号无该配额窗口" : "尚未刷新"}`
      : estimated
        ? `${family} ${winLabel}：已过恢复时间 ${fmtShortTime(resetTime)}，本地按 100% 已重置显示（上次实测 ${rawPct}%，点击刷新可核对）`
        : futureRst
          ? `${family} ${winLabel}：剩余 ${pct}% · ${fmtShortTime(resetTime)} 恢复（${futureRst} 后）`
          : `${family} ${winLabel}：剩余 ${pct}%（${resetTime ? "已重置" : "满额未使用"}）`;
    return `
      <div class="q-row ${pct === null ? "is-na" : ""}" title="${esc(tip)}">
        <span class="q-label"><b>${family}</b><span>${winLabel}</span></span>
        <div class="q-track"><div class="q-fill ${fillCls}" style="width:${width}%"></div></div>
        <span class="q-pct ${pct === null ? "muted" : ""}">${pctStr}</span>
        <span class="q-rst ${futureRst ? "" : "muted"}">${esc(rstStr)}</span>
      </div>
    `;
  }

  function renderListQuota(acc, bucket, hasRefreshed) {
    const { pct, estimated, resetTime } = resolveBucketState(acc, bucket);
    const fillCls = pct === null ? "empty" : pct < 20 ? "low" : pct < 60 ? "mid" : "";
    const width = pct === null ? 0 : pct;
    const pctStr = pct === null ? "—" : `${pct}%`;
    const rstStr = pct === null
      ? (hasRefreshed ? "—" : "未刷")
      : (estimated ? "已重置" : (fmtFutureCountdown(resetTime) || "已重置"));
    return `
      <div class="list-q">
        <span class="pct ${pct === null ? "muted" : ""}">${pctStr}</span>
        <div class="q-track"><div class="q-fill ${fillCls}" style="width:${width}%"></div></div>
        <span class="rst">${esc(rstStr)}</span>
      </div>
    `;
  }

  function renderToolIcons(acc, { compact = false } = {}) {
    const isRef = ui.refreshingIds.has(acc.id);
    return `
      <button type="button" class="tool-btn ${isRef ? "spinning" : ""}" data-act="refresh" data-id="${esc(acc.id)}" aria-label="手动刷新" title="手动刷新额度与 PRO/FREE 档位">
        <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.7" aria-hidden="true"><path d="M16 10a6 6 0 1 1-1.5-4M16 4v3.5h-3.5" stroke-linecap="round" stroke-linejoin="round"/></svg>
      </button>
      <button type="button" class="tool-btn" data-act="share" data-id="${esc(acc.id)}" aria-label="单号分享导出" title="单账号分享 / 导出">
        <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true"><path d="M10 13V4m0 0-3 3m3-3 3 3M4 13.5v1.5a1.5 1.5 0 0 0 1.5 1.5h9a1.5 1.5 0 0 0 1.5-1.5v-1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>
      </button>
      <button type="button" class="tool-btn" data-act="edit" data-id="${esc(acc.id)}" aria-label="编辑所属分组" title="编辑所属分组">
        <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true"><path d="M13.8 3.8a1.7 1.7 0 0 1 2.4 2.4L7.4 15l-3.4.9.9-3.4 8.9-8.7Z" stroke-linejoin="round"/></svg>
      </button>
      ${compact ? "" : `
        <button type="button" class="tool-btn" data-act="detail" data-id="${esc(acc.id)}" aria-label="详情" title="查看详情">
          <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true"><circle cx="10" cy="10" r="6.8"/><path d="M10 9.2v4.2M10 6.7h.01" stroke-linecap="round"/></svg>
        </button>
      `}
      <button type="button" class="tool-btn danger" data-act="delete" data-id="${esc(acc.id)}" aria-label="移入回收站" title="移入回收站">
        <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true"><path d="M4.5 6h11M8 6V4.5a1 1 0 0 1 1-1h2a1 1 0 0 1 1 1V6m-6.5 0 .7 9.5a1.5 1.5 0 0 0 1.5 1.4h4.6a1.5 1.5 0 0 0 1.5-1.4L14.5 6" stroke-linecap="round" stroke-linejoin="round"/></svg>
      </button>
    `;
  }

  function renderSwitchControl(acc, isSw, { compact = false } = {}) {
    const busy = Boolean(ui.switchingId);
    const appRunning = Boolean(ui.state?.running?.appRunning);
    const label = acc.active
      ? `${appRunning ? "重新启动" : "启动"}当前账号 ${acc.email}`
      : `切换并启动 ${acc.email}`;
    const tip = acc.active
      ? `当前使用中 · 点击${appRunning ? "重启" : "启动"} Antigravity 桌面端`
      : "切换到此账号并按设置启动 Antigravity";
    const text = acc.active
      ? (isSw ? (appRunning ? "重启中" : "启动中") : (appRunning ? "重启" : "启动"))
      : (isSw ? "切号中" : "切号");
    const icon = acc.active
      ? (isSw || appRunning
          ? `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.7" aria-hidden="true"><path d="M8 2.6v4.2M5.1 4.2a4.6 4.6 0 1 0 5.8 0" stroke-linecap="round"/></svg>`
          : `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.65" aria-hidden="true"><path d="M5.2 3.8 12 8l-6.8 4.2V3.8Z" stroke-linejoin="round"/></svg>`)
      : `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.65" aria-hidden="true"><path d="M3 5.5h9.5m0 0L9.8 3m2.7 2.5L9.8 8M13 10.5H3.5m0 0L6.2 8m-2.7 2.5 2.7 2.5" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
    return `
      <button type="button" class="btn-switch ${compact ? "is-compact" : ""} ${acc.active ? "is-active" : ""} ${isSw ? "spinning" : ""}" data-act="switch" data-id="${esc(acc.id)}" aria-label="${esc(label)}" title="${esc(tip)}" ${isSw ? 'aria-busy="true"' : ""} ${busy ? "disabled" : ""}>
        ${icon}
        ${compact ? "" : `<span>${text}</span>`}
      </button>
    `;
  }

  function getPagedSlice(list) {
    const total = list.length;
    if (total === 0) return { pageItems: [], total: 0, totalPages: 1, page: 1, startIdx: 0, endIdx: 0 };
    const size = ui.pageSize > 0 ? ui.pageSize : total;
    const totalPages = Math.max(1, Math.ceil(total / size));
    if (ui.page > totalPages) ui.page = totalPages;
    if (ui.page < 1) ui.page = 1;
    const startIdx = (ui.page - 1) * size;
    const endIdx = Math.min(total, startIdx + size);
    return {
      pageItems: list.slice(startIdx, endIdx),
      total,
      totalPages,
      page: ui.page,
      startIdx,
      endIdx,
    };
  }

  function buildPageNumbers(current, total) {
    if (total <= 7) return Array.from({ length: total }, (_, i) => i + 1);
    const pages = [1];
    const left = Math.max(2, current - 1);
    const right = Math.min(total - 1, current + 1);
    if (left > 2) pages.push("…");
    for (let p = left; p <= right; p++) pages.push(p);
    if (right < total - 1) pages.push("…");
    pages.push(total);
    return pages;
  }

  function renderPagination(paged) {
    const nav = $("#pagination-bar");
    if (paged.total === 0) {
      nav.hidden = true;
      nav.innerHTML = "";
      return;
    }
    nav.hidden = false;
    const nums = buildPageNumbers(paged.page, paged.totalPages);
    const navBtns = paged.totalPages > 1
      ? `
        <div class="page-nav">
          <button type="button" class="page-btn" data-page="${paged.page - 1}" ${paged.page <= 1 ? "disabled" : ""} aria-label="上一页" title="上一页">
            <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.7" aria-hidden="true"><path d="M10 3.5 5.5 8 10 12.5" stroke-linecap="round" stroke-linejoin="round"/></svg>
          </button>
          ${nums.map((p) => p === "…"
            ? `<span class="page-ellipsis" aria-hidden="true">…</span>`
            : `<button type="button" class="page-btn" data-page="${p}" ${p === paged.page ? 'aria-current="page"' : ""}>${p}</button>`
          ).join("")}
          <button type="button" class="page-btn" data-page="${paged.page + 1}" ${paged.page >= paged.totalPages ? "disabled" : ""} aria-label="下一页" title="下一页">
            <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.7" aria-hidden="true"><path d="M6 3.5 10.5 8 6 12.5" stroke-linecap="round" stroke-linejoin="round"/></svg>
          </button>
        </div>
      `
      : `<div class="page-nav"></div>`;

    const activePs = PAGE_SIZE_OPTIONS.find((o) => o.value === ui.pageSize) || PAGE_SIZE_OPTIONS[0];
    nav.innerHTML = `
      <span class="page-info">共 ${paged.total} 条</span>
      ${navBtns}
      <div class="page-size-wrap">
        <div class="cmenu" id="pagesize-menu">
          <button type="button" class="cmenu-trigger" aria-haspopup="listbox" aria-expanded="false" aria-controls="pagesize-list" title="每页显示数量">
            <span>${esc(activePs.label)}</span>
            <svg class="cmenu-chev" viewBox="0 0 12 12" fill="none" aria-hidden="true"><path d="M3 4.5 6 7.5 9 4.5" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>
          </button>
          <div id="pagesize-list" class="cmenu-pop up" role="listbox" aria-label="每页显示数量" hidden>
            ${PAGE_SIZE_OPTIONS.map((o) => `
              <button type="button" class="cmenu-item" role="option" data-pagesize-val="${o.value}" aria-selected="${o.value === ui.pageSize}">
                <span>${esc(o.label)}</span>
                <span class="cmenu-right">${CHECK_SVG}</span>
              </button>
            `).join("")}
          </div>
        </div>
      </div>
    `;
  }

  function syncSelectionIsland(fullList, pageItems) {
    const visibleIds = pageItems.map((a) => a.id);
    const selectedVisible = visibleIds.filter((id) => ui.selected.has(id));
    const pageAllChecked = visibleIds.length > 0 && selectedVisible.length === visibleIds.length;
    const pagePartial = selectedVisible.length > 0 && selectedVisible.length < visibleIds.length;

    const island = $("#selection-island");
    const hasSel = ui.selected.size > 0;
    island.hidden = !hasSel;
    document.body.classList.toggle("has-selection", hasSel);
    $("#batch-count").textContent = `已选 ${ui.selected.size}`;

    const pageCb = $("#island-check-page");
    pageCb.checked = pageAllChecked;
    pageCb.indeterminate = pagePartial;

    const listCb = $("#list-check-all");
    if (listCb) {
      listCb.checked = pageAllChecked;
      listCb.indeterminate = pagePartial;
    }

    const selectAllBtn = $("#island-select-all");
    const allFilteredSelected = fullList.length > 0 && fullList.every((a) => ui.selected.has(a.id));
    if (fullList.length > pageItems.length && !allFilteredSelected) {
      selectAllBtn.textContent = `全选 ${fullList.length}`;
      selectAllBtn.hidden = false;
    } else {
      selectAllBtn.hidden = true;
    }
  }

  function renderAccounts() {
    const container = $("#account-container");
    container.className = `accounts view-${ui.view}`;
    const fullList = getFilteredAccounts();
    const paged = getPagedSlice(fullList);
    const list = paged.pageItems;
    const groupMap = new Map((ui.state?.groups || []).map((g) => [g.id, g.name]));

    if (!list.length) {
      const hasAny = (ui.state?.accounts || []).length > 0;
      container.innerHTML = hasAny
        ? `<div class="empty-state"><h2>没有匹配的账号</h2><p>切换权益筛选、分组或清空搜索词。</p></div>`
        : `<div class="empty-state">
             <h2>号池为空</h2>
             <p>点击右上角「+」一键只读迁移本机账号与分组，或使用官方 agy 登录。</p>
             <button type="button" class="btn primary" id="empty-open-add">添加 / 导入账号</button>
           </div>`;
      $("#empty-open-add")?.addEventListener("click", openAddDialog);
      syncSelectionIsland(fullList, list);
      renderPagination(paged);
      return;
    }

    if (ui.view === "list") {
      const header = `
        <div class="list-header">
          <input type="checkbox" id="list-check-all" class="card-check" aria-label="全选当前页" title="全选当前页">
          <span>账号 / 分组</span>
          <span>权益</span>
          <span>Gemini 5h</span>
          <span>Gemini 周</span>
          <span>Claude 5h</span>
          <span>Claude 周</span>
          <span style="text-align:right">操作</span>
        </div>
      `;
      const rows = list.map((acc) => {
        const q = acc.quota || {};
        const hasRef = Boolean(q.refreshedAt);
        const errStatus = q.status && q.status !== "ok";
        const isSel = ui.selected.has(acc.id);
        const checked = isSel ? "checked" : "";
        const groupName = acc.groupId ? groupMap.get(acc.groupId) : "";
        const subText = groupName || `刷新 ${fmtShortTime(q.refreshedAt)}`;
        const isSw = ui.switchingId === acc.id;
        const isVer = q.status === "verification";
        const isVerBusy = ui.verifyingIds.has(acc.id);
        const verState = isVer ? getVerifyLinkState(acc) : "";
        const listVerLabel =
          verState === "busy" ? "获取中…" :
          verState === "opened" ? "已打开验证" :
          "需验证";
        const subHtml = isVer
          ? `<div class="list-sub list-sub-verify">
               <span class="list-sub-err">${listVerLabel}</span>
               <button type="button" class="err-link" data-verify-open="${esc(acc.id)}" aria-label="验证 ${esc(acc.email)}" ${isVerBusy ? 'aria-busy="true" aria-disabled="true"' : ""}>${isVerBusy ? "获取中…" : "验证"}</button>
               <button type="button" class="err-link" data-verify-copy="${esc(acc.id)}" aria-label="复制 ${esc(acc.email)} 验证链接" ${isVerBusy ? 'aria-busy="true" aria-disabled="true"' : ""}>复制</button>
             </div>`
          : `<div class="list-sub">${esc(subText)}</div>`;
        return `
          <div class="list-row ${acc.active ? "is-active" : ""} ${isSel ? "is-selected" : ""} ${errStatus ? "is-error" : ""}">
            <input type="checkbox" class="card-check" data-select="${esc(acc.id)}" ${checked} aria-label="选择 ${esc(acc.email)}">
            <div class="list-ident">
              <div class="list-email-row">
                ${acc.active ? `<span class="active-dot" aria-hidden="true"></span>` : ""}
                <div class="card-email" title="${esc(acc.email)}">${esc(maskEmail(acc.email))}</div>
              </div>
              ${subHtml}
            </div>
            <div><span class="tier-tag ${tierCls(acc.tier)}">${tierLabel(acc.tier)}</span></div>
            ${renderListQuota(acc, q.gemini5h, hasRef)}
            ${renderListQuota(acc, q.geminiWeekly, hasRef)}
            ${renderListQuota(acc, q.claude5h, hasRef)}
            ${renderListQuota(acc, q.claudeWeekly, hasRef)}
            <div class="list-ops">
              ${renderToolIcons(acc, { compact: true })}
              ${renderSwitchControl(acc, isSw, { compact: true })}
            </div>
          </div>
        `;
      }).join("");
      container.innerHTML = header + rows;
      syncSelectionIsland(fullList, list);
      renderPagination(paged);
      return;
    }

    // Apple 小组件式对称双栏配额紧凑卡片视图
    container.innerHTML = list.map((acc) => {
      const q = acc.quota || {};
      const hasRef = Boolean(q.refreshedAt);
      const errStatus = q.status && q.status !== "ok";
      const errTag =
        q.status === "forbidden" ? "403" :
        q.status === "verification" ? "需验证" :
        q.status === "expired" ? "失效" :
        q.status === "region" ? "地区" :
        errStatus ? "异常" : "";
      const isSel = ui.selected.has(acc.id);
      const checked = isSel ? "checked" : "";
      const groupName = acc.groupId ? groupMap.get(acc.groupId) : "";
      const showGroup = ui.groupId === "ALL" && Boolean(groupName);
      const creditsVal = typeof q.credits === "number" ? q.credits : 0;
      const metaTime = q.refreshedAt ? `刷新 ${fmtShortTime(q.refreshedAt)}` : "未刷新";
      const isSw = ui.switchingId === acc.id;

      const hasExtraMeta = creditsVal > 0;
      const isVer = q.status === "verification";
      const isVerBusy = ui.verifyingIds.has(acc.id);
      const verState = isVer ? getVerifyLinkState(acc) : "";
      const errMsgText = isVer
        ? (verState === "busy" ? "正在获取最新验证链接…" :
           verState === "opened" ? "已打开验证，完成后点刷新" :
           (q.error || "需要完成 Google 账号验证"))
        : (q.error || "");
      const errMsgTitle = isVer
        ? "Google 验证链接有时效性；过期后点击「验证」或「复制」会自动重新获取最新链接"
        : (q.error || "");

      const openVerifyTitle = ui.state?.settings?.openUrlIncognito
        ? "自动获取最新验证链接并优先在无痕窗口打开"
        : "自动获取最新验证链接并在系统默认浏览器打开";

      return `
        <article class="card ${acc.active ? "is-active" : ""} ${isSel ? "is-selected" : ""} ${errStatus ? "is-error" : ""}">
          <div class="card-head">
            <input type="checkbox" class="card-check" data-select="${esc(acc.id)}" ${checked} aria-label="选择 ${esc(acc.email)}">
            ${acc.active ? `<span class="active-dot" aria-hidden="true"></span>` : ""}
            <div class="card-email" title="${esc(acc.email)}">${esc(maskEmail(acc.email))}</div>
            ${showGroup ? `<button type="button" class="head-group" data-jump-group="${esc(acc.groupId)}" title="按分组「${esc(groupName)}」筛选">${esc(groupName)}</button>` : ""}
            ${!(errTag && acc.tier === "UNKNOWN") ? `<span class="tier-tag ${tierCls(acc.tier)}">${tierLabel(acc.tier)}</span>` : ""}
            ${errTag ? `<span class="tier-tag err">${errTag}</span>` : ""}
          </div>

          ${hasExtraMeta ? `
            <div class="card-meta">
              <span class="meta-extra">积分 ${creditsVal}</span>
            </div>
          ` : ""}

          <div class="quota-list">
            ${renderQuotaRow(acc, "Gemini", "5h", q.gemini5h, hasRef)}
            ${renderQuotaRow(acc, "Gemini", "周", q.geminiWeekly, hasRef)}
            <div class="q-div" aria-hidden="true"></div>
            ${renderQuotaRow(acc, "Claude", "5h", q.claude5h, hasRef)}
            ${renderQuotaRow(acc, "Claude", "周", q.claudeWeekly, hasRef)}
          </div>

          ${errStatus && (q.error || isVer) ? `
            <div class="quota-error">
              <span class="quota-error-msg" title="${esc(errMsgTitle)}">${esc(errMsgText)}</span>
              ${isVer ? `
                <span class="quota-error-ops">
                  <button type="button" class="err-link" data-verify-open="${esc(acc.id)}" aria-label="验证 ${esc(acc.email)}" title="${esc(openVerifyTitle)}" ${isVerBusy ? 'aria-busy="true" aria-disabled="true"' : ""}>${isVerBusy ? "获取中…" : "验证"}</button>
                  <button type="button" class="err-link" data-verify-copy="${esc(acc.id)}" aria-label="复制 ${esc(acc.email)} 验证链接" title="复制最新验证链接（过期自动重取，建议粘贴到无痕窗口打开）" ${isVerBusy ? 'aria-busy="true" aria-disabled="true"' : ""}>复制</button>
                </span>
              ` : (q.verifyUrl ? `
                <span class="quota-error-ops">
                  <button type="button" class="err-link" data-open-url="${esc(q.verifyUrl)}" title="在系统默认浏览器中打开 Google 验证页">验证</button>
                  <button type="button" class="err-link" data-copy-url="${esc(q.verifyUrl)}" title="复制验证链接（方便粘贴到指定浏览器或无痕窗口）">复制</button>
                </span>
              ` : "")}
            </div>
          ` : ""}

          <div class="card-foot">
            <span class="foot-time" title="上次刷新：${esc(fmtDateTime(q.refreshedAt))}">${esc(metaTime)}</span>
            <div class="foot-right">
              <div class="foot-tools" role="group" aria-label="账号操作">
                ${renderToolIcons(acc)}
              </div>
              ${renderSwitchControl(acc, isSw)}
            </div>
          </div>
        </article>
      `;
    }).join("");
    syncSelectionIsland(fullList, list);
    renderPagination(paged);
  }

  function renderAll() {
    renderHeader();
    renderAccounts();
  }

  let snapshotSyncTimer = null;
  let pointerPressedInPage = false;
  let lastFocusSyncAt = 0;

  async function syncSnapshotFromServer({ skipNoopRender = false, force = false } = {}) {
    if (!force && !ui.state?.settings?.autoRefreshEnabled) return;
    if (document.visibilityState !== "visible") return;
    if (pointerPressedInPage || ui.patrol || ui.switchingId || ui.verifyingIds.size > 0 || document.body.classList.contains("is-reordering")) return;
    if (force) {
      const now = Date.now();
      if (now - lastFocusSyncAt < 3000) return;
      lastFocusSyncAt = now;
    }
    try {
      const params = new URLSearchParams();
      if (ui.stateVersion > 0) params.set("since", String(ui.stateVersion));
      if (force) params.set("force", "1");
      const qs = params.toString() ? `?${params.toString()}` : "";
      const snap = await api(`api/accounts/snapshot${qs}`);
      if (snap?.version) ui.stateVersion = snap.version;
      if (pointerPressedInPage || ui.patrol || ui.switchingId || ui.verifyingIds.size > 0 || document.body.classList.contains("is-reordering")) return;
      if (snap?.changed && Array.isArray(snap.accounts) && ui.state) {
        ui.state.accounts = snap.accounts;
        if (typeof snap.activeEmail === "string") ui.state.activeEmail = snap.activeEmail;
        renderAll();
      } else if (!skipNoopRender && ui.state?.settings?.autoRefreshEnabled) {
        renderAccounts();
      }
    } catch {}
  }

  function syncSnapshotLoop() {
    if (snapshotSyncTimer) {
      clearInterval(snapshotSyncTimer);
      snapshotSyncTimer = null;
    }
    if (!ui.state?.settings?.autoRefreshEnabled) return;
    snapshotSyncTimer = setInterval(() => {
      syncSnapshotFromServer();
    }, 20_000);
  }

  async function loadState() {
    const data = await api("api/state");
    ui.state = data;
    if (typeof data.stateVersion === "number") ui.stateVersion = data.stateVersion;
    if (typeof data.settings?.privacyMask === "boolean" && prefStore.get("agysw.maskInit") === null) {
      ui.privacyMask = data.settings.privacyMask;
    }
    renderAll();
    syncSnapshotLoop();
  }

  function isStaleAccount(acc, hours) {
    const raw = acc?.quota?.refreshedAt;
    if (!raw) return true;
    const t = Date.parse(raw);
    if (!Number.isFinite(t)) return true;
    return Date.now() - t >= hours * 3600_000;
  }

  function getPatrolCandidates() {
    const draft = ui.refreshDraft;
    let base = draft.fromSelected
      ? (ui.state?.accounts || []).filter((a) => ui.selected.has(a.id))
      : getFilteredAccounts();
    if (!draft.fromSelected) {
      if (draft.scope === "stale12h") base = base.filter((a) => isStaleAccount(a, 12));
      else if (draft.scope === "stale24h") base = base.filter((a) => isStaleAccount(a, 24));
      if (draft.skipAbnormal) base = base.filter((a) => !isAbnormal(a));
    }
    return base;
  }

  function syncRefreshDialog() {
    const draft = ui.refreshDraft;
    const filtered = getFilteredAccounts();
    const scopeWrap = $("#refresh-scope-wrap");
    const selPill = $("#refresh-selected-pill");

    if (draft.fromSelected) {
      scopeWrap.hidden = true;
      selPill.hidden = false;
      selPill.textContent = `已选中 ${ui.selected.size} 个账号，将仅体检选中的账号。`;
    } else {
      scopeWrap.hidden = false;
      selPill.hidden = true;
      const abnCnt = filtered.filter((a) => isAbnormal(a)).length;
      const baseForScope = draft.skipAbnormal ? filtered.filter((a) => !isAbnormal(a)) : filtered;
      const groupName = ui.groupId !== "ALL"
        ? (ui.state?.groups || []).find((g) => g.id === ui.groupId)?.name || ""
        : "";
      const scopeHintParts = [];
      if (groupName) scopeHintParts.push(`分组「${groupName}」`);
      if (ui.tierFilter !== "ALL") scopeHintParts.push(ui.tierFilter === "ABNORMAL" ? "异常" : ui.tierFilter);
      if (ui.search.trim()) scopeHintParts.push(`搜索「${ui.search.trim()}」`);
      $("#refresh-scope-label").textContent = scopeHintParts.length
        ? `体检范围（当前筛选：${scopeHintParts.join(" / ")}）`
        : `体检范围（全部 ${filtered.length} 个账号）`;
      $("#scope-cnt-all").textContent = String(baseForScope.length);
      $("#scope-cnt-12h").textContent = String(baseForScope.filter((a) => isStaleAccount(a, 12)).length);
      $("#scope-cnt-24h").textContent = String(baseForScope.filter((a) => isStaleAccount(a, 24)).length);
      $("#refresh-abnormal-cnt").textContent = String(abnCnt);
      $("#refresh-skip-abnormal-wrap").hidden = abnCnt === 0;
      $("#refresh-skip-abnormal").checked = draft.skipAbnormal;
      for (const btn of $$("[data-refresh-scope]")) {
        btn.setAttribute("aria-checked", String(btn.dataset.refreshScope === draft.scope));
      }
    }

    for (const card of $$("[data-refresh-mode]")) {
      card.setAttribute("aria-checked", String(card.dataset.refreshMode === draft.mode));
    }

    const targets = getPatrolCandidates();
    const startBtn = $("#btn-start-patrol");
    startBtn.disabled = targets.length === 0;
    startBtn.textContent = targets.length > 0 ? `开始体检 (${targets.length} 个)` : "无可体检账号";
  }

  function openRefreshDialog({ fromSelected = false } = {}) {
    if (ui.patrol) {
      toast("正在进行批量体检，可在底部进度条随时停止", "warn");
      return;
    }
    ui.refreshDraft.fromSelected = Boolean(fromSelected);
    ui.refreshDraft.scope = "all";
    ui.refreshDraft.skipAbnormal = false;
    syncRefreshDialog();
    openModal($("#dialog-refresh"));
  }

  function updatePatrolIsland(patrol) {
    const island = $("#refresh-island");
    if (!patrol) {
      island.hidden = true;
      document.body.classList.remove("has-patrol");
      $("#btn-refresh-bar")?.classList.remove("spinning");
      return;
    }
    island.hidden = false;
    document.body.classList.add("has-patrol");
    $("#btn-refresh-bar")?.classList.add("spinning");
    const pct = patrol.total > 0 ? Math.round((patrol.done / patrol.total) * 100) : 0;
    $("#patrol-progress-text").textContent = patrol.aborted
      ? `正在收尾 ${patrol.done} / ${patrol.total}`
      : `体检中 ${patrol.done} / ${patrol.total}`;
    const parts = [`<span class="patrol-stat-ok">正常 ${patrol.okCount}</span>`];
    if (patrol.downgradeCount > 0) parts.push(`<span class="patrol-stat-warn">掉订阅 ${patrol.downgradeCount}</span>`);
    if (patrol.abnormalCount > 0) parts.push(`<span class="patrol-stat-err">异常 ${patrol.abnormalCount}</span>`);
    $("#patrol-stats").innerHTML = parts.join(" · ");
    $("#patrol-bar-fill").style.width = `${pct}%`;
    const stopBtn = $("#btn-stop-refresh");
    stopBtn.disabled = patrol.aborted;
    stopBtn.textContent = patrol.aborted ? "收尾中…" : "停止";
  }

  function statusTagText(status) {
    if (status === "forbidden") return "封号 / 403";
    if (status === "verification") return "需验证";
    if (status === "expired") return "凭据失效";
    if (status === "region") return "地区受限";
    return "刷新异常";
  }

  function openPatrolReport(report) {
    const body = $("#patrol-report-body");
    const downgrades = report.tierChanges.filter((x) => x.downgraded);
    const otherTier = report.tierChanges.filter((x) => !x.downgraded);
    const hasIssues = downgrades.length > 0 || report.abnormals.length > 0;

    const kpiHtml = `
      <div class="patrol-summary-grid">
        <div class="patrol-kpi"><strong>${report.done}/${report.total}</strong><span>已体检</span></div>
        <div class="patrol-kpi is-ok"><strong>${report.okCount}</strong><span>正常</span></div>
        <div class="patrol-kpi ${downgrades.length ? "is-warn" : ""}"><strong>${downgrades.length}</strong><span>掉订阅</span></div>
        <div class="patrol-kpi ${report.abnormals.length ? "is-err" : ""}"><strong>${report.abnormals.length}</strong><span>异常</span></div>
      </div>
      ${report.stopped ? `<p class="hint">已手动停止体检，已完成的 ${report.done} 个账号结果均已保存。</p>` : ""}
    `;

    const sections = [];
    if (downgrades.length) {
      sections.push(`
        <div class="patrol-section">
          <h2 class="patrol-section-title">订阅降级 / 掉订阅（${downgrades.length}）</h2>
          ${downgrades.map((x) => `
            <div class="patrol-item">
              <div class="patrol-item-main">
                <span class="patrol-item-email">${esc(maskEmail(x.email))}</span>
                <span class="patrol-item-desc">原档位 ${esc(tierLabel(x.prevTier))} → 现档位 ${esc(tierLabel(x.nextTier))}</span>
              </div>
              <span class="tier-tag err">${esc(tierLabel(x.prevTier))} → ${esc(tierLabel(x.nextTier))}</span>
            </div>
          `).join("")}
        </div>
      `);
    }

    if (report.abnormals.length) {
      sections.push(`
        <div class="patrol-section">
          <h2 class="patrol-section-title">异常账号（${report.abnormals.length}）</h2>
          ${report.abnormals.map((x) => `
            <div class="patrol-item">
              <div class="patrol-item-main">
                <span class="patrol-item-email">${esc(maskEmail(x.email))}</span>
                <span class="patrol-item-desc" title="${esc(x.error || "")}">${x.isNew ? "新增 · " : ""}${esc(x.error || statusTagText(x.status))}</span>
              </div>
              <div class="patrol-item-ops">
                <span class="tier-tag err">${esc(statusTagText(x.status))}</span>
                ${x.status === "verification" ? `
                  <button type="button" class="mini-btn" data-verify-open="${esc(x.id)}" aria-label="验证 ${esc(x.email)}">验证</button>
                  <button type="button" class="mini-btn" data-verify-copy="${esc(x.id)}" aria-label="复制 ${esc(x.email)} 验证链接">复制</button>
                ` : (x.verifyUrl ? `
                  <button type="button" class="mini-btn" data-open-url="${esc(x.verifyUrl)}">验证</button>
                  <button type="button" class="mini-btn" data-copy-url="${esc(x.verifyUrl)}">复制</button>
                ` : "")}
              </div>
            </div>
          `).join("")}
        </div>
      `);
    }

    if (otherTier.length) {
      sections.push(`
        <div class="patrol-section">
          <h2 class="patrol-section-title">档位更新 / 补齐（${otherTier.length}）</h2>
          ${otherTier.map((x) => `
            <div class="patrol-item">
              <div class="patrol-item-main">
                <span class="patrol-item-email">${esc(maskEmail(x.email))}</span>
                <span class="patrol-item-desc">${esc(tierLabel(x.prevTier))} → ${esc(tierLabel(x.nextTier))}</span>
              </div>
              <span class="tier-tag ${tierCls(x.nextTier)}">${esc(tierLabel(x.nextTier))}</span>
            </div>
          `).join("")}
        </div>
      `);
    }

    if (report.recovered.length) {
      sections.push(`
        <div class="patrol-section">
          <h2 class="patrol-section-title">已恢复正常（${report.recovered.length}）</h2>
          ${report.recovered.map((x) => `
            <div class="patrol-item">
              <div class="patrol-item-main">
                <span class="patrol-item-email">${esc(maskEmail(x.email))}</span>
                <span class="patrol-item-desc">原异常已清除，现状态正常</span>
              </div>
              <span class="tier-tag ${tierCls(x.nextTier)}">${esc(tierLabel(x.nextTier))}</span>
            </div>
          `).join("")}
        </div>
      `);
    }

    if (!sections.length) {
      sections.push(`<div class="patrol-all-ok">全部 ${report.done} 个账号状态正常，未发现掉订阅、封号或验证异常。</div>`);
    }

    body.innerHTML = `
      ${kpiHtml}
      ${sections.join("")}
      <div class="modal-actions">
        ${hasIssues && report.abnormals.length ? `<button type="button" id="btn-patrol-filter-abn" class="btn secondary">只看异常账号</button>` : ""}
        <button type="button" class="btn primary" data-close>完成</button>
      </div>
    `;
    const filterBtn = $("#btn-patrol-filter-abn", body);
    if (filterBtn) {
      filterBtn.onclick = () => {
        $("#dialog-patrol-report").close();
        ui.tierFilter = "ABNORMAL";
        ui.groupId = "ALL";
        ui.page = 1;
        renderAll();
      };
    }
    openModal($("#dialog-patrol-report"));
  }

  function applyPatchedAccount(updatedAcc) {
    if (!updatedAcc || !ui.state?.accounts) return;
    const idx = ui.state.accounts.findIndex((a) => a.id === updatedAcc.id);
    if (idx < 0) return;
    const prev = ui.state.accounts[idx];
    ui.state.accounts[idx] = { ...updatedAcc, active: prev.active };
  }

  async function runBatchPatrol(ids, { tierMode = "smart" } = {}) {
    if (!ids.length || ui.patrol) return;
    const beforeMap = new Map();
    for (const acc of ui.state?.accounts || []) {
      if (ids.includes(acc.id)) {
        beforeMap.set(acc.id, {
          email: acc.email,
          tier: acc.tier || "UNKNOWN",
          isAbnormal: isAbnormal(acc),
        });
      }
    }

    const waiters = new Set();
    const sleepCancelable = (ms) => new Promise((resolve) => {
      const done = () => {
        waiters.delete(cancel);
        resolve();
      };
      const timer = setTimeout(done, ms);
      const cancel = () => {
        clearTimeout(timer);
        done();
      };
      waiters.add(cancel);
    });

    const patrol = {
      total: ids.length,
      done: 0,
      okCount: 0,
      downgradeCount: 0,
      abnormalCount: 0,
      aborted: false,
      tierChanges: [],
      abnormals: [],
      recovered: [],
      cancelSleep() {
        for (const fn of [...waiters]) fn();
      },
    };
    ui.patrol = patrol;
    updatePatrolIsland(patrol);

    const concurrency = Math.max(1, Math.min(2, Number(ui.state?.settings?.refreshConcurrency) || 2));
    let cursor = 0;

    const worker = async (slotIdx) => {
      // 首批并发槽位错峰起步（0.35–0.65s），避免同 IP 瞬间并发突刺
      if (slotIdx > 0 && !patrol.aborted) {
        await sleepCancelable(350 + Math.floor(Math.random() * 300));
      }
      while (!patrol.aborted && cursor < ids.length) {
        const id = ids[cursor++];
        const before = beforeMap.get(id) || { email: id, tier: "UNKNOWN", isAbnormal: false };
        ui.refreshingIds.add(id);
        renderAccounts();
        try {
          const res = await api("api/accounts/refresh", {
            method: "POST",
            body: { ids: [id], tierMode, checkCredits: false, light: true },
          });
          const item = res.results?.[0];
          if (item?.account) applyPatchedAccount(item.account);
          const updatedAcc = (ui.state?.accounts || []).find((a) => a.id === id);
          const nextTier = item?.nextTier || updatedAcc?.tier || before.tier;
          const nextAbn = !item?.ok || (updatedAcc ? isAbnormal(updatedAcc) : false);
          const nextStatus = updatedAcc?.quota?.status || (item?.ok ? "ok" : "error");
          const nextError = item?.error || updatedAcc?.quota?.error || "";
          const verifyUrl = updatedAcc?.quota?.verifyUrl || "";

          if (item?.ok && nextTier !== before.tier && nextTier !== "UNKNOWN") {
            const downgraded = before.tier !== "UNKNOWN" && tierRank(nextTier) < tierRank(before.tier);
            patrol.tierChanges.push({
              id,
              email: before.email,
              prevTier: before.tier,
              nextTier,
              downgraded,
            });
            if (downgraded) patrol.downgradeCount++;
          }
          if (nextAbn) {
            patrol.abnormalCount++;
            patrol.abnormals.push({
              id,
              email: before.email,
              status: nextStatus,
              error: nextError,
              verifyUrl,
              isNew: !before.isAbnormal,
            });
          } else {
            patrol.okCount++;
            if (before.isAbnormal) {
              patrol.recovered.push({ id, email: before.email, nextTier });
            }
          }
        } catch (err) {
          patrol.abnormalCount++;
          patrol.abnormals.push({
            id,
            email: before.email,
            status: "error",
            error: err?.message || "刷新失败",
            verifyUrl: "",
            isNew: !before.isAbnormal,
          });
        } finally {
          ui.refreshingIds.delete(id);
          patrol.done++;
          updatePatrolIsland(patrol);
          renderAll();
        }

        // 每个号完成后随机间隔 0.4–1.0s 再放下一个，降低风控风险
        if (!patrol.aborted && cursor < ids.length) {
          await sleepCancelable(400 + Math.floor(Math.random() * 600));
        }
      }
    };

    try {
      await Promise.all(Array.from({ length: Math.min(concurrency, ids.length) }, (_, i) => worker(i)));
    } finally {
      const report = {
        total: patrol.total,
        done: patrol.done,
        okCount: patrol.okCount,
        downgradeCount: patrol.downgradeCount,
        abnormalCount: patrol.abnormalCount,
        stopped: patrol.aborted && patrol.done < patrol.total,
        tierChanges: patrol.tierChanges,
        abnormals: patrol.abnormals,
        recovered: patrol.recovered,
      };
      ui.patrol = null;
      updatePatrolIsland(null);
      await loadState().catch(() => renderAll());
      if (report.done > 0) openPatrolReport(report);
    }
  }

  async function doRefreshIds(ids, { silentStartToast = false } = {}) {
    if (!ids.length) return;
    if (ids.length > 1) {
      const fromSelected = ui.selected.size > 1 && ids.length === ui.selected.size && ids.every((id) => ui.selected.has(id));
      openRefreshDialog({ fromSelected });
      return;
    }
    const id = ids[0];
    const prevAcc = (ui.state?.accounts || []).find((a) => a.id === id);
    const prevTier = prevAcc?.tier || "UNKNOWN";
    const prevStatus = prevAcc?.quota?.status || "";
    ui.refreshingIds.add(id);
    renderAccounts();
    if (!silentStartToast) {
      toast(prevStatus === "verification" ? "正在复查验证状态并刷新验证链接…" : "正在通过官方 agy 刷新额度与档位…");
    }
    try {
      const res = await api("api/accounts/refresh", {
        method: "POST",
        body: { ids: [id], tierMode: "always", checkCredits: true },
      });
      ui.state = res.state;
      if (typeof res.state?.stateVersion === "number") ui.stateVersion = res.state.stateVersion;
      const item = res.results?.[0];
      if (item?.ok) {
        const nextTier = item.nextTier || prevTier;
        const tierChanged = prevTier !== "UNKNOWN" && nextTier !== "UNKNOWN" && nextTier !== prevTier;
        if (prevStatus === "verification") {
          toast("验证已通过，额度已刷新", "ok");
        } else {
          toast(
            tierChanged ? `刷新完成：档位变化 ${tierLabel(prevTier)} → ${tierLabel(nextTier)}` : "刷新完成",
            tierChanged && tierRank(nextTier) < tierRank(prevTier) ? "warn" : "ok"
          );
        }
      } else if (item?.nextStatus === "verification") {
        if (item.verifyUrl) {
          ui.usedVerifyUrls.delete(item.verifyUrl);
          ui.copiedVerifyAt.delete(item.verifyUrl);
          toast(
            prevStatus === "verification"
              ? "仍需完成 Google 验证，已刷新最新验证链接（请尽快点击验证或复制）"
              : "需要完成 Google 账号验证，已获取验证链接",
            "warn"
          );
        } else {
          toast("需要完成 Google 账号验证，请点击「验证」获取链接", "warn");
        }
      } else {
        toast(`刷新失败：${item?.error || "请检查 agy 或网络"}`, "err");
      }
    } catch (err) {
      toast(`刷新失败: ${err.message}`, "err");
    } finally {
      ui.refreshingIds.delete(id);
      renderAll();
      refreshOpenDetailIfMatching(id);
    }
  }

  async function trackBackgroundAccountRefresh(id) {
    if (!id) return;
    ui.refreshingIds.add(id);
    renderAccounts();
    try {
      const res = await api("api/accounts/refresh", {
        method: "POST",
        body: { ids: [id], tierMode: "never", checkCredits: false, light: true, ifStaleMs: 30_000 },
      });
      const item = res.results?.[0];
      if (item?.account) applyPatchedAccount(item.account);
    } catch {
      // 切离旧号的后台静默刷新失败时不打扰用户
    } finally {
      ui.refreshingIds.delete(id);
      renderAll();
    }
  }

  async function doSwitchAccount(id, opts = {}) {
    const acc = (ui.state?.accounts || []).find((a) => a.id === id);
    if (!acc) return;
    const isCurrent = Boolean(acc.active);
    let bgOldAccountId = "";
    ui.switchingId = id;
    renderAccounts();
    toast(isCurrent ? `正在启动 ${acc.email}…` : `正在切换到 ${acc.email}…`);
    try {
      const res = await api("api/accounts/switch", { method: "POST", body: { id, ...opts } });
      if (res.state) {
        ui.state = res.state;
        if (typeof res.state.stateVersion === "number") ui.stateVersion = res.state.stateVersion;
      }
      if (res.ok) {
        bgOldAccountId = res.previousAccountRefreshId || "";
        toast(res.message || (isCurrent ? `已启动 ${acc.email}` : `已切换到 ${acc.email}`), "ok");
      } else if (res.blocked === "app_running") {
        const choice = await askConfirm(
          "Antigravity 桌面端正在运行",
          res.message,
          {
            okText: isCurrent ? "自动重启 Antigravity" : "自动重启 Antigravity 并切号",
            extraText: "仅写入钥匙串（稍后手动重启）",
          }
        );
        if (choice === "ok") return await doSwitchAccount(id, { restartDesktop: true });
        if (choice === "extra") return await doSwitchAccount(id, { forceWriteOnly: true });
      } else {
        toast(res.message || (isCurrent ? "启动被阻止" : "切换被阻止"), "warn");
      }
    } catch (err) {
      toast(`${isCurrent ? "启动失败" : "切号失败"}: ${err.message}`, "err");
    } finally {
      ui.switchingId = "";
      renderAll();
      if (bgOldAccountId) trackBackgroundAccountRefresh(bgOldAccountId);
    }
  }

  function syncLocalImportButton() {
    const picked = $$("[data-local-source]:checked", $("#local-sources-box"));
    for (const row of $$(".source-pick", $("#local-sources-box"))) {
      const cb = $("[data-local-source]", row);
      row.classList.toggle("is-picked", Boolean(cb?.checked));
    }
    const btn = $("#btn-do-local-import");
    if (!btn) return;
    btn.disabled = picked.length === 0;
    btn.textContent = picked.length > 0 ? `导入已选 (${picked.length} 项)` : "请选择来源";
  }

  async function refreshImportedAccounts(ids) {
    const list = [...new Set((ids || []).filter(Boolean))];
    if (!list.length) return;
    if (ui.patrol) {
      toast(`已导入 ${list.length} 个未刷新账号（当前正在巡检中，请稍后手动刷新）`, "warn");
      return;
    }
    if (list.length === 1) {
      await doRefreshIds(list, { silentStartToast: true });
      return;
    }
    if (list.length <= 10) {
      await runBatchPatrol(list, { tierMode: "always" });
      return;
    }
    const c = await askConfirm(
      "立即拉取新导入账号额度？",
      `已导入 ${list.length} 个尚未查询配额的账号，是否立即通过官方 agy 低风控排队拉取额度与档位？`,
      { okText: "立即体检刷新" }
    );
    if (c === "ok") {
      await runBatchPatrol(list, { tierMode: "always" });
    }
  }

  async function doLocalImport() {
    const sources = $$("[data-local-source]:checked", $("#local-sources-box"))
      .map((cb) => cb.dataset.localSource)
      .filter(Boolean);
    if (!sources.length) {
      toast("请先勾选要导入的来源", "warn");
      return;
    }
    const btn = $("#btn-do-local-import");
    if (btn) btn.disabled = true;
    try {
      const res = await api("api/accounts/import-local", { method: "POST", body: { sources } });
      ui.state = res.state;
      renderAll();
      $("#dialog-add").close();
      const parts = [];
      if (res.imported) parts.push(`新增 ${res.imported} 个账号`);
      if (res.updated) parts.push(`更新 ${res.updated} 个账号`);
      if (res.skippedDeleted) parts.push(`跳过 ${res.skippedDeleted} 个回收站账号`);
      if (res.groupsImported) parts.push(`导入 ${res.groupsImported} 个分组`);
      if (res.groupsAssigned) parts.push(`归组 ${res.groupsAssigned} 个账号`);
      const needIds = Array.isArray(res.needRefreshIds) ? res.needRefreshIds : [];
      toast(
        parts.length
          ? `导入完成：${parts.join("，")}${needIds.length ? "，正在刷新额度…" : ""}`
          : "所选来源已全部存在，无需重复导入",
        "ok"
      );
      if (needIds.length) refreshImportedAccounts(needIds);
    } catch (err) {
      toast(`导入失败: ${err.message}`, "err");
    } finally {
      syncLocalImportButton();
    }
  }

  function setFieldSelectOptions(el, options, selectedVal = "") {
    if (!el) return;
    const val = String(selectedVal ?? "");
    const active = options.find((o) => String(o.value) === val) || options[0] || { value: "", label: "" };
    el.dataset.value = String(active.value);
    const lbl = $(".cmenu-label", el);
    if (lbl) lbl.textContent = active.label;
    const pop = $(".cmenu-pop", el);
    if (pop) {
      pop.innerHTML = options.map((o) => `
        <button type="button" class="cmenu-item" role="option" data-field-opt="${esc(o.value)}" aria-selected="${String(o.value) === String(active.value)}">
          <span>${esc(o.label)}</span>
          <span class="cmenu-right">${CHECK_SVG}</span>
        </button>
      `).join("");
    }
  }

  function getFieldSelectValue(el) {
    return el?.dataset?.value ?? "";
  }

  function setFieldSelectValue(el, val) {
    if (!el) return;
    const v = String(val ?? "");
    el.dataset.value = v;
    let label = "";
    for (const item of $$("[data-field-opt]", el)) {
      const match = item.dataset.fieldOpt === v;
      item.setAttribute("aria-selected", String(match));
      if (match) label = item.querySelector("span")?.textContent || "";
    }
    const lbl = $(".cmenu-label", el);
    if (lbl && label) lbl.textContent = label;
  }

  function populateGroupSelect(el, selectedId = "", emptyLabel = "不分组") {
    const groups = ui.state?.groups || [];
    const options = [
      { value: "", label: emptyLabel },
      ...groups.map((g) => ({ value: g.id, label: g.name })),
    ];
    setFieldSelectOptions(el, options, selectedId || "");
  }

  let loginReqGen = 0;

  function cancelPendingLogin() {
    loginReqGen++;
    if (ui.loginSession) {
      const sess = ui.loginSession;
      ui.loginSession = null;
      api("api/accounts/login/cancel", { method: "POST", body: sess }).catch(() => {});
    }
  }

  async function startOfficialLogin() {
    cancelPendingLogin();
    const myGen = ++loginReqGen;
    const urlInp = $("#login-url");
    const openBtn = $("#btn-open-login-url");
    const incBtn = $("#btn-open-login-incognito");
    const copyBtn = $("#btn-copy-login-url");
    const retryBtn = $("#btn-retry-login");
    const finishBtn = $("#btn-finish-login");

    urlInp.value = "";
    urlInp.placeholder = "正在获取官方登录链接…";
    openBtn.disabled = true;
    if (incBtn) incBtn.disabled = true;
    copyBtn.disabled = true;
    finishBtn.disabled = true;
    retryBtn.hidden = true;

    try {
      const res = await api("api/accounts/login/start", { method: "POST", body: {} });
      if (myGen !== loginReqGen || !$("#dialog-add").open) {
        api("api/accounts/login/cancel", { method: "POST", body: res }).catch(() => {});
        return;
      }
      ui.loginSession = res;
      urlInp.value = res.url;
      openBtn.disabled = false;
      if (incBtn) incBtn.disabled = false;
      copyBtn.disabled = false;
      finishBtn.disabled = false;
    } catch (err) {
      if (myGen !== loginReqGen || !$("#dialog-add").open) return;
      urlInp.placeholder = `获取失败：${err.message}`;
      retryBtn.hidden = false;
      toast(err.message, "err");
    }
  }

  function setAddTab(target) {
    for (const t of $$("[data-add-tab]")) {
      const on = t.dataset.addTab === target;
      t.classList.toggle("active", on);
      t.setAttribute("aria-selected", String(on));
    }
    for (const p of $$("[data-add-panel]")) p.hidden = p.dataset.addPanel !== target;
  }

  function openAddDialog(initialTab = "login") {
    const tab = typeof initialTab === "string" ? initialTab : "login";
    const ls = ui.state?.localSources || {};
    const box = $("#local-sources-box");
    const items = [];
    if (ls.antigravityTools?.available) {
      items.push(`
        <label class="source-item source-pick">
          <input type="checkbox" class="card-check" data-local-source="antigravityTools">
          <div class="manage-row-info"><strong>Antigravity-Manager 本地账号库</strong><small>检测到 ${ls.antigravityTools.count} 个账号</small></div>
          <span class="tier-tag pro">已发现</span>
        </label>
      `);
    }
    if (ls.cockpitGroups?.available) {
      items.push(`
        <label class="source-item source-pick">
          <input type="checkbox" class="card-check" data-local-source="cockpitGroups">
          <div class="manage-row-info"><strong>cockpit-tools 分组配置</strong><small>${ls.cockpitGroups.groups.length} 个分组：${esc(ls.cockpitGroups.groups.join("、"))}</small></div>
          <span class="tier-tag pro">已发现</span>
        </label>
      `);
    }
    if (ls.magpieAgyCli?.available) {
      items.push(`
        <label class="source-item source-pick">
          <input type="checkbox" class="card-check" data-local-source="magpieAgyCli">
          <div class="manage-row-info"><strong>Magpie agy-cli 账号</strong><small>${ls.magpieAgyCli.count} 个已保存凭据</small></div>
          <span class="tier-tag pro">已发现</span>
        </label>
      `);
    }
    if (ls.desktopFallback?.available) {
      const slotText = Array.isArray(ls.desktopFallback.slots) ? ls.desktopFallback.slots.join(" / ") : "";
      items.push(`
        <label class="source-item source-pick">
          <input type="checkbox" class="card-check" data-local-source="desktopFallback">
          <div class="manage-row-info"><strong>Antigravity 桌面回退凭据</strong><small>${ls.desktopFallback.count} 个本地文件凭据${slotText ? `（${esc(slotText)}）` : ""}</small></div>
          <span class="tier-tag pro">已发现</span>
        </label>
      `);
    }
    if (!items.length) {
      items.push(`<div class="source-item"><div class="manage-row-info"><strong>未发现本机其他工具的账号目录</strong><small>可使用「官方 Google 登录」或「粘贴 Token / JSON」。</small></div></div>`);
    }
    box.innerHTML = items.join("");
    syncLocalImportButton();

    populateGroupSelect($("#login-group"), ui.groupId !== "ALL" ? ui.groupId : "");
    populateGroupSelect($("#import-group"), ui.groupId !== "ALL" ? ui.groupId : "");
    $("#import-text").value = "";
    $("#login-code").value = "";
    setAddTab(tab);
    openModal($("#dialog-add"));
    if (tab === "login") startOfficialLogin();
  }

  async function updateExportPreview() {
    try {
      const res = await api("api/accounts/export", {
        method: "POST",
        body: {
          ids: ui.exportTargetIds,
          fromRecycleBin: ui.exportFromRecycleBin,
        },
      });
      $("#export-preview").value = res.content || "";
    } catch (err) {
      $("#export-preview").value = `生成导出内容失败: ${err.message}`;
    }
  }

  async function openExportDialog(ids, { fromRecycleBin = false } = {}) {
    ui.exportTargetIds = ids;
    ui.exportFromRecycleBin = fromRecycleBin;
    $("#export-title").textContent = ids.length === 1 ? "导出账号" : `导出 ${ids.length} 个账号`;
    $("#export-preview").value = "";
    openModal($("#dialog-export"));
    await updateExportPreview();
  }

  function openEditDialog(id) {
    const acc = (ui.state?.accounts || []).find((a) => a.id === id);
    if (!acc) return;
    ui.editingId = id;
    $("#edit-email").textContent = acc.email;
    populateGroupSelect($("#edit-group"), acc.groupId || "");
    openModal($("#dialog-edit"));
  }

  function renderDetailDialogBody(id) {
    const acc = (ui.state?.accounts || []).find((a) => a.id === id);
    if (!acc) return false;
    const q = acc.quota || {};
    const isVer = q.status === "verification";
    const isVerBusy = ui.verifyingIds.has(acc.id);
    const verState = isVer ? getVerifyLinkState(acc) : "";
    const verTimeIso = q.verifyUrlAt || q.refreshedAt || "";
    const verMetaText =
      verState === "busy" ? "正在向 Google 获取最新验证链接…" :
      verState === "opened" ? "已在浏览器打开验证链接；完成后点「刷新」即可恢复，若失效可点「换新链接」" :
      verState === "missing" ? "点击打开或复制时将自动向 Google 获取最新验证链接" :
      verState === "fresh" ? `链接获取于 ${fmtDateTime(verTimeIso)}（请尽快完成验证）` :
      `上次获取于 ${fmtDateTime(verTimeIso)}（点击验证或复制时将自动获取最新链接）`;
    const groupName = (ui.state?.groups || []).find((g) => g.id === acc.groupId)?.name || "未分组";
    const fmtBucketDetail = (b) => {
      const { pct, rawPct, estimated, resetTime } = resolveBucketState(acc, b);
      if (pct === null) return "无此窗口";
      if (estimated) return `100%（已过恢复时间 ${fmtDateTime(resetTime)}，本地按已重置显示；上次实测 ${rawPct}%）`;
      const cd = fmtFutureCountdown(resetTime);
      if (cd) return `${pct}%（${fmtDateTime(resetTime)} 恢复，约 ${cd} 后）`;
      return `${pct}%（${resetTime ? "已重置" : "满额未使用"}）`;
    };
    $("#detail-body").innerHTML = `
      <dl class="detail-kv">
        <dt>邮箱</dt><dd>${esc(acc.email)}</dd>
        <dt>当前状态</dt><dd>${acc.active ? "当前使用中" : "备用"}</dd>
        <dt>订阅档位</dt><dd><strong>${tierLabel(acc.tier)}</strong> ${acc.rawTier ? `(${esc(acc.rawTier)})` : ""}</dd>
        <dt>Gemini 5h</dt><dd>${esc(fmtBucketDetail(q.gemini5h))}</dd>
        <dt>Gemini 周</dt><dd>${esc(fmtBucketDetail(q.geminiWeekly))}</dd>
        <dt>Claude 5h</dt><dd>${esc(fmtBucketDetail(q.claude5h))}</dd>
        <dt>Claude 周</dt><dd>${esc(fmtBucketDetail(q.claudeWeekly))}</dd>
        <dt>所属分组</dt><dd>${esc(groupName)}</dd>
        <dt>Refresh Token</dt><dd>${acc.hasRefreshToken ? "已保存" : "缺失"}</dd>
        <dt>认证槽位</dt><dd>${acc.unified ? "Unified (8843)" : "Legacy (1071)"}</dd>
        <dt>Project ID</dt><dd>${esc(acc.projectId || "未记录")}</dd>
        <dt>上次刷新</dt><dd>${fmtDateTime(q.refreshedAt)}</dd>
        <dt>上次切号</dt><dd>${fmtDateTime(acc.lastSwitchedAt)}</dd>
        <dt>可用 AI 积分</dt><dd>${typeof q.credits === "number" ? q.credits : "未查询"}</dd>
        ${q.error ? `<dt>最近诊断</dt><dd style="color:var(--danger)">${esc(q.error)}</dd>` : ""}
        ${q.rawError ? `
          <dt>CLI 原文</dt>
          <dd>
            <details class="raw-diag">
              <summary>查看脱敏原始输出</summary>
              <div class="raw-diag-body">
                <pre class="raw-diag-pre">${esc(q.rawError)}</pre>
                <div class="raw-diag-ops">
                  <button type="button" class="mini-btn" id="detail-copy-raw-btn">复制诊断原文</button>
                </div>
              </div>
            </details>
          </dd>
        ` : ""}
        ${isVer ? `
          <dt>验证链接</dt>
          <dd class="detail-url-ops">
            <button type="button" class="mini-btn" data-verify-open-normal="${esc(acc.id)}" ${isVerBusy ? 'aria-busy="true" aria-disabled="true"' : ""}>${isVerBusy ? "获取中…" : "打开验证"}</button>
            <button type="button" class="mini-btn" data-verify-open-incognito="${esc(acc.id)}" ${isVerBusy ? 'aria-busy="true" aria-disabled="true"' : ""}>无痕验证</button>
            <button type="button" class="mini-btn" data-verify-copy="${esc(acc.id)}" ${isVerBusy ? 'aria-busy="true" aria-disabled="true"' : ""}>复制链接</button>
            <button type="button" class="mini-btn" data-verify-refresh="${esc(acc.id)}" ${isVerBusy ? 'aria-busy="true" aria-disabled="true"' : ""}>换新链接</button>
            <span class="detail-url-meta">${esc(verMetaText)}</span>
          </dd>
        ` : (q.verifyUrl ? `
          <dt>验证链接</dt>
          <dd class="detail-url-ops">
            <button type="button" class="mini-btn" data-open-url="${esc(q.verifyUrl)}">打开验证</button>
            <button type="button" class="mini-btn" data-copy-url="${esc(q.verifyUrl)}">复制链接</button>
          </dd>
        ` : "")}
      </dl>
      <div class="modal-actions">
        <button type="button" class="btn secondary" data-close>关闭</button>
        <button type="button" class="btn secondary" id="detail-share-btn">导出</button>
        <button type="button" class="btn primary" id="detail-refresh-btn">刷新</button>
      </div>
    `;
    const copyRawBtn = $("#detail-copy-raw-btn");
    if (copyRawBtn) {
      copyRawBtn.onclick = async () => {
        const ok = await copyText(q.rawError || "");
        toast(ok ? "已复制脱敏诊断原文" : "复制失败，请手动选中复制", ok ? "ok" : "err");
      };
    }
    $("#detail-share-btn").onclick = () => { $("#dialog-detail").close(); openExportDialog([id]); };
    $("#detail-refresh-btn").onclick = () => { $("#dialog-detail").close(); doRefreshIds([id]); };
    return true;
  }

  function openDetailDialog(id) {
    ui.detailAccountId = id;
    if (!renderDetailDialogBody(id)) return;
    openModal($("#dialog-detail"));
  }

  const GRIP_SVG = `<svg viewBox="0 0 12 16" fill="currentColor" aria-hidden="true"><circle cx="3.5" cy="3.5" r="1.15"/><circle cx="8.5" cy="3.5" r="1.15"/><circle cx="3.5" cy="8" r="1.15"/><circle cx="8.5" cy="8" r="1.15"/><circle cx="3.5" cy="12.5" r="1.15"/><circle cx="8.5" cy="12.5" r="1.15"/></svg>`;

  function renderGroupsManageModal() {
    const groups = ui.state?.groups || [];
    const accounts = ui.state?.accounts || [];
    const list = $("#groups-manage-list");
    if (!groups.length) {
      list.innerHTML = `<p class="hint">暂无分组，请在上方输入名称新建。</p>`;
      return;
    }
    list.innerHTML = groups.map((g) => {
      const cnt = accounts.filter((a) => a.groupId === g.id).length;
      return `
        <div class="manage-row" data-grp-row="${esc(g.id)}">
          <span class="drag-handle" title="上下拖动调整分组顺序">${GRIP_SVG}</span>
          <div class="manage-row-info">
            <strong>${esc(g.name)}</strong>
            <small>${cnt} 个账号</small>
          </div>
          <div class="manage-row-actions">
            <button type="button" class="mini-btn" data-grp-rename="${esc(g.id)}">重命名</button>
            <button type="button" class="mini-btn danger" data-grp-del="${esc(g.id)}">删除</button>
          </div>
        </div>
      `;
    }).join("");
  }

  async function persistGroupOrder(orderedIds, { deferHeaderRender = false } = {}) {
    const prev = [...(ui.state?.groups || [])];
    const prevIds = prev.map((g) => g.id);
    if (orderedIds.length === prevIds.length && orderedIds.every((id, i) => id === prevIds[i])) {
      return;
    }
    const byId = new Map(prev.map((g) => [g.id, g]));
    ui.state.groups = orderedIds.map((id) => byId.get(id)).filter(Boolean);
    if (!deferHeaderRender) renderHeader();
    try {
      const res = await api("api/groups/reorder", { method: "POST", body: { ids: orderedIds } });
      ui.state = res.state;
      if (!deferHeaderRender) renderHeader();
    } catch (err) {
      ui.state.groups = prev;
      renderHeader();
      renderGroupsManageModal();
      toast(`保存分组顺序失败: ${err.message}`, "err");
    }
  }

  function openGroupsDialog() {
    $("#new-group-name").value = "";
    renderGroupsManageModal();
    openModal($("#dialog-groups"));
  }

  function renderRecycleModal() {
    const bin = ui.state?.recycleBin || [];
    const toolbar = $("#recycle-toolbar");
    const list = $("#recycle-list");
    if (toolbar) toolbar.hidden = bin.length === 0;
    if (!bin.length) {
      list.innerHTML = `<p class="hint">回收站为空。</p>`;
      return;
    }
    const kw = ui.recycleSearch.trim().toLowerCase();
    const filtered = kw
      ? bin.filter((a) =>
          String(a.email || "").toLowerCase().includes(kw) ||
          tierLabel(a.tier).toLowerCase().includes(kw)
        )
      : bin;
    const restoreAllBtn = $("#btn-bin-restore-all");
    const purgeAllBtn = $("#btn-bin-purge-all");
    if (restoreAllBtn) restoreAllBtn.textContent = `全部恢复 (${bin.length})`;
    if (purgeAllBtn) purgeAllBtn.textContent = "清空回收站";
    if (!filtered.length) {
      list.innerHTML = `<p class="hint">未找到匹配的已删账号。</p>`;
      return;
    }
    list.innerHTML = filtered.map((a) => `
      <div class="manage-row">
        <div class="manage-row-info">
          <strong>${esc(maskEmail(a.email))} <span class="tier-tag ${tierCls(a.tier)}">${tierLabel(a.tier)}</span></strong>
          <small>移入时间：${fmtDateTime(a.deletedAt)}</small>
        </div>
        <div class="manage-row-actions">
          <button type="button" class="mini-btn" data-bin-restore="${esc(a.id)}">恢复</button>
          <button type="button" class="mini-btn" data-bin-export="${esc(a.id)}">导出</button>
          <button type="button" class="mini-btn danger" data-bin-purge="${esc(a.id)}">彻底删除</button>
        </div>
      </div>
    `).join("");
  }

  function openRecycleDialog() {
    ui.recycleSearch = "";
    const inp = $("#recycle-search");
    if (inp) inp.value = "";
    renderRecycleModal();
    openModal($("#dialog-recycle"));
  }

  const POWERTOOLS_DEBUG_FLAG = "--remote-debugging-port=0";
  const HAS_DEBUG_PORT_RE = /(?:^|\s)--remote-debugging-port(?:=\S+|\s+\d+|\b)/;
  const BLOCKED_LAUNCH_FLAGS = new Set([
    "--gpu-launcher",
    "--renderer-cmd-prefix",
    "--utility-cmd-prefix",
    "--ppapi-plugin-launcher",
    "--browser-subprocess-path",
    "--js-flags",
    "--eval",
    "-e",
    "--print",
    "-p",
    "--require",
    "-r",
    "--import",
    "--loader",
    "--experimental-loader",
    "--inspect",
    "--inspect-brk",
    "--inspect-wait",
    "--inspect-port",
    "--inspect-publish-uid",
  ]);

  function parseLaunchArgsClient(raw) {
    const text = String(raw ?? "").trim();
    if (!text) return [];
    if (text.length > 2048) throw new Error("启动参数过长（最多 2048 字符）");
    if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(text)) {
      throw new Error("启动参数不能包含控制字符");
    }
    const tokens = [];
    let cur = "";
    let quote = "";
    let inToken = false;
    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      if (quote) {
        if (ch === "\\" && quote === '"' && i + 1 < text.length) {
          const next = text[i + 1];
          if (next === '"' || next === "\\" || next === "$" || next === "`") {
            cur += next;
            i++;
            continue;
          }
        }
        if (ch === quote) quote = "";
        else cur += ch;
        continue;
      }
      if (ch === '"' || ch === "'") {
        quote = ch;
        inToken = true;
        continue;
      }
      if (/\s/.test(ch)) {
        if (inToken) {
          if (cur) tokens.push(cur);
          cur = "";
          inToken = false;
        }
        continue;
      }
      if (ch === "\\" && i + 1 < text.length && !/[\r\n]/.test(text[i + 1])) {
        cur += text[++i];
        inToken = true;
        continue;
      }
      cur += ch;
      inToken = true;
    }
    if (quote) throw new Error("启动参数引号未闭合，请检查引号配对");
    if (inToken && cur) tokens.push(cur);
    if (tokens[0] === "--args") tokens.shift();
    if (tokens.length > 32) throw new Error("启动参数数量过多（最多 32 项）");
    for (const tok of tokens) {
      const flag = tok.split("=", 1)[0].toLowerCase();
      if (BLOCKED_LAUNCH_FLAGS.has(flag)) {
        throw new Error(`出于安全原因，禁止使用启动参数 ${flag}`);
      }
    }
    return tokens;
  }

  function syncSettingsLaunchArgs({ showError = false } = {}) {
    const ta = $("#set-launch-args");
    const errEl = $("#set-launch-err");
    const presetBtn = $("#btn-preset-powertools");
    const raw = ta.value;
    const hasDebug = HAS_DEBUG_PORT_RE.test(raw);
    presetBtn.classList.toggle("is-on", hasDebug);
    presetBtn.setAttribute("aria-pressed", String(hasDebug));
    presetBtn.textContent = hasDebug
      ? `✓ 已含 agy-powertools (${POWERTOOLS_DEBUG_FLAG})`
      : `+ agy-powertools (${POWERTOOLS_DEBUG_FLAG})`;

    try {
      parseLaunchArgsClient(raw);
      ta.removeAttribute("aria-invalid");
      errEl.hidden = true;
      errEl.textContent = "";
      return true;
    } catch (err) {
      if (showError) {
        ta.setAttribute("aria-invalid", "true");
        errEl.textContent = err.message;
        errEl.hidden = false;
      }
      return false;
    }
  }

  function togglePowertoolsDebugArg() {
    const ta = $("#set-launch-args");
    const raw = ta.value;
    if (/(?:^|\s)--remote-debugging-port=0(?=\s|$)/.test(raw)) {
      ta.value = raw
        .replace(/(?:^|\s+)--remote-debugging-port=0(?=\s|$)/g, " ")
        .replace(/[ \t]{2,}/g, " ")
        .trim();
    } else if (HAS_DEBUG_PORT_RE.test(raw)) {
      toast("已包含自定义 --remote-debugging-port 参数，如需替换请手动修改");
    } else {
      const trimmed = raw.trim();
      ta.value = trimmed ? `${trimmed} ${POWERTOOLS_DEBUG_FLAG}` : POWERTOOLS_DEBUG_FLAG;
    }
    syncSettingsLaunchArgs({ showError: true });
    ta.focus();
  }

  function parseIntervalInput(raw, label) {
    const s = String(raw ?? "").trim();
    if (!/^\d+$/.test(s)) throw new Error(`${label}需为 0–1440 的整数（分钟）`);
    const n = Number(s);
    if (!Number.isInteger(n) || n < 0 || n > 1440) {
      throw new Error(`${label}需为 0–1440 的整数（分钟）`);
    }
    return n;
  }

  function syncSettingsRefreshStrategy({ showError = false } = {}) {
    const enabled = $("#set-auto-refresh").checked;
    const strategy = ui.settingsStrategyDraft === "interval" ? "interval" : "smart";
    $("#set-refresh-strategy-panel").hidden = !enabled;
    for (const card of $$("[data-refresh-strategy]", $("#set-strategy-cards"))) {
      card.setAttribute("aria-checked", String(card.dataset.refreshStrategy === strategy));
    }
    const isInterval = enabled && strategy === "interval";
    $("#set-interval-fields").hidden = !isInterval;

    const activeInp = $("#set-active-interval");
    const otherInp = $("#set-other-interval");
    const errEl = $("#set-refresh-err");
    activeInp.removeAttribute("aria-invalid");
    otherInp.removeAttribute("aria-invalid");
    errEl.hidden = true;
    errEl.textContent = "";

    if (!isInterval) return { ok: true };

    let activeMin;
    let otherMin;
    try {
      activeMin = parseIntervalInput(activeInp.value, "当前账号间隔");
    } catch (err) {
      if (showError) {
        activeInp.setAttribute("aria-invalid", "true");
        errEl.textContent = err.message;
        errEl.hidden = false;
      }
      return { ok: false, focusEl: activeInp };
    }
    try {
      otherMin = parseIntervalInput(otherInp.value, "其他账号间隔");
    } catch (err) {
      if (showError) {
        otherInp.setAttribute("aria-invalid", "true");
        errEl.textContent = err.message;
        errEl.hidden = false;
      }
      return { ok: false, focusEl: otherInp };
    }
    if (activeMin === 0 && otherMin === 0) {
      if (showError) {
        activeInp.setAttribute("aria-invalid", "true");
        otherInp.setAttribute("aria-invalid", "true");
        errEl.textContent = "当前账号与其他账号间隔不能同时为 0，如需停用请关闭总开关";
        errEl.hidden = false;
      }
      return { ok: false, focusEl: activeInp };
    }
    return { ok: true, activeMin, otherMin };
  }

  function renderCacheStats(stats) {
    const summaryEl = $("#set-cache-summary");
    const clearBtn = $("#btn-clear-cache");
    if (!summaryEl || !clearBtn) return;
    if (!stats) {
      summaryEl.textContent = "统计失败，可稍后重试";
      clearBtn.disabled = false;
      return;
    }
    const cacheBytes = Number(stats.cacheBytes) || 0;
    const orphanCount = Number(stats.orphanCount) || 0;
    const parts = [];
    if (stats.logBytes > 0) parts.push(`日志 ${fmtBytes(stats.logBytes)}`);
    if (stats.builtinBytes > 0) parts.push(`内置副本 ${fmtBytes(stats.builtinBytes)}`);
    if (orphanCount > 0) parts.push(`孤立目录 ${orphanCount} 个`);
    summaryEl.textContent = cacheBytes > 0 || orphanCount > 0
      ? `可清理 ${fmtBytes(cacheBytes)}${parts.length ? `（${parts.join(" · ")}）` : ""}，不影响账号与凭据`
      : `当前共 ${stats.homeCount || 0} 个隔离目录，暂无可清理缓存`;
    clearBtn.disabled = cacheBytes <= 0 && orphanCount <= 0;
  }

  async function loadCacheStats() {
    const summaryEl = $("#set-cache-summary");
    const clearBtn = $("#btn-clear-cache");
    if (summaryEl) summaryEl.textContent = "正在统计隔离目录缓存…";
    if (clearBtn) clearBtn.disabled = true;
    try {
      const stats = await api("api/cache/stats");
      renderCacheStats(stats);
    } catch {
      renderCacheStats(null);
    }
  }

  function formatSwitchDiagLog() {
    const list = (ui.state?.history || []).filter((h) => Array.isArray(h?.diag) && h.diag.length).slice(0, 5);
    if (!list.length) return "暂无切号诊断记录";
    return list.map((h) => {
      const slot = h.targetSlot || "legacy";
      const mode = h.hotReloaded ? "hot-reload" : (h.restartedApp ? "restart" : (h.launchedApp ? "launch" : "write-only"));
      return `[${fmtDateTime(h.at)}] ${slot} · ${mode}\n` + h.diag.map((l) => `  ${l}`).join("\n");
    }).join("\n\n");
  }

  function openSettingsDialog() {
    const s = ui.state?.settings || {};
    $("#set-launch-args").value = s.desktopLaunchArgs || "";
    $("#set-launch-args").removeAttribute("aria-invalid");
    $("#set-auto-refresh").checked = Boolean(s.autoRefreshEnabled);
    $("#set-open-incognito").checked = Boolean(s.openUrlIncognito);
    const hrRow = $("#set-hot-reload-row");
    const hrDivider = $("#set-hot-reload-divider");
    const hrSupported = ui.state?.capabilities?.hotReloadService !== false;
    if (hrRow) hrRow.hidden = !hrSupported;
    if (hrDivider) hrDivider.hidden = !hrSupported;
    const hrEl = $("#set-hot-reload");
    if (hrEl) hrEl.checked = Boolean(s.hotReloadService);
    const diagPre = $("#set-diag-pre");
    if (diagPre) diagPre.textContent = formatSwitchDiagLog();
    const diagDetails = $("#set-diag-details");
    if (diagDetails) diagDetails.open = false;
    ui.settingsStrategyDraft = s.autoRefreshStrategy === "interval" ? "interval" : "smart";
    $("#set-active-interval").value = String(
      Number.isInteger(s.autoRefreshActiveIntervalMin) ? s.autoRefreshActiveIntervalMin : 10
    );
    $("#set-other-interval").value = String(
      Number.isInteger(s.autoRefreshIntervalMin) ? s.autoRefreshIntervalMin : 60
    );
    syncSettingsLaunchArgs();
    syncSettingsRefreshStrategy();
    openModal($("#dialog-settings"));
    loadCacheStats();
  }

  async function submitSettingsForm(ev) {
    ev?.preventDefault?.();
    if (!syncSettingsLaunchArgs({ showError: true })) {
      $("#set-launch-args").focus();
      return;
    }
    const refreshCheck = syncSettingsRefreshStrategy({ showError: true });
    if (!refreshCheck.ok) {
      refreshCheck.focusEl?.focus();
      return;
    }
    const enabled = $("#set-auto-refresh").checked;
    const strategy = ui.settingsStrategyDraft === "interval" ? "interval" : "smart";
    const body = {
      desktopLaunchArgs: $("#set-launch-args").value.trim(),
      autoRefreshEnabled: enabled,
      autoRefreshStrategy: strategy,
      openUrlIncognito: $("#set-open-incognito").checked,
      hotReloadService: Boolean($("#set-hot-reload")?.checked),
    };
    if (enabled && strategy === "interval") {
      body.autoRefreshActiveIntervalMin = refreshCheck.activeMin;
      body.autoRefreshIntervalMin = refreshCheck.otherMin;
    } else {
      const aRaw = $("#set-active-interval").value.trim();
      const oRaw = $("#set-other-interval").value.trim();
      if (/^\d+$/.test(aRaw)) {
        const a = Number(aRaw);
        if (a >= 0 && a <= 1440) body.autoRefreshActiveIntervalMin = a;
      }
      if (/^\d+$/.test(oRaw)) {
        const o = Number(oRaw);
        if (o >= 0 && o <= 1440) body.autoRefreshIntervalMin = o;
      }
    }
    const saveBtn = $("#btn-save-settings");
    saveBtn.disabled = true;
    try {
      const res = await api("api/settings", { method: "PATCH", body });
      ui.state = res.state;
      if (typeof res.state?.stateVersion === "number") ui.stateVersion = res.state.stateVersion;
      $("#dialog-settings").close();
      renderAll();
      syncSnapshotLoop();
      toast("设置已保存", "ok");
    } catch (err) {
      const msg = err?.message || "保存设置失败";
      toast(msg, "err");
      if (/间隔|策略/.test(msg)) {
        const errEl = $("#set-refresh-err");
        errEl.textContent = msg;
        errEl.hidden = false;
        $("#set-active-interval").focus();
      } else {
        const errEl = $("#set-launch-err");
        errEl.textContent = msg;
        errEl.hidden = false;
        $("#set-launch-args").setAttribute("aria-invalid", "true");
        $("#set-launch-args").focus();
      }
    } finally {
      saveBtn.disabled = false;
    }
  }

  function bindEvents() {
    const searchInput = $("#search-input");
    searchInput.addEventListener("input", () => {
      ui.search = searchInput.value;
      ui.page = 1;
      renderAccounts();
    });
    searchInput.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && !e.isComposing && e.keyCode !== 229) e.preventDefault();
    });

    // 统一自定义磨砂下拉菜单的开合、键盘导航与选项点击
    document.addEventListener("pointerdown", (e) => {
      if (!e.target.closest(".cmenu")) closeAllMenus();
    });
    document.addEventListener("click", (e) => {
      const trg = e.target.closest(".cmenu-trigger");
      if (trg) {
        const menu = trg.closest(".cmenu");
        const pop = $(".cmenu-pop", menu);
        const willOpen = pop.hidden;
        closeAllMenus(menu);
        if (willOpen && pop.classList.contains("cmenu-fixed")) {
          const r = trg.getBoundingClientRect();
          pop.style.left = `${Math.round(r.left)}px`;
          pop.style.width = `${Math.round(r.width)}px`;
          const spaceBelow = window.innerHeight - r.bottom - 12;
          if (spaceBelow < 160 && r.top > spaceBelow) {
            pop.style.top = "auto";
            pop.style.bottom = `${Math.round(window.innerHeight - r.top + 5)}px`;
          } else {
            pop.style.bottom = "auto";
            pop.style.top = `${Math.round(r.bottom + 5)}px`;
          }
        }
        pop.hidden = !willOpen;
        trg.setAttribute("aria-expanded", String(willOpen));
        return;
      }
      const fieldOpt = e.target.closest("[data-field-opt]");
      if (fieldOpt) {
        const menu = fieldOpt.closest(".cmenu-field");
        if (menu) {
          setFieldSelectValue(menu, fieldOpt.dataset.fieldOpt);
          closeAllMenus();
        }
        return;
      }
      const tierItem = e.target.closest("[data-tier-val]");
      if (tierItem) {
        ui.tierFilter = tierItem.dataset.tierVal;
        ui.page = 1;
        closeAllMenus();
        renderAll();
        return;
      }
      const sortItem = e.target.closest("[data-sort-val]");
      if (sortItem) {
        const prevSort = ui.sortBy;
        ui.sortBy = sortItem.dataset.sortVal;
        if (ui.sortBy === "email") ui.sortAsc = true;
        else if (prevSort === "email") ui.sortAsc = false;
        ui.page = 1;
        prefStore.set("agysw.sortBy", ui.sortBy);
        prefStore.set("agysw.sortAsc", ui.sortAsc ? "1" : "0");
        closeAllMenus();
        renderAll();
        return;
      }
      const psItem = e.target.closest("[data-pagesize-val]");
      if (psItem) {
        const nextSize = Number(psItem.dataset.pagesizeVal);
        ui.pageSize = [12, 24, 48, 0].includes(nextSize) ? nextSize : 12;
        ui.page = 1;
        prefStore.set("agysw.pageSize", ui.pageSize);
        closeAllMenus();
        renderAccounts();
      }
    });

    const clearSelection = () => {
      try { window.getSelection?.()?.removeAllRanges?.(); } catch {}
    };

    // 防止 macOS WKWebView 在拖动分组行或顶部分组标签时触发原生文本选中/拖曳复制
    document.addEventListener("selectstart", (e) => {
      if (document.body.classList.contains("is-reordering")) {
        e.preventDefault();
        return;
      }
      const target = e.target instanceof Element ? e.target : e.target?.parentElement;
      if (target?.closest("[data-grp-row], .group-tab") && !target.closest("input, textarea")) {
        e.preventDefault();
      }
    });
    document.addEventListener("dragstart", (e) => {
      const target = e.target instanceof Element ? e.target : e.target?.parentElement;
      if (document.body.classList.contains("is-reordering") || target?.closest("[data-grp-row], .group-tab")) {
        e.preventDefault();
      }
    });

    let suppressGroupClick = false;
    $("#group-tabs").addEventListener("click", (e) => {
      if (suppressGroupClick) {
        suppressGroupClick = false;
        return;
      }
      const btn = e.target.closest("[data-group-id]");
      if (!btn) return;
      ui.groupId = btn.dataset.groupId;
      ui.page = 1;
      renderAll();
    });

    // 顶部分组条：1:1 丝滑跟手左右拖动 + FLIP 平滑让位 + 松手缓动落位（「全部」固定首位）
    let tabSettleTimer = null;
    $("#group-tabs").addEventListener("pointerdown", (e) => {
      if (e.button !== 0) return;
      const tab = e.target.closest(".group-tab[data-group-id]");
      if (!tab || tab.dataset.groupId === "ALL") return;
      clearSelection();
      const bar = $("#group-tabs");
      if (tabSettleTimer) {
        clearTimeout(tabSettleTimer);
        tabSettleTimer = null;
        suppressGroupClick = false;
        for (const el of $$(".group-tab[data-group-id]", bar)) {
          el.classList.remove("is-dragging");
          el.style.transition = "";
          el.style.transform = "";
        }
      }
      const scroller = bar.closest(".group-tabs-scroll");
      const allTab = $('.group-tab[data-group-id="ALL"]', bar);
      const startX = e.clientX;
      const initialScrollLeft = scroller ? scroller.scrollLeft : 0;
      const initialOffsetLeft = tab.offsetLeft;
      const tabWidth = tab.offsetWidth;
      const minLeft = allTab ? allTab.offsetLeft + allTab.offsetWidth + 2 : 2;
      const maxLeft = Math.max(minLeft, bar.scrollWidth - tabWidth - 2);
      const FLIP_EASE = "transform 180ms cubic-bezier(0.2, 0.9, 0.3, 1)";
      let dragging = false;
      let ended = false;

      const onMove = (ev) => {
        if (ended) return;
        const dxRaw = (ev.clientX - startX) + ((scroller ? scroller.scrollLeft : 0) - initialScrollLeft);
        if (!dragging && Math.abs(dxRaw) < 6) return;
        if (!dragging) {
          dragging = true;
          suppressGroupClick = true;
          document.body.classList.add("is-reordering");
          tab.classList.add("is-dragging");
          tab.style.transition = "none";
        }
        ev.preventDefault();
        clearSelection();

        const visualLeft = Math.max(minLeft, Math.min(maxLeft, initialOffsetLeft + dxRaw));
        const visualCenter = visualLeft + tabWidth / 2;
        const prev0 = tab.previousElementSibling;
        const next0 = tab.nextElementSibling;
        const wantLeft = Boolean(
          prev0 && prev0.matches(".group-tab[data-group-id]") && prev0.dataset.groupId !== "ALL" &&
          visualCenter < prev0.offsetLeft + prev0.offsetWidth / 2
        );
        const wantRight = !wantLeft && Boolean(
          next0 && next0.matches(".group-tab[data-group-id]") && next0.dataset.groupId !== "ALL" &&
          visualCenter > next0.offsetLeft + next0.offsetWidth / 2
        );

        if (wantLeft || wantRight) {
          const others = $$(".group-tab[data-group-id]", bar).filter(
            (el) => el !== tab && el.dataset.groupId !== "ALL"
          );
          const beforeLeft = new Map(others.map((s) => [s, s.getBoundingClientRect().left]));

          if (wantLeft) {
            while (true) {
              const prev = tab.previousElementSibling;
              if (!prev || !prev.matches(".group-tab[data-group-id]") || prev.dataset.groupId === "ALL") break;
              if (visualCenter < prev.offsetLeft + prev.offsetWidth / 2) bar.insertBefore(tab, prev);
              else break;
            }
          } else {
            while (true) {
              const next = tab.nextElementSibling;
              if (!next || !next.matches(".group-tab[data-group-id]") || next.dataset.groupId === "ALL") break;
              if (visualCenter > next.offsetLeft + next.offsetWidth / 2) bar.insertBefore(tab, next.nextSibling);
              else break;
            }
          }

          for (const s of others) {
            s.style.transition = "none";
            s.style.transform = "";
          }
          const deltas = others.map((s) => [s, beforeLeft.get(s) - s.getBoundingClientRect().left]);
          let anyAnim = false;
          for (const [s, d] of deltas) {
            if (Math.abs(d) > 0.5) {
              s.style.transform = `translate3d(${d}px, 0, 0)`;
              anyAnim = true;
            }
          }
          if (anyAnim) {
            void bar.offsetWidth;
            for (const [s, d] of deltas) {
              if (Math.abs(d) > 0.5) {
                s.style.transition = FLIP_EASE;
                s.style.transform = "";
              }
            }
          }
        }

        const relX = visualLeft - tab.offsetLeft;
        tab.style.transform = `translate3d(${relX}px, 0, 0) scale(1.03)`;
      };

      const onEnd = () => {
        if (ended) return;
        ended = true;
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onEnd);
        window.removeEventListener("pointercancel", onEnd);
        window.removeEventListener("mouseup", onEnd);
        window.removeEventListener("blur", onEnd);
        document.body.classList.remove("is-reordering");
        clearSelection();
        if (!dragging) return;

        const ids = $$(".group-tab[data-group-id]", bar)
          .map((el) => el.dataset.groupId)
          .filter((id) => id && id !== "ALL");
        persistGroupOrder(ids, { deferHeaderRender: true });

        // 缓动落回最终卡槽
        void tab.offsetWidth;
        tab.style.transition = "transform 170ms cubic-bezier(0.2, 0.9, 0.3, 1), box-shadow 170ms ease, background-color 170ms ease";
        tab.style.transform = "translate3d(0, 0, 0) scale(1)";
        tab.classList.remove("is-dragging");
        setTimeout(() => { suppressGroupClick = false; }, 0);

        tabSettleTimer = setTimeout(() => {
          tabSettleTimer = null;
          for (const el of $$(".group-tab[data-group-id]", bar)) {
            el.style.transition = "";
            el.style.transform = "";
          }
          renderHeader();
        }, 180);
      };

      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onEnd);
      window.addEventListener("pointercancel", onEnd);
      window.addEventListener("mouseup", onEnd);
      window.addEventListener("blur", onEnd);
    });

    for (const btn of $$("[data-view]")) {
      btn.addEventListener("click", () => {
        ui.view = btn.dataset.view;
        prefStore.set("agysw.view", ui.view);
        renderAll();
      });
    }

    $("#btn-sort-dir").addEventListener("click", () => {
      ui.sortAsc = !ui.sortAsc;
      ui.page = 1;
      prefStore.set("agysw.sortAsc", ui.sortAsc ? "1" : "0");
      renderAll();
    });

    $("#btn-add").addEventListener("click", openAddDialog);
    $("#btn-refresh-bar").addEventListener("click", () => {
      if (ui.patrol) {
        toast("正在批量体检中，可在底部进度条随时停止", "warn");
        return;
      }
      if (ui.selected.size === 1) {
        doRefreshIds([...ui.selected]);
        return;
      }
      if (ui.selected.size > 1) {
        openRefreshDialog({ fromSelected: true });
        return;
      }
      const filtered = getFilteredAccounts();
      if (!filtered.length) return toast("当前没有可刷新的账号", "warn");
      if (filtered.length === 1) return doRefreshIds([filtered[0].id]);
      openRefreshDialog({ fromSelected: false });
    });

    $("#refresh-scope-seg").addEventListener("click", (e) => {
      const btn = e.target.closest("[data-refresh-scope]");
      if (!btn) return;
      ui.refreshDraft.scope = btn.dataset.refreshScope;
      syncRefreshDialog();
    });
    $("#refresh-skip-abnormal").addEventListener("change", (e) => {
      ui.refreshDraft.skipAbnormal = e.target.checked;
      syncRefreshDialog();
    });
    $("#dialog-refresh").addEventListener("click", (e) => {
      const card = e.target.closest("[data-refresh-mode]");
      if (!card) return;
      ui.refreshDraft.mode = card.dataset.refreshMode;
      prefStore.set("agysw.refreshMode", ui.refreshDraft.mode);
      syncRefreshDialog();
    });
    $("#btn-start-patrol").addEventListener("click", () => {
      const ids = getPatrolCandidates().map((a) => a.id);
      if (!ids.length) return;
      const mode = ui.refreshDraft.mode;
      $("#dialog-refresh").close();
      runBatchPatrol(ids, { tierMode: mode });
    });
    $("#btn-stop-refresh").addEventListener("click", () => {
      if (!ui.patrol || ui.patrol.aborted) return;
      ui.patrol.aborted = true;
      ui.patrol.cancelSleep();
      updatePatrolIsland(ui.patrol);
    });
    $("#btn-privacy").addEventListener("click", () => {
      ui.privacyMask = !ui.privacyMask;
      prefStore.set("agysw.maskInit", "1");
      renderAll();
    });
    $("#btn-export-bar").addEventListener("click", () => {
      const ids = ui.selected.size > 0
        ? [...ui.selected]
        : getFilteredAccounts().map((a) => a.id);
      if (!ids.length) return toast("当前没有可导出的账号", "warn");
      openExportDialog(ids);
    });
    $("#btn-manage-groups").addEventListener("click", openGroupsDialog);
    $("#btn-recycle").addEventListener("click", openRecycleDialog);
    $("#btn-settings").addEventListener("click", openSettingsDialog);

    $("#btn-save-settings").addEventListener("click", submitSettingsForm);
    $("#btn-clear-cache").addEventListener("click", async () => {
      const btn = $("#btn-clear-cache");
      btn.disabled = true;
      btn.textContent = "清理中…";
      try {
        const res = await api("api/cache/clear", { method: "POST", body: {} });
        renderCacheStats(res.after);
        toast(
          res.freedBytes > 0
            ? `已清理 ${fmtBytes(res.freedBytes)} 隔离缓存（账号与凭据未受影响）`
            : "暂无可清理的隔离缓存",
          "ok"
        );
      } catch (err) {
        toast(`清理缓存失败: ${err.message}`, "err");
        btn.disabled = false;
      } finally {
        btn.textContent = "清理缓存";
      }
    });
    $("#set-launch-args").addEventListener("input", () => syncSettingsLaunchArgs({ showError: false }));
    $("#set-launch-args").addEventListener("blur", () => syncSettingsLaunchArgs({ showError: true }));
    $("#set-launch-args").addEventListener("keydown", (ev) => {
      if ((ev.metaKey || ev.ctrlKey) && ev.key === "Enter" && !ev.isComposing && ev.keyCode !== 229) {
        ev.preventDefault();
        submitSettingsForm();
      }
    });
    $("#btn-preset-powertools").addEventListener("click", togglePowertoolsDebugArg);
    $("#btn-clear-launch-args").addEventListener("click", () => {
      $("#set-launch-args").value = "";
      syncSettingsLaunchArgs();
      $("#set-launch-args").focus();
    });
    $("#set-auto-refresh").addEventListener("change", () => syncSettingsRefreshStrategy());
    $("#set-strategy-cards").addEventListener("click", (e) => {
      const card = e.target.closest("[data-refresh-strategy]");
      if (!card) return;
      ui.settingsStrategyDraft = card.dataset.refreshStrategy;
      syncSettingsRefreshStrategy();
    });
    $("#set-strategy-cards").addEventListener("keydown", (e) => {
      if (e.key !== "ArrowLeft" && e.key !== "ArrowRight" && e.key !== "ArrowUp" && e.key !== "ArrowDown") return;
      const cards = $$("[data-refresh-strategy]", $("#set-strategy-cards"));
      const idx = cards.indexOf(e.target.closest("[data-refresh-strategy]"));
      if (idx < 0 || cards.length < 2) return;
      e.preventDefault();
      const next = cards[(idx + (e.key === "ArrowRight" || e.key === "ArrowDown" ? 1 : -1) + cards.length) % cards.length];
      ui.settingsStrategyDraft = next.dataset.refreshStrategy;
      syncSettingsRefreshStrategy();
      next.focus();
    });
    for (const inp of [$("#set-active-interval"), $("#set-other-interval")]) {
      inp.addEventListener("input", () => syncSettingsRefreshStrategy({ showError: false }));
      inp.addEventListener("blur", () => syncSettingsRefreshStrategy({ showError: true }));
      inp.addEventListener("keydown", (ev) => {
        if (ev.key === "Enter") {
          ev.preventDefault();
          if (!ev.isComposing && ev.keyCode !== 229) submitSettingsForm();
        }
      });
    }
    document.addEventListener("pointerdown", () => { pointerPressedInPage = true; }, true);
    const clearPointerPress = () => { pointerPressedInPage = false; };
    window.addEventListener("pointerup", clearPointerPress, true);
    window.addEventListener("pointercancel", clearPointerPress, true);
    window.addEventListener("blur", clearPointerPress);
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible") syncSnapshotFromServer({ skipNoopRender: true, force: true });
    });
    window.addEventListener("focus", () => {
      syncSnapshotFromServer({ skipNoopRender: true, force: true });
    });
    const copyDiagBtn = $("#btn-copy-switch-diag");
    if (copyDiagBtn) {
      copyDiagBtn.addEventListener("click", async () => {
        const text = formatSwitchDiagLog();
        const ok = await copyText(text);
        toast(ok ? "已复制脱敏切号诊断日志" : "复制失败，请手动选中复制", ok ? "ok" : "err");
      });
    }

    const toggleCurrentPageSelect = (checked) => {
      const visible = getPagedSlice(getFilteredAccounts()).pageItems;
      if (checked) visible.forEach((a) => ui.selected.add(a.id));
      else visible.forEach((a) => ui.selected.delete(a.id));
      renderAccounts();
    };
    $("#island-check-page").addEventListener("change", (e) => {
      toggleCurrentPageSelect(e.target.checked);
    });
    $("#island-select-all").addEventListener("click", () => {
      getFilteredAccounts().forEach((a) => ui.selected.add(a.id));
      renderAccounts();
    });
    $("#batch-clear").addEventListener("click", () => {
      ui.selected.clear();
      renderAccounts();
    });
    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape") {
        const openPop = $(".cmenu-pop:not([hidden])");
        if (openPop) {
          e.preventDefault();
          const trg = $(".cmenu-trigger", openPop.closest(".cmenu"));
          closeAllMenus();
          trg?.focus();
          return;
        }
      }
      if (document.querySelector("dialog[open]")) return;
      const tag = e.target?.tagName;
      const editable = tag === "INPUT" || tag === "TEXTAREA" || e.target?.isContentEditable;
      if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "a" && !editable) {
        e.preventDefault();
        const fullList = getFilteredAccounts();
        const pageItems = getPagedSlice(fullList).pageItems;
        if (!pageItems.length) return;
        const pageAllSelected = pageItems.every((a) => ui.selected.has(a.id));
        if (!pageAllSelected) pageItems.forEach((a) => ui.selected.add(a.id));
        else fullList.forEach((a) => ui.selected.add(a.id));
        renderAccounts();
        return;
      }
      if (e.key === "Escape" && ui.selected.size > 0 && !editable) {
        ui.selected.clear();
        renderAccounts();
        return;
      }
      if ((e.key === "ArrowDown" || e.key === "ArrowUp") && !editable) {
        const openPop = $(".cmenu-pop:not([hidden])");
        if (openPop) {
          e.preventDefault();
          const items = $$(".cmenu-item", openPop);
          if (!items.length) return;
          const idx = items.indexOf(document.activeElement);
          const next = e.key === "ArrowDown"
            ? items[(idx + 1 + items.length) % items.length]
            : items[(idx - 1 + items.length) % items.length];
          next?.focus();
        }
      }
    });
    $("#pagination-bar").addEventListener("click", (e) => {
      const btn = e.target.closest("[data-page]");
      if (!btn || btn.disabled) return;
      const next = Number(btn.dataset.page);
      if (!Number.isFinite(next)) return;
      ui.page = next;
      renderAccounts();
      $("#app-viewport")?.scrollTo({ top: 0, behavior: "smooth" });
    });
    $("#batch-refresh").addEventListener("click", () => doRefreshIds([...ui.selected]));
    $("#batch-export").addEventListener("click", () => openExportDialog([...ui.selected]));
    $("#batch-group").addEventListener("click", () => {
      populateGroupSelect($("#batch-group-select"), "", "移出分组（未分组）");
      openModal($("#dialog-batch-group"));
    });
    $("#btn-confirm-batch-group").addEventListener("click", async () => {
      try {
        const res = await api("api/accounts/batch", {
          method: "POST",
          body: { action: "group", ids: [...ui.selected], groupId: getFieldSelectValue($("#batch-group-select")) },
        });
        ui.state = res.state;
        ui.selected.clear();
        $("#dialog-batch-group").close();
        renderAll();
        toast("批量分组完成", "ok");
      } catch (err) {
        toast(err.message, "err");
      }
    });
    $("#batch-delete").addEventListener("click", async () => {
      const count = ui.selected.size;
      const c = await askConfirm("移入回收站", `确定将选中的 ${count} 个账号移入回收站？`, { okText: "移入回收站" });
      if (c !== "ok") return;
      try {
        const res = await api("api/accounts/batch", {
          method: "POST",
          body: { action: "delete", ids: [...ui.selected] },
        });
        ui.state = res.state;
        ui.selected.clear();
        renderAll();
        toast(`已将 ${count} 个账号移入回收站`, "ok");
      } catch (err) {
        toast(err.message, "err");
      }
    });

    $("#account-container").addEventListener("change", (e) => {
      if (e.target.id === "list-check-all") {
        toggleCurrentPageSelect(e.target.checked);
        return;
      }
      const cb = e.target.closest("[data-select]");
      if (!cb) return;
      if (cb.checked) ui.selected.add(cb.dataset.select);
      else ui.selected.delete(cb.dataset.select);
      renderAccounts();
    });

    $("#account-container").addEventListener("click", async (e) => {
      const jumpGrp = e.target.closest("[data-jump-group]");
      if (jumpGrp) {
        ui.groupId = jumpGrp.dataset.jumpGroup;
        ui.page = 1;
        renderAll();
        return;
      }
      const actEl = e.target.closest("[data-act]");
      if (!actEl) return;
      const { act, id } = actEl.dataset;
      if (act === "switch") {
        if (ui.switchingId) return;
        await doSwitchAccount(id);
      }
      else if (act === "refresh") await doRefreshIds([id]);
      else if (act === "detail") openDetailDialog(id);
      else if (act === "edit") openEditDialog(id);
      else if (act === "share") await openExportDialog([id]);
      else if (act === "delete") {
        const acc = (ui.state?.accounts || []).find((a) => a.id === id);
        const c = await askConfirm("移入回收站", `确定将 ${acc?.email || "此账号"} 移入回收站？`, { okText: "移入回收站" });
        if (c !== "ok") return;
        try {
          const res = await api(`api/accounts/${encodeURIComponent(id)}`, { method: "DELETE" });
          ui.state = res.state;
          ui.selected.delete(id);
          renderAll();
          toast("已移入回收站", "ok");
        } catch (err) {
          toast(err.message, "err");
        }
      }
    });

    for (const tab of $$("[data-add-tab]")) {
      tab.addEventListener("click", () => {
        const target = tab.dataset.addTab;
        setAddTab(target);
        if (target === "login" && !ui.loginSession) startOfficialLogin();
      });
    }
    $("#local-sources-box").addEventListener("change", syncLocalImportButton);

    // 全局处理沙盒内无法直接 target=_blank 的外部链接、验证链接自动换新与复制按钮
    document.addEventListener("click", async (e) => {
      const verifyOpenNormalBtn = e.target.closest("[data-verify-open-normal]");
      if (verifyOpenNormalBtn) {
        e.preventDefault();
        if (verifyOpenNormalBtn.getAttribute("aria-disabled") === "true") return;
        await handleAccountVerifyAction(verifyOpenNormalBtn.dataset.verifyOpenNormal, "open", { incognito: false });
        return;
      }
      const verifyOpenIncBtn = e.target.closest("[data-verify-open-incognito]");
      if (verifyOpenIncBtn) {
        e.preventDefault();
        if (verifyOpenIncBtn.getAttribute("aria-disabled") === "true") return;
        await handleAccountVerifyAction(verifyOpenIncBtn.dataset.verifyOpenIncognito, "open", { incognito: true });
        return;
      }
      const verifyOpenBtn = e.target.closest("[data-verify-open]");
      if (verifyOpenBtn) {
        e.preventDefault();
        if (verifyOpenBtn.getAttribute("aria-disabled") === "true") return;
        await handleAccountVerifyAction(verifyOpenBtn.dataset.verifyOpen, "open");
        return;
      }
      const verifyCopyBtn = e.target.closest("[data-verify-copy]");
      if (verifyCopyBtn) {
        e.preventDefault();
        if (verifyCopyBtn.getAttribute("aria-disabled") === "true") return;
        await handleAccountVerifyAction(verifyCopyBtn.dataset.verifyCopy, "copy");
        return;
      }
      const verifyRefBtn = e.target.closest("[data-verify-refresh]");
      if (verifyRefBtn) {
        e.preventDefault();
        if (verifyRefBtn.getAttribute("aria-disabled") === "true") return;
        await handleAccountVerifyAction(verifyRefBtn.dataset.verifyRefresh, "refresh");
        return;
      }
      const openBtn = e.target.closest("[data-open-url]");
      if (openBtn) {
        e.preventDefault();
        await openExternalUrl(openBtn.dataset.openUrl);
        return;
      }
      const copyBtn = e.target.closest("[data-copy-url]");
      if (copyBtn) {
        e.preventDefault();
        const ok = await copyText(copyBtn.dataset.copyUrl);
        toast(ok ? "链接已复制，可粘贴到指定浏览器/无痕窗口打开" : "复制失败，请稍后重试", ok ? "ok" : "err");
      }
    });

    $("#dialog-add").addEventListener("close", cancelPendingLogin);
    $("#dialog-detail").addEventListener("close", () => { ui.detailAccountId = ""; });

    $("#btn-do-local-import").addEventListener("click", doLocalImport);
    $("#btn-retry-login").addEventListener("click", startOfficialLogin);

    $("#btn-open-login-url").addEventListener("click", () => {
      openExternalUrl($("#login-url").value, { incognito: false });
      $("#login-code")?.focus();
    });

    $("#btn-open-login-incognito").addEventListener("click", () => {
      openExternalUrl($("#login-url").value, { incognito: true });
      $("#login-code")?.focus();
    });

    $("#btn-copy-login-url").addEventListener("click", async () => {
      const ok = await copyText($("#login-url").value);
      toast(ok ? "登录链接已复制，请粘贴到浏览器打开" : "复制失败，请手动选中复制", ok ? "ok" : "err");
      if (ok) $("#login-code")?.focus();
    });

    const submitFinishLogin = async () => {
      if (!ui.loginSession) return;
      const code = $("#login-code").value.trim();
      if (!code) {
        toast("请先粘贴登录后的授权码或回调链接", "warn");
        $("#login-code")?.focus();
        return;
      }
      const btn = $("#btn-finish-login");
      btn.disabled = true;
      btn.textContent = "正在完成授权…";
      try {
        const sess = ui.loginSession;
        const res = await api("api/accounts/login/finish", {
          method: "POST",
          body: {
            ...sess,
            code,
            groupId: getFieldSelectValue($("#login-group")),
          },
        });
        ui.loginSession = null;
        loginReqGen++;
        ui.state = res.state;
        if (typeof res.state?.stateVersion === "number") ui.stateVersion = res.state.stateVersion;
        $("#dialog-add").close();
        renderAll();
        toast(`已添加账号 ${res.email}，正在后台刷新额度与档位…`, "ok");
        if (res.accountId && res.needRefresh !== false) {
          doRefreshIds([res.accountId], { silentStartToast: true });
        }
      } catch (err) {
        toast(err.message, "err");
      } finally {
        btn.disabled = !ui.loginSession;
        btn.textContent = "完成登录";
      }
    };
    $("#btn-finish-login").addEventListener("click", submitFinishLogin);
    $("#login-code").addEventListener("keydown", (ev) => {
      if (ev.key === "Enter" && !ev.isComposing && ev.keyCode !== 229) {
        ev.preventDefault();
        submitFinishLogin();
      }
    });

    $("#btn-do-manual-import").addEventListener("click", async () => {
      const btn = $("#btn-do-manual-import");
      const autoRefresh = Boolean($("#import-auto-refresh")?.checked);
      btn.disabled = true;
      try {
        const res = await api("api/accounts/import", {
          method: "POST",
          body: { text: $("#import-text").value, groupId: getFieldSelectValue($("#import-group")) },
        });
        ui.state = res.state;
        $("#dialog-add").close();
        renderAll();
        const needIds = autoRefresh && Array.isArray(res.needRefreshIds) ? res.needRefreshIds : [];
        toast(
          `导入成功：新增 ${res.imported} 个，更新 ${res.updated} 个${needIds.length ? "，正在刷新额度…" : ""}`,
          "ok"
        );
        if (needIds.length) refreshImportedAccounts(needIds);
      } catch (err) {
        toast(err.message, "err");
      } finally {
        btn.disabled = false;
      }
    });

    $("#btn-copy-export").addEventListener("click", async () => {
      const ok = await copyText($("#export-preview").value);
      toast(ok ? "已复制到剪贴板" : "剪贴板不可用，请手动全选复制", ok ? "ok" : "err");
    });

    const submitEditAccount = async () => {
      if (!ui.editingId) return;
      try {
        const res = await api(`api/accounts/${encodeURIComponent(ui.editingId)}`, {
          method: "PATCH",
          body: {
            groupId: getFieldSelectValue($("#edit-group")),
          },
        });
        ui.state = res.state;
        $("#dialog-edit").close();
        renderAll();
        toast("账号分组已保存", "ok");
      } catch (err) {
        toast(err.message, "err");
      }
    };
    $("#btn-save-edit").addEventListener("click", submitEditAccount);

    const submitCreateGroup = async () => {
      const input = $("#new-group-name");
      const name = input.value.trim();
      if (!name) return;
      try {
        const res = await api("api/groups", { method: "POST", body: { name } });
        ui.state = res.state;
        input.value = "";
        renderGroupsManageModal();
        renderAll();
        toast(`已新建分组「${name}」`, "ok");
      } catch (err) {
        toast(err.message, "err");
      }
    };
    $("#btn-create-group").addEventListener("click", submitCreateGroup);
    $("#new-group-name").addEventListener("keydown", (ev) => {
      if (ev.key === "Enter" && !ev.isComposing && ev.keyCode !== 229) {
        ev.preventDefault();
        submitCreateGroup();
      }
    });

    // 管理分组弹窗：1:1 丝滑跟手上下拖动 + FLIP 平滑让位 + 松手缓动落位
    let rowSettleTimer = null;
    $("#groups-manage-list").addEventListener("mousedown", (e) => {
      if (e.button !== 0) return;
      if (e.target.closest("button, input, select, textarea, a")) return;
      const row = e.target.closest("[data-grp-row]");
      if (!row || $(".grp-rename-input", row)) return;
      e.preventDefault();
      clearSelection();
    });

    $("#groups-manage-list").addEventListener("pointerdown", (e) => {
      if (e.button !== 0) return;
      if (e.target.closest("button, input, select, textarea, a")) return;
      const row = e.target.closest("[data-grp-row]");
      if (!row || $(".grp-rename-input", row)) return;
      e.preventDefault();
      clearSelection();
      if (document.activeElement instanceof HTMLElement && document.activeElement.tagName === "INPUT") {
        document.activeElement.blur();
      }
      const list = $("#groups-manage-list");
      const scroller = list.closest(".modal-body");
      if (rowSettleTimer) {
        clearTimeout(rowSettleTimer);
        rowSettleTimer = null;
        for (const el of $$("[data-grp-row]", list)) {
          el.classList.remove("is-settling", "is-dragging");
          el.style.transition = "";
          el.style.transform = "";
        }
      }
      const startY = e.clientY;
      const initialScrollTop = scroller ? scroller.scrollTop : 0;
      const initialOffsetTop = row.offsetTop;
      const rowHeight = row.offsetHeight;
      const minTop = -6;
      const maxTop = Math.max(0, list.scrollHeight - rowHeight + 6);
      const FLIP_EASE = "transform 180ms cubic-bezier(0.2, 0.9, 0.3, 1)";
      let dragging = false;
      let ended = false;

      const onMove = (ev) => {
        if (ended) return;
        const dyRaw = (ev.clientY - startY) + ((scroller ? scroller.scrollTop : 0) - initialScrollTop);
        if (!dragging && Math.abs(dyRaw) < 2) return;
        if (!dragging) {
          dragging = true;
          document.body.classList.add("is-reordering");
          row.classList.add("is-dragging");
          row.style.transition = "none";
        }
        clearSelection();

        const visualTop = Math.max(minTop, Math.min(maxTop, initialOffsetTop + dyRaw));
        const visualCenter = visualTop + rowHeight / 2;
        const prev0 = row.previousElementSibling;
        const next0 = row.nextElementSibling;
        const wantUp = Boolean(
          prev0 && prev0.matches("[data-grp-row]") &&
          visualCenter < prev0.offsetTop + prev0.offsetHeight / 2
        );
        const wantDown = !wantUp && Boolean(
          next0 && next0.matches("[data-grp-row]") &&
          visualCenter > next0.offsetTop + next0.offsetHeight / 2
        );

        if (wantUp || wantDown) {
          const others = $$("[data-grp-row]", list).filter((el) => el !== row);
          const beforeTop = new Map(others.map((s) => [s, s.getBoundingClientRect().top]));

          if (wantUp) {
            while (true) {
              const prev = row.previousElementSibling;
              if (!prev || !prev.matches("[data-grp-row]")) break;
              if (visualCenter < prev.offsetTop + prev.offsetHeight / 2) list.insertBefore(row, prev);
              else break;
            }
          } else {
            while (true) {
              const next = row.nextElementSibling;
              if (!next || !next.matches("[data-grp-row]")) break;
              if (visualCenter > next.offsetTop + next.offsetHeight / 2) list.insertBefore(row, next.nextSibling);
              else break;
            }
          }

          for (const s of others) {
            s.style.transition = "none";
            s.style.transform = "";
          }
          const deltas = others.map((s) => [s, beforeTop.get(s) - s.getBoundingClientRect().top]);
          let anyAnim = false;
          for (const [s, d] of deltas) {
            if (Math.abs(d) > 0.5) {
              s.style.transform = `translate3d(0, ${d}px, 0)`;
              anyAnim = true;
            }
          }
          if (anyAnim) {
            void list.offsetHeight;
            for (const [s, d] of deltas) {
              if (Math.abs(d) > 0.5) {
                s.style.transition = FLIP_EASE;
                s.style.transform = "";
              }
            }
          }
        }

        const relY = visualTop - row.offsetTop;
        row.style.transform = `translate3d(0, ${relY}px, 0) scale(1.016)`;
      };

      const onEnd = () => {
        if (ended) return;
        ended = true;
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onEnd);
        window.removeEventListener("pointercancel", onEnd);
        window.removeEventListener("mouseup", onEnd);
        window.removeEventListener("blur", onEnd);
        document.body.classList.remove("is-reordering");
        clearSelection();
        if (!dragging) return;

        const ids = $$("[data-grp-row]", list).map((el) => el.dataset.grpRow);
        persistGroupOrder(ids);

        // 缓动落回最终卡槽，柔和收起阴影
        void row.offsetWidth;
        row.classList.remove("is-dragging");
        row.classList.add("is-settling");
        row.style.transition = "transform 180ms cubic-bezier(0.2, 0.9, 0.3, 1), box-shadow 180ms ease, background-color 180ms ease";
        row.style.transform = "translate3d(0, 0, 0) scale(1)";

        rowSettleTimer = setTimeout(() => {
          rowSettleTimer = null;
          for (const el of $$("[data-grp-row]", list)) {
            el.classList.remove("is-settling");
            el.style.transition = "";
            el.style.transform = "";
          }
        }, 190);
      };

      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onEnd);
      window.addEventListener("pointercancel", onEnd);
      window.addEventListener("mouseup", onEnd);
      window.addEventListener("blur", onEnd);
    });

    $("#groups-manage-list").addEventListener("click", async (e) => {
      const ren = e.target.closest("[data-grp-rename]");
      if (ren) {
        const id = ren.dataset.grpRename;
        const g = (ui.state?.groups || []).find((x) => x.id === id);
        const row = ren.closest("[data-grp-row]");
        if (!row || !g) return;
        row.innerHTML = `
          <input type="text" class="grp-rename-input" value="${esc(g.name)}" aria-label="输入新的分组名称" style="flex:1;padding:5px 8px;border-radius:6px;border:1px solid var(--hairline);background:var(--surface-card)">
          <div class="manage-row-actions">
            <button type="button" class="mini-btn" data-grp-save="${esc(id)}">保存</button>
            <button type="button" class="mini-btn" data-grp-cancel>取消</button>
          </div>
        `;
        const inp = $(".grp-rename-input", row);
        inp?.focus();
        inp?.select();
        inp?.addEventListener("keydown", (ev) => {
          if (ev.key === "Enter" && !ev.isComposing && ev.keyCode !== 229) {
            ev.preventDefault();
            $("[data-grp-save]", row)?.click();
          }
        });
        return;
      }
      const saveBtn = e.target.closest("[data-grp-save]");
      if (saveBtn) {
        const id = saveBtn.dataset.grpSave;
        const row = saveBtn.closest("[data-grp-row]");
        const next = $(".grp-rename-input", row)?.value?.trim();
        if (!next) return;
        try {
          const res = await api(`api/groups/${encodeURIComponent(id)}`, { method: "PATCH", body: { name: next } });
          ui.state = res.state;
          renderGroupsManageModal();
          renderAll();
          toast("分组已重命名", "ok");
        } catch (err) {
          toast(err.message, "err");
        }
        return;
      }
      if (e.target.closest("[data-grp-cancel]")) {
        renderGroupsManageModal();
        return;
      }
      const del = e.target.closest("[data-grp-del]");
      if (del) {
        const id = del.dataset.grpDel;
        const g = (ui.state?.groups || []).find((x) => x.id === id);
        const c = await askConfirm("删除分组", `确定删除分组「${g?.name}」？`, { okText: "删除分组" });
        if (c !== "ok") return;
        try {
          const res = await api(`api/groups/${encodeURIComponent(id)}`, { method: "DELETE" });
          ui.state = res.state;
          renderGroupsManageModal();
          renderAll();
          toast("分组已删除", "ok");
        } catch (err) {
          toast(err.message, "err");
        }
      }
    });

    $("#recycle-search")?.addEventListener("input", (e) => {
      ui.recycleSearch = e.target.value || "";
      renderRecycleModal();
    });
    $("#btn-bin-restore-all")?.addEventListener("click", async () => {
      const cnt = (ui.state?.recycleBin || []).length;
      if (!cnt) return;
      try {
        const res = await api("api/recycle-bin/restore", { method: "POST", body: { all: true } });
        ui.state = res.state;
        if (typeof res.state?.stateVersion === "number") ui.stateVersion = res.state.stateVersion;
        renderRecycleModal();
        renderAll();
        toast(`已恢复 ${res.restoredCount || cnt} 个账号`, "ok");
      } catch (err) {
        toast(err.message, "err");
      }
    });
    $("#btn-bin-purge-all")?.addEventListener("click", async () => {
      const cnt = (ui.state?.recycleBin || []).length;
      if (!cnt) return;
      const c = await askConfirm("清空回收站", `确定彻底删除回收站内全部 ${cnt} 个账号？此操作无法恢复。`, { okText: "清空回收站" });
      if (c !== "ok") return;
      try {
        const res = await api("api/recycle-bin/purge", { method: "POST", body: { all: true } });
        ui.state = res.state;
        if (typeof res.state?.stateVersion === "number") ui.stateVersion = res.state.stateVersion;
        renderRecycleModal();
        renderAll();
        toast(`已清空回收站（彻底删除 ${res.purgedCount || cnt} 个账号）`, "ok");
      } catch (err) {
        toast(err.message, "err");
      }
    });

    $("#recycle-list").addEventListener("click", async (e) => {
      const restore = e.target.closest("[data-bin-restore]");
      if (restore) {
        try {
          const res = await api("api/recycle-bin/restore", { method: "POST", body: { id: restore.dataset.binRestore } });
          ui.state = res.state;
          renderRecycleModal();
          renderAll();
          toast("账号已恢复", "ok");
        } catch (err) {
          toast(err.message, "err");
        }
        return;
      }
      const exp = e.target.closest("[data-bin-export]");
      if (exp) {
        $("#dialog-recycle").close();
        openExportDialog([exp.dataset.binExport], { fromRecycleBin: true });
        return;
      }
      const purge = e.target.closest("[data-bin-purge]");
      if (purge) {
        const c = await askConfirm("彻底删除账号", "彻底删除后无法恢复，确定继续？", { okText: "彻底删除" });
        if (c !== "ok") return;
        try {
          const res = await api("api/recycle-bin/purge", { method: "POST", body: { id: purge.dataset.binPurge } });
          ui.state = res.state;
          renderRecycleModal();
          renderAll();
          toast("已彻底删除", "ok");
        } catch (err) {
          toast(err.message, "err");
        }
      }
    });
  }

  wireDialogsAndToolbar();
  bindEvents();
  (async function initLoad() {
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        await loadState();
        return;
      } catch (err) {
        if (attempt < 2) {
          await new Promise((r) => setTimeout(r, 500 * (attempt + 1)));
        } else {
          toast(`加载失败: ${err.message}`, "err");
        }
      }
    }
  })();
})();
