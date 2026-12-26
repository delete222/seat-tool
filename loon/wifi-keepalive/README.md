# Loon WiFi 定时保活助手

用于在公司深信服等易空闲超时的 WiFi 环境下，通过 Loon 后台定时发送极轻量的 **DIRECT 直连** HTTP 请求保持会话活跃，并在检测到断网或被重定向回认证页时弹出系统通知。

## 插件订阅链接（Raw）
- 插件：https://raw.githubusercontent.com/delete222/seat-tool/main/loon/wifi-keepalive/wifi_keepalive.lpx
- 脚本：https://raw.githubusercontent.com/delete222/seat-tool/main/loon/wifi-keepalive/wifi_keepalive.js

## 可配置参数（在 Loon 插件详情页直接修改）
| 参数 | 默认值 | 说明 |
| --- | --- | --- |
| 目标 WiFi (SSID) | 留空 | 填公司 WiFi 名称，多个用英文逗号分隔；留空则在任意网络下都会执行 |
| 检测周期 (Cron) | `*/5 * * * *` | 默认每 5 分钟执行一次 |
| 保活检测地址 | `http://captive.apple.com/hotspot-detect.html` | 强制走 `DIRECT` 直连，体积极小且可精准识别认证页劫持 |
| 掉线弹窗提醒 | 开启 | 断网或被重定向回认证页时弹出通知 |
| 恢复弹窗提醒 | 开启 | 从掉线状态恢复后弹出通知 |
| 重复提醒间隔 (分钟) | `15` | 持续掉线时不刷屏；填 `0` 表示仅首次掉线提醒一次 |

## macOS 使用注意事项
1. **防止离开工位休眠**：去 `系统设置 -> 电池 -> 选项`，开启「显示器关闭时防止接通电源自动进入睡眠」，离开时锁屏不合盖，定时任务才会持续执行。
2. **SSID 读取权限**：macOS 读取当前 WiFi 名称需要定位权限。如果填了 SSID 后日志提示读取不到 SSID，请去 `系统设置 -> 隐私与安全性 -> 定位服务` 中给 Loon 开启权限，或者直接将插件里的 SSID 留空。
