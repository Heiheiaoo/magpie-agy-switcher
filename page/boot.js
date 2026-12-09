// 沙盒启动页：读取 Magpie 主题、语言和端口配置后跳转到本地回环服务。
(async () => {
  const DEFAULT_PORT = 37429;
  const words = {
    zh: {
      title: "AGY",
      connecting: "正在连接本地切号服务…",
      stopped: (port) => `本地切号服务未运行（127.0.0.1:${port}），请在 Magpie 插件页检查该插件是否已启用。`,
      remote: (port) => `服务仅监听本机回环地址 127.0.0.1:${port}，请在本机打开或做端口转发。`,
      retry: "重试",
    },
    en: {
      title: "AGY",
      connecting: "Connecting to local Antigravity switcher service…",
      stopped: (port) => `Local service is not running (127.0.0.1:${port}). Check that this plugin is enabled in Magpie.`,
      remote: (port) => `This service listens on 127.0.0.1:${port} on the host running Magpie.`,
      retry: "Retry",
    },
  };

  let port = DEFAULT_PORT;
  let theme = "light";
  let lang = "zh";
  let tokens = null;
  let service = "";

  function followLanguage(value) {
    lang = String(value || "zh").toLowerCase().startsWith("en") ? "en" : "zh";
    const t = words[lang];
    document.documentElement.lang = lang === "zh" ? "zh-CN" : "en";
    document.title = t.title;
    document.getElementById("title").textContent = t.title;
    document.getElementById("said").textContent = t.connecting;
    document.getElementById("retry").textContent = t.retry;
  }

  try {
    const current = await window.magpie?.ready;
    if (current) {
      theme = current.dark ? "dark" : "light";
      if (current.lang) lang = String(current.lang).toLowerCase().startsWith("en") ? "en" : "zh";
      tokens = current.tokens || null;
    }
  } catch {}

  try {
    const options = await window.magpie?.options?.get?.();
    const value = Number(options?.port);
    if (Number.isInteger(value) && value > 0 && value < 65536) port = value;
  } catch {}

  try {
    const value = window.magpie?.service;
    if (typeof value === "string" && /^https?:\/\//.test(value)) service = value;
  } catch {}

  followLanguage(lang);
  window.magpie?.onTheme?.((next) => {
    if (!next) return;
    if (typeof next.dark === "boolean") theme = next.dark ? "dark" : "light";
    if (typeof next.lang === "string") followLanguage(next.lang);
  });

  const query = new URLSearchParams();
  query.set("theme", theme);
  query.set("lang", lang);
  query.set("_", String(Date.now()));
  if (tokens && typeof tokens === "object") {
    try {
      const slim = {};
      for (const [k, v] of Object.entries(tokens)) {
        const s = String(v ?? "").trim();
        if (s) slim[k] = s;
      }
      if (Object.keys(slim).length) {
        const bytes = new TextEncoder().encode(JSON.stringify(slim));
        let bin = "";
        for (const b of bytes) bin += String.fromCharCode(b);
        query.set("tokens", btoa(bin));
      }
    } catch {}
  }

  const retry = document.getElementById("retry");
  retry.hidden = false;
  retry.addEventListener("click", () => location.reload());

  if (service) {
    location.replace(service + "?" + query.toString());
    return;
  }

  const host = String(location.hostname || "").toLowerCase().replace(/^\[|\]$/g, "");
  const local = !host || host === "localhost" || host.endsWith(".localhost") || host === "::1" || /^127\./.test(host);
  if (!local) {
    document.getElementById("said").textContent = words[lang].remote(port);
    return;
  }

  const timer = setTimeout(() => {
    const el = document.getElementById("said");
    if (el) el.textContent = words[lang].stopped(port);
  }, 5000);
  location.replace("http://127.0.0.1:" + port + "/?" + query.toString());
  void timer;
})();
