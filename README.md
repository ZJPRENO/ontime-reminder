# OnTime Reminder

一个简单可运行的 Electron 桌面提醒应用。

## 功能

- 添加、编辑、删除提醒
- 设置事件名称、描述、优先级
- 支持一次、每小时、每天、每周、工作日、自定义分钟间隔
- 支持固定上班、下班提醒
- 支持普通窗口和悬浮窗
- 关闭窗口后保留后台运行，提醒数据保存在本机用户目录

## 运行

```bash
npm install
npm start
```

## 打包

```bash
npm run build:mac
```

## 项目结构

```text
main.js       Electron 主进程、托盘、通知、持久化、提醒调度
preload.js    渲染进程可调用的安全 API
index.html    页面结构
style.css     页面样式
app.js        页面交互逻辑
assets/       图标资源
```
