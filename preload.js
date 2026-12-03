const { contextBridge, ipcRenderer } = require('electron');

/**
 * 暴露渲染进程可调用的最小 API；本次修改让页面不再直接 require Electron。
 */
contextBridge.exposeInMainWorld('reminderAPI', {
  listReminders: () => ipcRenderer.invoke('reminders:list'),
  getSchedulePreview: () => ipcRenderer.invoke('reminders:schedule-preview'),
  createReminder: (payload) => ipcRenderer.invoke('reminders:create', payload),
  updateReminder: (id, payload) => ipcRenderer.invoke('reminders:update', id, payload),
  deleteReminder: (id) => ipcRenderer.invoke('reminders:delete', id),
  restoreReminder: (payload) => ipcRenderer.invoke('reminders:restore', payload),
  /* 按类型分流处理：once 写 doneAt 终态，循环型写 lastHandledAt */
  handleReminder: (id) => ipcRenderer.invoke('reminders:handle', id),
  snoozeReminder: (id, minutes) => ipcRenderer.invoke('reminders:snooze', id, minutes),
  skipReminder: (id) => ipcRenderer.invoke('reminders:skip', id),
  getEventsToday: () => ipcRenderer.invoke('events:today'),
  getEventsSummary: () => ipcRenderer.invoke('events:summary'),
  getEventsHistory: () => ipcRenderer.invoke('events:history'),
  previewDailyDigest: () => ipcRenderer.invoke('events:digest-preview'),
  /* 预览全屏专注锁定，不写入任何打卡事件 */
  previewFocusLock: () => ipcRenderer.invoke('focus:preview'),
  getSettings: () => ipcRenderer.invoke('settings:get'),
  updateSettings: (payload) => ipcRenderer.invoke('settings:update', payload),
  getWindowMode: () => ipcRenderer.invoke('window:get-mode'),
  setWindowMode: (mode) => ipcRenderer.invoke('window:set-mode', mode),
  hideWindow: () => ipcRenderer.invoke('window:hide'),
  onRemindersChanged: (callback) => {
    const listener = (_event, reminders) => callback(reminders);
    ipcRenderer.on('reminders:changed', listener);
    return () => ipcRenderer.removeListener('reminders:changed', listener);
  },
  onReminderDue: (callback) => {
    const listener = (_event, reminder) => callback(reminder);
    ipcRenderer.on('reminders:due', listener);
    return () => ipcRenderer.removeListener('reminders:due', listener);
  },
  onDailyDigest: (callback) => {
    const listener = (_event, digest) => callback(digest);
    ipcRenderer.on('daily:digest', listener);
    return () => ipcRenderer.removeListener('daily:digest', listener);
  },
  /** 专注窗口完成后移除主界面里同一条到点卡，避免重复打卡 */
  onFocusCompleted: (callback) => {
    const listener = (_event, id) => callback(id);
    ipcRenderer.on('reminders:focus-completed', listener);
    return () => ipcRenderer.removeListener('reminders:focus-completed', listener);
  }
});
