const { contextBridge, ipcRenderer } = require('electron');

/**
 * 全屏专注提醒窗口的最小 API：只暴露展示监听、完成与临时退出。
 */
contextBridge.exposeInMainWorld('focusAPI', {
  onShow: (callback) => {
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on('focus:show', listener);
    return () => ipcRenderer.removeListener('focus:show', listener);
  },
  complete: () => ipcRenderer.invoke('focus:complete'),
  dismiss: () => ipcRenderer.invoke('focus:dismiss')
});
