# Loon WiFi 定时保活助手 (v2.3)

适用于 **Loon iOS / iPadOS / macOS (Build 983+)**。针对企业多园区深信服（`2.2.2.2/ac_portal/`）等易空闲超时的 WiFi 环境，提供定时 + 切网直连/双路径保活、双探针并发跨园区容错、认证劫持秒级提醒与一键诊断日报。

## 插件订阅链接（Raw）
- 插件：https://raw.githubusercontent.com/delete222/seat-tool/main/loon/wifi-keepalive/wifi_keepalive.lpx
- 脚本：https://raw.githubusercontent.com/delete222/seat-tool/main/loon/wifi-keepalive/wifi_keepalive.js

## 可配置参数（在 Loon 插件详情页直接修改）
| 参数 | 控件 | 可选值（加粗为默认） | 说明 |
| --- | --- | --- | --- |
| 目标 WiFi (SSID) | 输入框 | 留空 | 公司 WiFi 名，多个用逗号/分号分隔；**iPhone 强烈建议填写具体 SSID**（留空在 5G 下也会执行） |
| 保活发包模式 (`mode`) | 下拉 | **`standard`** / `lite` / `burst` / `custom` | `standard`: 204 探针 + 国内 HTTPS 文本双检；`lite`: 极简单包；`burst`: 并发多包 (~23KB)；`custom`: 仅请求自定义地址 |
| 检测周期 (`cron`) | 下拉 | **`*/5 * * * *`** / `*/3` / `*/2` / `*/10` / `*/15` | Mac 推荐 `*/3 * * * *`，iPhone 推荐 `*/5 * * * *`（若分园区超时较严可改 `*/3`） |
| 发包路径 (`route`) | 下拉 | **`DIRECT`** / `BOTH` / `AUTO` | `DIRECT`: 纯直连；`BOTH`: 直连刷深信服 + 代理发 204 防 VPN 假死（Mac 推荐）；`AUTO`: 跟随规则 |
| 通知模式 (`notifyMode`) | 下拉 | **`smart`** / `drop_only` / `silent` / `verbose` | `smart`: 掉线+15分钟冷却+恢复提醒；`drop_only`: 仅首次掉线；`silent`: 静默；`verbose`: 每次执行均弹窗（现场实测用） |
| 切网/重连立即检测 | 开关 | **`true`** / `false` | 刚连上 WiFi 或亮屏重连延迟 3 秒后立即检测（在线态 25 秒防抖，掉线态立即复检） |
| 工作日20点自动推日报 | 开关 | `true` / **`false`** | 关闭时仅手动点击「查看WiFi保活日报」脚本触发；开启后工作日 20:00 当日有记录时自动推送 |
| 兜底认证页地址 (`portalUrl`) | 输入框 | `http://2.2.2.2/ac_portal/...` | 掉线点击通知时若未抓到动态跳转地址，则直接打开此认证页（留空也内置此默认地址） |
| 自定义检测/心跳地址 | 输入框 | 留空 | 可填公司内网探测页或深信服心跳 URL |

> 插件内置 `bypass-tun = 2.2.2.2/32`、`skip-proxy = 2.2.2.2` 和 `IP-CIDR,2.2.2.2/32,DIRECT,no-resolve`（不再强绑 `[Host] server:system`，避免跨同名园区沿用旧系统 DNS 缓存超时）。
