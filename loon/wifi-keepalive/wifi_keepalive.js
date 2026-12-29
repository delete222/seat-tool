/**
 * Loon WiFi 定时保活助手 v2.3（最终加固版）
 * 适用平台：Loon iOS / iPadOS / macOS (Build 983+)
 *
 * v2.3 架构定型特性：
 * 1. 并发双探针 + 双域严格文本校验：
 *    - 主探针（MIUI HTTP-80 204）遇网络/DNS 波动，800ms 后不再死磕同一域名，
 *      而是并发打「华为 HTTP-80 204（抓分园区动态 302）」+「2 个不同大厂 HTTPS robots.txt（严格 text/plain 非 HTML 校验）」。
 *    - 最坏全链路耗时压至 ~12.8s，远低于 20s 兜底与 25s Loon 超时，彻底杜绝强杀静默。
 * 2. 锁归属令牌 + 超时闭环：
 *    - 仅释放自己持有的 inFlightAt 锁；硬超时兜底自动清锁、落盘掉线状态与统计。
 *    - 规避 Loon 不可靠 clearTimeout 导致的幽灵定时器；所有异步回调均接入致命异常保护。
 * 3. 多园区/移动实战状态机：
 *    - 结算前二次校验实时 SSID，飞行中走离 WiFi 自动放弃，零离网误报。
 *    - 切回 5G 时清理陈旧 offline 状态；offline 态豁免切网 25s 防抖，认证后秒级验证恢复。
 *    - 显式识别深信服 443 TLS 证书劫持、301/302、HTML 跳转、白名单盲区（双域确认防单站误报）。
 * 4. 诊断级日报（$persistentStore）：
 *    - 正常均耗（剔除超时污染）、掉线波次、原因分类（认证/TLS/DNS/业务/超时）、按小时分布、按 SSID 分布；
 *    - 工作日 20:00 自动日报当日无触发时静默不打扰。
 */

const STORE_KEY = "loon_wifi_keepalive_state_v2";
const STATS_KEY = "loon_wifi_keepalive_stats_v1";
const MAX_RECENT_DROPS = 12;

const PRIMARY_PROBE_URL = "http://connect.rom.miui.com/generate_204";
const BACKUP_HTTP_PROBE_URL = "http://connectivitycheck.platform.hicloud.com/generate_204";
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

const PRIMARY_TIMEOUT_MS = 3000;
const FALLBACK_TIMEOUT_MS = 3000;
const FOLLOWUP_TIMEOUT_MS = 3000;
const HARD_GUARD_MS = 20000;
const NETWORK_CHANGE_DELAY_MS = 3000;
const NETWORK_CHANGE_DEBOUNCE_MS = 25000;
const INFLIGHT_LOCK_MS = 22000;
const RETRY_DELAY_MS = 800;
const CRON_JITTER_MIN_MS = 500;
const CRON_JITTER_MAX_MS = 2500;
const NOTIFY_COOLDOWN_MS = 15 * 60 * 1000;
const STATE_TTL_MS = 60 * 60 * 1000;

const BROWSER_UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15";
const PLACEHOLDER_RE = /^\$?\{[a-zA-Z0-9_]+\}$/;
const INVALID_SSID_RE = /^(<(redacted|unknown\s*ssid)>|null|undefined)$/i;
const TLS_ERR_RE = /(certificate|verify\s+server\s+cer|ssl|tls|untrusted|code=-120[0-6])/i;
const DNS_ERR_RE = /(dns|timed?\s*out|timeout|code=100|nodename|resolve|host\s+not\s+found)/i;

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
          if (k in defaults) obj[k] = v;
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

function formatHourKey(ts) {
  return pad2(new Date(ts).getHours());
}

function createEmptyCategories() {
  return { portal: 0, tls: 0, dns: 0, biz: 0, guard: 0, other: 0 };
}

function recordDailyStats({
  ts,
  ssid,
  isNetworkChanged,
  ok,
  isFirstDrop,
  retryRecovered,
  crossChecked,
  dropCategory,
  elapsedMs,
  reason,
}) {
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
    const hourKey = formatHourKey(ts);
    const ssidKey = ssid || "未知WiFi";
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
              dropEpisodes: Number(stats.dropEpisodes || 0),
              okAvgMs:
                Number(stats.ok || 0) > 0 && Number(stats.okMsSum || 0) > 0
                  ? Math.round(Number(stats.okMsSum) / Number(stats.ok))
                  : Number(stats.avgMs || 0),
              firstRun: stats.firstRun || "",
              lastRun: stats.lastRun || "",
            }
          : null;

      stats = {
        date: todayKey,
        ssid: ssid || "",
        total: 0,
        ok: 0,
        drop: 0,
        dropEpisodes: 0,
        cronRuns: 0,
        netChangeRuns: 0,
        retryRecovered: 0,
        crossChecked: 0,
        okMsSum: 0,
        firstRun: timeStr,
        lastRun: timeStr,
        avgMs: 0,
        dropCategories: createEmptyCategories(),
        dropHours: {},
        bySsid: {},
        recentDrops: [],
        prevDay,
      };
    }

    if (!stats.dropCategories || typeof stats.dropCategories !== "object") {
      stats.dropCategories = createEmptyCategories();
    }
    if (!stats.dropHours || typeof stats.dropHours !== "object") stats.dropHours = {};
    if (!stats.bySsid || typeof stats.bySsid !== "object") stats.bySsid = {};
    if (!stats.bySsid[ssidKey]) stats.bySsid[ssidKey] = { ok: 0, drop: 0 };

    const safeElapsed = Number.isFinite(elapsedMs) && elapsedMs >= 0 ? elapsedMs : 0;
    stats.total = Number(stats.total || 0) + 1;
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
      stats.okMsSum = Number(stats.okMsSum || 0) + safeElapsed;
      stats.avgMs = Math.round(stats.okMsSum / stats.ok);
      stats.bySsid[ssidKey].ok = Number(stats.bySsid[ssidKey].ok || 0) + 1;
      if (retryRecovered) stats.retryRecovered = Number(stats.retryRecovered || 0) + 1;
      if (crossChecked) stats.crossChecked = Number(stats.crossChecked || 0) + 1;
    } else {
      stats.drop = Number(stats.drop || 0) + 1;
      if (isFirstDrop) stats.dropEpisodes = Number(stats.dropEpisodes || 0) + 1;
      stats.bySsid[ssidKey].drop = Number(stats.bySsid[ssidKey].drop || 0) + 1;

      const cat = dropCategory && dropCategory in stats.dropCategories ? dropCategory : "other";
      stats.dropCategories[cat] = Number(stats.dropCategories[cat] || 0) + 1;
      stats.dropHours[hourKey] = Number(stats.dropHours[hourKey] || 0) + 1;

      if (!Array.isArray(stats.recentDrops)) stats.recentDrops = [];
      stats.recentDrops.push({
        t: timeStr,
        s: ssid || "",
        c: cat,
        r: String(reason || "").slice(0, 80),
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
  const d = new Date(now);
  const todayKey = formatDateKey(now);
  const isScheduledAutoPush = d.getHours() === 20 && d.getMinutes() === 0 && d.getSeconds() < 20;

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

  const isToday = Boolean(stats && typeof stats === "object" && stats.date === todayKey);

  // 工作日 20:00 自动推日报时，如果今天根本没连公司 WiFi（0 记录），静默不打扰
  if (isScheduledAutoPush && !isToday) {
    console.log("[WiFi保活日报] 今日无触发记录，跳过 20:00 自动推送。");
    return;
  }

  const statusMap = { online: "在线", offline: "掉线", unknown: "未知" };
  const stateStatus = statusMap[state.status] || "未知";
  const stateLastStr = state.lastRunAt ? formatTimeStr(Number(state.lastRunAt)) : "-";

  if (!stats || typeof stats !== "object" || !stats.date) {
    const title = `WiFi 保活日报 (${todayKey})`;
    const sub = `当前 WiFi: ${currentSsid || "未连接/未授权"} | 上次状态: ${stateStatus}`;
    const body = state.lastRunAt
      ? `今日尚无新统计记录（上次执行：${state.ssid || "未知"} ${stateLastStr}，状态 ${stateStatus}）。`
      : `暂无保活统计记录，命中目标 WiFi「${args.ssid || "任意"}」后会自动累计。`;
    console.log(`[WiFi保活日报]\n${title}\n${sub}\n${body}`);
    sendNotification(title, sub, body);
    return;
  }

  const display = stats;
  const ssidLabel = display.ssid || state.ssid || args.ssid || "未知 WiFi";
  const rate = display.total > 0 ? `${Math.round((display.ok / display.total) * 100)}%` : "-";
  const okAvgMs =
    Number(display.ok || 0) > 0 && Number(display.okMsSum || 0) > 0
      ? Math.round(Number(display.okMsSum) / Number(display.ok))
      : Number(display.avgMs || 0);

  const title = isToday ? `WiFi 保活日报 (${display.date})` : `WiFi 保活日报 (最近: ${display.date})`;
  const sub = `${ssidLabel} | 在线率 ${rate} | 正常均耗 ${okAvgMs}ms`;

  const lines = [
    `触发 ${display.total} 次（定时 ${display.cronRuns || 0} / 切网 ${display.netChangeRuns || 0}），成功 ${display.ok}，掉线 ${display.drop}${
      display.dropEpisodes ? `（${display.dropEpisodes} 波）` : ""
    }`,
  ];

  const rescueParts = [];
  if (display.retryRecovered) rescueParts.push(`重试救回 ${display.retryRecovered}`);
  if (display.crossChecked) rescueParts.push(`交叉兜底 ${display.crossChecked}`);
  lines.push(
    `时段：${display.firstRun || "-"} ~ ${display.lastRun || "-"}（当前 ${stateStatus}${
      rescueParts.length ? ` | ${rescueParts.join("，")}` : ""
    }）`
  );

  const cats = display.dropCategories || {};
  const catLabels = [
    ["portal", "认证拦截"],
    ["tls", "TLS劫持"],
    ["dns", "DNS超时"],
    ["biz", "业务失败"],
    ["guard", "脚本超时"],
    ["other", "其他"],
  ]
    .filter(([k]) => Number(cats[k] || 0) > 0)
    .map(([k, label]) => `${label}${cats[k]}`);
  if (catLabels.length > 0) {
    lines.push(`掉线归因：${catLabels.join(" / ")}`);
  }

  if (display.dropHours && typeof display.dropHours === "object") {
    const hourEntries = Object.keys(display.dropHours)
      .sort()
      .map((h) => `${h}点(${display.dropHours[h]})`);
    if (hourEntries.length > 0) {
      lines.push(`掉线时段：${hourEntries.slice(0, 6).join(" ")}`);
    }
  }

  if (Array.isArray(display.recentDrops) && display.recentDrops.length > 0) {
    const brief = display.recentDrops
      .slice(-2)
      .map((item) => `${item.t} ${String(item.r || "").slice(0, 34)}`)
      .join("；");
    lines.push(`最近：${brief}`);
  }

  if (isToday && display.prevDay && display.prevDay.date) {
    const p = display.prevDay;
    lines.push(`昨日(${p.date})：${p.ok}/${p.total} 成功，掉线 ${p.drop} 次`);
  }

  const body = lines.join("\n");
  console.log(`[WiFi保活日报]\n${title}\n${sub}\n${body}`);
  if (Array.isArray(display.recentDrops) && display.recentDrops.length > 0) {
    console.log(
      `[WiFi保活日报-全部最近掉线]\n${display.recentDrops
        .map((x) => `${x.t} [${x.s}] (${x.c || "other"}) ${x.r}`)
        .join("\n")}`
    );
  }
  sendNotification(title, sub, body);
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

  if (/\/ac_portal\//i.test(html)) {
    const urlMatch = html.match(/https?:\/\/[^\s"'<>]*\/ac_portal\/[^\s"'<>]*/i);
    return {
      detected: true,
      redirectUrl: urlMatch ? unescapeHtmlUrl(urlMatch[0]) : "",
    };
  }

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
  return s.replace(/^HTTPClient request failed with error:\s*/i, "").slice(0, 72);
}

function classifyError(error) {
  const s = String(error || "");
  if (TLS_ERR_RE.test(s)) return { category: "tls", label: "疑似深信服 TLS 证书劫持（未认证）" };
  if (DNS_ERR_RE.test(s)) return { category: "dns", label: `DNS/连接超时（${formatErrorSummary(s)}）` };
  return { category: "other", label: `请求失败（${formatErrorSummary(s)}）` };
}

function isStrictRobotsTextOk(resp, data) {
  const status = Number((resp && (resp.status || resp.statusCode)) || 0);
  if (status !== 200) return false;
  const ct = getHeaderCaseInsensitive(resp && resp.headers, "content-type");
  if (/text\/html/i.test(ct)) return false;
  const body = typeof data === "string" ? data : "";
  if (!body || /<\s*(?:!doctype|html|head|body|script)\b/i.test(body)) return false;
  return true;
}

function evaluateResponse(checkUrl, error, response, data, strictPlainText) {
  if (error) {
    const cls = classifyError(error);
    return {
      ok: false,
      retryable: cls.category !== "tls",
      category: cls.category,
      redirectUrl: "",
      status: 0,
      reason: cls.label,
    };
  }

  const status = Number((response && (response.status || response.statusCode)) || 0);
  const location = getHeaderCaseInsensitive(response && response.headers, "location");

  if (status >= 300 && status < 400) {
    const redirectUrl = resolveRedirectUrl(checkUrl, location);
    return {
      ok: false,
      retryable: false,
      category: "portal",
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
      return { ok: true, retryable: false, category: "", redirectUrl: "", status, reason: "HTTP 204" };
    }
    const hijack = extractHtmlPortalRedirect(checkUrl, bodyText);
    const retryable = status === 0 || status >= 500;
    return {
      ok: false,
      retryable,
      category: hijack.detected ? "portal" : retryable ? "other" : "portal",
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
      category: "portal",
      redirectUrl: htmlHijack.redirectUrl,
      status,
      reason: htmlHijack.redirectUrl
        ? `检测到认证页跳转（HTTP ${status} -> ${htmlHijack.redirectUrl}）`
        : `检测到认证页跳转（HTTP ${status}）`,
    };
  }

  if (strictPlainText) {
    if (isStrictRobotsTextOk(response, data)) {
      return { ok: true, retryable: false, category: "", redirectUrl: "", status, reason: "HTTP 200" };
    }
    return {
      ok: false,
      retryable: status === 0 || status >= 500,
      category: status === 200 ? "portal" : "biz",
      redirectUrl: "",
      status,
      reason: `文本校验未通过（HTTP ${status}，疑似拦截页）`,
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
      return { ok: true, retryable: false, category: "", redirectUrl: "", status, reason: "HTTP 200 (Apple Success)" };
    }
    return {
      ok: false,
      retryable: false,
      category: "portal",
      redirectUrl: "",
      status,
      reason: `疑似跳回认证页（HTTP ${status}，非标准 Apple 连通页）`,
    };
  }

  if (status >= 200 && status < 300) {
    return { ok: true, retryable: false, category: "", redirectUrl: "", status, reason: `HTTP ${status}` };
  }

  const retryable = status === 0 || status >= 500;
  return {
    ok: false,
    retryable,
    category: "biz",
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

function pickDistinct(list, count, excludeNames) {
  const excluded = new Set(excludeNames || []);
  const pool = list.filter((item) => !excluded.has(item.name));
  for (let i = pool.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    const tmp = pool[i];
    pool[i] = pool[j];
    pool[j] = tmp;
  }
  return pool.slice(0, count);
}

(function main() {
  const startedAt = Date.now();
  let doneCalled = false;
  let lockToken = 0;
  let activeContext = null;

  function releaseLockIfOwned() {
    if (!lockToken) return;
    try {
      const latest = loadState();
      if (Number(latest.inFlightAt) === lockToken) {
        latest.inFlightAt = 0;
        saveState(latest);
      }
    } catch (_) {
      // ignore
    }
    lockToken = 0;
  }

  function finish() {
    if (doneCalled) return;
    doneCalled = true;
    try {
      $done();
    } catch (_) {
      // ignore
    }
  }

  function onFatalError(err) {
    console.log(`[WiFi保活] 致命异常: ${err}`);
    releaseLockIfOwned();
    finish();
  }

  function remainingBudgetMs() {
    return Math.max(0, HARD_GUARD_MS - (Date.now() - startedAt));
  }

  function sendHttp(rawUrl, forceDirect, timeoutMs, cb) {
    const safeTimeout = Math.max(1200, Math.min(timeoutMs, remainingBudgetMs() - 600));
    const opts = {
      url: rawUrl,
      timeout: safeTimeout,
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
      if (settled || doneCalled) return;
      settled = true;
      try {
        cb(err, resp, data);
      } catch (e) {
        onFatalError(e);
      }
    }

    try {
      $httpClient.get(opts, (err, resp, data) => safeCb(err, resp, data));
    } catch (e) {
      safeCb(String(e), null, "");
    }
  }

  function runParallel(tasks, timeoutMs, onComplete) {
    if (!tasks.length) return onComplete([]);
    const results = new Array(tasks.length);
    let remaining = tasks.length;

    tasks.forEach((task, idx) => {
      sendHttp(task.url, task.forceDirect, timeoutMs, (err, resp, data) => {
        const evalRes = evaluateResponse(task.url, err, resp, data, Boolean(task.strictPlainText));
        const bytes = getResponseBytes(resp, data);
        const sizeStr =
          bytes > 0 ? `(${bytes >= 1024 ? `${(bytes / 1024).toFixed(1)}KB` : `${bytes}B`})` : "";
        const summary = err
          ? `${task.label}:ERR`
          : `${task.label}:${evalRes.status}${evalRes.ok ? sizeStr : `(${evalRes.category || "异常"})`}`;

        results[idx] = {
          label: task.label,
          name: task.name || "",
          isDirectBusiness: Boolean(task.isDirectBusiness),
          isHttpBackup: Boolean(task.isHttpBackup),
          evalRes,
          ok: evalRes.ok,
          redirectUrl: evalRes.redirectUrl || "",
          summary,
        };

        remaining -= 1;
        if (remaining === 0) {
          onComplete(results);
        }
      });
    });
  }

  function settleAndFinish({
    args,
    targetSsids,
    currentSsid,
    networkKey,
    ssidLabel,
    triggerLabel,
    isNetworkChanged,
    probeStartedAt,
    finalOk,
    finalReason,
    finalRedirectUrl,
    dropCategory,
    retryRecovered,
    crossChecked,
    extraSummaries,
  }) {
    // 结算前二次校验实时 SSID：若探测途中已离开目标 WiFi，直接放弃，不记假掉线也不弹窗
    if (targetSsids.length > 0) {
      const liveSsid = getCurrentSsid();
      if (!liveSsid || !targetSsids.includes(liveSsid)) {
        console.log(`[WiFi保活] 探测期间已离开目标 WiFi（当前：${liveSsid || "无WiFi"}），放弃本次结算。`);
        releaseLockIfOwned();
        return finish();
      }
    }

    const finishTime = Date.now();
    const elapsedMs = Math.max(0, finishTime - probeStartedAt);
    const latestPrev = loadState();
    const isSameNetwork = latestPrev.networkKey === networkKey;
    const isStateFresh =
      latestPrev.updatedAt && finishTime - Number(latestPrev.updatedAt) <= STATE_TTL_MS;
    const wasOfflineHere = latestPrev.status === "offline" && isSameNetwork && isStateFresh;
    const isFirstDrop = !finalOk && !wasOfflineHere;

    const extraText = extraSummaries.length > 0 ? ` | ${extraSummaries.join(", ")}` : "";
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
      lockToken = 0;
    } else {
      console.log(`[WiFi保活] 检测到掉线 (${ssidLabel}) [${metaTag}] [${dropCategory}] - ${finalReason}`);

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
      lockToken = 0;
    }

    recordDailyStats({
      ts: finishTime,
      ssid: currentSsid,
      isNetworkChanged,
      ok: finalOk,
      isFirstDrop,
      retryRecovered: Boolean(retryRecovered),
      crossChecked: Boolean(crossChecked),
      dropCategory: finalOk ? "" : dropCategory || "other",
      elapsedMs,
      reason: finalReason,
    });

    finish();
  }

  try {
    const args = parseArgs();
    const scriptName = typeof $script !== "undefined" && $script && $script.name ? String($script.name) : "";

    // 同步日报分支：无需挂硬超时定时器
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

    // 仅对异步探测任务挂载硬超时兜底，且首行检查 doneCalled 防 Loon clearTimeout 不可靠
    setTimeout(() => {
      if (doneCalled) return;
      console.log("[WiFi保活] 执行触达硬超时兜底，执行安全收尾。");
      if (activeContext && lockToken) {
        settleAndFinish({
          ...activeContext,
          finalOk: false,
          finalReason: "探测链路全部超时（触达脚本硬超时兜底）",
          finalRedirectUrl: "",
          dropCategory: "guard",
          retryRecovered: false,
          crossChecked: false,
          extraSummaries: [],
        });
      } else {
        releaseLockIfOwned();
        finish();
      }
    }, HARD_GUARD_MS);

    function runAfterDelay() {
      if (doneCalled) return;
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
        const hasActiveLock = Boolean(prev.inFlightAt && now - Number(prev.inFlightAt) < INFLIGHT_LOCK_MS);

        if (targetSsids.length > 0) {
          if (!currentSsid) {
            // 切回 5G / 断开 WiFi 时清理陈旧的 offline 状态（不破坏在途锁）
            if (prev.status === "offline" && !hasActiveLock) {
              saveState({
                status: "unknown",
                lastNotifyAt: 0,
                lastRunAt: prev.lastRunAt || 0,
                inFlightAt: 0,
                ssid: "",
                networkKey: "",
                updatedAt: now,
              });
            }
            console.log(
              "[WiFi保活] 未获取到当前 WiFi SSID（蜂窝网络或未授权定位），已跳过。"
            );
            return finish();
          }

          if (!targetSsids.includes(currentSsid)) {
            if (prev.status === "offline" && !hasActiveLock) {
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

        if (hasActiveLock) {
          console.log("[WiFi保活] 已有检测任务正在执行，跳过本次重复触发。");
          return finish();
        }

        // 切网防抖（25s）：但处于 offline 状态时豁免防抖，让用户重新认证后立即验证恢复！
        if (
          isNetworkChanged &&
          prev.status !== "offline" &&
          prev.networkKey === networkKey &&
          prev.lastRunAt &&
          now - Number(prev.lastRunAt) < NETWORK_CHANGE_DEBOUNCE_MS
        ) {
          console.log(`[WiFi保活] 切网事件防抖跳过（距上次在线检测不足 ${NETWORK_CHANGE_DEBOUNCE_MS / 1000}s）。`);
          return finish();
        }

        lockToken = now;
        saveState({
          status: prev.status || "unknown",
          lastNotifyAt: prev.lastNotifyAt || 0,
          lastRunAt: prev.lastRunAt || 0,
          inFlightAt: lockToken,
          ssid: prev.ssid || currentSsid,
          networkKey: prev.networkKey || networkKey,
          updatedAt: prev.updatedAt || now,
        });

        const probeStartedAt = Date.now();
        const forceDirectPrimary = args.route === "DIRECT" || args.route === "BOTH";
        const primaryUrl = args.customUrl || PRIMARY_PROBE_URL;

        activeContext = {
          args,
          targetSsids,
          currentSsid,
          networkKey,
          ssidLabel,
          triggerLabel,
          isNetworkChanged,
          probeStartedAt,
        };

        // 首次探测
        sendHttp(primaryUrl, forceDirectPrimary, PRIMARY_TIMEOUT_MS, (err, resp, data) => {
          const primaryRes = evaluateResponse(primaryUrl, err, resp, data, false);

          // 1) 主探针明确成功 -> 进入常规后续保活/校验流程
          if (primaryRes.ok) {
            return runNormalFollowUps(primaryRes, false, false);
          }

          // 2) 主探针捕获明确认证重定向 / HTML 劫持 / TLS 劫持 -> 立刻告警，不浪费时间重试
          if (!primaryRes.retryable) {
            return settleAndFinish({
              ...activeContext,
              finalOk: false,
              finalReason: primaryRes.reason,
              finalRedirectUrl: primaryRes.redirectUrl,
              dropCategory: primaryRes.category || "portal",
              retryRecovered: false,
              crossChecked: false,
              extraSummaries: [],
            });
          }

          // 3) 主探针遇到可重试网络/DNS 波动 -> 等待 800ms
          console.log(
            `[WiFi保活] 主探针遇到波动（${primaryRes.reason}），${RETRY_DELAY_MS}ms 后启动并发交叉验证...`
          );

          setTimeout(() => {
            if (doneCalled) return;

            // custom 模式：仅重试 customUrl 一次
            if (args.customUrl || args.mode === "custom") {
              return sendHttp(primaryUrl, forceDirectPrimary, FALLBACK_TIMEOUT_MS, (e2, r2, d2) => {
                const retryRes = evaluateResponse(primaryUrl, e2, r2, d2, false);
                if (retryRes.ok) {
                  return runNormalFollowUps(retryRes, true, false);
                }
                return settleAndFinish({
                  ...activeContext,
                  finalOk: false,
                  finalReason: retryRes.reason,
                  finalRedirectUrl: retryRes.redirectUrl,
                  dropCategory: retryRes.category || "other",
                  retryRecovered: false,
                  crossChecked: false,
                  extraSummaries: [],
                });
              });
            }

            // 非 custom 模式：并发发 3 路（备用明文 HTTP-80 204 抓动态 302 + 2 个不同大厂 HTTPS 严格文本校验）
            const backupBiz = pickDistinct(REFRESH_HTTPS_POOL, 2);
            const rescueTasks = [
              {
                label: "备用204",
                url: BACKUP_HTTP_PROBE_URL,
                forceDirect: forceDirectPrimary,
                isHttpBackup: true,
                strictPlainText: false,
              },
              ...backupBiz.map((item) => ({
                label: `交叉(${item.name})`,
                name: item.name,
                url: item.url,
                forceDirect: forceDirectPrimary,
                isDirectBusiness: true,
                strictPlainText: true,
              })),
            ];

            runParallel(rescueTasks, FALLBACK_TIMEOUT_MS, (resList) => {
              const httpBackup = resList.find((x) => x.isHttpBackup);
              const bizBackups = resList.filter((x) => x.isDirectBusiness);
              const summaries = resList.map((x) => x.summary);

              // 只要备用明文 HTTP-80 抓到明确的 302 / HTML 认证页劫持 -> 100% 掉线，保留动态跳转 URL！
              if (httpBackup && !httpBackup.ok && httpBackup.evalRes.category === "portal") {
                return settleAndFinish({
                  ...activeContext,
                  finalOk: false,
                  finalReason: httpBackup.evalRes.reason,
                  finalRedirectUrl: httpBackup.redirectUrl,
                  dropCategory: "portal",
                  retryRecovered: false,
                  crossChecked: false,
                  extraSummaries: summaries,
                });
              }

              const bizOkCount = bizBackups.filter((x) => x.ok).length;
              const httpOk = Boolean(httpBackup && httpBackup.ok);

              // 在线判定：备用 204 通过且至少 1 个业务 HTTPS 文本通过，或者 2 个不同大厂 HTTPS 文本全部通过
              if ((httpOk && bizOkCount >= 1) || bizOkCount >= 2) {
                const routeText = forceDirectPrimary ? "直连" : "规则";
                const rescuedRes = {
                  ok: true,
                  reason: `主探针波动，并发${routeText}交叉校验通过`,
                  redirectUrl: "",
                };
                // 已经完成了真实 HTTPS 业务续活，仅在 route=BOTH 且预算充足时补发代理 204
                if (args.route === "BOTH" && remainingBudgetMs() >= 3500) {
                  return runParallel(
                    [
                      {
                        label: "代理保活",
                        url: PROXY_PROBE_URL,
                        forceDirect: false,
                        isDirectBusiness: false,
                        strictPlainText: false,
                      },
                    ],
                    FOLLOWUP_TIMEOUT_MS,
                    (proxyRes) => {
                      settleAndFinish({
                        ...activeContext,
                        finalOk: true,
                        finalReason: rescuedRes.reason,
                        finalRedirectUrl: "",
                        dropCategory: "",
                        retryRecovered: false,
                        crossChecked: true,
                        extraSummaries: [...summaries, ...proxyRes.map((p) => p.summary)],
                      });
                    }
                  );
                }

                return settleAndFinish({
                  ...activeContext,
                  finalOk: true,
                  finalReason: rescuedRes.reason,
                  finalRedirectUrl: "",
                  dropCategory: "",
                  retryRecovered: false,
                  crossChecked: true,
                  extraSummaries: summaries,
                });
              }

              // 全部交叉校验均未通过 -> 提炼最精确的掉线原因（优先展示 TLS 证书劫持 / 明确重定向）
              const tlsHit = bizBackups.find((x) => x.evalRes && x.evalRes.category === "tls");
              const portalHit = resList.find((x) => x.evalRes && x.evalRes.category === "portal");
              let bestReason = primaryRes.reason;
              let bestCategory = primaryRes.category || "dns";
              let bestRedirect = "";

              if (portalHit) {
                bestReason = portalHit.evalRes.reason;
                bestCategory = "portal";
                bestRedirect = portalHit.redirectUrl || "";
              } else if (tlsHit) {
                bestReason = tlsHit.evalRes.reason;
                bestCategory = "tls";
              } else if (primaryRes.category === "dns") {
                bestReason = `全域名 DNS/连接超时（${summaries.join(", ")}）`;
                bestCategory = "dns";
              }

              return settleAndFinish({
                ...activeContext,
                finalOk: false,
                finalReason: bestReason,
                finalRedirectUrl: bestRedirect,
                dropCategory: bestCategory,
                retryRecovered: false,
                crossChecked: false,
                extraSummaries: summaries,
              });
            });
          }, RETRY_DELAY_MS);
        });

        function runNormalFollowUps(primaryRes, retryRecovered, crossChecked) {
          const followUpTasks = [];
          let firstPickedName = "";

          if (args.mode === "standard") {
            const [picked] = pickDistinct(REFRESH_HTTPS_POOL, 1);
            firstPickedName = picked.name;
            followUpTasks.push({
              label: `HTTPS续活(${picked.name})`,
              name: picked.name,
              url: picked.url,
              forceDirect: forceDirectPrimary,
              isDirectBusiness: forceDirectPrimary,
              strictPlainText: true,
            });
          } else if (args.mode === "burst") {
            const [picked] = pickDistinct(REFRESH_HTTPS_POOL, 1);
            firstPickedName = picked.name;
            followUpTasks.push({
              label: `文本(${picked.name})`,
              name: picked.name,
              url: picked.url,
              forceDirect: forceDirectPrimary,
              isDirectBusiness: forceDirectPrimary,
              strictPlainText: true,
            });
            BURST_STATIC_URLS.forEach((item) => {
              followUpTasks.push({
                label: item.name,
                name: item.name,
                url: item.url,
                forceDirect: forceDirectPrimary,
                isDirectBusiness: forceDirectPrimary,
                strictPlainText: false,
              });
            });
          }

          if (args.route === "BOTH") {
            followUpTasks.push({
              label: "代理保活",
              url: PROXY_PROBE_URL,
              forceDirect: false,
              isDirectBusiness: false,
              strictPlainText: false,
            });
          }

          runParallel(followUpTasks, FOLLOWUP_TIMEOUT_MS, (extraResults) => {
            const directBizTasks = extraResults.filter((r) => r.isDirectBusiness);
            const allDirectBizFailed =
              directBizTasks.length > 0 && directBizTasks.every((r) => !r.ok);

            // standard 模式下单域业务请求失败：为防单一站点偶发波动误报，若预算充足补测另一个大厂
            if (args.mode === "standard" && allDirectBizFailed && remainingBudgetMs() >= 3800) {
              const [second] = pickDistinct(REFRESH_HTTPS_POOL, 1, [firstPickedName]);
              if (second) {
                return runParallel(
                  [
                    {
                      label: `复检(${second.name})`,
                      name: second.name,
                      url: second.url,
                      forceDirect: forceDirectPrimary,
                      isDirectBusiness: forceDirectPrimary,
                      strictPlainText: true,
                    },
                  ],
                  FOLLOWUP_TIMEOUT_MS,
                  (secondRes) => {
                    const combined = [...extraResults, ...secondRes];
                    const secondOk = secondRes.some((r) => r.ok);
                    if (secondOk) {
                      return settleAndFinish({
                        ...activeContext,
                        finalOk: true,
                        finalReason: primaryRes.reason,
                        finalRedirectUrl: "",
                        dropCategory: "",
                        retryRecovered,
                        crossChecked: true,
                        extraSummaries: combined.map((r) => r.summary),
                      });
                    }
                    const tlsHit = combined.find((r) => r.isDirectBusiness && r.evalRes.category === "tls");
                    const redirectHit = combined.find((r) => r.redirectUrl);
                    return settleAndFinish({
                      ...activeContext,
                      finalOk: false,
                      finalReason: tlsHit
                        ? tlsHit.evalRes.reason
                        : `主探针放行但直连双域业务均失败（${combined.filter((r) => r.isDirectBusiness).map((r) => r.summary).join(", ")}）`,
                      finalRedirectUrl: redirectHit ? redirectHit.redirectUrl : "",
                      dropCategory: tlsHit ? "tls" : "biz",
                      retryRecovered: false,
                      crossChecked: false,
                      extraSummaries: combined.map((r) => r.summary),
                    });
                  }
                );
              }
            }

            if (allDirectBizFailed) {
              const tlsHit = directBizTasks.find((r) => r.evalRes.category === "tls");
              const redirectHit = directBizTasks.find((r) => r.redirectUrl);
              return settleAndFinish({
                ...activeContext,
                finalOk: false,
                finalReason: tlsHit
                  ? tlsHit.evalRes.reason
                  : `主探针放行但直连业务全部失败（${directBizTasks.map((r) => r.summary).join(", ")}）`,
                finalRedirectUrl: redirectHit ? redirectHit.redirectUrl : "",
                dropCategory: tlsHit ? "tls" : "biz",
                retryRecovered: false,
                crossChecked: false,
                extraSummaries: extraResults.map((r) => r.summary),
              });
            }

            return settleAndFinish({
              ...activeContext,
              finalOk: true,
              finalReason: primaryRes.reason,
              finalRedirectUrl: "",
              dropCategory: "",
              retryRecovered,
              crossChecked,
              extraSummaries: extraResults.map((r) => r.summary),
            });
          });
        }
      } catch (e) {
        onFatalError(e);
      }
    }

    const initialDelay = isNetworkChanged
      ? NETWORK_CHANGE_DELAY_MS
      : CRON_JITTER_MIN_MS + Math.floor(Math.random() * (CRON_JITTER_MAX_MS - CRON_JITTER_MIN_MS));

    setTimeout(runAfterDelay, initialDelay);
  } catch (e) {
    onFatalError(e);
  }
})();
