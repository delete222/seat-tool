/**
 * Loon WiFi 定时保活助手 v2
 * 适用平台：Loon iOS / iPadOS / macOS (Build 983+)
 *
 * 核心特性：
 * 1. 四种发包模式：
 *    - standard (默认): 非白名单 HTTP 204 掉线探针 + 国内常规 HTTPS HEAD 刷深信服活跃计时
 *    - lite: 仅发 1 次轻量 204 探针，极致省电
 *    - burst: 204 探针 + 多个国内 HTTPS 小静态资源 (~20-40KB)，应对最小字节/包数阈值网关
 *    - custom: 仅请求用户自定义 URL（如公司内网页或深信服心跳接口）
 * 2. 三种路由路径：
 *    - DIRECT: 强制直连（精准抓 302/劫持 + 刷新深信服 AC 在线计时）
 *    - BOTH: 直连保深信服 AC + 代理发 204 刷新 VPN 隧道 NAT 映射防假死
 *    - AUTO: 跟随 Loon 当前分流规则
 * 3. 四种通知模式：smart / drop_only / silent / verbose（现场调试模式）
 * 4. 切网/亮屏触发（network-changed）自动延迟 2.5s + 25s 防抖
 * 5. 识别 301/302 重定向及 HTTP 200 HTML/JS 认证页劫持，通知附带 openUrl 点击直达认证页
 * 6. 按网络隔离状态 + 60 分钟 TTL，防跨网/隔天误报；单次网络错误自动重试 1 次防切 AP 误报
 */

const STORE_KEY = "loon_wifi_keepalive_state_v2";
const PRIMARY_PROBE_URL = "http://connect.rom.miui.com/generate_204";
const REFRESH_HTTPS_URL = "https://www.baidu.com/";
const BURST_URLS = [
  "https://www.baidu.com/favicon.ico",
  "https://www.qq.com/favicon.ico",
];
const PROXY_PROBE_URL = "https://cp.cloudflare.com/generate_204";

const DEFAULT_PORTAL_URL =
  "http://2.2.2.2/ac_portal/addisclaimer/pc.html?template=addisclaimer&tabs=sms&vlanid=0";
const REQUEST_TIMEOUT_MS = 6000;
const HARD_GUARD_MS = 18000;
const NETWORK_CHANGE_DELAY_MS = 2500;
const NETWORK_CHANGE_DEBOUNCE_MS = 25000;
const RETRY_DELAY_MS = 1800;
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
  console.log(`[WiFi保活] 自定义地址格式无效「${s}」，已忽略`);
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

  try {
    if (
      typeof $network !== "undefined" &&
      $network &&
      $network.wifi &&
      typeof $network.wifi.ssid === "string"
    ) {
      const s = $network.wifi.ssid.trim();
      if (s && !INVALID_SSID_RE.test(s)) return s;
    }
  } catch (_) {
    // ignore
  }

  return "";
}

function isLikelyCellularOnly(currentSsid) {
  if (currentSsid) return false;
  try {
    if (typeof $network !== "undefined" && $network) {
      const hasWifi = Boolean($network.wifi && $network.wifi.ssid && !INVALID_SSID_RE.test($network.wifi.ssid));
      const hasCellular = Boolean(
        $network.cellular &&
          ($network.cellular.carrier || $network.cellular.radio || $network.cellular.interface)
      );
      if (hasCellular && !hasWifi) return true;
    }
  } catch (_) {
    // ignore
  }
  return false;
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

function buildNoCacheUrl(rawUrl) {
  const hashIdx = rawUrl.indexOf("#");
  const base = hashIdx >= 0 ? rawUrl.slice(0, hashIdx) : rawUrl;
  const hash = hashIdx >= 0 ? rawUrl.slice(hashIdx) : "";
  const sep = base.includes("?") ? "&" : "?";
  const nonce = `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  return `${base}${sep}_ts=${nonce}${hash}`;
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

function resolveRedirectUrl(baseUrl, target) {
  const t = String(target || "").trim();
  if (!t) return "";
  if (/^https?:\/\//i.test(t)) return t;
  const m = baseUrl.match(/^(https?:)\/\/([^/?#]+)/i);
  if (!m) return "";
  if (t.startsWith("//")) return `${m[1]}${t}`;
  if (t.startsWith("/")) return `${m[1]}//${m[2]}${t}`;
  return "";
}

function extractHtmlPortalRedirect(baseUrl, html) {
  if (!html || typeof html !== "string") return { detected: false, redirectUrl: "" };

  const metaMatch = html.match(
    /<meta[^>]+http-equiv\s*=\s*["']?refresh["']?[^>]+content\s*=\s*["'][^"']*url\s*=\s*([^"'>\s;]+)/i
  );
  if (metaMatch && metaMatch[1]) {
    return { detected: true, redirectUrl: resolveRedirectUrl(baseUrl, metaMatch[1]) };
  }

  const jsMatch = html.match(
    /(?:window|top|self|document)?\.?location(?:\.href)?\s*=\s*["']([^"']+)["']|location\.replace\(\s*["']([^"']+)["']\s*\)/i
  );
  if (jsMatch) {
    const rawTarget = jsMatch[1] || jsMatch[2] || "";
    return { detected: true, redirectUrl: resolveRedirectUrl(baseUrl, rawTarget) };
  }

  if (/\/ac_portal\//i.test(html)) {
    const urlMatch = html.match(/https?:\/\/[^\s"'<>]*\/ac_portal\/[^\s"'<>]*/i);
    return { detected: true, redirectUrl: urlMatch ? urlMatch[0] : "" };
  }

  return { detected: false, redirectUrl: "" };
}

function evaluateResponse(checkUrl, error, response, data) {
  if (error) {
    return {
      ok: false,
      retryable: true,
      redirectUrl: "",
      status: 0,
      reason: `请求失败（${String(error)}）`,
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

function sendHttp(method, rawUrl, forceDirect, cb) {
  const opts = {
    url: buildNoCacheUrl(rawUrl),
    timeout: REQUEST_TIMEOUT_MS,
    "auto-redirect": false,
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

  const fn =
    method === "HEAD" && typeof $httpClient.head === "function"
      ? $httpClient.head.bind($httpClient)
      : $httpClient.get.bind($httpClient);

  try {
    fn(opts, (err, resp, data) => {
      try {
        cb(err, resp, data);
      } catch (e) {
        console.log(`[WiFi保活] 请求回调异常: ${e}`);
        cb(String(e), null, "");
      }
    });
  } catch (e) {
    cb(String(e), null, "");
  }
}

function runSequence(tasks, idx, summaries, onComplete) {
  if (idx >= tasks.length) {
    return onComplete(summaries);
  }
  const task = tasks[idx];
  sendHttp(task.method, task.url, task.forceDirect, (err, resp, data) => {
    const status = Number((resp && (resp.status || resp.statusCode)) || 0);
    const bytes = typeof data === "string" ? data.length : 0;
    const tag = task.label;
    if (err) {
      summaries.push(`${tag}:ERR(${String(err).slice(0, 30)})`);
    } else {
      summaries.push(`${tag}:${status}${bytes > 0 ? `(${Math.round(bytes / 1024)}KB)` : ""}`);
    }
    runSequence(tasks, idx + 1, summaries, onComplete);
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
    const isNetworkChanged = scriptName.includes("切网");
    const triggerLabel = isNetworkChanged ? "切网" : "定时";

    if (isNetworkChanged && !args.triggerOnChange) {
      console.log("[WiFi保活] 已关闭切网触发，跳过。");
      return finish();
    }

    const currentSsid = getCurrentSsid();
    const targetSsids = args.ssid
      ? args.ssid
          .split(/[,，;；]/)
          .map((s) => s.trim())
          .filter(Boolean)
      : [];

    const prev = loadState();
    const now = Date.now();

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
    } else if (isLikelyCellularOnly(currentSsid)) {
      console.log("[WiFi保活] 当前为纯蜂窝网络，跳过 WiFi 保活。");
      return finish();
    }

    const networkKey = currentSsid || "__NO_SSID__";
    const ssidLabel = currentSsid ? `WiFi: ${currentSsid}` : "当前网络";

    if (
      isNetworkChanged &&
      prev.networkKey === networkKey &&
      prev.lastRunAt &&
      now - Number(prev.lastRunAt) < NETWORK_CHANGE_DEBOUNCE_MS
    ) {
      console.log(`[WiFi保活] 切网事件防抖跳过（距上次检测不足 ${NETWORK_CHANGE_DEBOUNCE_MS / 1000}s）。`);
      return finish();
    }

    const forceDirectPrimary = args.route === "DIRECT" || args.route === "BOTH";
    const primaryUrl = args.customUrl || PRIMARY_PROBE_URL;

    function executeProbe(attempt) {
      sendHttp("GET", primaryUrl, forceDirectPrimary, (err, resp, data) => {
        const result = evaluateResponse(primaryUrl, err, resp, data);

        if (!result.ok && result.retryable && attempt === 1) {
          console.log(
            `[WiFi保活] 首次探测遇到网络波动（${result.reason}），${RETRY_DELAY_MS}ms 后重试 1 次...`
          );
          return setTimeout(() => executeProbe(2), RETRY_DELAY_MS);
        }

        const followUpTasks = [];
        if (result.ok) {
          if (args.mode === "standard") {
            followUpTasks.push({
              label: "HTTPS续活",
              method: "HEAD",
              url: REFRESH_HTTPS_URL,
              forceDirect: forceDirectPrimary,
            });
          } else if (args.mode === "burst") {
            BURST_URLS.forEach((u, i) => {
              followUpTasks.push({
                label: `多包${i + 1}`,
                method: "GET",
                url: u,
                forceDirect: forceDirectPrimary,
              });
            });
          }

          if (args.route === "BOTH") {
            followUpTasks.push({
              label: "代理保活",
              method: "GET",
              url: PROXY_PROBE_URL,
              forceDirect: false,
            });
          }
        }

        runSequence(followUpTasks, 0, [], (extraSummaries) => {
          const finishTime = Date.now();
          const elapsedMs = finishTime - startedAt;
          const isSameNetwork = prev.networkKey === networkKey;
          const isStateFresh = prev.updatedAt && finishTime - Number(prev.updatedAt) <= STATE_TTL_MS;
          const wasOfflineHere = prev.status === "offline" && isSameNetwork && isStateFresh;
          const extraText = extraSummaries.length > 0 ? ` | ${extraSummaries.join(", ")}` : "";
          const metaTag = `${triggerLabel}/${args.mode}/${args.route}/${elapsedMs}ms`;

          if (result.ok) {
            console.log(`[WiFi保活] 在线正常 (${ssidLabel}) [${metaTag}] - ${result.reason}${extraText}`);

            if (args.notifyMode === "verbose") {
              sendNotification(
                "WiFi 保活调试 - 在线",
                `${ssidLabel} (${metaTag})`,
                `${result.reason}${extraText}`
              );
            } else if (wasOfflineHere && args.notifyMode === "smart") {
              sendNotification("WiFi 保活已恢复", ssidLabel, `网络连接已恢复正常（${result.reason}）。`);
            }

            saveState({
              status: "online",
              lastNotifyAt: 0,
              lastRunAt: finishTime,
              ssid: currentSsid,
              networkKey,
              updatedAt: finishTime,
            });
          } else {
            console.log(`[WiFi保活] 检测到掉线 (${ssidLabel}) [${metaTag}] - ${result.reason}`);

            const isFirstDrop = !wasOfflineHere;
            const prevNotifyAt = wasOfflineHere ? Number(prev.lastNotifyAt || 0) : 0;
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
              const targetPortalUrl = result.redirectUrl || args.portalUrl || "";
              const attach = targetPortalUrl ? { openUrl: targetPortalUrl } : undefined;
              const tip = targetPortalUrl
                ? `${result.reason}，点击通知可直接打开认证页登录。`
                : `${result.reason}，请重新打开认证页面登录。`;
              const title = args.notifyMode === "verbose" ? "WiFi 保活调试 - 掉线" : "WiFi 认证可能已掉线";
              const sub = args.notifyMode === "verbose" ? `${ssidLabel} (${metaTag})` : ssidLabel;
              sendNotification(title, sub, tip, attach);
              nextLastNotifyAt = finishTime;
            }

            saveState({
              status: "offline",
              lastNotifyAt: nextLastNotifyAt,
              lastRunAt: finishTime,
              ssid: currentSsid,
              networkKey,
              updatedAt: finishTime,
            });
          }

          finish();
        });
      });
    }

    if (isNetworkChanged) {
      setTimeout(() => executeProbe(1), NETWORK_CHANGE_DELAY_MS);
    } else {
      executeProbe(1);
    }
  } catch (e) {
    console.log(`[WiFi保活] 未捕获异常: ${e}`);
    finish();
  }
})();
