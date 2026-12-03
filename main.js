const { app, BrowserWindow, Tray, Menu, ipcMain, Notification, nativeImage, powerMonitor, nativeTheme, screen } = require('electron');
const fs = require('fs');
const path = require('path');

const APP_NAME = 'OnTime Reminder';
const MAX_TIMEOUT = 2_147_483_647;
const FIXED_TIME_GRACE_MS = 60 * 1000;
/* 打卡记录保留天数 */
const STATS_RETENTION_DAYS = 90;
/* 每日战报默认提醒时间；每日挑战完成后的奖励 XP */
const DAILY_DIGEST_DEFAULT_TIME = '20:00';
const DAILY_CHALLENGE_BONUS_XP = 20;
/* 合法皮肤列表：极光 / 霓虹 / 深空 / 薄暮 / 森屿 */
const VALID_SKINS = ['aurora', 'neon', 'deepspace', 'dusk', 'forest'];
/* 全屏专注提醒：到点后锁定屏幕的秒数默认值，实际值由设置 focusLockSeconds 控制 */
const FOCUS_LOCK_SECONDS = 10;
/* 等级称号：按 Lv. 顺序取，超出后沿用最后一项 */
const LEVEL_TITLES = ['启程', '入门', '稳步', '进阶', '熟练', '高阶', '大师'];
/* 等级规则说明：界面上直接展示，避免用户猜 XP 从哪来 */
const LEVEL_RULE = '打卡每次 +10 XP，提醒触发 +2 XP，每日挑战 +20 XP；每 100 XP 升 1 级。';

/* 每日挑战池：按日期哈希轮换，同一天所有用户看到同一挑战 */
const DAILY_CHALLENGES = [
  { id: 'checkin3', title: '完成 3 次打卡', target: 3, kind: 'done-count' },
  { id: 'checkin5', title: '完成 5 次打卡', target: 5, kind: 'done-count' },
  { id: 'goal1', title: '达成 1 个每日目标', target: 1, kind: 'goal' },
  { id: 'streak3', title: '连续打卡 3 天', target: 3, kind: 'streak' }
];

/* 每日战报里附带的一句话，按日期哈希取，避免每天重复 */
const DAILY_QUOTES = [
  '把重要的事，放在最清醒的时间里。',
  '每一次打卡，都是对未来自己的投票。',
  '慢一点没关系，别停下就好。',
  '专注当下，进度自然会来。',
  '今天的完成，是明天的底气。',
  '先做一件小事，节奏就回来了。'
];

let mainWindow = null;
let tray = null;
let reminders = [];
let settings = getDefaultSettings();
let timers = new Map();
let allowQuit = false;
let currentWindowMode = 'standard';
/* 事件流水，独立于 reminders.json 存储 */
let eventLog = { version: 1, days: {} };
let eventSaveTimer = null;
/* 每日战报定时器独立于提醒列表，避免被当成普通提醒处理 */
let dailyDigestTimer = null;
/* 窗口尺寸记忆的防抖定时器，避免拖动窗口时高频写盘 */
let windowSizeSaveTimer = null;
/* 全屏专注提醒：独立覆盖窗口 + 待处理队列，避免多条提醒同时抢焦点 */
let focusWindow = null;
let focusQueue = [];
let activeFocus = null;

app.setName(APP_NAME);

/**
 * 返回应用默认设置；本次改造把固定上下班时间和启动行为集中到主进程保存。
 */
function getDefaultSettings() {
  return {
    workStartTime: '09:00',
    workEndTime: '18:00',
    launchAtLogin: false,
    windowMode: 'standard',
    /* 界面皮肤：aurora 极光 / neon 霓虹 / deepspace 深空 / dusk 薄暮 / forest 森屿，由主进程持久化 */
    skin: 'aurora',
    /* 每日战报：默认开启，每天 20:00 汇总当日进度 */
    dailyDigestEnabled: true,
    dailyDigestTime: DAILY_DIGEST_DEFAULT_TIME,
    /* 仅在上班时间提醒事件：下班休息时段到点不弹窗，上班后自动恢复 */
    remindersWorkHoursOnly: true,
    /* 全屏专注提醒：到点覆盖屏幕的开关与锁定秒数 */
    focusFullscreenEnabled: true,
    focusLockSeconds: FOCUS_LOCK_SECONDS,
    /* 最近一次已发战报的日期键，避免同一天重复打扰 */
    dailyDigestLastDay: '',
    /* 用户手动调整后的窗口尺寸，按模式分别记住，启动时恢复 */
    windowSizes: {
      standard: null,
      floating: null
    }
  };
}

/**
 * 生成唯一 ID；用于主进程创建提醒，避免依赖渲染进程时间戳。
 */
function createId() {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

/**
 * 返回提醒数据文件路径；本次改造将 localStorage 持久化改为用户目录 JSON 文件。
 */
function getStorePath() {
  return path.join(app.getPath('userData'), 'reminders.json');
}

/**
 * 返回事件流水文件路径；本次重构把打卡与状态事件统一合并到 events.json。
 */
function getEventsPath() {
  return path.join(app.getPath('userData'), 'events.json');
}

/**
 * 返回本地日期键 YYYY-MM-DD；事件按天分桶。
 */
function getDayKey(date = new Date()) {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

/**
 * 清理超过保留期的事件；默认保留 90 天。
 */
function pruneEvents() {
  const keys = Object.keys(eventLog.days || {}).sort();
  if (keys.length <= STATS_RETENTION_DAYS) return;

  keys.slice(0, keys.length - STATS_RETENTION_DAYS).forEach((key) => {
    delete eventLog.days[key];
  });
}

/**
 * 读取事件流水；events.json 缺失但历史 stats.json 存在时迁移为 done 事件。
 */
function loadEvents() {
  try {
    const filePath = getEventsPath();
    if (fs.existsSync(filePath)) {
      const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      eventLog = {
        version: 1,
        days: parsed && typeof parsed.days === 'object' ? parsed.days : {}
      };
      pruneEvents();
      return;
    }

    const legacyPath = path.join(app.getPath('userData'), 'stats.json');
    if (fs.existsSync(legacyPath)) {
      const legacy = JSON.parse(fs.readFileSync(legacyPath, 'utf8'));
      eventLog = { version: 1, days: {} };
      Object.entries((legacy && legacy.days) || {}).forEach(([dayKey, records]) => {
        eventLog.days[dayKey] = (Array.isArray(records) ? records : []).map((record) => ({
          id: createId(),
          reminderId: record.reminderId,
          type: 'done',
          amount: Number(record.amount || 1),
          at: Number(record.at || Date.now())
        }));
      });
      pruneEvents();
      saveEventsNow();
      return;
    }

    eventLog = { version: 1, days: {} };
  } catch (error) {
    console.error('[Reminder] 读取事件流水失败，使用空数据。', error);
    eventLog = { version: 1, days: {} };
  }
}

/**
 * 立即落盘事件流水；退出前强制刷写也走这里。
 */
function saveEventsNow() {
  try {
    const filePath = getEventsPath();
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, JSON.stringify(eventLog, null, 2), 'utf8');
  } catch (error) {
    console.error('[Reminder] saveEvents 失败，事件流水未落盘：', error.message);
  }
}

/**
 * 30 秒防抖落盘；避免连续打卡时频繁写文件。
 */
function scheduleSaveEvents() {
  if (eventSaveTimer) return;

  eventSaveTimer = setTimeout(() => {
    eventSaveTimer = null;
    saveEventsNow();
  }, 30 * 1000);

  if (eventSaveTimer.unref) eventSaveTimer.unref();
}

/**
 * 退出前强制刷写事件流水；本次新增，保证防抖窗口内的事件不丢。
 */
function flushEvents() {
  if (eventSaveTimer) {
    clearTimeout(eventSaveTimer);
    eventSaveTimer = null;
  }
  saveEventsNow();
}

/**
 * 追加一条事件；type 取 triggered / done / snoozed / skipped。
 */
function appendEvent(type, reminderId, amount) {
  const dayKey = getDayKey();
  if (!Array.isArray(eventLog.days[dayKey])) eventLog.days[dayKey] = [];

  const event = { id: createId(), reminderId, type, at: Date.now() };
  if (amount !== undefined) event.amount = Number(amount);

  eventLog.days[dayKey].push(event);
  pruneEvents();
  scheduleSaveEvents();
  return event;
}

/**
 * 汇总某天 done 事件的数值；目标型按 amount 累加，非目标型按次数累加。
 */
function getDayTotals(dayKey = getDayKey()) {
  const records = Array.isArray(eventLog.days[dayKey]) ? eventLog.days[dayKey] : [];
  const totals = new Map();

  records.forEach((record) => {
    if (record.type !== 'done') return;
    const key = record.reminderId;
    totals.set(key, (totals.get(key) || 0) + Number(record.amount || 1));
  });

  return Array.from(totals.entries()).map(([reminderId, amount]) => ({ reminderId, amount }));
}

/**
 * 汇总某天各类事件数量；供今日小结使用。
 */
function getDayEventCounts(dayKey = getDayKey()) {
  const records = Array.isArray(eventLog.days[dayKey]) ? eventLog.days[dayKey] : [];
  const counts = { triggered: 0, done: 0, snoozed: 0, skipped: 0 };

  records.forEach((record) => {
    if (counts[record.type] !== undefined) counts[record.type] += 1;
  });

  return counts;
}

/**
 * 日期字符串转稳定哈希；用于每日挑战和每日一言按日期轮换。
 */
function getDayKeyHash(dayKey = getDayKey()) {
  let hash = 0;
  for (const char of dayKey) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  return hash;
}

/**
 * 统计某天 done 事件次数；挑战按「次数」而非 amount 计，避免一次大步进直接达标。
 */
function getDoneEventCount(dayKey = getDayKey()) {
  const records = Array.isArray(eventLog.days[dayKey]) ? eventLog.days[dayKey] : [];
  return records.filter((record) => record.type === 'done').length;
}

/**
 * 统计今日已完成的每日目标数量；目标达成后即使继续打卡也只算一次。
 */
function getGoalHitCount(dayKey = getDayKey()) {
  const totals = new Map(getDayTotals(dayKey).map((item) => [item.reminderId, item.amount]));
  return reminders.filter((reminder) => {
    const goal = reminder.goal || {};
    if (!goal.enabled || !(Number(goal.target) > 0)) return false;
    return Number(totals.get(reminder.id) || 0) >= Number(goal.target);
  }).length;
}

/**
 * 从今天往前数连续有 done 事件的天数；跨天自动复位。
 */
function getStreakCount() {
  const days = eventLog.days || {};
  const cursor = new Date();
  let streak = 0;

  while (true) {
    const records = Array.isArray(days[getDayKey(cursor)]) ? days[getDayKey(cursor)] : [];
    if (!records.some((record) => record.type === 'done')) break;
    streak += 1;
    cursor.setDate(cursor.getDate() - 1);
  }

  return streak;
}

/**
 * 返回当天挑战及其完成/领奖状态；奖励只在首次完成时由 maybeAwardDailyChallenge 落盘。
 */
function getDailyChallengeState(dayKey = getDayKey()) {
  const challenge = DAILY_CHALLENGES[getDayKeyHash(dayKey) % DAILY_CHALLENGES.length];
  let progress = 0;

  if (challenge.kind === 'done-count') progress = getDoneEventCount(dayKey);
  else if (challenge.kind === 'goal') progress = getGoalHitCount(dayKey);
  else progress = getStreakCount();

  const completed = progress >= challenge.target;
  const records = Array.isArray(eventLog.days[dayKey]) ? eventLog.days[dayKey] : [];
  const awarded = records.some((record) => (
    record.type === 'bonus' && record.reminderId === `challenge:${challenge.id}`
  ));

  return {
    id: challenge.id,
    title: challenge.title,
    progress: Math.min(progress, challenge.target),
    target: challenge.target,
    completed,
    awarded,
    bonusXp: DAILY_CHALLENGE_BONUS_XP
  };
}

/**
 * 今日挑战首次达成时追加一条 bonus 事件；重复调用不会重复发奖。
 */
function maybeAwardDailyChallenge() {
  const challenge = getDailyChallengeState();
  if (!challenge.completed || challenge.awarded) return null;

  appendEvent('bonus', `challenge:${challenge.id}`, challenge.bonusXp);
  return challenge;
}

/**
 * 按日期取每日一言；同一天重启应用文案不变。
 */
function getDailyQuote(dayKey = getDayKey()) {
  return DAILY_QUOTES[getDayKeyHash(dayKey) % DAILY_QUOTES.length];
}

/**
 * 汇总跨天事件，生成等级 / 连续打卡 / 成就 / 7 日热力图 / 每日挑战，供今日节奏站使用。
 */
function getEventsSummary() {
  const days = eventLog.days || {};
  const dayKeys = Object.keys(days).sort();
  let totalDone = 0;
  let totalTriggered = 0;
  let earlyBird = false;
  let nightOwl = false;
  let goalCrushed = false;
  let perfectDay = false;
  let bonusXp = 0;

  dayKeys.forEach((key) => {
    const records = Array.isArray(days[key]) ? days[key] : [];
    const dayTotals = new Map();
    let dayDoneEvents = 0;
    let dayTriggered = 0;

    records.forEach((record) => {
      if (record.type === 'done') {
        const amount = Number(record.amount || 1);
        totalDone += amount;
        dayDoneEvents += 1;
        dayTotals.set(record.reminderId, (dayTotals.get(record.reminderId) || 0) + amount);
        const hour = new Date(record.at).getHours();
        if (hour >= 6 && hour < 9) earlyBird = true;
        if (hour >= 21) nightOwl = true;
      }
      if (record.type === 'triggered') {
        totalTriggered += 1;
        dayTriggered += 1;
      }
      if (record.type === 'bonus') bonusXp += Number(record.amount || 0);
    });

    /* 「单日 9 次」按同一条提醒当天累计量判断，与徽章文案一致 */
    if (Array.from(dayTotals.values()).some((value) => value >= 9)) goalCrushed = true;
    if (dayTriggered >= 5 && dayDoneEvents >= dayTriggered) perfectDay = true;
  });

  const streak = getStreakCount();

  /* 最近 7 天热力图 */
  const heatmap = [];
  for (let offset = 6; offset >= 0; offset -= 1) {
    const date = new Date();
    date.setDate(date.getDate() - offset);
    const key = getDayKey(date);
    const records = Array.isArray(days[key]) ? days[key] : [];
    heatmap.push({
      dayKey: key,
      label: `${date.getMonth() + 1}/${date.getDate()}`,
      done: records.filter((record) => record.type === 'done').length,
      triggered: records.filter((record) => record.type === 'triggered').length
    });
  }

  /* 挑战奖励计入等级进度，但不计入今日打卡次数与目标进度 */
  const xp = totalDone * 10 + totalTriggered * 2 + bonusXp;
  const level = Math.floor(xp / 100) + 1;
  /* 徽章名直接写清触发条件，不再用「夜猫子」这类需要猜的叫法 */
  const badges = [
    { id: 'first', icon: '🌱', name: '首次打卡', desc: '完成 1 次提醒打卡', earned: totalDone >= 1 },
    { id: 'streak3', icon: '🔥', name: '连续 3 天', desc: '连续 3 天都有打卡', earned: streak >= 3 },
    { id: 'goal9', icon: '🎯', name: '单日 9 次', desc: '同一条提醒一天完成 9 次', earned: goalCrushed },
    { id: 'early', icon: '🌅', name: '早上 6–9 点', desc: '06:00–09:00 完成打卡', earned: earlyBird },
    { id: 'night', icon: '🌙', name: '晚上 21 点后', desc: '21:00 之后完成打卡', earned: nightOwl },
    { id: 'perfect', icon: '💯', name: '全天响应', desc: '一天提醒 5 次以上且全部完成', earned: perfectDay }
  ];

  return {
    totalDone,
    totalTriggered,
    streak,
    xp,
    level,
    levelTitle: LEVEL_TITLES[Math.min(level - 1, LEVEL_TITLES.length - 1)],
    xpRule: LEVEL_RULE,
    xpInLevel: xp % 100,
    xpToNext: 100,
    bonusXp,
    heatmap,
    badges,
    challenge: getDailyChallengeState()
  };
}

/**
 * 汇总逐日战报：供看板查看每一天的打卡、提醒、完成率与每条提醒明细。
 */
function getEventsHistory() {
  const days = eventLog.days || {};
  const dayKeys = Object.keys(days).filter((key) => isDateValue(key)).sort();
  const nameById = new Map(reminders.map((reminder) => [reminder.id, reminder.name]));

  const rows = dayKeys.map((key) => {
    const records = Array.isArray(days[key]) ? days[key] : [];
    const counts = { triggered: 0, done: 0, snoozed: 0, skipped: 0, bonus: 0 };
    const items = new Map();

    records.forEach((record) => {
      if (counts[record.type] !== undefined) counts[record.type] += 1;
      if (record.type !== 'done') return;

      const previous = items.get(record.reminderId) || {
        reminderId: record.reminderId,
        count: 0,
        amount: 0
      };
      previous.count += 1;
      previous.amount += Number(record.amount || 1);
      items.set(record.reminderId, previous);
    });

    const detail = Array.from(items.values())
      .map((item) => ({
        ...item,
        amount: Math.round(item.amount * 10) / 10,
        name: nameById.get(item.reminderId) || '已删除提醒'
      }))
      .sort((a, b) => b.count - a.count);

    return {
      dayKey: key,
      done: counts.done,
      triggered: counts.triggered,
      snoozed: counts.snoozed,
      skipped: counts.skipped,
      bonus: counts.bonus,
      rate: counts.triggered > 0 ? Math.min(100, Math.round((counts.done / counts.triggered) * 100)) : null,
      detail
    };
  });

  const activeDays = rows.filter((row) => row.done > 0).length;
  const totalDone = rows.reduce((sum, row) => sum + row.done, 0);
  const ratedDays = rows.filter((row) => row.rate !== null);
  const avgRate = ratedDays.length
    ? Math.round(ratedDays.reduce((sum, row) => sum + row.rate, 0) / ratedDays.length)
    : null;

  /* 最长连续：只看有打卡的日期，按日历日相邻判断 */
  let longestStreak = 0;
  let running = 0;
  let previousKey = '';
  rows.forEach((row) => {
    if (row.done <= 0) {
      running = 0;
      previousKey = row.dayKey;
      return;
    }

    const previousDate = previousKey ? new Date(`${previousKey}T00:00:00`) : null;
    const currentDate = new Date(`${row.dayKey}T00:00:00`);
    const adjacent = previousDate && Math.round((currentDate - previousDate) / 86400000) === 1;
    running = adjacent ? running + 1 : 1;
    longestStreak = Math.max(longestStreak, running);
    previousKey = row.dayKey;
  });

  return {
    rows,
    totalDone,
    activeDays,
    longestStreak,
    avgRate,
    retentionDays: STATS_RETENTION_DAYS
  };
}

/**
 * 深拷贝可序列化对象，避免 IPC 返回值被调用侧意外修改主进程状态。
 */
function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

/**
 * 从 SVG 文件创建应用图标；本次修改让开发运行时优先使用 assets/icon.svg。
 */
function createSvgIcon(filePath) {
  const svg = fs.readFileSync(filePath, 'utf8');
  return nativeImage.createFromDataURL(`data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`);
}

/**
 * 读取可用图标资源；本次修改优先使用 icon.svg.png 作为运行时和 Dock 图标。
 */
function createAppIcon() {
  const candidates = [
    path.join(__dirname, 'assets', 'icon.icns'),
    path.join(__dirname, 'assets', 'icon.svg.png'),
    path.join(__dirname, 'assets', 'icon.svg')
  ];

  for (const filePath of candidates) {
    if (!fs.existsSync(filePath)) continue;
    const image = path.extname(filePath) === '.svg' ? createSvgIcon(filePath) : nativeImage.createFromPath(filePath);
    if (!image.isEmpty()) return image;
  }

  if (process.platform === 'darwin') {
    return nativeImage.createFromNamedImage('NSImageNameActionTemplate');
  }

  return nativeImage.createFromDataURL(
    'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII='
  );
}

/**
 * 应用 macOS Dock 图标；本次修改修复开发运行时仍显示 Electron 默认图标的问题。
 */
function applyDockIcon() {
  if (process.platform === 'darwin' && app.dock) {
    app.dock.setIcon(createAppIcon());
  }
}

/**
 * 设置应用菜单；本次修改修复开发模式 macOS 菜单栏仍显示 Electron 的问题。
 */
function createApplicationMenu() {
  const isMac = process.platform === 'darwin';
  const template = [
    ...(isMac ? [{
      label: APP_NAME,
      submenu: [
        { label: `关于 ${APP_NAME}`, role: 'about' },
        { type: 'separator' },
        { label: '隐藏', role: 'hide' },
        { label: '隐藏其他', role: 'hideOthers' },
        { label: '全部显示', role: 'unhide' },
        { type: 'separator' },
        { label: '退出', role: 'quit' }
      ]
    }] : []),
    {
      label: 'File',
      submenu: [
        { label: '显示主窗口', click: showMainWindow },
        { type: 'separator' },
        isMac ? { label: '关闭窗口', role: 'close' } : { label: '退出', role: 'quit' }
      ]
    },
    {
      label: 'Edit',
      submenu: [
        { label: '撤销', role: 'undo' },
        { label: '重做', role: 'redo' },
        { type: 'separator' },
        { label: '剪切', role: 'cut' },
        { label: '复制', role: 'copy' },
        { label: '粘贴', role: 'paste' },
        { label: '全选', role: 'selectAll' }
      ]
    },
    {
      label: 'View',
      submenu: [
        { label: '重新加载', role: 'reload' },
        { label: '切换开发者工具', role: 'toggleDevTools' },
        { type: 'separator' },
        { label: '实际大小', role: 'resetZoom' },
        { label: '放大', role: 'zoomIn' },
        { label: '缩小', role: 'zoomOut' }
      ]
    },
    {
      label: 'Window',
      submenu: [
        { label: '最小化', role: 'minimize' },
        { label: '缩放', role: 'zoom' },
        ...(isMac ? [
          { type: 'separator' },
          { label: '前置全部窗口', role: 'front' }
        ] : [])
      ]
    }
  ];

  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

/**
 * 构造默认上下班提醒；本次改造把固定上下班提醒做成可跟随设置更新的系统提醒。
 */
function createDefaultWorkReminders(nextSettings = settings) {
  const now = Date.now();
  return [
    {
      id: createId(),
      name: '上班提醒',
      description: '工作日开始前提醒',
      priority: 'high',
      type: 'worktime',
      time: nextSettings.workStartTime,
      active: true,
      doneAt: 0,
      lastHandledAt: 0,
      defaultWorkReminder: 'start',
      createdAt: now,
      updatedAt: now
    },
    {
      id: createId(),
      name: '下班提醒',
      description: '工作日结束前提醒',
      priority: 'medium',
      type: 'worktime',
      time: nextSettings.workEndTime,
      active: true,
      doneAt: 0,
      lastHandledAt: 0,
      defaultWorkReminder: 'end',
      createdAt: now,
      updatedAt: now
    }
  ];
}

/**
 * 加载本地 JSON 数据；本次改造让应用重启、窗口关闭后仍能恢复提醒和设置。
 */
function loadStore() {
  try {
    const filePath = getStorePath();
    if (!fs.existsSync(filePath)) {
      reminders = createDefaultWorkReminders(settings);
      saveStore();
      return;
    }

    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    settings = sanitizeSettings({ ...getDefaultSettings(), ...(parsed.settings || {}) });
    reminders = Array.isArray(parsed.reminders) ? parsed.reminders.map(normalizeReminder).filter(Boolean) : [];

    /* 内置上下班提醒的时间始终跟随设置，修正历史数据被误改成 18:12 等偏差 */
    reminders.forEach((reminder) => {
      if (reminder.defaultWorkReminder === 'start') reminder.time = settings.workStartTime;
      if (reminder.defaultWorkReminder === 'end') reminder.time = settings.workEndTime;
    });

    if (reminders.length === 0) {
      reminders = createDefaultWorkReminders(settings);
      saveStore();
      return;
    }

    /* 旧数据升级后立即落盘：保证 version 与 doneAt/lastHandledAt 真正写入文件 */
    const needsUpgrade = Number(parsed.version || 1) < 3
      || (Array.isArray(parsed.reminders) && parsed.reminders.some((item) => (
        item && (item.doneAt === undefined || item.lastHandledAt === undefined)
      )));

    if (needsUpgrade) {
      saveStore();
    }
  } catch (error) {
    console.error('[Reminder] 读取数据失败，使用默认数据。', error);
    settings = getDefaultSettings();
    reminders = createDefaultWorkReminders(settings);
  }
}

/**
 * 保存本地 JSON 数据；本次改造让 CRUD 和触发状态都由主进程统一落盘。
 */
function saveStore() {
  try {
    const filePath = getStorePath();
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(
      filePath,
      JSON.stringify({ version: 3, settings, reminders }, null, 2),
      'utf8'
    );
  } catch (error) {
    console.error('[Reminder] saveStore 失败，提醒数据未落盘：', error.message);
  }
}

/**
 * 校验设置对象；本次修改避免无效时间或窗口模式进入持久化数据。
 */
/**
 * 校验专注锁定秒数：3~120 的整数，非法值回落默认 10 秒；本次修改配合专注提醒开关。
 */
function sanitizeFocusLockSeconds(value) {
  const seconds = Math.round(Number(value));
  if (!Number.isFinite(seconds) || seconds < 3 || seconds > 120) return FOCUS_LOCK_SECONDS;
  return seconds;
}

function sanitizeSettings(nextSettings) {
  const defaults = getDefaultSettings();
  return {
    workStartTime: isTimeValue(nextSettings.workStartTime) ? nextSettings.workStartTime : defaults.workStartTime,
    workEndTime: isTimeValue(nextSettings.workEndTime) ? nextSettings.workEndTime : defaults.workEndTime,
    launchAtLogin: Boolean(nextSettings.launchAtLogin),
    windowMode: nextSettings.windowMode === 'floating' ? 'floating' : 'standard',
    /* 只接受已知皮肤，非法值回落到极光 */
    skin: VALID_SKINS.includes(nextSettings.skin) ? nextSettings.skin : 'aurora',
    /* 上班时段提醒规则：只在显式设为 false 时关闭 */
    remindersWorkHoursOnly: nextSettings.remindersWorkHoursOnly !== false,
    /* 全屏专注提醒：开关 + 锁定秒数（3~120 整数） */
    focusFullscreenEnabled: nextSettings.focusFullscreenEnabled !== false,
    focusLockSeconds: sanitizeFocusLockSeconds(nextSettings.focusLockSeconds),
    dailyDigestEnabled: nextSettings.dailyDigestEnabled !== false,
    dailyDigestTime: isTimeValue(nextSettings.dailyDigestTime) ? nextSettings.dailyDigestTime : defaults.dailyDigestTime,
    /* 仅接受合法日期键或空值，防止外部数据污染调度状态 */
    dailyDigestLastDay: isDateValue(nextSettings.dailyDigestLastDay) || nextSettings.dailyDigestLastDay === ''
      ? String(nextSettings.dailyDigestLastDay)
      : '',
    /* 窗口尺寸只接受安全范围内的整数，避免异常值让窗口无法操作 */
    windowSizes: {
      standard: sanitizeWindowSize(nextSettings.windowSizes && nextSettings.windowSizes.standard),
      floating: sanitizeWindowSize(nextSettings.windowSizes && nextSettings.windowSizes.floating)
    }
  };
}

/**
 * 校验单个窗口尺寸：宽高必须在安全区间内，否则回落到 null 使用默认值。
 */
function sanitizeWindowSize(value) {
  if (!value || typeof value !== 'object') return null;
  const width = Number(value.width);
  const height = Number(value.height);
  if (!Number.isFinite(width) || !Number.isFinite(height)) return null;
  if (width < 300 || width > 3840 || height < 380 || height > 2160) return null;
  return { width: Math.round(width), height: Math.round(height) };
}

/**
 * 解析窗口创建尺寸：优先用户记忆值，首次按屏幕工作区自适应，再夹在安全区间内。
 */
function resolveWindowSize(mode) {
  const isFloating = mode === 'floating';
  const saved = settings.windowSizes && settings.windowSizes[isFloating ? 'floating' : 'standard'];
  /* 屏幕工作区留 40px 余量，避免窗口贴边或超出可视区域 */
  const workArea = screen.getPrimaryDisplay().workArea;
  const maxWidth = Math.max(320, workArea.width - 40);
  const maxHeight = Math.max(400, workArea.height - 40);
  const defaultWidth = isFloating ? 360 : 520;
  const defaultHeight = isFloating ? 520 : 680;
  const width = saved ? saved.width : Math.min(defaultWidth, maxWidth);
  const height = saved ? saved.height : Math.min(defaultHeight, maxHeight);
  return {
    width: Math.min(Math.max(width, 300), maxWidth),
    height: Math.min(Math.max(height, 380), maxHeight)
  };
}

/**
 * 校验提醒对象；本次修改统一兼容旧字段并补齐 active、updatedAt 等运行字段。
 */
function normalizeReminder(input) {
  if (!input || typeof input !== 'object') return null;

  const now = Date.now();
  const type = ['once', 'hourly', 'daily', 'weekly', 'worktime', 'custom'].includes(input.type) ? input.type : 'once';
  const priority = ['high', 'medium', 'low'].includes(input.priority) ? input.priority : 'medium';
  const time = isTimeValue(input.time) ? input.time : '09:00';
  const weekday = Number.isInteger(Number(input.weekday)) ? Number(input.weekday) : 1;
  const customIntervalMinutes = Math.max(1, Number(input.customIntervalMinutes || input.customInterval || 30));
  const goalInput = input.goal && typeof input.goal === 'object' ? input.goal : {};
  const goalTarget = Math.max(0, Number(goalInput.target || 0));

  return {
    id: input.id || createId(),
    name: String(input.name || '未命名提醒').trim(),
    description: String(input.description || '').trim(),
    priority,
    type,
    date: isDateValue(input.date) ? input.date : '',
    time,
    weekday: Math.min(6, Math.max(0, weekday)),
    customIntervalMinutes,
    active: input.active !== false,
    /* 一次性提醒的终态时间：旧数据 completed=true 时用 completedAt 升级 */
    doneAt: type === 'once'
      ? Number(input.doneAt || (input.completed ? (Number(input.completedAt) || now) : 0))
      : 0,
    /* 本轮处理时间：所有类型通用，循环型次日按日历日自动复位 */
    lastHandledAt: Number(input.lastHandledAt || (
      type !== 'once' && input.completed ? (Number(input.completedAt) || now) : 0
    )),
    /* 计量型目标：未开启或目标值非法时视为普通提醒 */
    goal: {
      enabled: Boolean(goalInput.enabled) && goalTarget > 0,
      target: goalTarget,
      unit: String(goalInput.unit || '次').slice(0, 8),
      step: Math.max(0.1, Number(goalInput.step || 1))
    },
    /* 稍后提醒与跳过本次的到期时间，0 表示无 */
    snoozedUntil: Number(input.snoozedUntil || 0),
    skippedUntil: Number(input.skippedUntil || 0),
    defaultWorkReminder: input.defaultWorkReminder || '',
    lastTriggeredAt: Number(input.lastTriggeredAt || 0),
    createdAt: Number(input.createdAt || now),
    updatedAt: Number(input.updatedAt || now)
  };
}

/**
 * 判断字符串是否为 HH:mm；本次修改用于过滤表单和持久化中的无效时间。
 */
function isTimeValue(value) {
  return typeof value === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(value);
}

/**
 * 把 HH:MM 转成当日分钟数；本次修改用于上班时段判定。
 */
function toMinutesOfDay(value) {
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(String(value || ''));
  if (!match) return null;
  return Number(match[1]) * 60 + Number(match[2]);
}

/**
 * 判断时刻是否落在上班时段内（含上下班边界，保证上下班提醒本身能触发）；
 * 起点晚于终点视为隔夜班次，跨午夜仍算上班中。本次修改配合「仅在上班时间提醒」规则。
 */
function isWithinWorkHours(now = new Date()) {
  const start = toMinutesOfDay(settings.workStartTime || '09:00');
  const end = toMinutesOfDay(settings.workEndTime || '18:00');
  if (start === null || end === null) return true;
  const minutes = now.getHours() * 60 + now.getMinutes();
  if (start === end) return true;
  if (start < end) return minutes >= start && minutes <= end;
  return minutes >= start || minutes <= end;
}

/**
 * 判断字符串是否为 YYYY-MM-DD；本次修改让一次性提醒可以绑定具体日期。
 */
function isDateValue(value) {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value);
}

/**
 * 应用系统级设置；本次修改把登录启动同步到 macOS 登录项。
 */
function applySystemSettings() {
  if (app.isPackaged || process.platform === 'darwin') {
    app.setLoginItemSettings({ openAtLogin: settings.launchAtLogin });
  }
}

/**
 * 返回窗口底色；本次新增按系统暗色模式取值，避免暗色下窗口闪现浅色底。
 */
function getWindowBackgroundColor() {
  return nativeTheme.shouldUseDarkColors ? '#1c1c1e' : '#f5f5f7';
}

/**
 * 创建指定模式的窗口；本次修改修复普通窗口和悬浮窗切换时可能残留隐藏窗口的问题。
 */
function createAppWindow(mode = settings.windowMode) {
  const isFloating = mode === 'floating';
  currentWindowMode = isFloating ? 'floating' : 'standard';
  settings.windowMode = currentWindowMode;
  const size = resolveWindowSize(currentWindowMode);

  mainWindow = new BrowserWindow({
    width: size.width,
    height: size.height,
    minWidth: 300,
    minHeight: 380,
    /* 两种模式都允许拖动调整大小，尺寸变化会即时记忆 */
    resizable: true,
    movable: true,
    title: APP_NAME,
    icon: createAppIcon(),
    show: false,
    frame: !isFloating,
    titleBarStyle: isFloating ? 'hidden' : 'hiddenInset',
    /* 悬浮窗没有红绿灯，位置参数无意义；标准窗按 38px 标题栏垂直居中 */
    trafficLightPosition: isFloating ? undefined : { x: 16, y: 12 },
    alwaysOnTop: isFloating,
    skipTaskbar: isFloating,
    backgroundColor: getWindowBackgroundColor(),
    /* 移除 vibrancy：窗口改为不透明，极光背景由页面自绘，避免透明层与自绘背景叠加发灰 */
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: false
    }
  });

  mainWindow.loadFile('index.html');
  mainWindow.setMenuBarVisibility(false);

  mainWindow.once('ready-to-show', () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.show();
    }
  });

  mainWindow.on('minimize', (event) => {
    event.preventDefault();
    mainWindow.hide();
  });

  mainWindow.on('close', (event) => {
    if (allowQuit) return;
    event.preventDefault();
    mainWindow.hide();
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });

  /* 拖动改变窗口大小后记忆尺寸；防抖 300ms，重建窗口时先落盘当前尺寸 */
  mainWindow.on('resize', () => rememberWindowSize());
}

/**
 * 记录当前窗口尺寸到设置并防抖落盘；窗口销毁或退出时先执行确保写入。
 */
function rememberWindowSize() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  const bounds = mainWindow.getBounds();
  const key = currentWindowMode === 'floating' ? 'floating' : 'standard';
  if (!settings.windowSizes) settings.windowSizes = { standard: null, floating: null };
  const current = settings.windowSizes[key];
  if (current && current.width === bounds.width && current.height === bounds.height) return;
  settings.windowSizes[key] = { width: bounds.width, height: bounds.height };
  clearTimeout(windowSizeSaveTimer);
  windowSizeSaveTimer = setTimeout(() => {
    windowSizeSaveTimer = null;
    saveStore();
  }, 300);
}

/**
 * 立即落盘窗口尺寸：切换模式/退出前调用，避免防抖未触发导致尺寸丢失。
 */
function flushWindowSize() {
  clearTimeout(windowSizeSaveTimer);
  windowSizeSaveTimer = null;
  saveStore();
}

/**
 * 创建全屏专注提醒窗口：无边框、覆盖主屏、screen-saver 置顶级别。
 * 不进入原生全屏 Space，避免 macOS 切 Space 后置顶失效。
 */
function createFocusWindow() {
  const bounds = screen.getPrimaryDisplay().bounds;
  focusWindow = new BrowserWindow({
    x: bounds.x,
    y: bounds.y,
    width: bounds.width,
    height: bounds.height,
    frame: false,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    show: false,
    backgroundColor: '#070b18',
    webPreferences: {
      preload: path.join(__dirname, 'focus-preload.js'),
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: false
    }
  });

  focusWindow.setMenuBarVisibility(false);
  focusWindow.loadFile('focus.html');
  focusWindow.setAlwaysOnTop(true, 'screen-saver');
  focusWindow.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  focusWindow.on('close', (event) => {
    if (!allowQuit) event.preventDefault();
  });
}

/**
 * 把提醒 payload 推送到专注窗口并强制置顶；预览与真实提醒共用同一展示路径。
 */
function presentFocusLock(payload) {
  activeFocus = payload;

  const show = () => {
    if (!focusWindow || focusWindow.isDestroyed()) return;
    const bounds = screen.getPrimaryDisplay().bounds;
    focusWindow.setBounds(bounds);
    focusWindow.webContents.send('focus:show', payload);
    focusWindow.show();
    focusWindow.setAlwaysOnTop(true, 'screen-saver');
    focusWindow.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
    focusWindow.moveTop();
    focusWindow.focus();
  };

  if (focusWindow.webContents.isLoading()) {
    focusWindow.webContents.once('did-finish-load', show);
  } else {
    show();
  }
}

/**
 * 到点提醒入队；同一时刻只展示一条，完成后自动取下一条。
 */
function queueFocusLock(reminder) {
  if (!reminder || reminder.preview) return;
  /* 全屏专注提醒关闭时跳过覆盖窗口，提醒走普通到点卡与系统通知 */
  if (settings.focusFullscreenEnabled === false) return;
  focusQueue.push(clone(reminder));
  pumpFocusQueue();
}

/**
 * 从队列取出下一条专注提醒；队列为空时隐藏覆盖窗口。
 */
function pumpFocusQueue() {
  if (!focusWindow || focusWindow.isDestroyed() || activeFocus) return;

  if (focusQueue.length === 0) {
    focusWindow.hide();
    return;
  }

  const next = focusQueue.shift();
  presentFocusLock({
    ...next,
    remaining: focusQueue.length,
    lockSeconds: settings.focusLockSeconds || FOCUS_LOCK_SECONDS,
    preview: false
  });
}

/**
 * 结束当前专注提醒；completed=true 才写打卡，临时退出不计完成。
 */
function finishFocusLock(completed) {
  const current = activeFocus;
  activeFocus = null;

  if (completed && current && !current.preview && current.id) {
    completeReminder(current.id);
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('reminders:focus-completed', current.id);
    }
  }

  if (focusWindow && !focusWindow.isDestroyed()) focusWindow.hide();
  setTimeout(pumpFocusQueue, 150);
}

/**
 * 切换窗口展示模式；本次修改通过销毁旧窗口后重建，避免关闭拦截造成重复窗口。
 */
function switchWindowMode(mode) {
  const nextMode = mode === 'floating' ? 'floating' : 'standard';
  rememberWindowSize();
  settings.windowMode = nextMode;
  flushWindowSize();

  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.destroy();
    mainWindow = null;
  }

  createAppWindow(nextMode);
  updateTrayMenu();
}

/**
 * 显示当前窗口；本次修改让托盘、通知点击和 macOS Dock 激活都复用同一逻辑。
 */
function showMainWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) {
    createAppWindow(settings.windowMode);
  } else {
    mainWindow.show();
    mainWindow.focus();
  }
}

/**
 * 创建托盘菜单；本次修改补齐显示、模式切换和退出的后台运行入口。
 */
function createTray() {
  tray = new Tray(createAppIcon().resize({ width: 18, height: 18 }));
  tray.setToolTip(APP_NAME);
  tray.on('click', showMainWindow);
  updateTrayMenu();
}

/**
 * 刷新托盘菜单；本次修改让菜单状态跟随当前窗口模式。
 */
function updateTrayMenu() {
  if (!tray) return;

  const contextMenu = Menu.buildFromTemplate([
    { label: `显示 ${APP_NAME}`, click: showMainWindow },
    { type: 'separator' },
    {
      label: '普通窗口',
      type: 'radio',
      checked: currentWindowMode === 'standard',
      click: () => switchWindowMode('standard')
    },
    {
      label: '悬浮窗',
      type: 'radio',
      checked: currentWindowMode === 'floating',
      click: () => switchWindowMode('floating')
    },
    { type: 'separator' },
    {
      label: '退出',
      click: () => {
        allowQuit = true;
        stopAllTimers();
        app.quit();
      }
    }
  ]);

  tray.setContextMenu(contextMenu);
}

/**
 * 解析 HH:mm 到小时和分钟；本次修改让所有调度函数共用同一时间解析。
 */
function parseTime(time) {
  const [hours, minutes] = time.split(':').map(Number);
  return { hours, minutes };
}

/**
 * 构造当天目标时间；本次修改减少每日、每周、上下班调度的重复代码。
 */
function createDateAtTime(baseDate, time) {
  const { hours, minutes } = parseTime(time);
  return new Date(baseDate.getFullYear(), baseDate.getMonth(), baseDate.getDate(), hours, minutes, 0, 0);
}

/**
 * 返回刚错过同一分钟时的补偿触发时间；本次修改避免用户在 16:52:xx 保存 16:52 后被排到下一天。
 * 本次重构：去掉 completed 短路，改为"同日已处理不再补触发"。
 */
function getGraceTriggerAt(reminder, target, baseDate) {
  if (isSameDayHandled(reminder.lastHandledAt, target)) return null;

  const targetTime = target.getTime();
  const baseTime = baseDate.getTime();
  const lastTriggeredAt = Number(reminder.lastTriggeredAt || 0);

  if (targetTime > baseTime) return target;
  if (lastTriggeredAt >= targetTime) return null;
  if (baseTime - targetTime <= FIXED_TIME_GRACE_MS) {
    return new Date(baseTime + 1000);
  }
  return null;
}

/**
 * 判断某个时间点是否与 target 处在同一日历日；
 * 本次重构：用 lastHandledAt 表示"本轮已处理"，只比较日历日，跨天自动复位。
 */
function isSameDayHandled(handledAt, target) {
  const timestamp = Number(handledAt || 0);
  if (!timestamp) return false;

  const handledDate = new Date(timestamp);
  return handledDate.getFullYear() === target.getFullYear()
    && handledDate.getMonth() === target.getMonth()
    && handledDate.getDate() === target.getDate();
}

/**
 * 计算下一次触发时间；本次修改把提醒计算从渲染层移到主进程，后台隐藏窗口时也能继续运行。
 * 本次重构把状态拆成 doneAt（once 终态）与 lastHandledAt（本轮处理）：
 * 循环提醒即使本轮已处理，到下一周期仍会继续触发。
 */
function getNextTriggerAt(reminder, baseDate = new Date()) {
  if (!reminder.active) return null;
  /* 一次性提醒只认 doneAt 终态；循环型不因"本轮已处理"停止调度 */
  if (reminder.type === 'once' && Number(reminder.doneAt || 0) > 0) return null;

  /* 稍后提醒：未到期前直接返回延后的时间，不打乱原周期 */
  const snoozedUntil = Number(reminder.snoozedUntil || 0);
  if (snoozedUntil > baseDate.getTime()) {
    return new Date(snoozedUntil);
  }

  /* 跳过本次：把计算基准推到被跳过的那一轮之后，自然顺延到下一周期 */
  const skippedUntil = Number(reminder.skippedUntil || 0);
  if (skippedUntil > baseDate.getTime()) {
    baseDate = new Date(skippedUntil);
  }

  if (reminder.type === 'custom') {
    const interval = reminder.customIntervalMinutes * 60 * 1000;
    let nextTime = reminder.lastTriggeredAt ? reminder.lastTriggeredAt + interval : baseDate.getTime() + interval;
    while (nextTime <= baseDate.getTime()) {
      nextTime += interval;
    }
    return new Date(nextTime);
  }

  if (reminder.type === 'hourly') {
    const nextHour = new Date(baseDate);
    nextHour.setHours(nextHour.getHours() + 1, 0, 0, 0);
    return nextHour;
  }

  if (reminder.type === 'once') {
    if (reminder.date) {
      const target = createDateAtTime(new Date(`${reminder.date}T00:00:00`), reminder.time);
      return getGraceTriggerAt(reminder, target, baseDate);
    }

    const target = createDateAtTime(baseDate, reminder.time);
    const graceTarget = getGraceTriggerAt(reminder, target, baseDate);
    if (graceTarget) return graceTarget;
    if (target <= baseDate) target.setDate(target.getDate() + 1);
    return target;
  }

  if (reminder.type === 'daily') {
    const target = createDateAtTime(baseDate, reminder.time);
    if (isSameDayHandled(reminder.lastHandledAt, target)) target.setDate(target.getDate() + 1);
    const graceTarget = getGraceTriggerAt(reminder, target, baseDate);
    if (graceTarget) return graceTarget;
    if (target <= baseDate) target.setDate(target.getDate() + 1);
    return target;
  }

  if (reminder.type === 'weekly') {
    const target = createDateAtTime(baseDate, reminder.time);
    const daysAhead = (reminder.weekday - baseDate.getDay() + 7) % 7;
    target.setDate(target.getDate() + daysAhead);
    if (isSameDayHandled(reminder.lastHandledAt, target)) target.setDate(target.getDate() + 7);
    const graceTarget = getGraceTriggerAt(reminder, target, baseDate);
    if (graceTarget) return graceTarget;
    if (target <= baseDate) target.setDate(target.getDate() + 7);
    return target;
  }

  if (reminder.type === 'worktime') {
    const target = createDateAtTime(baseDate, reminder.time);
    if (target.getDay() !== 0 && target.getDay() !== 6) {
      const graceTarget = getGraceTriggerAt(reminder, target, baseDate);
      if (graceTarget) return graceTarget;
    }

    if (isSameDayHandled(reminder.lastHandledAt, target)) target.setDate(target.getDate() + 1);

    while (target <= baseDate || target.getDay() === 0 || target.getDay() === 6) {
      target.setDate(target.getDate() + 1);
    }
    return target;
  }

  return null;
}

/**
 * 启动单个提醒定时器；本次修改使用主进程 timeout 管理提醒，窗口隐藏不会暂停调度。
 */
function scheduleReminder(reminder) {
  stopTimer(reminder.id);

  const target = getNextTriggerAt(reminder);
  if (!target) return;

  const delay = Math.max(0, target.getTime() - Date.now());
  const timeoutDelay = Math.min(delay, MAX_TIMEOUT);

  timers.set(reminder.id, setTimeout(() => {
    if (delay > MAX_TIMEOUT) {
      scheduleReminder(reminder);
      return;
    }
    triggerReminder(reminder.id);
  }, timeoutDelay));
}

/**
 * 启动全部提醒定时器；本次修改在启动、恢复唤醒和数据变更后统一重建调度。
 */
function startAllTimers() {
  stopAllTimers();
  reminders.forEach(scheduleReminder);
  scheduleDailyDigest();
}

/**
 * 停止单个定时器；本次修改保证编辑、删除或完成提醒后不会重复触发旧定时器。
 */
function stopTimer(id) {
  const timer = timers.get(id);
  if (!timer) return;
  clearTimeout(timer);
  timers.delete(id);
}

/**
 * 停止全部定时器；本次修改在退出和重建调度时释放资源。
 */
function stopAllTimers() {
  timers.forEach((timer) => clearTimeout(timer));
  timers.clear();

  if (dailyDigestTimer) {
    clearTimeout(dailyDigestTimer);
    dailyDigestTimer = null;
  }
}

/**
 * 触发提醒并更新状态；本次修改会同时显示系统通知和应用内弹窗提醒。
 * 本次修复：一次性提醒触发后标记完成并终止，循环提醒触发后复位"本次已完成"，进入下一轮。
 */
function triggerReminder(id) {
  const index = reminders.findIndex((item) => item.id === id);
  if (index === -1) return;

  const reminder = reminders[index];
  if (!reminder.active) return;

  /* 仅在上班时间提醒：下班休息时段静默跳过本轮，不弹窗、不通知、不计数；
     循环型直接重新调度自然顺延到下一周期，一次性提醒静默结束避免长期挂起 */
  if (settings.remindersWorkHoursOnly !== false && !isWithinWorkHours()) {
    if (reminder.type === 'once') {
      reminders[index] = {
        ...reminder,
        doneAt: Number(reminder.doneAt || 0) || Date.now(),
        updatedAt: Date.now()
      };
      saveStore();
      sendRemindersChanged();
      return;
    }
    scheduleReminder(reminder);
    return;
  }

  showNotification(reminder);
  /* 记录 triggered 事件，供今日次数与小结聚合 */
  appendEvent('triggered', reminder.id);

  reminders[index] = {
    ...reminder,
    /* once 触发后进入「已结束」终态；循环型保持本轮未处理 */
    doneAt: reminder.type === 'once' ? Date.now() : 0,
    /* 触发后清空稍后/跳过状态，下一轮回到正常周期 */
    snoozedUntil: 0,
    skippedUntil: 0,
    lastTriggeredAt: Date.now(),
    updatedAt: Date.now()
  };

  saveStore();
  sendRemindersChanged();
  sendReminderDue(reminders[index]);
  scheduleReminder(reminders[index]);
}

/**
 * 显示系统通知；本次修改由主进程直接调用 macOS 原生通知能力。
 */
function showNotification(reminder) {
  if (!Notification.isSupported()) return;

  const notification = new Notification({
    title: reminder.name,
    body: reminder.description || '提醒时间到了',
    icon: createAppIcon(),
    sound: 'default'
  });

  notification.on('click', showMainWindow);
  notification.show();
}

/**
 * 同步固定上下班提醒；本次修改在设置变更后自动更新内置上下班提醒时间。
 */
function syncWorktimeReminders() {
  const presets = [
    { key: 'start', name: '上班提醒', description: '工作日开始前提醒', priority: 'high', time: settings.workStartTime },
    { key: 'end', name: '下班提醒', description: '工作日结束前提醒', priority: 'medium', time: settings.workEndTime }
  ];

  presets.forEach((preset) => {
    const index = reminders.findIndex((item) => item.defaultWorkReminder === preset.key);
    /* 设置变更只同步时间；保留用户改过的名称/描述/优先级/暂停状态 */
    const existing = index >= 0 ? reminders[index] : null;
    const nextReminder = normalizeReminder({
      ...(existing || {}),
      id: existing ? existing.id : createId(),
      name: existing ? existing.name : preset.name,
      description: existing ? existing.description : preset.description,
      priority: existing ? existing.priority : preset.priority,
      type: 'worktime',
      time: preset.time,
      active: existing ? existing.active !== false : true,
      doneAt: existing ? Number(existing.doneAt || 0) : 0,
      lastHandledAt: existing ? Number(existing.lastHandledAt || 0) : 0,
      defaultWorkReminder: preset.key,
      updatedAt: Date.now()
    });

    if (index >= 0) {
      reminders[index] = nextReminder;
    } else {
      reminders.push(nextReminder);
    }
  });
}

/**
 * 广播提醒列表变化；本次修改让多个 CRUD 操作后界面自动刷新。
 */
function sendRemindersChanged() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  mainWindow.webContents.send('reminders:changed', clone(reminders));
}

/**
 * 统一的「完成」业务逻辑；主窗口卡片与全屏专注窗口共用，保证计数口径一致。
 */
function completeReminder(id) {
  const index = reminders.findIndex((item) => item.id === id);
  if (index === -1) return null;

  const reminder = reminders[index];
  const now = Date.now();
  const amount = Number(reminder.goal && reminder.goal.enabled && reminder.goal.step) || 1;
  let next;
  let didDone = false;

  if (reminder.type === 'once') {
    const isDone = Number(reminder.doneAt || 0) > 0;
    next = { ...reminder, doneAt: isDone ? 0 : now, updatedAt: now };
    if (!isDone) {
      appendEvent('done', id, amount);
      didDone = true;
    }
  } else if (reminder.type === 'custom' || reminder.type === 'hourly') {
    next = {
      ...reminder,
      lastHandledAt: now,
      /* 完成本次后顺延一个周期，避免立刻二次打扰 */
      skippedUntil: now + FIXED_TIME_GRACE_MS + 1000,
      snoozedUntil: 0,
      updatedAt: now
    };
    appendEvent('done', id, amount);
    didDone = true;
  } else {
    const handledToday = isSameDayHandled(reminder.lastHandledAt, new Date());
    next = { ...reminder, lastHandledAt: handledToday ? 0 : now, updatedAt: now };
    if (!handledToday) {
      appendEvent('done', id, amount);
      didDone = true;
    }
  }

  reminders[index] = next;
  saveStore();
  scheduleReminder(next);
  sendRemindersChanged();
  /* 首次达成当日挑战时奖励 XP；重复打卡不会重复发奖 */
  if (didDone) maybeAwardDailyChallenge();
  return clone(next);
}

/**
 * 广播提醒触发事件；本次修改会拉起窗口并在页面加载完成后显示应用内弹窗。
 */
function sendReminderDue(reminder) {
  const payload = clone(reminder);
  /* 到点即以全屏专注窗口覆盖屏幕，其他应用无法遮挡 */
  queueFocusLock(payload);
  showMainWindow();

  if (!mainWindow || mainWindow.isDestroyed()) return;

  if (mainWindow.webContents.isLoading()) {
    mainWindow.webContents.once('did-finish-load', () => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('reminders:due', payload);
      }
    });
    return;
  }

  mainWindow.webContents.send('reminders:due', payload);
}

/**
 * 构造每日战报数据；自动触发与设置里的「预览」共用同一份口径。
 */
function buildDailyDigestPayload() {
  const dayKey = getDayKey();
  const summary = getEventsSummary();
  return {
    dayKey,
    counts: getDayEventCounts(dayKey),
    level: summary.level,
    streak: summary.streak,
    challenge: summary.challenge,
    quote: getDailyQuote(dayKey)
  };
}

/**
 * 把每日战报推送到页面；页面加载中则等加载完成后再发。
 */
function sendDailyDigest(payload) {
  showMainWindow();
  if (!mainWindow || mainWindow.isDestroyed()) return;

  const deliver = () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('daily:digest', clone(payload));
    }
  };

  if (mainWindow.webContents.isLoading()) {
    mainWindow.webContents.once('did-finish-load', deliver);
    return;
  }

  deliver();
}

/**
 * 安排下一次每日战报：当天已发或已过点则顺延到次日；刚过点 1 分钟内补发。
 */
function scheduleDailyDigest() {
  if (dailyDigestTimer) {
    clearTimeout(dailyDigestTimer);
    dailyDigestTimer = null;
  }
  if (!settings.dailyDigestEnabled) return;

  const now = new Date();
  const target = createDateAtTime(now, settings.dailyDigestTime);
  const targetDay = getDayKey(target);
  let delay = target.getTime() - now.getTime();

  if (settings.dailyDigestLastDay === targetDay) {
    target.setDate(target.getDate() + 1);
  } else if (delay < 0 && -delay > FIXED_TIME_GRACE_MS) {
    target.setDate(target.getDate() + 1);
  } else if (delay < 0) {
    /* 刚错过设定时间 1 分钟内立即补发，避免 20:00:01 启动就等到次日 */
    target.setTime(now.getTime() + 1000);
  }

  delay = Math.max(0, target.getTime() - now.getTime());
  dailyDigestTimer = setTimeout(() => {
    dailyDigestTimer = null;
    triggerDailyDigest();
  }, Math.min(delay, MAX_TIMEOUT));

  if (dailyDigestTimer.unref) dailyDigestTimer.unref();
}

/**
 * 每日战报到点：写当天去重标记、发系统通知与应用内战报卡，再排下一天。
 */
function triggerDailyDigest() {
  if (!settings.dailyDigestEnabled) return;

  const dayKey = getDayKey();
  if (settings.dailyDigestLastDay === dayKey) {
    scheduleDailyDigest();
    return;
  }

  settings = { ...settings, dailyDigestLastDay: dayKey };
  saveStore();

  const payload = buildDailyDigestPayload();
  if (Notification.isSupported()) {
    const notification = new Notification({
      title: '每日战报',
      body: `今日完成 ${payload.counts.done} 次 · 连续 ${payload.streak} 天 · ${payload.quote}`,
      icon: createAppIcon(),
      sound: 'default'
    });
    notification.on('click', showMainWindow);
    notification.show();
  }

  sendDailyDigest(payload);
  scheduleDailyDigest();
}

/**
 * 注册 IPC 接口；本次修改通过 preload 暴露受限 API，替代渲染进程直接访问 Electron。
 */
function registerIpcHandlers() {
  ipcMain.handle('reminders:list', () => clone(reminders));

  ipcMain.handle('reminders:create', (_event, payload) => {
    const reminder = normalizeReminder({ ...payload, id: createId(), doneAt: 0, lastHandledAt: 0, createdAt: Date.now(), updatedAt: Date.now() });
    reminders.push(reminder);
    saveStore();
    scheduleReminder(reminder);
    sendRemindersChanged();
    return clone(reminder);
  });

  ipcMain.handle('reminders:update', (_event, id, payload) => {
    const index = reminders.findIndex((item) => item.id === id);
    if (index === -1) return null;

    const reminder = normalizeReminder({ ...reminders[index], ...payload, id, updatedAt: Date.now() });
    reminders[index] = reminder;
    saveStore();
    scheduleReminder(reminder);
    sendRemindersChanged();
    return clone(reminder);
  });

  ipcMain.handle('reminders:delete', (_event, id) => {
    const index = reminders.findIndex((item) => item.id === id);
    if (index === -1) return false;

    stopTimer(id);
    reminders.splice(index, 1);
    saveStore();
    sendRemindersChanged();
    return true;
  });

  /**
   * 撤销删除：用删除前的快照原样恢复，保留 id、创建时间与上次触发时间。
   * 本次新增，避免删除后循环提醒的间隔被重新计时。
   */
  ipcMain.handle('reminders:restore', (_event, payload) => {
    const reminder = normalizeReminder(payload);
    if (!reminder) return null;

    const index = reminders.findIndex((item) => item.id === reminder.id);
    if (index >= 0) {
      reminders[index] = reminder;
    } else {
      reminders.push(reminder);
    }

    saveStore();
    scheduleReminder(reminder);
    sendRemindersChanged();
    return clone(reminder);
  });

  /**
   * 按类型处理「完成」：本次修改
   * - once：doneAt 终态，进「已结束」
   * - custom/hourly：记一次 done 并顺延一个周期
   * - daily/weekly/worktime：记一次 done 并标记本轮已处理（次日自动复位）
   * 统一写 done 事件，amount 取目标步长，无目标时为 1。
   */
  ipcMain.handle('reminders:handle', (_event, id) => completeReminder(id));

  /** 专注窗口点「完成并解锁」：走同一套打卡逻辑，再关闭并下沉一条。 */
  ipcMain.handle('focus:complete', () => {
    finishFocusLock(true);
    return true;
  });

  /** 长按 Esc 临时退出：只关窗口，不写打卡。 */
  ipcMain.handle('focus:dismiss', () => {
    finishFocusLock(false);
    return true;
  });

  /** 设置里的预览：用假提醒展示全屏锁定效果，不写任何事件。 */
  ipcMain.handle('focus:preview', () => {
    presentFocusLock({
      id: '__focus_preview__',
      name: '定时喝水',
      description: '预览：到点后屏幕会被这张卡片覆盖，倒计时结束才能完成',
      preview: true,
      remaining: 0,
      lockSeconds: settings.focusLockSeconds || FOCUS_LOCK_SECONDS
    });
    return true;
  });

  ipcMain.handle('settings:get', () => clone(settings));

  ipcMain.handle('settings:update', (_event, payload) => {
    const previousWorkStart = settings.workStartTime;
    const previousWorkEnd = settings.workEndTime;

    settings = sanitizeSettings({ ...settings, ...(payload || {}) });
    if (previousWorkStart !== settings.workStartTime || previousWorkEnd !== settings.workEndTime) {
      syncWorktimeReminders();
    }

    applySystemSettings();
    saveStore();
    startAllTimers();
    sendRemindersChanged();
    return clone(settings);
  });

  ipcMain.handle('window:get-mode', () => currentWindowMode);

  ipcMain.handle('window:set-mode', (_event, mode) => {
    const nextMode = mode === 'floating' ? 'floating' : 'standard';
    setImmediate(() => switchWindowMode(nextMode));
    return nextMode;
  });

  /**
   * 稍后提醒：把下一次触发推迟 N 分钟；本次新增，不影响原周期计算。
   */
  ipcMain.handle('reminders:snooze', (_event, id, minutes) => {
    const index = reminders.findIndex((item) => item.id === id);
    if (index === -1) return null;

    const snoozeMinutes = Math.min(180, Math.max(1, Number(minutes) || 15));
    reminders[index] = {
      ...reminders[index],
      snoozedUntil: Date.now() + snoozeMinutes * 60000,
      skippedUntil: 0,
      updatedAt: Date.now()
    };
    appendEvent('snoozed', id);
    saveStore();
    scheduleReminder(reminders[index]);
    sendRemindersChanged();
    return clone(reminders[index]);
  });

  /**
   * 跳过本次：跳过当前这一轮并顺延到下一周期；本次新增。
   * skippedUntil 取当前轮之后并超出补偿窗口，避免被 grace 立刻补触发。
   */
  ipcMain.handle('reminders:skip', (_event, id) => {
    const index = reminders.findIndex((item) => item.id === id);
    if (index === -1) return null;

    const now = new Date();
    const current = getNextTriggerAt(reminders[index], now);
    const skippedAt = (current ? current.getTime() : now.getTime()) + FIXED_TIME_GRACE_MS + 1000;

    reminders[index] = {
      ...reminders[index],
      snoozedUntil: 0,
      skippedUntil: skippedAt,
      updatedAt: Date.now()
    };
    appendEvent('skipped', id);
    saveStore();
    scheduleReminder(reminders[index]);
    sendRemindersChanged();
    return clone(reminders[index]);
  });

  /**
   * 返回今日事件聚合；列表今日次数、Hero 内环与今日小结共用同一份结果。
   */
  ipcMain.handle('events:today', () => ({
    dayKey: getDayKey(),
    totals: getDayTotals(),
    counts: getDayEventCounts()
  }));

  /** 返回等级 / 连续打卡 / 成就 / 热力图 / 每日挑战，供今日节奏站渲染 */
  ipcMain.handle('events:summary', () => getEventsSummary());

  /** 返回逐日战报历史，供看板按天查看 */
  ipcMain.handle('events:history', () => getEventsHistory());

  /** 预览每日战报：只推卡片、不改当天去重标记，也不发系统通知 */
  ipcMain.handle('events:digest-preview', () => {
    const payload = buildDailyDigestPayload();
    sendDailyDigest(payload);
    return payload;
  });

  /**
   * 返回每条提醒的下一次触发时间预览；本次新增供界面分组、Hero 倒计时使用，
   * 复用主进程调度函数，避免渲染层重复实现一套调度逻辑。
   */
  ipcMain.handle('reminders:schedule-preview', () => {
    const baseDate = new Date();
    return reminders.map((reminder) => {
      const next = getNextTriggerAt(reminder, baseDate);
      return { id: reminder.id, nextAt: next ? next.getTime() : null };
    });
  });

  /**
   * 收起窗口：本次新增，让无边框悬浮窗在窗口内也能退到托盘，而不是只能去托盘菜单找。
   */
  ipcMain.handle('window:hide', () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.hide();
    }
    return true;
  });
}

app.whenReady().then(() => {
  loadStore();
  loadEvents();
  registerIpcHandlers();
  applySystemSettings();
  applyDockIcon();
  createApplicationMenu();
  createAppWindow(settings.windowMode);
  createFocusWindow();
  createTray();
  startAllTimers();

  /* 系统切换浅色/暗色时同步窗口底色，避免内容与窗口背景割裂 */
  nativeTheme.on('updated', () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.setBackgroundColor(getWindowBackgroundColor());
    }
  });

  powerMonitor.on('resume', startAllTimers);

  app.on('activate', showMainWindow);
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    allowQuit = true;
    stopAllTimers();
    app.quit();
  }
});

app.on('before-quit', () => {
  allowQuit = true;
  stopAllTimers();
  /* 退出前记录当前窗口尺寸，下次启动恢复用户习惯的大小 */
  rememberWindowSize();
  /* 退出时允许关闭覆盖窗口，避免拦截进程退出 */
  if (focusWindow && !focusWindow.isDestroyed()) {
    focusWindow.destroy();
    focusWindow = null;
  }
  /* 防抖窗口内的事件与窗口尺寸必须在退出前强制落盘 */
  flushEvents();
  flushWindowSize();
});

module.exports = {
  getNextTriggerAt,
  normalizeReminder,
  sanitizeSettings
};
