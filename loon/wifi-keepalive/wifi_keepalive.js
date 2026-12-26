/**
 * Loon WiFi 定时保活脚本
 * 功能：
 * 1. 按插件配置的目标 WiFi (SSID) 过滤，仅在指定 WiFi 下执行（留空则不限网络）
 * 2. 强制走 DIRECT 发送极轻量 HTTP 请求，刷新深信服等 Portal 认证的活跃计时
 * 3. 检测断网、302 重定向或被劫持回认证页，并在状态变化/超过冷却期时弹出系统通知
 */

const STORE_KEY = "loon_wifi_keepalive_state_v1";
const DEFAULT_URL = "http://captive.apple.com/hotspot-detect.html";

function parseArgs() {
  const defaults = {
    ssid: "",
    url: DEFAULT_URL,
    notify: true,
    notifyRecover: true,
    notifyCooldown: 15,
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
          const k = decodeURIComponent(pair.slice(0, idx).trim());
          const v = decodeURIComponent(pair.slice(idx + 1).trim());
          obj[k] = v;
        }
      });
      raw = obj;
    } else {
      raw = {};
    }
  }

  if (typeof raw !== "object" || raw === null) {
    return defaults;
  }

  return {
    ssid: raw.ssid !== undefined && raw.ssid !== null ? String(raw.ssid).trim() : defaults.ssid,
    url: raw.url && String(raw.url).trim() ? String(raw.url).trim() : defaults.url,
    notify: toBool(raw.notify, defaults.notify),
    notifyRecover: toBool(raw.notifyRecover, defaults.notifyRecover),
    notifyCooldown: toNonNegativeNumber(raw.notifyCooldown, defaults.notifyCooldown),
  };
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

function toNonNegativeNumber(val, fallback) {
  if (val === undefined || val === null || val === "") return fallback;
  const n = Number(val);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

function getCurrentSsid() {
  try {
    if (typeof $config !== "undefined" && typeof $config.getConfig === "function") {
      const conf = JSON.parse($config.getConfig() || "{}");
      if (conf && typeof conf.ssid === "string" && conf.ssid.trim()) {
        return conf.ssid.trim();
      }
    }
  } catch (e) {
    console.log(`[WiFi保活] 读取 $config.getConfig() 失败: ${e}`);
  }

  try {
    if (
      typeof $network !== "undefined" &&
      $network &&
      $network.wifi &&
      typeof $network.wifi.ssid === "string" &&
      $network.wifi.ssid.trim()
    ) {
      return $network.wifi.ssid.trim();
    }
  } catch (_) {
    // ignore
  }

  return "";
}

function loadState() {
  try {
    if (typeof $persistentStore !== "undefined" && typeof $persistentStore.read === "function") {
      const text = $persistentStore.read(STORE_KEY);
      if (text) {
        const parsed = JSON.parse(text);
        if (parsed && typeof parsed === "object") {
          return parsed;
        }
      }
    }
  } catch (_) {
    // ignore
  }
  return { status: "unknown", lastNotifyAt: 0, ssid: "" };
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
  if (typeof $notification !== "undefined" && typeof $notification.post === "function") {
    if (attach) {
      $notification.post(title, subtitle, body, attach);
    } else {
      $notification.post(title, subtitle, body);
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

function evaluateResponse(checkUrl, error, response, data) {
  if (error) {
    return {
      ok: false,
      reason: `直连请求失败（${String(error)}）`,
    };
  }

  const status = Number((response && (response.status || response.statusCode)) || 0);
  const location = getHeaderCaseInsensitive(response && response.headers, "location");

  if (status >= 300 && status < 400) {
    const redirectUrl = /^https?:\/\//i.test(location) ? location : "";
    return {
      ok: false,
      redirectUrl,
      reason: location
        ? `检测到认证重定向（HTTP ${status} -> ${location}）`
        : `检测到认证重定向（HTTP ${status}）`,
    };
  }

  const lowerUrl = checkUrl.toLowerCase();
  const bodyText = typeof data === "string" ? data : "";

  if (lowerUrl.includes("captive.apple.com/hotspot-detect.html")) {
    if (status === 200 && bodyText.includes("Success")) {
      return { ok: true, reason: "HTTP 200 (Success)" };
    }
    return {
      ok: false,
      reason: `疑似跳回认证页（HTTP ${status}，响应体非 Apple 连通页）`,
    };
  }

  if (lowerUrl.includes("generate_204")) {
    if (status === 204) {
      return { ok: true, reason: "HTTP 204" };
    }
    return {
      ok: false,
      reason: `连通性异常（期望 HTTP 204，实际 HTTP ${status}）`,
    };
  }

  if (status >= 200 && status < 300) {
    return { ok: true, reason: `HTTP ${status}` };
  }

  return {
    ok: false,
    reason: `连通性异常（HTTP ${status}）`,
  };
}

(function main() {
  const args = parseArgs();
  const currentSsid = getCurrentSsid();
  const targetSsids = args.ssid
    ? args.ssid
        .split(/[,，]/)
        .map((s) => s.trim())
        .filter(Boolean)
    : [];

  if (targetSsids.length > 0) {
    if (!currentSsid) {
      console.log(
        `[WiFi保活] 未获取到当前 WiFi SSID，已跳过。若在 macOS 上已连 WiFi 却读取不到 SSID，请检查「系统设置 -> 隐私与安全性 -> 定位服务」是否已授权 Loon，或将插件目标 SSID 留空。`
      );
      return $done();
    }
    if (!targetSsids.includes(currentSsid)) {
      console.log(`[WiFi保活] 当前 WiFi「${currentSsid}」不在目标列表 [${targetSsids.join(", ")}] 中，跳过。`);
      return $done();
    }
  }

  const ssidLabel = currentSsid ? `WiFi: ${currentSsid}` : "当前网络";
  const options = {
    url: args.url,
    node: "DIRECT",
    timeout: 10000,
    "auto-redirect": false,
    headers: {
      "User-Agent": "CaptiveNetworkSupport/1.0 wispr",
      "Cache-Control": "no-cache",
    },
  };

  $httpClient.get(options, (error, response, data) => {
    const result = evaluateResponse(args.url, error, response, data);
    const prev = loadState();
    const now = Date.now();

    if (result.ok) {
      console.log(`[WiFi保活] 在线正常 (${ssidLabel}) - ${result.reason}`);
      if (prev.status === "offline" && args.notifyRecover) {
        sendNotification("WiFi 保活已恢复", ssidLabel, "网络连接已恢复正常，认证状态在线。");
      }
      saveState({ status: "online", lastNotifyAt: 0, ssid: currentSsid });
    } else {
      console.log(`[WiFi保活] 检测到掉线 (${ssidLabel}) - ${result.reason}`);
      const isFirstDrop = prev.status !== "offline";
      const cooldownMs = args.notifyCooldown * 60 * 1000;
      const cooldownPassed =
        args.notifyCooldown > 0 && now - Number(prev.lastNotifyAt || 0) >= cooldownMs;

      let nextLastNotifyAt = Number(prev.lastNotifyAt || 0);
      if (args.notify && (isFirstDrop || cooldownPassed)) {
        const attach = result.redirectUrl ? { openUrl: result.redirectUrl } : undefined;
        const tip = result.redirectUrl
          ? `${result.reason}，点击通知可直接打开认证页登录。`
          : `${result.reason}，请重新打开认证页面登录。`;
        sendNotification("WiFi 认证可能已掉线", ssidLabel, tip, attach);
        nextLastNotifyAt = now;
      }

      saveState({ status: "offline", lastNotifyAt: nextLastNotifyAt, ssid: currentSsid });
    }

    $done();
  });
})();
