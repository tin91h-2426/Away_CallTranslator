// Build the app icon (logo option 2: dark square, yellow border, yellow "BST", small "call") from build/icon.svg.
// Renders PNGs with Electron (same fonts as Windows) and packs them into build/icon.ico (PNG-compressed entries).
// Run: npx electron tools/make-icon.js
const { app, BrowserWindow } = require('electron');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const SVG = fs.readFileSync(path.join(ROOT, 'build', 'icon.svg'), 'utf8');
const SIZES = [16, 24, 32, 48, 64, 128, 256];

// Vẽ một lần ở 512 px rồi thu nhỏ cho từng cỡ
let master = null;
async function render(size) {
  if (!master) {
    const S = 512;
    const win = new BrowserWindow({ width: S, height: S, show: false, transparent: true, frame: false, useContentSize: true, webPreferences: { offscreen: true } });
    const tmp = path.join(app.getPath('temp'), 'bst-icon.html');
    fs.writeFileSync(tmp, `<!doctype html><html><body style="margin:0;background:transparent;overflow:hidden">${SVG.replace('<svg ', `<svg width="${S}" height="${S}" `)}</body></html>`);
    await win.loadFile(tmp);
    await new Promise((r) => setTimeout(r, 500));
    master = await win.webContents.capturePage({ x: 0, y: 0, width: S, height: S });
    win.destroy();
    fs.unlinkSync(tmp);
  }
  return master.resize({ width: size, height: size, quality: 'best' }).toPNG();
}

function ico(pngs) {
  const head = Buffer.alloc(6 + 16 * pngs.length);
  head.writeUInt16LE(0, 0);
  head.writeUInt16LE(1, 2);
  head.writeUInt16LE(pngs.length, 4);
  let off = head.length;
  pngs.forEach(([size, buf], i) => {
    const e = 6 + 16 * i;
    head.writeUInt8(size >= 256 ? 0 : size, e);
    head.writeUInt8(size >= 256 ? 0 : size, e + 1);
    head.writeUInt16LE(1, e + 4);
    head.writeUInt16LE(32, e + 6);
    head.writeUInt32LE(buf.length, e + 8);
    head.writeUInt32LE(off, e + 12);
    off += buf.length;
  });
  return Buffer.concat([head, ...pngs.map((p) => p[1])]);
}

app.disableHardwareAcceleration();
app.whenReady().then(async () => {
  const pngs = [];
  for (const s of SIZES) pngs.push([s, await render(s)]);
  fs.writeFileSync(path.join(ROOT, 'build', 'icon.png'), (await render(512)));
  fs.writeFileSync(path.join(ROOT, 'build', 'icon.ico'), ico(pngs));
  fs.writeFileSync(path.join(ROOT, 'src', 'icon.png'), pngs.find((p) => p[0] === 256)[1]);
  console.log('icon.ico sizes', SIZES.join(','), '+ icon.png 512 + src/icon.png 256');
  app.quit();
});
