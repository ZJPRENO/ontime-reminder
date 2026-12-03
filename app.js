/* 合法皮肤列表，与主进程保持一致 */
const VALID_SKINS = ['aurora', 'neon', 'deepspace', 'dusk', 'forest'];

let reminders = [];
let settings = {};
let currentFilter = 'all';
let editingId = null;
/* 最近一次删除的快照，用于 toast 上的撤销操作 */
let lastDeletedReminder = null;
let toastTimer = null;
/* 每条提醒的下一次触发时间（id → 时间戳），由主进程调度函数统一计算 */
let scheduleMap = new Map();
/* 今日打卡累计（提醒 id → 数量），来自 events.json 聚合 */
let todayStats = new Map();
/* 今日各类型事件计数，来自同一份 events 聚合 */
let todayCounts = { triggered: 0, done: 0, snoozed: 0, skipped: 0 };
/* Hero 倒计时每秒刷新的计时器 */
let heroTimer = null;
/* 等级 / 连续打卡 / 成就 / 热力图，来自 events:summary */
let gamification = null;
/* 逐日战报看板数据，来自 events:history */
let historyData = null;
let historyRange = 7;
let expandedHistoryDay = '';

const weekdayLabels = ['日', '一', '二', '三', '四', '五', '六'];
const presetReminders = {
  drink: {
    name: '定时喝水',
    description: '补充水分，保持专注',
    priority: 'medium',
    type: 'custom',
    customIntervalMinutes: 30,
    /* 预设自带每日目标，创建后直接可用一键打卡 */
    goal: { enabled: true, target: 9, unit: '杯', step: 1 }
  },
  move: {
    name: '起来活动',
    description: '站起来走动，放松肩颈',
    priority: 'medium',
    type: 'custom',
    customIntervalMinutes: 60,
    goal: { enabled: true, target: 8, unit: '次', step: 1 }
  },
  focus: {
    name: '番茄钟',
    description: '专注 25 分钟后短暂休息',
    priority: 'high',
    type: 'custom',
    customIntervalMinutes: 25
  },
  meditate: {
    name: '正念呼吸',
    description: '停一停，做几次深呼吸',
    priority: 'low',
    type: 'custom',
    customIntervalMinutes: 12
  },
  eyes: {
    name: '护眼放松',
    description: '看看远处，让眼睛休息',
    priority: 'medium',
    type: 'custom',
    customIntervalMinutes: 20
  },
  standup: {
    name: '每日站会',
    description: '同步进度与今日重点',
    priority: 'high',
    type: 'daily',
    time: '09:30'
  }
};

/**
 * 初始化页面数据和事件；本次修改让页面从主进程读取持久化提醒。
 * 本次重构：先把窗口模式写到 body 供 CSS 使用，再拉取调度预览驱动 Hero 与分组，
 * 最后启动每秒倒计时，并在列表变化时同步刷新预览。
 */
async function initApp() {
  bindEvents();
  document.body.dataset.windowMode = await window.reminderAPI.getWindowMode();
  reminders = await window.reminderAPI.listReminders();
  settings = await window.reminderAPI.getSettings();
  await fillSettings();
  syncWideSettingsPanel();
  applySkin(settings.skin);
  await refreshSchedule();
  await refreshStats();
  await refreshGamification();
  await refreshHistory();
  renderAll();
  startHeroTicker();

  window.reminderAPI.onRemindersChanged(async (nextReminders) => {
    reminders = nextReminders;
    await refreshSchedule();
    /* 提醒变化时同步刷新打卡、等级、成就与看板数据 */
    await refreshStats();
    await refreshGamification();
    await refreshHistory();
    renderAll();
  });

  window.reminderAPI.onReminderDue((reminder) => {
    showDueDialog(reminder);
  });

  window.reminderAPI.onDailyDigest((digest) => {
    showDailyDigest(digest);
  });

  window.reminderAPI.onFocusCompleted((id) => {
    removeDueCard(id);
  });
}

/**
 * 拉取每条提醒的下一次触发时间；本次新增复用主进程调度结果，避免渲染层重复实现调度逻辑。
 */
async function refreshSchedule() {
  const preview = await window.reminderAPI.getSchedulePreview();
  scheduleMap = new Map(preview.map((item) => [item.id, item.nextAt]));
}

/**
 * 拉取今日事件聚合；列表、Hero 内环与今日小结共用同一份结果。
 */
async function refreshStats() {
  const data = await window.reminderAPI.getEventsToday();
  applyTodaySummary(data);
}

/**
 * 拉取等级 / 连续打卡 / 成就 / 热力图；与今日统计分开，避免高频重算。
 */
async function refreshGamification() {
  const data = await window.reminderAPI.getEventsSummary();
  gamification = data || null;
  return gamification;
}

/**
 * 拉取逐日战报；看板打开和事件变化时共用同一份聚合。
 */
async function refreshHistory() {
  historyData = await window.reminderAPI.getEventsHistory();
  return historyData;
}

/**
 * 把主进程返回的今日聚合写入本地状态；列表、Hero 内环与小结都读这一份。
 */
function applyTodaySummary(data) {
  if (!data) return;

  todayStats = new Map((data.totals || []).map((item) => [item.reminderId, item.amount]));
  todayCounts = data.counts || { triggered: 0, done: 0, snoozed: 0, skipped: 0 };
}

/**
 * 统一渲染入口：Hero、分段数量、分组列表一起刷新，保证三处数据一致。
 */
function renderAll() {
  renderHero();
  renderFilterCounts();
  renderReminders();
  renderSummary();
  renderWorkStatus();
}

let wideSettingsSynced = false;

/**
 * 宽屏首次进入时展开设置面板，让三栏都有内容；只自动展开一次，用户之后可自行收起。
 */
function syncWideSettingsPanel() {
  if (wideSettingsSynced || window.innerWidth < 1600) return;
  const panel = document.querySelector('.settings-panel');
  if (!panel) return;
  panel.open = true;
  wideSettingsSynced = true;
}

/**
 * 绑定页面事件；本次修改去掉 HTML 内联 onclick，便于保持逻辑简单集中。
 * 本次重构：筛选改分段控件、列表与通知卡改事件委托、新增快捷键与点击空白关闭行菜单。
 */
function bindEvents() {
  document.getElementById('addReminderBtn').addEventListener('click', openCreateModal);
  document.getElementById('closeModalBtn').addEventListener('click', closeModal);
  document.getElementById('cancelBtn').addEventListener('click', closeModal);
  document.getElementById('reminderForm').addEventListener('submit', saveReminder);
  document.getElementById('scheduleType').addEventListener('change', updateScheduleFields);
  /* 目标开关：本次新增，控制目标明细输入区显示 */
  document.getElementById('goalEnabled').addEventListener('change', updateGoalFields);
  document.getElementById('settingsForm').addEventListener('submit', saveSettings);
  document.getElementById('windowMode').addEventListener('change', changeWindowMode);
  document.getElementById('hideWindowBtn').addEventListener('click', hideWindow);
  document.getElementById('toStandardModeBtn').addEventListener('click', switchToStandardMode);
  document.getElementById('previewDigestBtn').addEventListener('click', previewDailyDigest);
  document.getElementById('previewFocusBtn').addEventListener('click', previewFocusLock);

  /* 战报看板：打开、关闭、时间范围、展开某天明细 */
  document.getElementById('openHistoryBtn').addEventListener('click', openHistoryBoard);
  document.getElementById('closeHistoryBtn').addEventListener('click', closeHistoryBoard);
  document.getElementById('historyOverlay').addEventListener('click', (event) => {
    if (event.target.id === 'historyOverlay') closeHistoryBoard();
  });
  document.getElementById('historyRange').addEventListener('click', (event) => {
    const segment = event.target.closest('.segment');
    if (!segment) return;
    historyRange = Number(segment.dataset.range) || 7;
    expandedHistoryDay = '';
    document.querySelectorAll('#historyRange .segment').forEach((node) => {
      node.classList.toggle('active', node === segment);
    });
    renderHistoryBoard();
  });
  document.getElementById('historyRows').addEventListener('click', (event) => {
    const row = event.target.closest('.history-row');
    if (!row) return;
    expandedHistoryDay = expandedHistoryDay === row.dataset.day ? '' : row.dataset.day;
    renderHistoryBoard();
  });

  /* 点击弹窗外的遮罩关闭 */
  document.getElementById('modalOverlay').addEventListener('click', (event) => {
    if (event.target.id === 'modalOverlay') closeModal();
  });

  /* 分段控件：筛选 */
  document.getElementById('filterTabs').addEventListener('click', (event) => {
    const segment = event.target.closest('.segment');
    if (segment) switchFilter(segment.dataset.filter);
  });

  /* 分段控件：表单里的提醒方式与优先级，点击后同步隐藏 input */
  document.querySelectorAll('[data-segmented]').forEach((group) => {
    group.addEventListener('click', (event) => {
      const segment = event.target.closest('.segment');
      if (!segment) return;
      setSegmentedValue(group.dataset.segmented, segment.dataset.value);
    });
  });

  /* 时间快捷片 */
  document.getElementById('timeShortcuts').addEventListener('click', (event) => {
    const chip = event.target.closest('[data-shortcut]');
    if (chip) applyTimeShortcut(chip.dataset.shortcut);
  });

  /* 列表与空状态预设卡：统一事件委托，避免每次渲染重复绑定 */
  document.getElementById('reminderList').addEventListener('click', handleReminderAction);
  /* 指针光斑：记录鼠标在行内的相对位置，供 CSS 径向高光使用 */
  document.getElementById('reminderList').addEventListener('pointermove', handleRowPointerMove);

  /* 皮肤切换：极光 / 霓虹 */
  document.getElementById('skinSwitch').addEventListener('click', (event) => {
    const segment = event.target.closest('.segment');
    if (segment) changeSkin(segment.dataset.skin);
  });

  /* 到点通知卡：完成 / 关闭 */
  document.getElementById('dueStack').addEventListener('click', handleDueAction);

  /* 点击空白处收起「⋯」菜单 */
  document.addEventListener('click', (event) => {
    /* 容器类名是 .row-side（旧名 .row-actions 已不存在），此前类名对不上导致菜单开了立刻被关 */
    if (!event.target.closest('.row-side')) closeAllRowMenus();
  });

  window.addEventListener('resize', syncWideSettingsPanel);

  /* Esc 关闭弹窗 / 收起菜单；⌘Enter 保存表单 */
  document.addEventListener('keydown', (event) => {
    /* 非输入状态下按 N 快速新建提醒 */
    if ((event.key === 'n' || event.key === 'N') && !event.metaKey && !event.ctrlKey
      && document.getElementById('modalOverlay').hidden) {
      const tag = (event.target.tagName || '').toLowerCase();
      if (!['input', 'textarea', 'select'].includes(tag)) {
        event.preventDefault();
        openCreateModal();
      }
    }

    if (event.key === 'Escape') {
      if (!document.getElementById('historyOverlay').hidden) {
        closeHistoryBoard();
        return;
      }
      if (!document.getElementById('modalOverlay').hidden) {
        closeModal();
        return;
      }
      closeAllRowMenus();
      return;
    }

    if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
      if (!document.getElementById('modalOverlay').hidden) {
        event.preventDefault();
        document.getElementById('reminderForm').requestSubmit();
      }
    }
  });
}

/**
 * 设置表单分段控件的选中值；本次新增让程序化赋值（新建/编辑）与点击共用一套同步逻辑。
 */
function setSegmentedValue(fieldId, value) {
  const group = document.querySelector(`[data-segmented="${fieldId}"]`);
  const hidden = document.getElementById(fieldId);
  if (!group || !hidden) return;

  hidden.value = value;
  group.querySelectorAll('.segment').forEach((segment) => {
    segment.classList.toggle('active', segment.dataset.value === value);
  });

  /* 提醒方式变化时需要同步显示对应字段 */
  if (fieldId === 'reminderMode') updateScheduleFields();
}

/**
 * 填充设置表单；本次修改支持直接配置固定上下班时间和窗口模式。
 */
async function fillSettings() {
  document.getElementById('workStartTime').value = settings.workStartTime || '09:00';
  document.getElementById('workEndTime').value = settings.workEndTime || '18:00';
  document.getElementById('launchAtLogin').checked = Boolean(settings.launchAtLogin);
  document.getElementById('dailyDigestEnabled').checked = settings.dailyDigestEnabled !== false;
  document.getElementById('workHoursOnly').checked = settings.remindersWorkHoursOnly !== false;
  document.getElementById('focusFullscreenEnabled').checked = settings.focusFullscreenEnabled !== false;
  document.getElementById('focusLockSeconds').value = settings.focusLockSeconds || 10;
  document.getElementById('dailyDigestTime').value = settings.dailyDigestTime || '20:00';
  document.getElementById('windowMode').value = await window.reminderAPI.getWindowMode();
}

/**
 * 切换列表筛选；本次重构同步分段控件选中态与 aria-selected。
 */
function switchFilter(filter) {
  currentFilter = filter;
  document.querySelectorAll('#filterTabs .segment').forEach((segment) => {
    const active = segment.dataset.filter === filter;
    segment.classList.toggle('active', active);
    segment.setAttribute('aria-selected', String(active));
  });
  renderReminders();
}

/**
 * 更新分段控件上的数量徽标；本次重构「已完成」改名「已结束」，只统计 once 终态。
 */
function renderFilterCounts() {
  const counts = {
    all: reminders.length,
    pending: reminders.filter((reminder) => !isEnded(reminder)).length,
    ended: reminders.filter(isEnded).length
  };

  Object.entries(counts).forEach(([key, value]) => {
    const node = document.querySelector(`[data-count="${key}"]`);
    if (node) node.textContent = String(value);
  });
}

/**
 * 是否已结束：只有一次性提醒且 doneAt 有值才算终态；本次重构。
 */
function isEnded(reminder) {
  return reminder.type === 'once' && Number(reminder.doneAt || 0) > 0;
}

/**
 * 本轮是否已处理：循环型按日历日判断，跨天自动复位；本次重构。
 */
function isHandledToday(reminder) {
  const handledAt = Number(reminder.lastHandledAt || 0);
  if (!handledAt) return false;
  return formatDateValue(new Date(handledAt)) === formatDateValue(new Date());
}

/**
 * 判断提醒归入哪个分组：今天 / 明天 / 之后 / 已暂停 / 已结束。
 * 本次重构：只有 once 终态才进「已结束」，循环型勾选后仍留在原分组。
 */
function getGroupKey(reminder) {
  if (isEnded(reminder)) return 'ended';
  if (reminder.active === false) return 'paused';

  const nextAt = scheduleMap.get(reminder.id);
  if (!nextAt) return 'later';

  const target = new Date(nextAt);
  const now = new Date();
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const startOfTarget = new Date(target.getFullYear(), target.getMonth(), target.getDate()).getTime();
  const dayDiff = Math.round((startOfTarget - startOfToday) / 86400000);

  if (dayDiff <= 0) return 'today';
  if (dayDiff === 1) return 'tomorrow';
  return 'later';
}

/**
 * 返回行内时间列文案；本次新增：到点类显示设定时间，间隔类显示下一次触发时刻。
 */
function getRowTimeText(reminder) {
  const nextAt = scheduleMap.get(reminder.id);
  if (reminder.type === 'custom' || reminder.type === 'hourly') {
    return nextAt ? formatClock(new Date(nextAt)) : '--:--';
  }
  return reminder.time || '--:--';
}

/**
 * 渲染提醒列表：分组 + 紧凑行 + 空状态预设卡；本次重构替换原卡片网格布局。
 */
function renderReminders() {
  const list = document.getElementById('reminderList');
  const filtered = reminders.filter((reminder) => {
    if (currentFilter === 'pending') return !isEnded(reminder);
    if (currentFilter === 'ended') return isEnded(reminder);
    return true;
  });

  if (filtered.length === 0) {
    list.innerHTML = buildEmptyState(currentFilter);
    return;
  }

  const groupOrder = ['today', 'tomorrow', 'later', 'paused', 'ended'];
  const groupLabels = { today: '今天', tomorrow: '明天', later: '之后', paused: '已暂停', ended: '已结束' };
  const buckets = new Map(groupOrder.map((key) => [key, []]));

  filtered.forEach((reminder) => {
    buckets.get(getGroupKey(reminder)).push(reminder);
  });

  buckets.forEach((items, key) => {
    if (key === 'ended') {
      items.sort((a, b) => Number(b.doneAt || 0) - Number(a.doneAt || 0));
      return;
    }
    items.sort((a, b) => (scheduleMap.get(a.id) || Number.MAX_SAFE_INTEGER) - (scheduleMap.get(b.id) || Number.MAX_SAFE_INTEGER));
  });

  list.innerHTML = groupOrder
    .filter((key) => buckets.get(key).length > 0)
    .map((key) => `
      <section class="group">
        <header class="group-header">${groupLabels[key]}<span class="group-count">${buckets.get(key).length}</span></header>
        ${buckets.get(key).map(buildRowHtml).join('')}
      </section>
    `)
    .join('');
}

/**
 * 生成单行提醒 HTML；本次重构按类型分流：
 * once 终态勾选、到点循环型"本轮已处理"勾选、间隔型只展示到点打卡提示。
 */
function buildRowHtml(reminder) {
  const goal = reminder.goal || {};
  const hasGoal = Boolean(goal.enabled && goal.target > 0);
  const done = Number(todayStats.get(reminder.id) || 0);
  const ended = isEnded(reminder);
  const handled = !ended && isHandledToday(reminder);
  const isIntervalType = reminder.type === 'custom' || reminder.type === 'hourly';

  const metaParts = [];
  if (reminder.description) metaParts.push(escapeHtml(reminder.description));
  metaParts.push(escapeHtml(getScheduleText(reminder)));
  if (hasGoal) {
    metaParts.push(`今日 ${formatGoalValue(done)}/${formatGoalValue(goal.target)} ${escapeHtml(goal.unit)}`);
  } else if (isIntervalType) {
    metaParts.push(`今日 ${formatGoalValue(done)} 次`);
  }
  /* 间隔型只能到点后在弹窗里完成，行内不提供手动打卡 */
  if (isIntervalType) metaParts.push('到点后打卡');
  /* 仅在上班时间提醒：固定时间提醒落在下班时段时给出行级提示 */
  if (
    settings.remindersWorkHoursOnly !== false &&
    reminder.active !== false &&
    ['once', 'daily', 'weekly', 'worktime'].includes(reminder.type) &&
    !isTimeWithinWorkHours(reminder.time)
  ) {
    metaParts.push('<span class="row-warn">不在上班时段 · 到点不提醒</span>');
  }
  if (handled) metaParts.push('本轮已处理');
  if (reminder.active === false) metaParts.push('已暂停');

  /* 间隔型与内置上下班提醒只在到点弹窗里点「完成」计数，列表留占位，不提供行内勾选 */
  const noInlineCheck = isIntervalType || Boolean(reminder.defaultWorkReminder);
  const checkCell = noInlineCheck
    ? '<span class="row-check-slot" aria-hidden="true"></span>'
    : `<button class="row-check" type="button" data-action="toggle" data-id="${reminder.id}" aria-label="${ended || handled ? '取消本轮处理' : '标记为本轮已处理'}">✓</button>`;

  return `
    <article class="row priority-${reminder.priority} ${ended ? 'is-done' : ''} ${handled ? 'is-handled' : ''} ${reminder.active === false ? 'is-paused' : ''}" data-id="${reminder.id}">
      ${checkCell}
      <span class="row-time">${escapeHtml(getRowTimeText(reminder))}</span>
      <div class="row-main">
        <h3 class="row-title">${escapeHtml(reminder.name)}</h3>
        <p class="row-meta"><i class="dot dot-${reminder.priority}"></i>${metaParts.join(' · ')}</p>
      </div>
      <div class="row-side">
        <button class="row-more" type="button" data-action="menu" data-id="${reminder.id}" aria-haspopup="true" aria-expanded="false" aria-label="更多操作">⋯</button>
        <div class="row-menu" hidden>
          <button type="button" data-action="edit" data-id="${reminder.id}">编辑</button>
          <button type="button" data-action="delete" data-id="${reminder.id}">删除</button>
        </div>
      </div>
    </article>
  `;
}

/**
 * 目标数值展示：整数直接显示，小数保留一位；本次新增。
 */
function formatGoalValue(value) {
  const number = Number(value || 0);
  return Number.isInteger(number) ? String(number) : number.toFixed(1);
}

/**
 * 生成空状态；本次新增把「定时喝水」「起来活动」做成可点击预设卡。
 * 仅在「全部」视图展示预设卡，筛选态只提示空，避免误导。
 */
function buildEmptyState(filter) {
  const isFiltered = filter !== 'all';
  if (isFiltered) {
    return `
      <div class="empty-state">
        <div class="empty-icon">🗂️</div>
        <p class="empty-title">这个分组还是空的</p>
        <p class="empty-sub">切换到「全部」看看其它提醒</p>
      </div>
    `;
  }

  return `
    <div class="empty-state">
      <div class="empty-icon">⏰</div>
      <p class="empty-title">还没有提醒</p>
      <p class="empty-sub">从下面挑一个常用提醒，或点右上角自己创建</p>
      <div class="preset-cards">
        <button class="preset-card" type="button" data-preset="drink">
          <span class="preset-emoji">💧</span>
          <strong>定时喝水</strong>
          <small>每 30 分钟 · 目标 9 杯</small>
        </button>
        <button class="preset-card" type="button" data-preset="move">
          <span class="preset-emoji">🧘</span>
          <strong>起来活动</strong>
          <small>每 60 分钟动一动</small>
        </button>
        <button class="preset-card" type="button" data-preset="focus">
          <span class="preset-emoji">🍅</span>
          <strong>番茄钟</strong>
          <small>每 25 分钟专注</small>
        </button>
        <button class="preset-card" type="button" data-preset="meditate">
          <span class="preset-emoji">🕯️</span>
          <strong>正念呼吸</strong>
          <small>每 12 分钟静一静</small>
        </button>
        <button class="preset-card" type="button" data-preset="eyes">
          <span class="preset-emoji">👀</span>
          <strong>护眼放松</strong>
          <small>每 20 分钟远眺</small>
        </button>
        <button class="preset-card" type="button" data-preset="standup">
          <span class="preset-emoji">📋</span>
          <strong>每日站会</strong>
          <small>每天 09:30</small>
        </button>
      </div>
    </div>
  `;
}

/**
 * 处理列表与空状态的点击（事件委托）：预设卡、完成、更多菜单、编辑、删除。
 * 本次重构从"每次渲染逐个绑定"改为委托，避免重渲染后事件丢失。
 */
async function handleReminderAction(event) {
  const presetCard = event.target.closest('[data-preset]');
  if (presetCard) {
    addPresetReminder(presetCard.dataset.preset);
    return;
  }

  const button = event.target.closest('button[data-action]');
  if (!button) {
    closeAllRowMenus();
    return;
  }

  const { action, id } = button.dataset;

  if (action === 'menu') {
    toggleRowMenu(button);
    return;
  }

  closeAllRowMenus();

  if (action === 'toggle') {
    /* 按类型分流：once 写终态，循环型写本轮已处理，均由主进程决定 */
    const before = gamification;
    await window.reminderAPI.handleReminder(id);
    celebrate();
    await refreshSchedule();
    await refreshStats();
    const after = await refreshGamification();
    await refreshHistory();
    renderAll();
    announceGamificationChanges(before, after);
    return;
  }

  if (action === 'edit') {
    openEditModal(id);
    return;
  }

  if (action === 'delete') {
    await deleteReminderWithUndo(id);
  }
}

/**
 * 展开/收起某一行的「⋯」菜单；本次新增，保证同一时间只展开一个。
 */
function toggleRowMenu(button) {
  const menu = button.parentElement.querySelector('.row-menu');
  const wasOpen = menu && !menu.hidden;
  closeAllRowMenus();
  if (!menu || wasOpen) return;

  menu.hidden = false;
  button.setAttribute('aria-expanded', 'true');
}

/**
 * 收起所有行菜单；本次新增用于点击空白或执行操作后的清理。
 */
function closeAllRowMenus() {
  document.querySelectorAll('.row-menu').forEach((menu) => {
    menu.hidden = true;
  });
  document.querySelectorAll('.row-more[aria-expanded="true"]').forEach((button) => {
    button.setAttribute('aria-expanded', 'false');
  });
}

/**
 * 删除提醒并提供撤销；本次新增用应用内 toast 代替不可用的原生 confirm()，
 * 删除立即生效，6 秒内可通过「撤销」还原。
 */
async function deleteReminderWithUndo(id) {
  const snapshot = reminders.find((item) => item.id === id);
  if (!snapshot) return;

  await window.reminderAPI.deleteReminder(id);
  lastDeletedReminder = snapshot;

  showToast(`已删除「${snapshot.name}」`, {
    type: 'warn',
    actionLabel: '撤销',
    duration: 6000,
    action: restoreDeletedReminder
  });
}

/**
 * 撤销最近一次删除；本次新增通过主进程 restore 接口按原快照恢复，保留 id 与上次触发时间。
 */
async function restoreDeletedReminder() {
  const snapshot = lastDeletedReminder;
  if (!snapshot) return;

  lastDeletedReminder = null;
  await window.reminderAPI.restoreReminder(snapshot);
  showToast('已恢复提醒', { type: 'success' });
}

/**
 * 打开新增提醒弹窗；本次修改提供最少必需字段并给出默认时间。
 * 本次重构：分段控件走统一同步逻辑，打开后自动聚焦名称输入框。
 */
function openCreateModal() {
  editingId = null;
  document.getElementById('modalTitle').textContent = '新建提醒';
  document.getElementById('reminderForm').reset();
  setSegmentedValue('reminderMode', 'fixed');
  setSegmentedValue('reminderPriority', 'medium');
  document.getElementById('scheduleType').value = 'once';
  document.getElementById('reminderTime').value = getNextMinuteTimeValue();
  document.getElementById('reminderDate').value = getTodayValue();
  document.getElementById('customIntervalAmount').value = '30';
  document.getElementById('customIntervalUnit').value = 'minutes';
  document.getElementById('weekday').value = '1';
  document.getElementById('active').checked = true;
  /* 新建时目标默认关闭；本次新增 */
  document.getElementById('goalEnabled').checked = false;
  document.getElementById('goalTarget').value = '';
  document.getElementById('goalUnit').value = '';
  document.getElementById('goalStep').value = '1';
  updateGoalFields();
  updateScheduleFields();
  document.getElementById('modalOverlay').hidden = false;
  document.getElementById('reminderName').focus();
}

/**
 * 打开编辑提醒弹窗；本次修改复用同一个表单处理创建和编辑。
 * 本次重构：提醒方式与优先级改为分段控件后，需要通过 setSegmentedValue 同步选中态。
 */
function openEditModal(id) {
  const reminder = reminders.find((item) => item.id === id);
  if (!reminder) return;

  editingId = id;
  document.getElementById('modalTitle').textContent = '编辑提醒';
  document.getElementById('reminderName').value = reminder.name;
  document.getElementById('reminderDescription').value = reminder.description || '';
  setSegmentedValue('reminderPriority', reminder.priority);
  setSegmentedValue('reminderMode', getReminderMode(reminder));
  document.getElementById('scheduleType').value = getFixedScheduleType(reminder);
  document.getElementById('reminderDate').value = reminder.date || getTodayValue();
  document.getElementById('reminderTime').value = reminder.time || getCurrentTimeValue();
  document.getElementById('weekday').value = String(reminder.weekday ?? 1);
  const interval = getIntervalParts(reminder);
  document.getElementById('customIntervalAmount').value = String(interval.amount);
  document.getElementById('customIntervalUnit').value = interval.unit;
  document.getElementById('active').checked = reminder.active !== false;
  /* 回填目标字段；旧数据没有 goal 时按关闭处理 */
  const goal = reminder.goal || {};
  document.getElementById('goalEnabled').checked = Boolean(goal.enabled && goal.target > 0);
  document.getElementById('goalTarget').value = goal.target ? String(goal.target) : '';
  document.getElementById('goalUnit').value = goal.unit || '';
  document.getElementById('goalStep').value = goal.step ? String(goal.step) : '1';
  updateGoalFields();
  updateScheduleFields();
  document.getElementById('modalOverlay').hidden = false;
}

/**
 * 关闭弹窗；本次修改清理编辑状态，避免下一次新增误改旧提醒。
 */
function closeModal() {
  editingId = null;
  document.getElementById('modalOverlay').hidden = true;
}

/**
 * 根据提醒方式显示对应字段；本次修改把到点提醒和间隔提醒拆开，避免时间语义混淆。
 */
function updateScheduleFields() {
  const mode = document.getElementById('reminderMode').value;
  const scheduleType = document.getElementById('scheduleType').value;
  const isInterval = mode === 'interval';

  document.getElementById('fixedFields').hidden = isInterval;
  document.getElementById('intervalFields').hidden = !isInterval;
  document.getElementById('dateField').hidden = isInterval || scheduleType !== 'once';
  document.getElementById('timeField').hidden = isInterval;
  document.getElementById('weekdayField').hidden = isInterval || scheduleType !== 'weekly';
  updateScheduleHint(mode, scheduleType);
}

/**
 * 保存提醒；本次修改把表单数据提交给主进程持久化并重新调度。
 */
async function saveReminder(event) {
  event.preventDefault();

  const name = document.getElementById('reminderName').value.trim();
  if (!name) {
    showToast('请输入事件名称', { type: 'warn' });
    document.getElementById('reminderName').focus();
    return;
  }

  const payload = buildReminderPayload(name);
  if (!payload) return;

  if (editingId) {
    await window.reminderAPI.updateReminder(editingId, payload);
  } else {
    await window.reminderAPI.createReminder(payload);
  }

  closeModal();
}

/**
 * 从表单构建提醒数据；本次新增目标字段（目标值/单位/步长）。
 */
function buildReminderPayload(name) {
  const mode = document.getElementById('reminderMode').value;
  const isInterval = mode === 'interval';
  const intervalMinutes = getIntervalMinutes();

  if (isInterval && intervalMinutes < 1) {
    showToast('请输入有效的间隔时间', { type: 'warn' });
    document.getElementById('customIntervalAmount').focus();
    return null;
  }

  /* 目标型校验：开启后必须有正数目标值 */
  const goalEnabled = document.getElementById('goalEnabled').checked;
  const goalTarget = Number(document.getElementById('goalTarget').value) || 0;
  if (goalEnabled && goalTarget <= 0) {
    showToast('请填写有效的目标值', { type: 'warn' });
    document.getElementById('goalTarget').focus();
    return null;
  }

  return {
    name,
    description: document.getElementById('reminderDescription').value.trim(),
    priority: document.getElementById('reminderPriority').value,
    type: isInterval ? 'custom' : document.getElementById('scheduleType').value,
    date: isInterval ? '' : document.getElementById('reminderDate').value,
    time: document.getElementById('reminderTime').value,
    weekday: Number(document.getElementById('weekday').value),
    customIntervalMinutes: intervalMinutes,
    active: document.getElementById('active').checked,
    goal: {
      enabled: goalEnabled,
      target: goalTarget,
      unit: document.getElementById('goalUnit').value.trim() || '次',
      step: Math.max(0.1, Number(document.getElementById('goalStep').value) || 1)
    }
  };
}

/**
 * 显示/隐藏目标明细输入；本次新增，仅在勾选"设定每日目标"时展开。
 */
function updateGoalFields() {
  const enabled = document.getElementById('goalEnabled').checked;
  const fields = document.getElementById('goalFields');
  if (fields) fields.hidden = !enabled;
}

/**
 * 显示到点提醒通知卡；本次重构把全屏遮罩换成右下角卡片，不阻断主界面操作。
 * 同一时间最多保留 3 张，超出时移除最早的，避免堆叠遮挡列表。
 */
function showDueDialog(reminder) {
  const stack = document.getElementById('dueStack');
  if (!stack) return;

  while (stack.children.length >= 3) {
    stack.firstElementChild.remove();
  }

  const card = document.createElement('section');
  card.className = 'due-card';
  card.dataset.id = reminder.id || '';

  const kicker = document.createElement('p');
  kicker.className = 'due-kicker';
  kicker.textContent = '提醒时间到';

  const title = document.createElement('h2');
  title.className = 'due-title';
  title.textContent = reminder.name || '事件提醒';

  const desc = document.createElement('p');
  desc.className = 'due-desc';
  desc.textContent = reminder.description || '该处理这件事了';

  const meta = document.createElement('span');
  meta.className = 'due-meta';
  meta.textContent = getScheduleText(reminder);

  const actions = document.createElement('div');
  actions.className = 'due-actions';

  const doneBtn = document.createElement('button');
  doneBtn.type = 'button';
  doneBtn.className = 'btn btn-primary';
  doneBtn.dataset.action = 'due-done';
  doneBtn.dataset.id = reminder.id || '';
  doneBtn.textContent = '完成';

  /* 稍后 15 分钟：本次新增，延后触发但不改动原周期 */
  const snoozeBtn = document.createElement('button');
  snoozeBtn.type = 'button';
  snoozeBtn.className = 'btn';
  snoozeBtn.dataset.action = 'due-snooze';
  snoozeBtn.dataset.id = reminder.id || '';
  snoozeBtn.textContent = '稍后 15 分钟';

  /* 跳过本次：本次新增，直接顺延到下一周期 */
  const skipBtn = document.createElement('button');
  skipBtn.type = 'button';
  skipBtn.className = 'btn';
  skipBtn.dataset.action = 'due-skip';
  skipBtn.dataset.id = reminder.id || '';
  skipBtn.textContent = '跳过本次';

  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.className = 'btn';
  closeBtn.dataset.action = 'due-close';
  closeBtn.textContent = '关闭';

  actions.append(doneBtn, snoozeBtn, skipBtn, closeBtn);
  card.append(kicker, title, desc, meta, actions);
  stack.appendChild(card);
}

/**
 * 显示每日战报卡；与到点提醒共用卡片栈，但没有完成/稍后等操作，只有收起。
 */
function showDailyDigest(digest) {
  const stack = document.getElementById('dueStack');
  if (!stack || !digest) return;

  while (stack.children.length >= 3) {
    stack.firstElementChild.remove();
  }

  const challenge = digest.challenge || {};
  const counts = digest.counts || {};
  const card = document.createElement('section');
  card.className = 'due-card is-digest';

  const kicker = document.createElement('p');
  kicker.className = 'due-kicker';
  kicker.textContent = `每日战报 · ${digest.dayKey || ''}`;

  const title = document.createElement('h2');
  title.className = 'due-title';
  title.textContent = `今日已打卡 ${Number(counts.done || 0)} 次`;

  const desc = document.createElement('p');
  desc.className = 'due-desc';
  desc.textContent = `连续 ${Number(digest.streak || 0)} 天 · Lv.${Number(digest.level || 1)} · ${digest.quote || ''}`;

  const meta = document.createElement('span');
  meta.className = 'due-meta';
  meta.textContent = challenge.awarded
    ? '今日挑战已完成，奖励已到账'
    : `今日挑战：${challenge.title || '—'} ${challenge.progress || 0}/${challenge.target || 0}`;

  const actions = document.createElement('div');
  actions.className = 'due-actions';
  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.className = 'btn';
  closeBtn.dataset.action = 'digest-close';
  closeBtn.textContent = '收起';
  actions.append(closeBtn);

  card.append(kicker, title, desc, meta, actions);
  stack.appendChild(card);
  celebrate();
}

/**
 * 设置里的「预览」按钮：立即生成一张战报卡，不改变当天自动提醒的去重标记。
 */
async function previewDailyDigest() {
  await window.reminderAPI.previewDailyDigest();
}

/**
 * 设置里的「预览全屏提醒」：按设置的锁定秒数展示效果，不写打卡。
 */
async function previewFocusLock() {
  await window.reminderAPI.previewFocusLock();
}

/**
 * 处理通知卡按钮：完成标记本轮已完成，稍后/跳过延后触发，关闭仅移除卡片；本次新增稍后与跳过。
 */
async function handleDueAction(event) {
  const button = event.target.closest('button[data-action]');
  if (!button) return;

  const card = button.closest('.due-card');
  const { action, id } = button.dataset;

  if (action === 'due-done' && id) {
    /* 到点卡「完成」：按类型分流，once 写终态，循环型写本轮已处理 */
    const before = gamification;
    await window.reminderAPI.handleReminder(id);
    celebrate();
    await refreshSchedule();
    await refreshStats();
    const after = await refreshGamification();
    await refreshHistory();
    renderAll();
    announceGamificationChanges(before, after);
  }

  if (action === 'due-snooze' && id) {
    await window.reminderAPI.snoozeReminder(id, 15);
    showToast('已推迟 15 分钟', { type: 'info', duration: 1800 });
  }

  if (action === 'due-skip' && id) {
    await window.reminderAPI.skipReminder(id);
    showToast('已跳过本次，顺延到下一周期', { type: 'info', duration: 2200 });
  }

  if (card) card.remove();
}

/**
 * 全屏专注提醒完成后，移除主界面里同一条到点卡，避免二次打卡。
 */
function removeDueCard(id) {
  const stack = document.getElementById('dueStack');
  if (!stack || !id) return;
  stack.querySelectorAll(`.due-card[data-id="${id}"]`).forEach((card) => card.remove());
}

/**
 * 清空所有到点通知卡；本次新增用于统一收起提醒。
 */
function closeDueDialog() {
  const stack = document.getElementById('dueStack');
  if (stack) stack.innerHTML = '';
}

/**
 * 保存固定上下班设置；本次修改会同步更新内置上下班提醒。
 */
async function saveSettings(event) {
  event.preventDefault();
  settings = await window.reminderAPI.updateSettings({
    workStartTime: document.getElementById('workStartTime').value,
    workEndTime: document.getElementById('workEndTime').value,
    launchAtLogin: document.getElementById('launchAtLogin').checked,
    dailyDigestEnabled: document.getElementById('dailyDigestEnabled').checked,
    remindersWorkHoursOnly: document.getElementById('workHoursOnly').checked,
    focusFullscreenEnabled: document.getElementById('focusFullscreenEnabled').checked,
    focusLockSeconds: Number(document.getElementById('focusLockSeconds').value) || 10,
    dailyDigestTime: document.getElementById('dailyDigestTime').value
  });
  showToast('设置已保存', { type: 'success' });
}

/**
 * 添加默认事件提醒；本次修改在设置区域提供常用间隔提醒的一键创建能力。
 */
async function addPresetReminder(presetKey) {
  const preset = presetReminders[presetKey];
  if (!preset) return;

  const exists = reminders.some((reminder) => reminder.name === preset.name && !isEnded(reminder));
  if (exists) {
    showToast(`${preset.name} 已存在`, { type: 'warn' });
    return;
  }

  await window.reminderAPI.createReminder({
    ...preset,
    date: '',
    time: getCurrentTimeValue(),
    weekday: 1,
    active: true
  });
  showToast(`已添加 ${preset.name}`, { type: 'success' });
}

/**
 * 切换窗口模式；本次修改支持普通窗口和悬浮窗两种展示方式。
 */
async function changeWindowMode(event) {
  await window.reminderAPI.setWindowMode(event.target.value);
}

/**
 * 转义用户输入；本次修改避免列表渲染时插入未转义 HTML。
 */
function escapeHtml(value) {
  const div = document.createElement('div');
  div.textContent = value;
  return div.innerHTML;
}

/**
 * 返回优先级文案；本次修改统一列表显示内容。
 */
function getPriorityLabel(priority) {
  return { high: '高优先级', medium: '中优先级', low: '低优先级' }[priority] || '中优先级';
}

/**
 * 返回提醒规则文案；本次修改让用户能直接看懂当前提醒频率。
 */
function getScheduleText(reminder) {
  if (reminder.type === 'hourly') return '每隔 1 小时';
  if (reminder.type === 'daily') return `每天 ${reminder.time}`;
  if (reminder.type === 'weekly') return `每周${weekdayLabels[reminder.weekday]} ${reminder.time}`;
  if (reminder.type === 'worktime') return `工作日 ${reminder.time}`;
  if (reminder.type === 'custom') return `每隔 ${formatInterval(reminder.customIntervalMinutes)}`;
  return `${reminder.date || '今天'} ${reminder.time}`;
}

/* ===================== 上班状态与提醒暂停规则 ===================== */

/**
 * HH:MM 转当日分钟数；本次新增用于上班状态判定。
 */
function toMinutes(value) {
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(String(value || ''));
  return match ? Number(match[1]) * 60 + Number(match[2]) : null;
}

/**
 * 当前时刻是否在上班时段（含上下班边界；起点晚于终点视为隔夜班次）；
 * 与主进程判定保持一致，避免界面状态和实际调度各说各话。
 */
function isNowWithinWorkHours(now = new Date()) {
  const start = toMinutes(settings.workStartTime || '09:00');
  const end = toMinutes(settings.workEndTime || '18:00');
  if (start === null || end === null || start === end) return true;
  const minutes = now.getHours() * 60 + now.getMinutes();
  if (start < end) return minutes >= start && minutes <= end;
  return minutes >= start || minutes <= end;
}

/**
 * 固定时间提醒的 HH:MM 是否落在上班时段；本次新增用于行级提示。
 */
function isTimeWithinWorkHours(time) {
  const minutes = toMinutes(time);
  if (minutes === null) return true;
  const start = toMinutes(settings.workStartTime || '09:00');
  const end = toMinutes(settings.workEndTime || '18:00');
  if (start === null || end === null || start === end) return true;
  if (start < end) return minutes >= start && minutes <= end;
  return minutes >= start || minutes <= end;
}

/**
 * 分钟数转「X 小时 Y 分」；本次新增用于距下班文案。
 */
function formatWorkDuration(totalMinutes) {
  const value = Math.max(0, Math.round(totalMinutes));
  if (value < 1) return '不到 1 分钟';
  const hours = Math.floor(value / 60);
  const mins = value % 60;
  if (hours === 0) return `${mins} 分钟`;
  return mins === 0 ? `${hours} 小时` : `${hours} 小时 ${mins} 分`;
}

/**
 * 计算上班状态：上班中（附距下班时长）/ 下班休息中（附下次上班时间）。本次新增。
 */
function getWorkStatus(now = new Date()) {
  const start = toMinutes(settings.workStartTime || '09:00');
  const end = toMinutes(settings.workEndTime || '18:00');
  const minutes = now.getHours() * 60 + now.getMinutes();

  if (isNowWithinWorkHours(now)) {
    let remain = null;
    if (start !== null && end !== null && start !== end) {
      remain = start < end ? end - minutes : end + 1440 - minutes;
    }
    return { state: 'working', label: '上班中', detail: remain !== null ? `距下班 ${formatWorkDuration(remain)}` : '' };
  }

  const startText = settings.workStartTime || '09:00';
  const detail = minutes < start ? `今天 ${startText} 开始上班` : `明天 ${startText} 开始上班`;
  return { state: 'off', label: '下班休息中', detail };
}

let lastWorkStatusKey = '';

/**
 * 刷新 Hero 状态胶囊与下班暂停横幅；内容不变不写 DOM，避免每秒重排。本次新增。
 */
function renderWorkStatus() {
  const chip = document.getElementById('workStatusChip');
  const ruleOn = settings.remindersWorkHoursOnly !== false;
  const status = getWorkStatus();
  const key = `${status.state}|${status.label}|${status.detail}|${ruleOn}`;

  if (chip && key !== lastWorkStatusKey) {
    lastWorkStatusKey = key;
    chip.classList.toggle('is-working', status.state === 'working');
    chip.classList.toggle('is-off', status.state !== 'working');
    const textNode = chip.querySelector('.chip-text');
    if (textNode) textNode.textContent = status.detail ? `${status.label} · ${status.detail}` : status.label;
  }

  const banner = document.getElementById('offworkBanner');
  if (banner) {
    const show = ruleOn && status.state === 'off';
    banner.hidden = !show;
    if (show) {
      banner.textContent = `🌙 下班休息中 · 事件提醒已暂停，${status.detail.replace('开始上班', '自动恢复')}`;
    }
  }
}

/**
 * 判断提醒属于到点还是间隔；本次修改用于编辑旧数据时自动选中正确的表单模式。
 */
function getReminderMode(reminder) {
  return reminder.type === 'custom' || reminder.type === 'hourly' ? 'interval' : 'fixed';
}

/**
 * 返回固定时间提醒类型；本次修改把旧的 hourly/custom 从固定时间选项中隔离出去。
 */
function getFixedScheduleType(reminder) {
  return ['once', 'daily', 'weekly', 'worktime'].includes(reminder.type) ? reminder.type : 'once';
}

/**
 * 拆分间隔数值和单位；本次修改让 60 分钟这类值在表单里显示为 1 小时。
 */
function getIntervalParts(reminder) {
  const minutes = reminder.type === 'hourly' ? 60 : Number(reminder.customIntervalMinutes || 30);
  if (minutes >= 60 && minutes % 60 === 0) {
    return { amount: minutes / 60, unit: 'hours' };
  }
  return { amount: Math.max(1, minutes), unit: 'minutes' };
}

/**
 * 读取间隔提醒分钟数；本次修改支持用户用分钟或小时表达间隔。
 */
function getIntervalMinutes() {
  const amount = Number(document.getElementById('customIntervalAmount').value || 0);
  const unit = document.getElementById('customIntervalUnit').value;
  if (!Number.isFinite(amount) || amount < 1) return 0;
  return unit === 'hours' ? amount * 60 : amount;
}

/**
 * 格式化间隔文案；本次修改让列表里的间隔提醒更接近日常表达。
 */
function formatInterval(minutes) {
  const value = Number(minutes || 0);
  if (value >= 60 && value % 60 === 0) {
    return `${value / 60} 小时`;
  }
  return `${Math.max(1, value)} 分钟`;
}

/**
 * 更新提醒方式说明；本次修改用简短提示说明到点提醒和间隔提醒的行为差异。
 */
function updateScheduleHint(mode, scheduleType) {
  const hint = document.getElementById('scheduleHint');
  if (mode === 'interval') {
    hint.textContent = '从保存后开始计时，按固定间隔重复提醒。';
    return;
  }

  const textMap = {
    once: '在指定日期和时间提醒一次。',
    daily: '每天到指定时间提醒。',
    weekly: '每周到指定星期和时间提醒。',
    worktime: '仅工作日到指定时间提醒。'
  };
  hint.textContent = textMap[scheduleType] || '到指定时间触发提醒。';
}

/**
 * 获取当前 HH:mm；本次修改用于编辑提醒缺失时间时的兜底值。
 */
function getCurrentTimeValue() {
  return new Date().toTimeString().slice(0, 5);
}

/**
 * 获取下一分钟 HH:mm；本次修改避免新增提醒默认选中当前分钟后立即被判定为已过期。
 */
function getNextMinuteTimeValue() {
  const target = new Date();
  target.setMinutes(target.getMinutes() + 1, 0, 0);
  return target.toTimeString().slice(0, 5);
}

/**
 * 获取今天 YYYY-MM-DD；本次修改用于一次性提醒默认日期。
 */
function getTodayValue() {
  const today = new Date();
  const year = today.getFullYear();
  const month = String(today.getMonth() + 1).padStart(2, '0');
  const date = String(today.getDate()).padStart(2, '0');
  return `${year}-${month}-${date}`;
}

/**
 * 显示顶部轻提示；本次重构把提示移到页面顶部、增加类型图标，并保留撤销操作。
 * options: { type: 'info' | 'success' | 'warn', actionLabel, action, duration }
 */
function showToast(message, options = {}) {
  const toast = document.getElementById('toast');
  if (!toast) return;

  const { type = 'info', actionLabel, action, duration = 2000 } = options;
  const iconMap = { success: '✓', warn: '!', info: 'i' };
  const iconNode = toast.querySelector('.toast-icon');
  const textNode = toast.querySelector('.toast-text');
  const actionNode = toast.querySelector('.toast-action');

  toast.dataset.type = type;
  if (iconNode) iconNode.textContent = iconMap[type] || iconMap.info;
  if (textNode) textNode.textContent = message;

  if (actionNode) {
    const hasAction = Boolean(actionLabel) && typeof action === 'function';
    actionNode.hidden = !hasAction;
    actionNode.onclick = null;

    if (hasAction) {
      actionNode.textContent = actionLabel;
      actionNode.onclick = () => {
        hideToast();
        action();
      };
    }
  }

  toast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(hideToast, duration);
}

/**
 * 隐藏提示条并清理计时器；本次新增用于撤销按钮点击后立即收起提示。
 */
function hideToast() {
  const toast = document.getElementById('toast');
  clearTimeout(toastTimer);
  toastTimer = null;
  toast.hidden = true;
}

/**
 * 找出最近一条待触发的提醒；本次新增用于 Hero 与倒计时。
 */
function getNextUpcoming() {
  let best = null;

  reminders.forEach((reminder) => {
    if (isEnded(reminder) || reminder.active === false) return;
    const nextAt = scheduleMap.get(reminder.id);
    if (!nextAt) return;
    if (!best || nextAt < best.nextAt) best = { reminder, nextAt };
  });

  return best;
}

/**
 * 渲染今日小结卡：完成率、中性状态标签、今日完成/待处理与明天第一条；本次新增。
 */
function renderSummary() {
  const card = document.getElementById('summaryCard');
  if (!card) return;

  const triggered = Number(todayCounts.triggered || 0);
  const done = Number(todayCounts.done || 0);
  const hasTriggered = triggered > 0;
  const ratio = hasTriggered ? Math.min(1, done / triggered) : 0;

  /* 完成数可能来自手动打卡而超过提醒数，文案改为「已完成 / 提醒」 */
  let status = '今天还没有提醒';
  if (hasTriggered) {
    if (done > triggered) status = '超额完成';
    else if (ratio >= 0.8) status = '节奏不错';
    else if (ratio >= 0.4) status = '稳步推进';
    else status = '刚刚开始';
  }

  setText('summaryStatus', status);
  setText('summaryRate', hasTriggered ? `${Math.round(ratio * 100)}%` : '—');
  setText('summaryRateLabel', hasTriggered ? `已完成 ${done} 次 / 提醒 ${triggered} 次` : '今天还没有提醒');
  setText('summaryDone', String(done));
  setText('summaryTriggered', String(triggered));
  setText('summaryTomorrow', getTomorrowFirstText());

  const bar = document.getElementById('summaryRateBar');
  if (bar) bar.style.transform = `scaleX(${hasTriggered ? ratio.toFixed(3) : '0'})`;

  renderGamification();
  card.hidden = reminders.length === 0;
}

/**
 * 渲染今日节奏站：等级、XP、连续天数、每日挑战、成就徽章与 7 日热力图。
 */
function renderGamification() {
  const data = gamification;
  if (!data) return;

  setText('levelChip', `Lv.${data.level}`);
  setText('levelTitle', data.levelTitle || '');
  setText('levelHint', data.xpRule || '');
  setText('xpText', `${data.xpInLevel} / ${data.xpToNext} XP`);
  setText('streakChip', `🔥 ${data.streak} 天`);

  const xpFill = document.getElementById('xpFill');
  if (xpFill) {
    xpFill.style.transform = `scaleX(${(data.xpInLevel / data.xpToNext).toFixed(3)})`;
  }

  const strip = document.getElementById('badgeStrip');
  if (strip) {
    /* 徽章直接显示名称 + 达成条件，不再依赖鼠标悬停才看懂 */
    strip.innerHTML = (data.badges || []).map((badge) => `
      <div class="badge ${badge.earned ? 'badge-earned' : ''}">
        <span class="badge-icon" aria-hidden="true">${badge.icon}</span>
        <span class="badge-copy">
          <strong>${escapeHtml(badge.name)}</strong>
          <small>${escapeHtml(badge.desc)}</small>
        </span>
      </div>
    `).join('');
  }

  const heat = document.getElementById('heatmap');
  if (heat) {
    heat.innerHTML = (data.heatmap || []).map((cell) => `
      <div class="heat-cell ${cell.done > 0 ? 'active' : ''}" title="${cell.dayKey} 完成 ${cell.done} 次">
        <span>${cell.label}</span><b>${cell.done}</b>
      </div>
    `).join('');
  }

  renderDailyChallenge();
}

/**
 * 渲染每日挑战：进度按当天打卡/目标/连续天数计算，领奖后显示奖励 XP。
 */
function renderDailyChallenge() {
  const node = document.getElementById('dailyChallenge');
  const challenge = gamification && gamification.challenge;
  if (!node || !challenge) return;

  node.hidden = false;
  node.classList.toggle('is-complete', Boolean(challenge.completed));
  setText('challengeTitle', challenge.title);
  setText('challengeProgress', challenge.awarded
    ? `+${challenge.bonusXp} XP`
    : `${challenge.progress}/${challenge.target}`);

  const fill = document.getElementById('challengeFill');
  if (fill) {
    const ratio = challenge.target > 0 ? challenge.progress / challenge.target : 0;
    fill.style.transform = `scaleX(${Math.min(1, Math.max(0, ratio)).toFixed(3)})`;
  }
}

/**
 * 打开战报看板；每次打开都重新拉取，保证跨天或后台触发后的数据是最新的。
 */
async function openHistoryBoard() {
  await refreshHistory();
  renderHistoryBoard();
  document.getElementById('historyOverlay').hidden = false;
}

/**
 * 关闭战报看板。
 */
function closeHistoryBoard() {
  document.getElementById('historyOverlay').hidden = true;
}

/**
 * 渲染战报看板：总览、范围切换、逐日柱状图与可展开的每日明细。
 */
function renderHistoryBoard() {
  const data = historyData;
  if (!data) return;

  setText('historyTotalDone', String(data.totalDone || 0));
  setText('historyActiveDays', String(data.activeDays || 0));
  setText('historyLongest', `${data.longestStreak || 0} 天`);
  setText('historyAvgRate', data.avgRate === null || data.avgRate === undefined ? '—' : `${data.avgRate}%`);
  setText(
    'historyFootnote',
    `统计来自最近 ${data.retentionDays || 90} 天的事件流水；完成数以到点弹窗或列表勾选为准。`
  );

  /* 取最近 N 天并转为「新 → 旧」用于列表 */
  const rows = (data.rows || []).slice(-historyRange).reverse();
  renderHistoryChart(rows);

  const container = document.getElementById('historyRows');
  if (!container) return;
  if (!rows.length) {
    container.innerHTML = '<p class="history-empty">还没有历史记录，完成一次提醒后这里就会有数据。</p>';
    return;
  }

  container.innerHTML = rows.map((row) => {
    const expanded = expandedHistoryDay === row.dayKey;
    const detail = expanded ? `
      <div class="history-detail">
        ${row.detail.length
          ? row.detail.map((item) => `
            <div class="history-detail-row">
              <span>${escapeHtml(item.name)}</span>
              <b>${formatGoalValue(item.amount)} · ${item.count} 次打卡</b>
            </div>
          `).join('')
          : '<span class="history-detail-empty">这一天没有打卡明细</span>'}
        ${row.snoozed || row.skipped
          ? `<div class="history-detail-row is-muted"><span>稍后 / 跳过</span><b>${row.snoozed} / ${row.skipped}</b></div>`
          : ''}
      </div>
    ` : '';

    return `
      <div class="history-day ${expanded ? 'is-expanded' : ''}">
        <button class="history-row" type="button" data-day="${row.dayKey}" aria-expanded="${expanded}">
          <span class="history-date">${formatHistoryDate(row.dayKey)}</span>
          <span class="history-count"><b>${row.done}</b> / ${row.triggered}</span>
          <span class="history-rate ${row.done > row.triggered ? 'is-over' : ''}">${row.rate === null ? '—' : `${row.rate}%`}</span>
          <span class="history-chevron" aria-hidden="true"></span>
        </button>
        ${detail}
      </div>
    `;
  }).join('');
}

/**
 * 逐日柱状图：柱高按范围内最高打卡数归一化，标签在长范围下隔几个显示。
 */
function renderHistoryChart(rows) {
  const chart = document.getElementById('historyChart');
  if (!chart) return;
  if (!rows.length) {
    chart.innerHTML = '';
    return;
  }

  const maxDone = Math.max(1, ...rows.map((row) => row.done));
  chart.innerHTML = rows.slice().reverse().map((row, index) => {
    const height = row.done > 0 ? Math.max(10, Math.round((row.done / maxDone) * 100)) : 3;
    const date = new Date(`${row.dayKey}T00:00:00`);
    const showLabel = rows.length <= 14 || index % 5 === 0;
    const label = showLabel && !Number.isNaN(date.getTime())
      ? `${date.getMonth() + 1}/${date.getDate()}`
      : '';
    return `
      <div class="hist-bar-cell" title="${row.dayKey} · 完成 ${row.done} 次 / 提醒 ${row.triggered} 次">
        <span class="hist-bar ${row.done > 0 ? 'is-active' : ''}" style="height:${height}%"></span>
        <small>${label}</small>
      </div>
    `;
  }).join('');
}

/**
 * 看板日期文案：月/日 + 星期，今天额外标注。
 */
function formatHistoryDate(dayKey) {
  const date = new Date(`${dayKey}T00:00:00`);
  if (Number.isNaN(date.getTime())) return dayKey;
  const label = `${date.getMonth() + 1}/${date.getDate()} 周${weekdayLabels[date.getDay()]}`;
  return dayKey === getTodayValue() ? `${label} 今天` : label;
}

/**
 * 打卡后对比前后快照：升级、连续里程碑、新徽章与挑战奖励合并成一条轻提示。
 */
function announceGamificationChanges(before, after) {
  if (!before || !after) return;

  const messages = [];
  if (after.level > before.level) messages.push(`升级！Lv.${after.level}`);
  else if (after.streak > before.streak && [3, 7, 14, 30].includes(after.streak)) {
    messages.push(`连续 ${after.streak} 天`);
  }

  const previousBadges = new Set(
    (before.badges || []).filter((badge) => badge.earned).map((badge) => badge.id)
  );
  const newBadge = (after.badges || []).find((badge) => badge.earned && !previousBadges.has(badge.id));
  if (newBadge) messages.push(`解锁 ${newBadge.icon} ${newBadge.name}`);

  const wasAwarded = Boolean(before.challenge && before.challenge.awarded);
  const isAwarded = Boolean(after.challenge && after.challenge.awarded);
  if (!wasAwarded && isAwarded) messages.push(`今日挑战 +${after.challenge.bonusXp} XP`);

  if (messages.length) showToast(messages.join(' · '), { type: 'success', duration: 3200 });
}

/**
 * 打卡成功后的粒子庆祝；尊重系统「减少动态效果」设置。
 */
function celebrate() {
  if (window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;

  const originX = window.innerWidth / 2;
  const originY = window.innerHeight / 2;

  for (let i = 0; i < 12; i += 1) {
    const spark = document.createElement('span');
    spark.className = 'spark';
    const angle = (Math.PI * 2 * i) / 12;
    const distance = 60 + Math.random() * 60;
    spark.style.left = `${originX}px`;
    spark.style.top = `${originY}px`;
    spark.style.setProperty('--dx', `${Math.cos(angle) * distance}px`);
    spark.style.setProperty('--dy', `${Math.sin(angle) * distance}px`);
    spark.style.background = i % 2 ? 'var(--ring-a)' : 'var(--ring-b)';
    document.body.appendChild(spark);
    spark.addEventListener('animationend', () => spark.remove(), { once: true });
  }
}

/**
 * 明天第一条提醒的文案；本次新增，供今日小结展示。
 */
function getTomorrowFirstText() {
  const tomorrow = new Date();
  tomorrow.setDate(tomorrow.getDate() + 1);
  const tomorrowKey = formatDateValue(tomorrow);

  let best = null;
  scheduleMap.forEach((nextAt, id) => {
    if (!nextAt) return;
    if (formatDateValue(new Date(nextAt)) !== tomorrowKey) return;
    if (!best || nextAt < best.nextAt) {
      const reminder = reminders.find((item) => item.id === id);
      if (reminder) best = { nextAt, reminder };
    }
  });

  if (!best) return '—';
  return `${formatClock(new Date(best.nextAt))} ${best.reminder.name}`;
}

/**
 * 安全写入文本内容；本次新增用于小结卡渲染。
 */
function setText(id, value) {
  const node = document.getElementById(id);
  if (node) node.textContent = value;
}

/**
 * 渲染 Hero：左侧进度环 + 右侧标题/倒计时/今日进度；本次重构为两栏 Aurora 布局。
 */
function renderHero() {
  const titleNode = document.getElementById('heroTitle');
  if (!titleNode) return;

  const hero = document.getElementById('hero');
  const ringTime = document.getElementById('heroRingTime');
  const ringDay = document.getElementById('heroRingDay');
  const subNode = document.getElementById('heroSub');
  const next = getNextUpcoming();

  if (!next) {
    titleNode.textContent = '还没有提醒';
    if (subNode) subNode.textContent = '添加一个提醒开始';
    if (ringTime) ringTime.textContent = '--:--';
    if (ringDay) ringDay.textContent = '暂无';
    setCountdown(null, false);
    setRingProgress(0);
    updateTodayProgress();
    updateTodayGoalProgress();
    if (hero) hero.classList.remove('is-soon', 'is-imminent');
    return;
  }

  const target = new Date(next.nextAt);
  titleNode.textContent = next.reminder.name;
  if (subNode) subNode.textContent = getScheduleText(next.reminder);
  if (ringTime) ringTime.textContent = formatClock(target);
  if (ringDay) ringDay.textContent = formatDayLabel(target);

  updateHeroTiming(next);
  /* 首次渲染也要刷新今日进度与目标内环，否则要等到整分钟才会更新 */
  updateTodayProgress();
  updateTodayGoalProgress();
}

/**
 * 启动 Hero 倒计时；本次重构每秒更新秒位（逐位滚动）、紧迫态、环进度与今日进度。
 */
function startHeroTicker() {
  clearInterval(heroTimer);
  heroTimer = setInterval(() => {
    renderWorkStatus();
    const next = getNextUpcoming();
    if (!next) {
      setCountdown(null, false);
      return;
    }

    updateHeroTiming(next);

    /* 今日进度与目标内环每分钟更新一次即可，避免每秒写样式 */
    if (new Date().getSeconds() === 0) {
      updateTodayProgress();
      updateTodayGoalProgress();
    }
  }, 1000);
}

/**
 * 刷新 Hero 的倒计时、紧迫态与环进度；本次新增统一入口。
 */
function updateHeroTiming(next) {
  const remaining = Math.max(0, next.nextAt - Date.now());
  setCountdown(remaining, true);
  updateUrgency(remaining);
  setRingProgress(getCycleProgress(next.reminder, next.nextAt));
}

/**
 * 写入 HH:MM:SS；秒位逐位滚动，只在数字变化时触发一次 transform 动画。
 * 传入 null 表示没有下一次提醒，显示 --:--:--。
 */
function setCountdown(ms, animate) {
  const isEmpty = ms === null;
  const total = isEmpty ? 0 : Math.floor(Math.max(0, ms) / 1000);
  const hours = isEmpty ? '--' : String(Math.floor(total / 3600)).padStart(2, '0');
  const minutes = isEmpty ? '--' : String(Math.floor((total % 3600) / 60)).padStart(2, '0');
  const seconds = isEmpty ? '--' : String(total % 60).padStart(2, '0');

  const hoursNode = document.getElementById('cdHours');
  const minutesNode = document.getElementById('cdMinutes');
  if (hoursNode) hoursNode.textContent = hours;
  if (minutesNode) minutesNode.textContent = minutes;

  tickDigit(document.getElementById('cdSecTens'), seconds[0], animate);
  tickDigit(document.getElementById('cdSecUnits'), seconds[1], animate);
}

/**
 * 单个数字变化时重启动画；只使用 transform / opacity，符合动效约束。
 */
function tickDigit(node, value, animate) {
  if (!node || node.textContent === value) return;

  node.textContent = value;
  if (!animate) {
    node.classList.remove('is-ticking');
    return;
  }

  node.classList.remove('is-ticking');
  void node.offsetWidth;
  node.classList.add('is-ticking');
}

/**
 * 紧迫感三态：>10 分钟 calm、≤10 分钟 soon、≤60 秒 imminent。
 */
function updateUrgency(remaining) {
  const hero = document.getElementById('hero');
  if (!hero) return;

  const imminent = remaining <= 60000;
  const soon = !imminent && remaining <= 600000;
  hero.classList.toggle('is-imminent', imminent);
  hero.classList.toggle('is-soon', soon);
}

/**
 * 设置环的填充比例（0~1）；pathLength=100，所以直接映射到 strokeDashoffset。
 */
function setRingProgress(ratio) {
  const ring = document.getElementById('heroRing');
  if (!ring) return;

  const value = Math.min(1, Math.max(0, ratio));
  ring.style.strokeDashoffset = String(100 - value * 100);
}

/**
 * 计算本周期已过比例：优先用上一轮触发时间做起点，缺失时退化为"当天 0 点"。
 */
function getCycleProgress(reminder, nextAt) {
  const end = Number(nextAt || 0);
  let start = Number(reminder.lastTriggeredAt || 0);

  if (!start || start >= end) {
    const target = new Date(end);
    start = new Date(target.getFullYear(), target.getMonth(), target.getDate()).getTime();
  }

  if (end <= start) return 0;
  return Math.min(1, Math.max(0, (Date.now() - start) / (end - start)));
}

/**
 * 更新今日进度条：用 transform: scaleX 而不是宽度，避免触发布局。
 * 有目标提醒时文案交给目标进度，这里只写时间百分比作为兜底。
 */
function updateTodayProgress() {
  const bar = document.getElementById('heroProgress');
  const text = document.getElementById('heroProgressText');
  const now = new Date();
  const start = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const ratio = Math.min(1, Math.max(0, (now.getTime() - start) / 86400000));

  if (bar) bar.style.transform = `scaleX(${ratio.toFixed(4)})`;
  if (text && !getTodayGoalFocus()) {
    text.textContent = `今日 ${Math.round(ratio * 100)}%`;
  }
}

/**
 * 更新内环与环下文案：内环表示今日目标完成度；本次新增。
 */
function updateTodayGoalProgress() {
  const innerRing = document.getElementById('heroInnerRing');
  const text = document.getElementById('heroProgressText');
  const focus = getTodayGoalFocus();

  if (!focus) {
    if (innerRing) innerRing.style.strokeDashoffset = '100';
    return;
  }

  const ratio = focus.target > 0 ? Math.min(1, Math.max(0, focus.done / focus.target)) : 0;
  if (innerRing) innerRing.style.strokeDashoffset = String(100 - ratio * 100);

  if (text) {
    const remaining = Math.max(0, focus.target - focus.done);
    const head = `今日 ${formatGoalValue(focus.done)}/${formatGoalValue(focus.target)} ${focus.unit}`;
    text.textContent = remaining > 0 ? `${head} · 还差 ${formatGoalValue(remaining)} ${focus.unit}` : `${head} · 已完成`;
  }
}

/**
 * 选出 Hero 内环要展示的目标提醒：优先下一次提醒本身，否则取今日第一个目标提醒；本次新增。
 */
function getTodayGoalFocus() {
  const goalReminders = reminders.filter((item) => item.goal && item.goal.enabled && item.goal.target > 0);
  if (!goalReminders.length) return null;

  const next = getNextUpcoming();
  const preferred = next ? goalReminders.find((item) => item.id === next.reminder.id) : null;
  const reminder = preferred || goalReminders[0];

  return {
    reminder,
    done: Number(todayStats.get(reminder.id) || 0),
    target: Number(reminder.goal.target),
    unit: reminder.goal.unit || '次'
  };
}

/**
 * 应用皮肤到 body 并同步分段控件选中态；支持极光/霓虹/深空/薄暮/森屿五套。
 */
function applySkin(skin) {
  const next = VALID_SKINS.includes(skin) ? skin : 'aurora';
  document.body.dataset.skin = next;

  document.querySelectorAll('#skinSwitch .segment').forEach((segment) => {
    segment.classList.toggle('active', segment.dataset.skin === next);
  });
}

/**
 * 切换皮肤并写入设置；本次新增由主进程持久化，重启后保持。
 */
async function changeSkin(skin) {
  const next = VALID_SKINS.includes(skin) ? skin : 'aurora';
  applySkin(next);
  settings = await window.reminderAPI.updateSettings({ skin: next });
}

/**
 * 记录指针在行内的坐标，供 CSS 径向光斑使用；本次新增。
 */
function handleRowPointerMove(event) {
  const row = event.target.closest('.row');
  if (!row) return;

  const rect = row.getBoundingClientRect();
  row.style.setProperty('--mx', `${Math.round(event.clientX - rect.left)}px`);
  row.style.setProperty('--my', `${Math.round(event.clientY - rect.top)}px`);
}

/**
 * 时间快捷片：一键填好重复方式、日期与时间；本次新增。
 */
function applyTimeShortcut(kind) {
  const now = new Date();
  const target = new Date(now);

  if (kind === 'in10') {
    target.setMinutes(now.getMinutes() + 10, 0, 0);
  } else if (kind === 'tonight') {
    target.setHours(20, 0, 0, 0);
    if (target <= now) target.setDate(target.getDate() + 1);
  } else if (kind === 'tomorrow') {
    target.setDate(now.getDate() + 1);
    target.setHours(9, 0, 0, 0);
  } else {
    return;
  }

  document.getElementById('scheduleType').value = 'once';
  document.getElementById('reminderDate').value = formatDateValue(target);
  document.getElementById('reminderTime').value = formatClock(target);
  updateScheduleFields();
  showToast(`已设为 ${formatDayLabel(target)} ${formatClock(target)}`, { duration: 1500 });
}

/**
 * 格式化为 HH:mm；本次新增供行时间列、Hero 与快捷片复用。
 */
function formatClock(date) {
  const hours = String(date.getHours()).padStart(2, '0');
  const minutes = String(date.getMinutes()).padStart(2, '0');
  return `${hours}:${minutes}`;
}

/**
 * 格式化为 YYYY-MM-DD；本次新增供快捷片写入日期输入框。
 */
function formatDateValue(date) {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

/**
 * 把日期转成「今天 / 明天 / 后天 / 5月12日」；本次新增供 Hero 与分组展示。
 */
function formatDayLabel(date) {
  const now = new Date();
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const startOfTarget = new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
  const dayDiff = Math.round((startOfTarget - startOfToday) / 86400000);

  if (dayDiff === 0) return '今天';
  if (dayDiff === 1) return '明天';
  if (dayDiff === 2) return '后天';
  return `${date.getMonth() + 1}月${date.getDate()}日`;
}

/**
 * 把毫秒差格式化为倒计时文案；本次新增，超过 1 天用「N 天 HH:MM」。
 */
function formatCountdown(ms) {
  const total = Math.max(0, Math.floor(ms / 1000));
  const days = Math.floor(total / 86400);
  const hours = Math.floor((total % 86400) / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;

  if (days > 0) {
    return `${days} 天 ${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}`;
  }

  return [hours, minutes, seconds].map((value) => String(value).padStart(2, '0')).join(':');
}

/**
 * 收起窗口；本次新增让无边框悬浮窗可以在窗口内直接退回托盘。
 */
async function hideWindow() {
  await window.reminderAPI.hideWindow();
}

/**
 * 从悬浮窗切回标准窗；本次新增复用已有的窗口模式切换接口。
 */
async function switchToStandardMode() {
  await window.reminderAPI.setWindowMode('standard');
}

document.addEventListener('DOMContentLoaded', initApp);
