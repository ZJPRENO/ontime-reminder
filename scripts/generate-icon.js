const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { app, BrowserWindow } = require('electron');

const projectRoot = path.join(__dirname, '..');
const assetsDir = path.join(projectRoot, 'assets');
const sourceSvg = path.join(assetsDir, 'icon.svg');
const pngIcon = path.join(assetsDir, 'icon.svg.png');
const icnsIcon = path.join(assetsDir, 'icon.icns');
const iconsetDir = path.join(assetsDir, 'icon.iconset');

const iconSizes = [
  { file: 'icon_16x16.png', size: 16 },
  { file: 'icon_16x16@2x.png', size: 32 },
  { file: 'icon_32x32.png', size: 32 },
  { file: 'icon_32x32@2x.png', size: 64 },
  { file: 'icon_128x128.png', size: 128 },
  { file: 'icon_128x128@2x.png', size: 256 },
  { file: 'icon_256x256.png', size: 256 },
  { file: 'icon_256x256@2x.png', size: 512 },
  { file: 'icon_512x512.png', size: 512 },
  { file: 'icon_512x512@2x.png', size: 1024 }
];

/**
 * 写出指定尺寸 PNG；本次修改用 icon.svg 作为唯一源文件生成运行和打包图标。
 */
function writePng(image, size, filePath) {
  const resized = image.resize({ width: size, height: size, quality: 'best' });
  fs.writeFileSync(filePath, resized.toPNG());
}

/**
 * 用隐藏窗口渲染 SVG 为 nativeImage；本次修改保留透明背景，避免 Dock 图标出现白边。
 */
async function renderSvgImage() {
  const svg = fs.readFileSync(sourceSvg, 'utf8');
  const svgUrl = `data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')}`;
  const html = [
    '<!doctype html>',
    '<html>',
    '<body style="margin:0;background:transparent;overflow:hidden;">',
    `<img src="${svgUrl}" width="1024" height="1024" style="display:block;width:1024px;height:1024px;">`,
    '</body>',
    '</html>'
  ].join('');

  const window = new BrowserWindow({
    width: 1024,
    height: 1024,
    show: false,
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    webPreferences: {
      backgroundThrottling: false
    }
  });

  await window.loadURL(`data:text/html;base64,${Buffer.from(html).toString('base64')}`);
  const image = await window.webContents.capturePage();
  window.destroy();

  if (image.isEmpty()) {
    throw new Error(`Unable to render SVG icon: ${sourceSvg}`);
  }

  return image;
}

/**
 * 从 assets/icon.svg 生成开发运行和 macOS 打包所需图标；本次修改让桌面/Dock 图标不再使用 Electron 默认图标。
 */
async function generateIcons() {
  if (!fs.existsSync(sourceSvg)) {
    throw new Error(`Missing source icon: ${sourceSvg}`);
  }

  await app.whenReady();

  fs.mkdirSync(assetsDir, { recursive: true });
  fs.rmSync(iconsetDir, { recursive: true, force: true });
  fs.mkdirSync(iconsetDir, { recursive: true });

  const image = await renderSvgImage();
  writePng(image, 1024, pngIcon);
  iconSizes.forEach(({ file, size }) => {
    writePng(image, size, path.join(iconsetDir, file));
  });

  execFileSync('iconutil', ['-c', 'icns', iconsetDir, '-o', icnsIcon], { stdio: 'inherit' });
  fs.rmSync(iconsetDir, { recursive: true, force: true });
  app.quit();
}

generateIcons().catch((error) => {
  console.error(error);
  app.quit();
  process.exit(1);
});
