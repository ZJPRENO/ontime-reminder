const fs = require('fs');
const path = require('path');
const { spawn, execFileSync } = require('child_process');
const plist = require('plist');

const APP_NAME = 'OnTime Reminder';
const APP_ID = 'com.ontime.reminder.dev';
const projectRoot = path.join(__dirname, '..');
const devAppDir = path.join(projectRoot, '.dev-app');
const devAppPath = path.join(devAppDir, `${APP_NAME}.app`);

/**
 * 递归复制文件夹；本次修改避免依赖较新 Node 才支持的 fs.cpSync。
 */
function copyPathSync(source, target) {
  const stat = fs.lstatSync(source);

  /* 增量覆盖：仅清理冲突的单个条目，不再整目录删除 */
  try {
    const targetStat = fs.lstatSync(target);
    if (targetStat.isDirectory() && !stat.isDirectory()) fs.rmdirSync(target);
    else if (!targetStat.isDirectory()) fs.unlinkSync(target);
  } catch (_) {
    /* target 不存在，直接进入复制分支 */
  }

  if (stat.isSymbolicLink()) {
    /* 同名链接已存在就跳过，避免宿主 shim 删除符号链接失败导致 EEXIST */
    try {
      fs.lstatSync(target);
      return;
    } catch (_) {
      /* target 不存在，创建链接 */
    }
    fs.symlinkSync(fs.readlinkSync(source), target);
    return;
  }

  if (stat.isDirectory()) {
    fs.mkdirSync(target, { recursive: true });
    fs.readdirSync(source).forEach((entry) => {
      copyPathSync(path.join(source, entry), path.join(target, entry));
    });
    fs.chmodSync(target, stat.mode);
    return;
  }

  fs.copyFileSync(source, target);
  fs.chmodSync(target, stat.mode);
}

/**
 * 返回本地 Electron.app 的 Info.plist 路径；本次修改用于修复开发模式菜单栏仍显示 Electron 的问题。
 */
function getElectronAppPath() {
  const electronBinary = require('electron');
  return path.dirname(path.dirname(path.dirname(electronBinary)));
}

/**
 * Patch 开发壳应用的 bundle 信息；本次修改让 Dock 名称和 macOS 菜单栏跟应用名称一致。
 */
function patchAppBundle(appPath) {
  const infoPlistPath = path.join(appPath, 'Contents', 'Info.plist');
  const info = plist.parse(fs.readFileSync(infoPlistPath, 'utf8'));

  info.CFBundleName = APP_NAME;
  info.CFBundleDisplayName = APP_NAME;
  info.CFBundleIdentifier = APP_ID;
  info.CFBundleExecutable = APP_NAME;
  info.CFBundleIconFile = 'icon';
  fs.writeFileSync(infoPlistPath, plist.build(info), 'utf8');

  const macOsDir = path.join(appPath, 'Contents', 'MacOS');
  const electronBinary = path.join(macOsDir, 'Electron');
  const appBinary = path.join(macOsDir, APP_NAME);
  if (fs.existsSync(electronBinary) && !fs.existsSync(appBinary)) {
    fs.renameSync(electronBinary, appBinary);
  }

  const icnsSource = path.join(projectRoot, 'assets', 'icon.icns');
  const icnsTarget = path.join(appPath, 'Contents', 'Resources', 'icon.icns');
  if (fs.existsSync(icnsSource)) {
    fs.copyFileSync(icnsSource, icnsTarget);
  }

  adHocSignApp(appPath);
}

/**
 * 给开发壳应用做 ad-hoc 签名；本次修改解决 macOS 26 TCC 拒写 Application Support 的问题。
 */
function adHocSignApp(appPath) {
  try {
    execFileSync('codesign', ['--force', '--deep', '--sign', '-', appPath], { stdio: 'inherit' });
    console.log('[start] dev app ad-hoc signed:', path.basename(appPath));
  } catch (error) {
    console.warn('[start] ad-hoc codesign failed, dev app may hit TCC EACCES on newer macOS:', error.message);
  }
}

/**
 * 准备项目专用开发壳应用；本次修改不再直接启动 Electron.app，避免 Dock 名称固定为 Electron。
 */
function prepareDevApp() {
  const electronAppPath = getElectronAppPath();
  /* 增量覆盖，不再整目录删除：避免安全策略拦截，也更快 */
  fs.mkdirSync(devAppDir, { recursive: true });
  copyPathSync(electronAppPath, devAppPath);
  patchAppBundle(devAppPath);
  return path.join(devAppPath, 'Contents', 'MacOS', APP_NAME);
}

/**
 * 启动 Electron 开发应用；本次修改确保启动前已同步开发壳应用名称。
 */
function startElectron() {
  const electronBinary = prepareDevApp();
  /* 清掉宿主注入的 Node/Electron 变量，避免 Electron 被当成 Node 运行 */
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.NODE_OPTIONS;
  /* 透传额外参数，例如 npm start -- --no-sandbox */
  const extraArgs = process.argv.slice(2);
  const child = spawn(electronBinary, [...extraArgs, projectRoot], {
    cwd: projectRoot,
    env,
    stdio: 'inherit'
  });

  child.on('exit', (code, signal) => {
    if (signal) {
      process.kill(process.pid, signal);
      return;
    }
    process.exit(code || 0);
  });
}

startElectron();
