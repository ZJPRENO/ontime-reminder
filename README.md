# OnTime Reminder

一个用 Electron 写的桌面提醒工具，源码可在 macOS、Windows、Linux 上运行。数据只保存在本机，不需要登录，也不联网。当前仓库只配置了 macOS dmg 打包；其他平台可以先 `npm start` 直接运行，打包配置需要按平台补。

## 功能

- 提醒类型：一次性、每小时、每天、每周、工作日、自定义分钟间隔。
- 支持优先级、描述、每日目标（计量打卡）、暂停和结束。
- 到点弹窗可完成、稍后 15 分钟、跳过本次。间隔型提醒只能在弹窗里打卡，列表里不提供手动加次数。
- 内置上班、下班提醒，时间跟随设置里的上下班时间。
- 默认只在上班时段提醒（09:00–18:00），下班时段到点不弹窗、不计数，上班后自动恢复。可关闭。
- 普通窗口和悬浮窗两种模式，窗口尺寸分别记忆；布局按宽度自适应，全屏/大屏下改为提醒列表、今日节奏站、设置三栏。
- 五套皮肤：极光、霓虹、深空、薄暮、森屿。
- 全屏专注提醒：到点覆盖主屏，锁定倒计时结束后才能点「完成并解锁」。锁定秒数可改，设置里可预览。
- 每日战报：默认 20:00 汇总当天进度，可关闭或改时间。
- 战报看板：按 7 / 14 / 30 天查看完成数、活跃天数、连续天数、平均完成率和逐日明细。
- 等级、XP、连续打卡、每日挑战、成就徽章和 7 日热力图。挑战奖励只加到等级进度，不加到打卡次数。
- 快捷键：`N` 新建提醒，`Esc` 关闭弹层或收起行菜单，`⌘/Ctrl + Enter` 保存表单。

## 截图

以下截图用示例数据渲染，用于展示界面；运行时读取的是本机数据目录里的记录。

主界面：下一次提醒、今日进度、列表和今日节奏站。

![主界面](docs/screenshots/01-main.png)

战报看板：按天查看完成情况和明细。

![战报看板](docs/screenshots/02-history.png)

设置：上下班时间、窗口模式、皮肤、每日战报和全屏专注提醒。

![设置](docs/screenshots/03-settings.png)

新建提醒：提醒方式、优先级、时间和每日目标。

![新建提醒](docs/screenshots/04-create.png)

全屏/大屏：提醒列表、今日节奏站、设置三栏并排，面板高度铺满窗口。

![宽屏布局](docs/screenshots/05-wide.png)

## 运行

需要 Node.js 和 npm。

```bash
npm install
npm start
```

`npm start` 会调用 `scripts/start.js` 准备开发壳并启动 Electron。开发时直接改根目录的 `main.js`、`app.js`、`index.html`、`style.css`，重启应用即可生效；`.dev-app/` 只是启动壳，不要在那里改代码。

## 打包

```bash
npm run build:mac
```

产物在 `dist/`。当前 `package.json` 的 `build.mac` 只配置了 dmg，且 `identity: null`，打出来的包没有签名；对外分发前需要配置开发者签名和公证。图标可以用 `npm run generate-icon` 重新生成。

Windows / Linux 暂无打包脚本。需要的话在 `build` 下补 `win` / `linux` target 与对应图标（`assets/` 目前只有 icns/svg/png），再用 `electron-builder --win` 或 `--linux` 构建。

## 数据

数据放在 Electron 的 `userData` 目录里：

- macOS：`~/Library/Application Support/OnTime Reminder/`
- Windows：`%APPDATA%\OnTime Reminder\`
- Linux：`~/.config/OnTime Reminder/`

目录里有两个文件：

- `reminders.json`：提醒条目和设置。
- `events.json`：事件流水，保留 90 天。战报看板、等级、连续打卡和徽章都从这个文件算。

删除提醒会先进撤销快照，轻提示里点「撤销」可以恢复。清除这两个文件会丢失本机所有提醒和统计记录。

## 项目结构

| 文件 | 作用 |
| --- | --- |
| `main.js` | Electron 主进程：托盘、通知、调度、数据读写、窗口管理、统计聚合 |
| `preload.js` | 渲染层可调用的 `reminderAPI`，页面不直接依赖 Electron |
| `index.html` | 主界面结构 |
| `style.css` | 样式、皮肤和布局 |
| `app.js` | 页面交互、渲染和表单逻辑 |
| `focus.html` / `focus-preload.js` | 全屏专注提醒窗口 |
| `scripts/start.js` | 开发启动脚本 |
| `scripts/generate-icon.js` | 图标生成脚本 |
| `assets/` | 图标资源 |

更细的实现说明见 [docs/PROJECT.md](docs/PROJECT.md)。
