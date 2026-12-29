/**
 * Loon WiFi 定时保活助手 v2.1
 * 适用平台：Loon iOS / iPadOS / macOS (Build 983+)
 *
 * v2.1 专家评审加固点：
 * - 修复白名单假在线盲区：主 204 放行但直连国内 HTTPS 业务请求全失败时同样判定掉线
 * - 替换失效的 qq.com/favicon.ico，standard 改用真实文本 GET (baidu robots.txt 2.8KB)，burst 并发发 ~23KB
 * - 修复 network-changed 延迟顺序（先等 3s 再读 SSID）与 cron/切网并发互斥锁（防重弹）
 * - 压缩单次超时并改为并发 follow-up，最坏总耗时远低于 18s 兜底，杜绝掉线静默被杀
 * - 去掉 ?_ts= 明文指纹拼接 + 增加 1~4s 随机抖动，日志更自然且不破坏带签名的自定义 URL
 * - 修复 HTML 劫持误报（限制门户特征/体积）、&amp; 反转义、相对路径不再污染 2.2.2.2 兜底
 * - 禁用 auto-cookie 防垃圾 Cookie 堆积，正确统计 Uint8Array / Content-Length 体积
 */

const STORE_KEY = "loon_wifi_keepalive_state_v2";
const STATS_KEY = "loon_wifi_keepalive_stats_v1";
const MAX_RECENT_DROPS = 8;
const PRIMARY_PROBE_URL = "http://connect.rom.miui.com/generate_204";
const REFRESH_HTTPS_POOL = [
  { name: "baidu", url: "https://www.baidu.com/robots.txt" },
  { name: "aliyun", url: "https://www.aliyun.com/robots.txt" },
  { name: "qcloud", url: "https://cloud.tencent.com/robots.txt" },
  { name: "bing", url: "https://cn.bing.com/robots.txt" },
  { name: "huawei", url: "https://www.huawei.com/robots.txt" },
];
const BURST_STATIC_URLS = [
  { name: "baidu-ico", url: "https://www.baidu.com/favicon.ico" },
  { name: "qq-ico", url: "https://mat1.gtimg.com/qqcdn/xw/favicon.ico" },
];
const PROXY_PROBE_URL = "https://cp.cloudflare.com/generate_204";
const DEFAULT_PORTAL_URL =
  "http://2.2.2.2/ac_portal/addisclaimer/pc.html?template=addisclaimer&tabs=sms&vlanid=0";

const PRIMARY_TIMEOUT_MS = 4000;
const FOLLOWUP_TIMEOUT_MS = 3500;
const HARD_GUARD_MS = 18000;
const NETWORK_CHANGE_DELAY_MS = 3000;
const NETWORK_CHANGE_DEBOUNCE_MS = 25000;
const INFLIGHT_LOCK_MS = 20000;
const RETRY_DELAY_MS = 1500;
const CRON_JITTER_MIN_MS = 1000;
const CRON_JITTER_MAX_MS = 4000;
const NOTIFY_COOLDOWN_MS = 15 * 60 * 1000;
const STATE_TTL_MS = 60 * 60 * 1000;

const BROWSER_UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15";
const PLACEHOLDER_RE = /^\$?\{[a-zA-Z0-9_]+\}$/;
const INVALID_SSID_RE = /^(<(redacted|unknown\s*ssid)>|null|undefined)$/i;

const VALID_MODES = ["standard", "lite", "burst", "custom"];
const VALID_ROUTES = ["DIRECT", "BOTH", "AUTO"];
const VALID_NOTIFY_MODES = ["smart", "drop_only", "silent", "verbose"];

function safeDecode(str) {
  try {
    return decodeURIComponent(str);
  } catch (_) {
    return str;
  }
}

function cleanStr(val, fallback) {
  if (val === undefined || val === null) return fallback;
  const s = String(val).trim();
  if (PLACEHOLDER_RE.test(s)) return fallback;
  return s;
}

function toBool(val, fallback) {
  if (typeof val === "boolean") return val;
  if (typeof val === "number") return val !== 0;
  if (typeof val === "string") {
    const s = val.trim().toLowerCase();
    if (s === "true" || s === "1" || s === "yes" || s === "on") return true;
    if (s === "false" || s === "0" || s === "no" || s === "off") return false;
  }
  return fallback;
}

function sanitizeUrl(val) {
  const s = cleanStr(val, "");
  if (!s) return "";
  if (/^https?:\/\/\S+/i.test(s)) return s;
  console.log(`[WiFi保活] 地址格式无效「${s}」，已忽略`);
  return "";
}

function parseArgs() {
  const defaults = {
    ssid: "",
    mode: "standard",
    cron: "*/5 * * * *",
    route: "DIRECT",
    notifyMode: "smart",
    triggerOnChange: true,
    portalUrl: DEFAULT_PORTAL_URL,
    customUrl: "",
  };

  if (typeof $argument === "undefined" || $argument === null) {
    return defaults;
  }

  let raw = $argument;
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
      try {
        raw = JSON.parse(trimmed);
      } catch (_) {
        raw = {};
      }
    } else if (trimmed.includes("=")) {
      const obj = {};
      trimmed.split("&").forEach((pair) => {
        const idx = pair.indexOf("=");
        if (idx > 0) {
          const k = safeDecode(pair.slice(0, idx).trim());
          const v = safeDecode(pair.slice(idx + 1).trim());
          obj[k] = v;
        }
      });
      raw = obj;
    } else {
      raw = {};
    }
  } else if (Array.isArray(raw)) {
    raw = {
      ssid: raw[0],
      mode: raw[1],
      cron: raw[2],
      route: raw[3],
      notifyMode: raw[4],
      triggerOnChange: raw[5],
      portalUrl: raw[6],
      customUrl: raw[7],
    };
  }

  if (typeof raw !== "object" || raw === null) {
    return defaults;
  }

  const mode = cleanStr(raw.mode, defaults.mode).toLowerCase();
  const route = cleanStr(raw.route, defaults.route).toUpperCase();
  const notifyMode = cleanStr(raw.notifyMode, defaults.notifyMode).toLowerCase();
  const parsedPortalUrl = sanitizeUrl(raw.portalUrl);

  return {
    ssid: cleanStr(raw.ssid, defaults.ssid),
    mode: VALID_MODES.includes(mode) ? mode : defaults.mode,
    cron: cleanStr(raw.cron, defaults.cron) || defaults.cron,
    route: VALID_ROUTES.includes(route) ? route : defaults.route,
    notifyMode: VALID_NOTIFY_MODES.includes(notifyMode) ? notifyMode : defaults.notifyMode,
    triggerOnChange: toBool(raw.triggerOnChange, defaults.triggerOnChange),
    portalUrl: parsedPortalUrl || defaults.portalUrl,
    customUrl: sanitizeUrl(raw.customUrl),
  };
}

function getCurrentSsid() {
  try {
    if (typeof $config !== "undefined" && typeof $config.getConfig === "function") {
      const conf = JSON.parse($config.getConfig() || "{}");
      const s = conf && typeof conf.ssid === "string" ? conf.ssid.trim() : "";
      if (s && !INVALID_SSID_RE.test(s)) return s;
    }
  } catch (e) {
    console.log(`[WiFi保活] 读取 $config.getConfig() 失败: ${e}`);
  }
  return "";
}

function loadState() {
  try {
    if (typeof $persistentStore !== "undefined" && typeof $persistentStore.read === "function") {
      const text = $persistentStore.read(STORE_KEY);
      if (text) {
        const parsed = JSON.parse(text);
        if (parsed && typeof parsed === "object") return parsed;
      }
    }
  } catch (_) {
    // ignore
  }
  return {
    status: "unknown",
    lastNotifyAt: 0,
    lastRunAt: 0,
    inFlightAt: 0,
    ssid: "",
    networkKey: "",
    updatedAt: 0,
  };
}

function saveState(state) {
  try {
    if (typeof $persistentStore !== "undefined" && typeof $persistentStore.write === "function") {
      $persistentStore.write(JSON.stringify(state), STORE_KEY);
    }
  } catch (e) {
    console.log(`[WiFi保活] 保存状态失败: ${e}`);
  }
}

function pad2(n) {
  return n < 10 ? `0${n}` : String(n);
}

function formatDateKey(ts) {
  const d = new Date(ts);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

function formatTimeStr(ts) {
  const d = new Date(ts);
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}

function recordDailyStats({ ts, ssid, isNetworkChanged, ok, retried, elapsedMs, reason }) {
  try {
    if (
      typeof $persistentStore === "undefined" ||
      typeof $persistentStore.read !== "function" ||
      typeof $persistentStore.write !== "function"
    ) {
      return;
    }

    const todayKey = formatDateKey(ts);
    const timeStr = formatTimeStr(ts);
    let stats = null;

    try {
      const raw = $persistentStore.read(STATS_KEY);
      if (raw) stats = JSON.parse(raw);
    } catch (_) {
      stats = null;
    }

    if (!stats || typeof stats !== "object" || stats.date !== todayKey) {
      const prevDay =
        stats && typeof stats === "object" && stats.date
          ? {
              date: stats.date,
              ssid: stats.ssid || "",
              total: Number(stats.total || 0),
              ok: Number(stats.ok || 0),
              drop: Number(stats.drop || 0),
              retryRecovered: Number(stats.retryRecovered || 0),
              firstRun: stats.firstRun || "",
              lastRun: stats.lastRun || "",
              avgMs: Number(stats.avgMs || 0),
              recentDrops: Array.isArray(stats.recentDrops) ? stats.recentDrops.slice(-MAX_RECENT_DROPS) : [],
            }
          : null;

      stats = {
        date: todayKey,
        ssid: ssid || "",
        total: 0,
        ok: 0,
        drop: 0,
        cronRuns: 0,
        netChangeRuns: 0,
        retryRecovered: 0,
        firstRun: timeStr,
        lastRun: timeStr,
        avgMs: 0,
        recentDrops: [],
        prevDay,
      };
    }

    const prevTotal = Number(stats.total || 0);
    const nextTotal = prevTotal + 1;
    const prevAvg = Number(stats.avgMs || 0);
    const safeElapsed = Number.isFinite(elapsedMs) && elapsedMs >= 0 ? elapsedMs : 0;

    stats.total = nextTotal;
    stats.avgMs = Math.round((prevAvg * prevTotal + safeElapsed) / nextTotal);
    stats.lastRun = timeStr;
    if (!stats.firstRun) stats.firstRun = timeStr;
    if (ssid) stats.ssid = ssid;
    if (isNetworkChanged) {
      stats.netChangeRuns = Number(stats.netChangeRuns || 0) + 1;
    } else {
      stats.cronRuns = Number(stats.cronRuns || 0) + 1;
    }

    if (ok) {
      stats.ok = Number(stats.ok || 0) + 1;
      if (retried) {
        stats.retryRecovered = Number(stats.retryRecovered || 0) + 1;
      }
    } else {
      stats.drop = Number(stats.drop || 0) + 1;
      if (!Array.isArray(stats.recentDrops)) stats.recentDrops = [];
      stats.recentDrops.push({
        t: timeStr,
        s: ssid || "",
        r: String(reason || "").slice(0, 100),
      });
      if (stats.recentDrops.length > MAX_RECENT_DROPS) {
        stats.recentDrops = stats.recentDrops.slice(-MAX_RECENT_DROPS);
      }
    }

    $persistentStore.write(JSON.stringify(stats), STATS_KEY);
  } catch (e) {
    console.log(`[WiFi保活] 写入统计失败: ${e}`);
  }
}

function showDailyReport(args) {
  const now = Date.now();
  const todayKey = formatDateKey(now);
  const currentSsid = getCurrentSsid();
  const state = loadState();

  let stats = null;
  try {
    if (typeof $persistentStore !== "undefined" && typeof $persistentStore.read === "function") {
      const raw = $persistentStore.read(STATS_KEY);
      if (raw) stats = JSON.parse(raw);
    }
  } catch (_) {
    stats = null;
  }

  const statusMap = { online: "在线", offline: "掉线", unknown: "未知" };
  const stateStatus = statusMap[state.status] || "未知";
  const stateLastStr = state.lastRunAt ? formatTimeStr(Number(state.lastRunAt)) : "-";

  if (!stats || typeof stats !== "object" || !stats.date) {
    const title = `WiFi 保活日报 (${todayKey})`;
    const sub = `当前 WiFi: ${currentSsid || "未连接/未授权"} | 上次状态: ${stateStatus}`;
    const body = state.lastRunAt
      ? `今日尚无新统计记录（上次执行：${state.ssid || "未知"} ${stateLastStr}，状态 ${stateStatus}）。等命中目标 WiFi「${args.ssid || "任意"}」后会自动开始统计。`
      : `暂无保活统计记录，等命中目标 WiFi「${args.ssid || "任意"}」触发执行后会自动累计。`;
    console.log(`[WiFi保活日报]\n${title}\n${sub}\n${body}`);
    sendNotification(title, sub, body);
    return { title, sub, body };
  }

  const isToday = stats.date === todayKey;
  const display = stats;
  const ssidLabel = display.ssid || state.ssid || args.ssid || "未知 WiFi";
  const rate = display.total > 0 ? `${Math.round((display.ok / display.total) * 100)}%` : "-";
  const title = isToday ? `WiFi 保活日报 (${display.date})` : `WiFi 保活日报 (最近: ${display.date})`;
  const sub = `${ssidLabel} | 在线率 ${rate} | 均耗 ${display.avgMs || 0}ms`;

  const lines = [
    `触发 ${display.total} 次（定时 ${display.cronRuns || 0} / 切网 ${display.netChangeRuns || 0}）`,
    `成功 ${display.ok} 次 | 掉线 ${display.drop} 次 | 重试救回 ${display.retryRecovered || 0} 次`,
    `时段：${display.firstRun || "-"} ~ ${display.lastRun || "-"}（当前状态：${stateStatus}）`,
  ];

  if (Array.isArray(display.recentDrops) && display.recentDrops.length > 0) {
    const dropSummary = display.recentDrops
      .slice(-3)
      .map((d) => `${d.t} ${d.r}`)
      .join("；");
    lines.push(`最近掉线：${dropSummary}`);
  }

  if (isToday && display.prevDay && display.prevDay.date) {
    const p = display.prevDay;
    lines.push(`昨日(${p.date})：${p.ok}/${p.total} 次成功，掉线 ${p.drop} 次`);
  }

  const body = lines.join("\n");
  console.log(`[WiFi保活日报]\n${title}\n${sub}\n${body}`);
  sendNotification(title, sub, body);
  return { title, sub, body };
}

function sendNotification(title, subtitle, body, attach) {
  if (typeof $notification === "undefined" || typeof $notification.post !== "function") return;
  try {
    if (attach) {
      $notification.post(title, subtitle, body, attach);
    } else {
      $notification.post(title, subtitle, body);
    }
  } catch (_) {
    try {
      $notification.post(title, subtitle, body);
    } catch (e2) {
      console.log(`[WiFi保活] 发送通知失败: ${e2}`);
    }
  }
}

function getHeaderCaseInsensitive(headers, targetKey) {
  if (!headers || typeof headers !== "object") return "";
  const lower = targetKey.toLowerCase();
  for (const k of Object.keys(headers)) {
    if (k.toLowerCase() === lower) {
      return String(headers[k] || "");
    }
  }
  return "";
}

function unescapeHtmlUrl(url) {
  return String(url || "")
    .trim()
    .replace(/^['"]|['"]$/g, "")
    .replace(/&amp;/gi, "&");
}

function isIpHost(url) {
  const m = String(url || "").match(/^https?:\/\/(\d{1,3}(?:\.\d{1,3}){3})(?:[:/?#]|$)/i);
  return Boolean(m);
}

function resolveRedirectUrl(baseUrl, target) {
  const t = unescapeHtmlUrl(target);
  if (!t) return "";
  if (/^https?:\/\//i.test(t)) return t;
  const m = baseUrl.match(/^(https?:)\/\/([^/?#]+)/i);
  if (!m) return "";
  if (t.startsWith("//")) return `${m[1]}${t}`;
  // 相对路径（如 /ac_portal/...）仅在原请求本身就是 IP 地址时才拼接，避免把探测域名拼成死链覆盖 2.2.2.2 兜底
  if (t.startsWith("/") && isIpHost(baseUrl)) {
    return `${m[1]}//${m[2]}${t}`;
  }
  return "";
}

function looksLikePortalTarget(target) {
  const s = String(target || "").toLowerCase();
  if (!s) return false;
  return (
    s.includes("/ac_portal/") ||
    s.includes("portal") ||
    s.includes("captive") ||
    s.includes("auth") ||
    s.includes("login") ||
    /^https?:\/\/(2\.2\.2\.|1\.1\.1\.|10\.|172\.(1[6-9]|2\d|3[01])\.|192\.168\.)/i.test(s)
  );
}

function extractHtmlPortalRedirect(baseUrl, html) {
  if (!html || typeof html !== "string") return { detected: false, redirectUrl: "" };

  // 1. 深信服专属特征：直接匹配 /ac_portal/
  if (/\/ac_portal\//i.test(html)) {
    const urlMatch = html.match(/https?:\/\/[^\s"'<>]*\/ac_portal\/[^\s"'<>]*/i);
    return {
      detected: true,
      redirectUrl: urlMatch ? unescapeHtmlUrl(urlMatch[0]) : "",
    };
  }

  // 2. <meta http-equiv="refresh" ...>（兼容属性任意顺序和单/双引号）
  const metaTagMatch = html.match(/<meta\b[^>]*http-equiv\s*=\s*["']?refresh["']?[^>]*>/i);
  if (metaTagMatch) {
    const contentMatch = metaTagMatch[0].match(/content\s*=\s*["']([^"']+)["']/i);
    if (contentMatch) {
      const urlMatch = contentMatch[1].match(/url\s*=\s*(['"]?)([^'"\s;>]+)\1/i);
      if (urlMatch && urlMatch[2]) {
        const rawTarget = unescapeHtmlUrl(urlMatch[2]);
        if (html.length < 8192 || looksLikePortalTarget(rawTarget)) {
          return { detected: true, redirectUrl: resolveRedirectUrl(baseUrl, rawTarget) };
        }
      }
    }
  }

  // 3. JS 跳转（仅对短门户劫持页 < 8KB 或目标明显为认证页生效，避免误杀正常自定义网页）
  const jsMatch = html.match(
    /(?:window|top|self|document)?(?:\.(?:top|self))?\.?location(?:\.href)?\s*=\s*["']([^"']+)["']|location\.(?:replace|assign)\(\s*["']([^"']+)["']\s*\)/i
  );
  if (jsMatch) {
    const rawTarget = unescapeHtmlUrl(jsMatch[1] || jsMatch[2] || "");
    if ((html.length < 8192 && /^https?:\/\//i.test(rawTarget)) || looksLikePortalTarget(rawTarget)) {
      return { detected: true, redirectUrl: resolveRedirectUrl(baseUrl, rawTarget) };
    }
  }

  return { detected: false, redirectUrl: "" };
}

function formatErrorSummary(error) {
  const s = String(error || "").trim();
  const domainMatch = s.match(/Error Domain=([^\s]+)\s+Code=(-?\d+)\s+"([^"]+)"/i);
  if (domainMatch) {
    return `${domainMatch[1]} ${domainMatch[2]}: ${domainMatch[3]}`;
  }
  const descMatch = s.match(/NSLocalizedDescription=([^}\n]+)/i);
  if (descMatch) {
    return descMatch[1].trim();
  }
  return s.replace(/^HTTPClient request failed with error:\s*/i, "").slice(0, 80);
}

function evaluateResponse(checkUrl, error, response, data) {
  if (error) {
    return {
      ok: false,
      retryable: true,
      redirectUrl: "",
      status: 0,
      reason: `请求失败（${formatErrorSummary(error)}）`,
    };
  }

  const status = Number((response && (response.status || response.statusCode)) || 0);
  const location = getHeaderCaseInsensitive(response && response.headers, "location");

  if (status >= 300 && status < 400) {
    const redirectUrl = resolveRedirectUrl(checkUrl, location);
    return {
      ok: false,
      retryable: false,
      redirectUrl,
      status,
      reason: location
        ? `检测到认证重定向（HTTP ${status} -> ${location}）`
        : `检测到认证重定向（HTTP ${status}）`,
    };
  }

  const bodyText = typeof data === "string" ? data : "";
  const lowerPath = checkUrl.split(/[?#]/)[0].toLowerCase();

  if (lowerPath.includes("generate_204")) {
    if (status === 204) {
      return { ok: true, retryable: false, redirectUrl: "", status, reason: "HTTP 204" };
    }
    const hijack = extractHtmlPortalRedirect(checkUrl, bodyText);
    return {
      ok: false,
      retryable: false,
      redirectUrl: hijack.redirectUrl,
      status,
      reason: hijack.redirectUrl
        ? `疑似被劫持回认证页（HTTP ${status} -> ${hijack.redirectUrl}）`
        : `连通性异常（期望 HTTP 204，实际 HTTP ${status}）`,
    };
  }

  const htmlHijack = extractHtmlPortalRedirect(checkUrl, bodyText);
  if (htmlHijack.detected) {
    return {
      ok: false,
      retryable: false,
      redirectUrl: htmlHijack.redirectUrl,
      status,
      reason: htmlHijack.redirectUrl
        ? `检测到认证页跳转（HTTP ${status} -> ${htmlHijack.redirectUrl}）`
        : `检测到认证页跳转（HTTP ${status}）`,
    };
  }

  if (lowerPath.endsWith("captive.apple.com/hotspot-detect.html")) {
    const isAppleSuccess =
      status === 200 &&
      bodyText.length > 0 &&
      bodyText.length < 256 &&
      /<title>\s*Success\s*<\/title>/i.test(bodyText) &&
      /<body[^>]*>\s*Success\s*<\/body>/i.test(bodyText);
    if (isAppleSuccess) {
      return { ok: true, retryable: false, redirectUrl: "", status, reason: "HTTP 200 (Apple Success)" };
    }
    return {
      ok: false,
      retryable: false,
      redirectUrl: "",
      status,
      reason: `疑似跳回认证页（HTTP ${status}，非标准 Apple 连通页）`,
    };
  }

  if (status >= 200 && status < 300) {
    return { ok: true, retryable: false, redirectUrl: "", status, reason: `HTTP ${status}` };
  }

  return {
    ok: false,
    retryable: status >= 500,
    redirectUrl: "",
    status,
    reason: `连通性异常（HTTP ${status}）`,
  };
}

function getResponseBytes(resp, data) {
  if (data) {
    if (typeof data === "string") return data.length;
    if (typeof data.byteLength === "number") return data.byteLength;
    if (typeof data.length === "number") return data.length;
  }
  const cl = getHeaderCaseInsensitive(resp && resp.headers, "content-length");
  const n = Number(cl);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function sendHttp(rawUrl, forceDirect, timeoutMs, cb) {
  const opts = {
    url: rawUrl,
    timeout: timeoutMs,
    "auto-redirect": false,
    "auto-cookie": false,
    headers: {
      "User-Agent": BROWSER_UA,
      "Cache-Control": "no-cache, no-store, max-age=0",
      Pragma: "no-cache",
      Connection: "close",
    },
  };
  if (forceDirect) {
    opts.node = "DIRECT";
  }

  let settled = false;
  function safeCb(err, resp, data) {
    if (settled) return;
    settled = true;
    cb(err, resp, data);
  }

  try {
    $httpClient.get(opts, (err, resp, data) => {
      try {
        safeCb(err, resp, data);
      } catch (e) {
        console.log(`[WiFi保活] 回调内部异常: ${e}`);
      }
    });
  } catch (e) {
    safeCb(String(e), null, "");
  }
}

function pickRandom(list) {
  return list[Math.floor(Math.random() * list.length)];
}

function runParallel(tasks, onComplete) {
  if (!tasks.length) return onComplete([]);
  const results = new Array(tasks.length);
  let remaining = tasks.length;

  tasks.forEach((task, idx) => {
    sendHttp(task.url, task.forceDirect, FOLLOWUP_TIMEOUT_MS, (err, resp, data) => {
      const status = Number((resp && (resp.status || resp.statusCode)) || 0);
      const bytes = getResponseBytes(resp, data);
      const bodyText = typeof data === "string" ? data : "";
      const hijack = !err ? extractHtmlPortalRedirect(task.url, bodyText) : { detected: false, redirectUrl: "" };
      const ok = !err && status >= 200 && status < 300 && !hijack.detected;

      const sizeStr = bytes > 0 ? `(${bytes >= 1024 ? `${(bytes / 1024).toFixed(1)}KB` : `${bytes}B`})` : "";
      const summary = err
        ? `${task.label}:ERR`
        : `${task.label}:${status}${hijack.detected ? "(劫持)" : sizeStr}`;

      results[idx] = {
        label: task.label,
        isDirectBusiness: Boolean(task.isDirectBusiness),
        ok,
        redirectUrl: hijack.redirectUrl || "",
        summary,
      };

      remaining -= 1;
      if (remaining === 0) {
        onComplete(results);
      }
    });
  });
}

(function main() {
  const startedAt = Date.now();
  let doneCalled = false;
  let guardTimer = null;

  function finish() {
    if (doneCalled) return;
    doneCalled = true;
    if (guardTimer && typeof clearTimeout === "function") {
      try {
        clearTimeout(guardTimer);
      } catch (_) {
        // ignore
      }
    }
    try {
      $done();
    } catch (_) {
      // ignore
    }
  }

  try {
    guardTimer = setTimeout(() => {
      console.log("[WiFi保活] 执行接近超时上限，强制结束");
      finish();
    }, HARD_GUARD_MS);

    const args = parseArgs();
    const scriptName = typeof $script !== "undefined" && $script && $script.name ? String($script.name) : "";
    if (scriptName.includes("日报")) {
      showDailyReport(args);
      return finish();
    }
    const isNetworkChanged = scriptName.includes("切网");
    const triggerLabel = isNetworkChanged ? "切网" : "定时";

    if (isNetworkChanged && !args.triggerOnChange) {
      console.log("[WiFi保活] 已关闭切网触发，跳过。");
      return finish();
    }

    function runAfterDelay() {
      try {
        const now = Date.now();
        const currentSsid = getCurrentSsid();
        const targetSsids = args.ssid
          ? args.ssid
              .split(/[,，;；]/)
              .map((s) => s.trim())
              .filter(Boolean)
          : [];

        const prev = loadState();

        if (targetSsids.length > 0) {
          if (!currentSsid) {
            console.log(
              "[WiFi保活] 未获取到当前 WiFi SSID，已跳过。请检查系统定位服务是否已授权 Loon，或将插件目标 SSID 留空。"
            );
            return finish();
          }
          if (!targetSsids.includes(currentSsid)) {
            if (prev.status === "offline") {
              saveState({
                status: "unknown",
                lastNotifyAt: 0,
                lastRunAt: prev.lastRunAt || 0,
                inFlightAt: 0,
                ssid: currentSsid,
                networkKey: currentSsid,
                updatedAt: now,
              });
            }
            console.log(
              `[WiFi保活] 当前 WiFi「${currentSsid}」不在目标列表 [${targetSsids.join(", ")}] 中，跳过。`
            );
            return finish();
          }
        }

        const networkKey = currentSsid || "__NO_SSID__";
        const ssidLabel = currentSsid ? `WiFi: ${currentSsid}` : "当前网络";

        // 并发互斥锁：防止 cron 与 network-changed 同时跑、双弹通知
        if (prev.inFlightAt && now - Number(prev.inFlightAt) < INFLIGHT_LOCK_MS) {
          console.log("[WiFi保活] 已有检测任务正在执行，跳过本次重复触发。");
          return finish();
        }

        // 切网防抖（25s）
        if (
          isNetworkChanged &&
          prev.networkKey === networkKey &&
          prev.lastRunAt &&
          now - Number(prev.lastRunAt) < NETWORK_CHANGE_DEBOUNCE_MS
        ) {
          console.log(`[WiFi保活] 切网事件防抖跳过（距上次检测不足 ${NETWORK_CHANGE_DEBOUNCE_MS / 1000}s）。`);
          return finish();
        }

        // 立即落盘并发锁
        saveState({
          status: prev.status || "unknown",
          lastNotifyAt: prev.lastNotifyAt || 0,
          lastRunAt: prev.lastRunAt || 0,
          inFlightAt: now,
          ssid: prev.ssid || currentSsid,
          networkKey: prev.networkKey || networkKey,
          updatedAt: prev.updatedAt || now,
        });

        const probeStartedAt = Date.now();
        const forceDirectPrimary = args.route === "DIRECT" || args.route === "BOTH";
        const primaryUrl = args.customUrl || PRIMARY_PROBE_URL;

        function executeProbe(attempt) {
          sendHttp(primaryUrl, forceDirectPrimary, PRIMARY_TIMEOUT_MS, (err, resp, data) => {
            const result = evaluateResponse(primaryUrl, err, resp, data);

            if (!result.ok && result.retryable && attempt === 1) {
              console.log(
                `[WiFi保活] 首次探测遇到网络波动（${result.reason}），${RETRY_DELAY_MS}ms 后重试 1 次...`
              );
              return setTimeout(() => executeProbe(2), RETRY_DELAY_MS);
            }

            // 跨园区/单域容错：非 custom 模式下，若主探针仅因网络/DNS 失败（非明确 302/劫持），
            // 交叉直连测一次随机国内 HTTPS 站；若直连 HTTPS 正常 200，说明网络在线，避免误报！
            if (!result.ok && result.retryable && !args.customUrl && args.mode !== "custom") {
              const backup = pickRandom(REFRESH_HTTPS_POOL);
              return sendHttp(backup.url, forceDirectPrimary, FOLLOWUP_TIMEOUT_MS, (bErr, bResp, bData) => {
                const bEval = evaluateResponse(backup.url, bErr, bResp, bData);
                if (bEval.ok) {
                  console.log(
                    `[WiFi保活] 主探针异常（${result.reason}），但直连交叉校验(${backup.name})正常 ${bEval.reason}，判定在线`
                  );
                  return continueAfterPrimary(
                    {
                      ok: true,
                      retryable: false,
                      redirectUrl: "",
                      status: bEval.status,
                      reason: `主探针超时，交叉直连(${backup.name}) ${bEval.reason}`,
                    },
                    true,
                    attempt
                  );
                }
                return continueAfterPrimary(result, false, attempt);
              });
            }

            continueAfterPrimary(result, false, attempt);
          });
        }

        function continueAfterPrimary(result, alreadyRefreshedDirect, attempt) {
            const followUpTasks = [];
            if (result.ok) {
              if (args.mode === "standard" && !alreadyRefreshedDirect) {
                const picked = pickRandom(REFRESH_HTTPS_POOL);
                followUpTasks.push({
                  label: `HTTPS续活(${picked.name})`,
                  url: picked.url,
                  forceDirect: forceDirectPrimary,
                  isDirectBusiness: forceDirectPrimary,
                });
              } else if (args.mode === "burst") {
                if (!alreadyRefreshedDirect) {
                  const picked = pickRandom(REFRESH_HTTPS_POOL);
                  followUpTasks.push({
                    label: `文本(${picked.name})`,
                    url: picked.url,
                    forceDirect: forceDirectPrimary,
                    isDirectBusiness: forceDirectPrimary,
                  });
                }
                BURST_STATIC_URLS.forEach((item) => {
                  followUpTasks.push({
                    label: item.name,
                    url: item.url,
                    forceDirect: forceDirectPrimary,
                    isDirectBusiness: forceDirectPrimary,
                  });
                });
              }

              if (args.route === "BOTH") {
                followUpTasks.push({
                  label: "代理保活",
                  url: PROXY_PROBE_URL,
                  forceDirect: false,
                  isDirectBusiness: false,
                });
              }
            }

            runParallel(followUpTasks, (extraResults) => {
              const finishTime = Date.now();
              const elapsedMs = finishTime - probeStartedAt;

              // 白名单盲区校验：若主 204 放行，但直连业务 HTTPS 全部失败，仍判为掉线！
              const directBizTasks = extraResults.filter((r) => r.isDirectBusiness);
              let finalOk = result.ok;
              let finalReason = result.reason;
              let finalRedirectUrl = result.redirectUrl || "";

              if (finalOk && directBizTasks.length > 0 && directBizTasks.every((r) => !r.ok)) {
                finalOk = false;
                finalReason = `主探针放行但直连业务全部失败（${directBizTasks.map((r) => r.summary).join(", ")}）`;
                const foundRedirect = directBizTasks.find((r) => r.redirectUrl);
                if (foundRedirect) finalRedirectUrl = foundRedirect.redirectUrl;
              }

              const latestPrev = loadState();
              const isSameNetwork = latestPrev.networkKey === networkKey;
              const isStateFresh =
                latestPrev.updatedAt && finishTime - Number(latestPrev.updatedAt) <= STATE_TTL_MS;
              const wasOfflineHere = latestPrev.status === "offline" && isSameNetwork && isStateFresh;

              const extraText =
                extraResults.length > 0 ? ` | ${extraResults.map((r) => r.summary).join(", ")}` : "";
              const metaTag = `${triggerLabel}/${args.mode}/${args.route}/${elapsedMs}ms`;

              if (finalOk) {
                console.log(`[WiFi保活] 在线正常 (${ssidLabel}) [${metaTag}] - ${finalReason}${extraText}`);

                if (args.notifyMode === "verbose") {
                  sendNotification(
                    "WiFi 保活调试 - 在线",
                    `${ssidLabel} (${metaTag})`,
                    `${finalReason}${extraText}`
                  );
                } else if (wasOfflineHere && args.notifyMode === "smart") {
                  sendNotification("WiFi 保活已恢复", ssidLabel, `网络连接已恢复正常（${finalReason}）。`);
                }

                saveState({
                  status: "online",
                  lastNotifyAt: 0,
                  lastRunAt: finishTime,
                  inFlightAt: 0,
                  ssid: currentSsid,
                  networkKey,
                  updatedAt: finishTime,
                });
              } else {
                console.log(`[WiFi保活] 检测到掉线 (${ssidLabel}) [${metaTag}] - ${finalReason}`);

                const isFirstDrop = !wasOfflineHere;
                const prevNotifyAt = wasOfflineHere ? Number(latestPrev.lastNotifyAt || 0) : 0;
                const cooldownPassed = finishTime - prevNotifyAt >= NOTIFY_COOLDOWN_MS;

                let shouldNotify = false;
                if (args.notifyMode === "verbose") {
                  shouldNotify = true;
                } else if (args.notifyMode === "smart") {
                  shouldNotify = isFirstDrop || cooldownPassed;
                } else if (args.notifyMode === "drop_only") {
                  shouldNotify = isFirstDrop;
                }

                let nextLastNotifyAt = prevNotifyAt;
                if (shouldNotify) {
                  const targetPortalUrl = finalRedirectUrl || args.portalUrl || "";
                  const attach = targetPortalUrl ? { openUrl: targetPortalUrl } : undefined;
                  const tip = targetPortalUrl
                    ? `${finalReason}，点击通知可直接打开认证页登录。`
                    : `${finalReason}，请重新打开认证页面登录。`;
                  const title = args.notifyMode === "verbose" ? "WiFi 保活调试 - 掉线" : "WiFi 认证可能已掉线";
                  const sub = args.notifyMode === "verbose" ? `${ssidLabel} (${metaTag})` : ssidLabel;
                  sendNotification(title, sub, tip, attach);
                  nextLastNotifyAt = finishTime;
                }

                saveState({
                  status: "offline",
                  lastNotifyAt: nextLastNotifyAt,
                  lastRunAt: finishTime,
                  inFlightAt: 0,
                  ssid: currentSsid,
                  networkKey,
                  updatedAt: finishTime,
                });
              }

              recordDailyStats({
                ts: finishTime,
                ssid: currentSsid,
                isNetworkChanged,
                ok: finalOk,
                retried: attempt > 1 || alreadyRefreshedDirect,
                elapsedMs,
                reason: finalReason,
              });

              finish();
            });
        }

        executeProbe(1);
      } catch (e) {
        console.log(`[WiFi保活] 执行异常: ${e}`);
        finish();
      }
    }

    // 切网先等 3s 让 DHCP/SSID 收敛；定时任务加 1~4s 随机抖动避免整点信标特征
    const initialDelay = isNetworkChanged
      ? NETWORK_CHANGE_DELAY_MS
      : CRON_JITTER_MIN_MS + Math.floor(Math.random() * (CRON_JITTER_MAX_MS - CRON_JITTER_MIN_MS));

    setTimeout(runAfterDelay, initialDelay);
  } catch (e) {
    console.log(`[WiFi保活] 未捕获异常: ${e}`);
    finish();
  }
})();
