# 项目说明

这份文档写实现细节，方便以后接手。README 负责快速上手和界面展示。

## 整体结构

项目是标准 Electron 应用，分主进程和渲染进程两层：

- 主进程 (`main.js`)：托盘、通知、定时器、数据读写、窗口管理、统计聚合。
- 预加载脚本 (`preload.js`)：把主进程能力封装成 `window.reminderAPI` 暴露给页面。页面不直接 `require('electron')`。
- 渲染进程 (`index.html` / `style.css` / `app.js`)：只负责展示和表单交互，所有数据通过 `reminderAPI` 获取或提交。
- 专注窗口 (`focus.html` / `focus-preload.js`)：到点后独立弹出的无边框全屏窗口，与主进程共享完成逻辑。

渲染层加载的是项目目录里的页面，`.dev-app/` 只是 Electron 的可执行壳。开发时改根目录源码，重启应用即可。

## 数据与事件

用户数据目录由 Electron 的 `app.getPath('userData')` 给出，按平台自动解析：

- macOS：`~/Library/Application Support/OnTime Reminder/`
- Windows：`%APPDATA%\OnTime Reminder\`
- Linux：`~/.config/OnTime Reminder/`

目录里固定有两个文件：

- `reminders.json`：提醒条目 + 设置 + 窗口尺寸。
- `events.json`：按日期分桶的事件流水，保留 90 天。

事件类型有 `triggered`、`done`、`snoozed`、`skipped`、`bonus`。等级、连续打卡、徽章、战报看板都从这份流水计算，不在界面里另存一份状态。超过 90 天的日期键会在写入时清掉。

一次性提醒完成后写 `doneAt`；循环型提醒写 `lastHandledAt`，按日历日复位。间隔型（每小时、自定义分钟）只能在到点弹窗里完成，列表行里没有手动加次数的入口，避免重复计数。内置上下班提醒也不显示行内勾选圈。

## 调度

定时器在主进程里用 `setTimeout` 实现，下一次触发时间在主进程计算后通过 `reminders:schedule-preview` 交给页面显示。渲染层不重复实现调度规则。

上班时段规则在 `triggerReminder` 入口生效。默认 09:00–18:00 内才提醒，边界时间包含在内；落在休息时段的固定时间提醒静默跳过，循环型顺延到下一个工作日，一次性提醒直接结束。设置里可以关掉这条规则。内置上下班提醒无论规则开关都会按设置时间触发。

稍后 15 分钟和跳过本次分别写 `snoozedUntil`、`skippedUntil`，不会写成完成。

## 统计规则

- 等级：打卡 +10 XP，提醒触发 +2 XP，每日挑战 +20 XP；每 100 XP 升一级，共 7 档称号。
- 连续天数：从今天往前数，只要当天有 `done` 事件就算一天。
- 每日挑战：按日期哈希从 4 类里轮换（完成 3 次 / 5 次、达成 1 个目标、连续 3 天）。奖励 XP 只进等级，不进打卡次数。
- 徽章：首次打卡、连续 3 天、单日 9 次、早上 6–9 点、晚上 21 点后、全天响应。条件写在徽章下方，不靠图标猜。
- 战报看板：按 7 / 14 / 30 天展示完成数、活跃天数、最长连续、平均完成率和逐日明细。点某一天展开每条提醒的打卡次数。

## 窗口与皮肤

窗口分普通窗口和悬浮窗，尺寸分别记在 `settings.windowSizes` 里，退出前会写回设置。布局按宽度分档：

- ≤520：单列，列表行改为紧凑排布。
- 521–899：单列，内容弹性铺开。
- 900–1199：左右两列，左提醒、右节奏站 + 设置。
- 1200–1599：两列加宽，容器上限放宽到 1440px。
- ≥1600：三栏，提醒列表 / 今日节奏站 / 设置并排；右栏用 `display: contents` 让两张卡片直接成为网格项，避免全屏时内容挤在中间。三栏等高铺满窗口，提醒列表与两张卡片各自滚动；首次进入宽屏会自动展开设置面板（`syncWideSettingsPanel`），用户收起后不再自动展开。

`--ring-size` 和 `--font-display` 用 `clamp()` 跟随窗口缩放。

皮肤共 5 套：`aurora`、`neon`、`deepspace`、`dusk`、`forest`。主进程和渲染层各有一份白名单，新增皮肤时要同时改两处，否则会被过滤回默认。

## 全屏专注提醒

开关在 `focusFullscreenEnabled`，锁定秒数在 `focusLockSeconds`（3–120 秒，默认 10）。到点后独立窗口铺满主屏，置顶等级为 `screen-saver`。锁定期间「完成并解锁」不可用；长按 Esc 3 秒可以临时退出，但不计完成。多条提醒会排队。设置里的「预览效果」走同一套逻辑，不写事件流水。

## IPC 接口

`preload.js` 暴露的主要方法：

| 方法 | 通道 | 用途 |
| --- | --- | --- |
| `listReminders` | `reminders:list` | 读取提醒列表 |
| `getSchedulePreview` | `reminders:schedule-preview` | 读取下一次触发时间 |
| `createReminder` / `updateReminder` / `deleteReminder` | `reminders:create` 等 | 增删改提醒 |
| `restoreReminder` | `reminders:restore` | 撤销删除 |
| `handleReminder` / `snoozeReminder` / `skipReminder` | `reminders:handle` 等 | 到点处理 |
| `getEventsToday` | `events:today` | 今日统计 |
| `getEventsSummary` | `events:summary` | 等级、徽章、热力图 |
| `getEventsHistory` | `events:history` | 逐日战报 |
| `previewDailyDigest` | `events:digest-preview` | 预览战报 |
| `previewFocusLock` | `focus:preview` | 预览全屏锁定 |
| `getSettings` / `updateSettings` | `settings:get` / `settings:update` | 设置读写 |
| `getWindowMode` / `setWindowMode` | `window:get-mode` / `window:set-mode` | 窗口模式 |
| `hideWindow` | `window:hide` | 收起到托盘 |

主进程会主动推送 `reminders:changed`、`reminders:due`、`daily:digest`、`reminders:focus-completed`，页面收到后刷新对应区域。

## 平台差异

源码没有绑定 macOS API：托盘、通知、系统暗色、休眠唤醒都用 Electron 跨平台能力。数据路径由 `app.getPath('userData')` 解析。

- macOS：Dock 图标、登录项、关闭窗口后从托盘恢复都可用。
- Windows / Linux：`npm start` 可直接跑；登录启动依赖 `app.setLoginItemSettings`，行为以系统为准；没有 Dock 逻辑。窗口全部关闭时非 macOS 会直接退出，不会像 macOS 那样保留托盘常驻。
- 打包配置目前只有 `build.mac`，`target: dmg`。要发 Windows / Linux 包，需要补 target、图标和系统签名。
- 内置图标已有 icns/svg/png，Windows 通常还需要 ico。

## 已知边界

- 没有账号体系、没有云同步，换机器不会带走数据。
- 事件流水只留 90 天，更早的战报无法回看。
- dmg 未签名，首次打开可能被 macOS 拦截，需要手动允许。
- 截图目录里的图片由示例数据生成，不来自真实用户记录。
