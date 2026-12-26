# Loon WiFi 定时保活助手 (v2)

适用于 **Loon iOS / iPadOS / macOS (Build 983+)**。在公司深信服等易空闲超时的 WiFi 环境下，通过定时 + 切网触发轻量直连/双路径 HTTP 保活，防止认证超时掉线；并在检测到 301/302 重定向或 HTTP 200 认证页劫持时弹窗提醒（点击通知直达认证页）。

## 插件订阅链接（Raw）
- 插件：https://raw.githubusercontent.com/delete222/seat-tool/main/loon/wifi-keepalive/wifi_keepalive.lpx
- 脚本：https://raw.githubusercontent.com/delete222/seat-tool/main/loon/wifi-keepalive/wifi_keepalive.js

## 可配置参数（在 Loon 插件详情页直接修改）
| 参数 | 控件 | 可选值（加粗为默认） | 说明 |
| --- | --- | --- | --- |
| 目标 WiFi (SSID) | 输入框 | 留空 | 公司 WiFi 名，多个用逗号/分号分隔；留空=任意 WiFi/有线网络执行（iPhone 蜂窝自动跳过） |
| 保活发包模式 (`mode`) | 下拉 | **`standard`** / `lite` / `burst` / `custom` | `standard`: 204 探针 + 国内 HTTPS HEAD 双检；`lite`: 极简单包；`burst`: 多包 (~20-40KB)；`custom`: 仅请求自定义地址 |
| 检测周期 (`cron`) | 下拉 | **`*/5 * * * *`** / `*/3` / `*/2` / `*/10` / `*/15` | Mac 推荐 `*/3 * * * *`，iPhone 推荐 `*/5 * * * *` |
| 发包路径 (`route`) | 下拉 | **`DIRECT`** / `BOTH` / `AUTO` | `DIRECT`: 纯直连；`BOTH`: 直连刷深信服 + 代理发 204 防 VPN 假死（Mac 推荐）；`AUTO`: 跟随规则 |
| 通知模式 (`notifyMode`) | 下拉 | **`smart`** / `drop_only` / `silent` / `verbose` | `smart`: 掉线+15分钟冷却+恢复提醒；`drop_only`: 仅首次掉线；`silent`: 静默；`verbose`: 每次执行均弹窗（现场实测用） |
| 切网/重连立即检测 | 开关 | **`true`** / `false` | 刚连上 WiFi 或亮屏重连延迟 2.5 秒立即检测（带 25 秒防抖） |
| 兜底认证页地址 (`portalUrl`) | 输入框 | `http://2.2.2.2/ac_portal/...` | 掉线点击通知时若未抓到动态跳转地址，则直接打开此认证页 |
| 自定义检测/心跳地址 | 输入框 | 留空 | 可填公司内网探测页或深信服心跳 URL |

> 插件内置了 `bypass-tun = 2.2.2.2/32`、`skip-proxy = 2.2.2.2` 和 `IP-CIDR,2.2.2.2/32,DIRECT,no-resolve`，**开着 Loon 也能直接打开 `2.2.2.2` 深信服认证页**，且不会误把认证页心跳劫持进代理节点。

## 推荐配置
- **Mac 端**：`mode = standard`（若仍掉升 `burst`）、`cron = */3 * * * *`、`route = BOTH`、`notifyMode = smart`，开启系统「电池 → 选项 → 显示器关闭时防止接通电源自动进入睡眠」，离开锁屏不合盖。
- **iPhone 端**：`mode = standard`（稳住可降 `lite`）、`cron = */5 * * * *`、`route = DIRECT`、`notifyMode = smart`、`triggerOnChange = true`，并在「设置 → 隐私与安全性 → 定位服务 → Loon」开启「始终 + 精确位置」。
