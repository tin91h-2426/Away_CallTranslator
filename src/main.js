// Tiến trình chính của Electron: tạo cửa sổ nổi, bắt âm thanh hệ thống,
// nối Deepgram (giọng nói -> chữ) và Claude (dịch + gợi ý trả lời).
const { app, BrowserWindow, ipcMain, session, desktopCapturer, systemPreferences, dialog, globalShortcut, shell } = require('electron');
const path = require('path');
const fs = require('fs');

// ---- Ghi log + báo lỗi rõ ràng, để app không bao giờ "im lặng" khi hỏng ----
function logFile() {
  try {
    return path.join(app.getPath('userData'), 'error.log');
  } catch {
    return path.join(require('os').tmpdir(), 'CallTranslator-error.log');
  }
}
function fatal(err) {
  const msg = (err && err.stack) || String(err);
  try {
    fs.mkdirSync(path.dirname(logFile()), { recursive: true });
    fs.appendFileSync(logFile(), `[${new Date().toISOString()}] ${msg}\n`);
  } catch {}
  try {
    dialog.showErrorBox('BSTcall Translator bị lỗi', `${msg}\n\nFile log: ${logFile()}`);
  } catch {}
}
process.on('uncaughtException', fatal);
process.on('unhandledRejection', fatal);

// Chỉ cho chạy 1 bản: bấm đúp nhiều lần thì đưa cửa sổ cũ lên trước
if (!app.requestSingleInstanceLock()) {
  app.quit();
  process.exit(0);
}
app.on('second-instance', () => {
  if (win) {
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
  }
});

let settings, DeepgramStream, LocalSTT, GroqSTT, Assistant, EngineHost, loadKnowledge, LiveClient;
try {
  settings = require('./settings');
  ({ LiveClient } = require('./live-client'));
  ({ DeepgramStream } = require('./deepgram'));
  ({ LocalSTT } = require('./local-stt'));
  ({ GroqSTT } = require('./groq-stt'));
  ({ Assistant } = require('./ai'));
  ({ EngineHost } = require('./engine-host'));
  ({ loadKnowledge } = require('./knowledge'));
} catch (err) {
  app.whenReady().then(() => {
    fatal(err);
    app.quit();
  });
}

// Việc nhận giọng nói nặng: để app chạy ưu tiên thấp hơn bình thường, Teams và chuột luôn được ưu tiên
try {
  require('os').setPriority(0, require('os').constants.priority.PRIORITY_BELOW_NORMAL);
} catch {}

let win = null;
let dg = null; // bộ nhận giọng nói đang chạy (trên máy hoặc Deepgram)
let localStt = null; // giữ mô hình trên máy trong bộ nhớ giữa các lần bật/tắt
let viStt = null; // Whisper: nghe bạn nói tiếng Việt
let assistant = null;
let utteranceId = 0;
let mineId = 0;
const HOTKEY = 'CommandOrControl+Shift+Space'; // bật/tắt "Tôi nói" khi đang ở cửa sổ khác (Teams)
// Mô hình nhận giọng nói: khi đã cài nằm ở resources/models, khi chạy từ mã nguồn nằm ở ./models
const MODEL_DIR = app.isPackaged ? path.join(process.resourcesPath, 'models') : path.join(__dirname, '..', 'models');

// Đo độ trễ khi thử: đặt biến môi trường CT_TRACE=<đường dẫn file> thì ghi giờ (ms) của mỗi sự kiện chữ/dịch gửi lên giao diện
const TRACE = process.env.CT_TRACE || '';
function send(channel, payload) {
  if (TRACE && /^(transcript|translation):/.test(channel)) {
    try {
      fs.appendFileSync(TRACE, JSON.stringify({ t: Date.now(), ch: channel, p: typeof payload === 'string' ? payload : payload && (payload.text || payload.delta || payload.id) }) + '\n');
    } catch {}
  }
  if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
}

function createWindow() {
  win = new BrowserWindow({
    width: 1000,
    height: 720,
    minWidth: 360,
    minHeight: 420,
    alwaysOnTop: !!settings.getFull().pinned,
    title: 'BSTcall Translator',
    icon: path.join(__dirname, 'icon.png'), // logo BST + call (tools/make-icon.js tạo từ build/icon.svg)
    backgroundColor: '#0f172a',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  // Chỉ khi người dùng bấm ghim 📌 thì cửa sổ mới luôn nổi; mặc định là cửa sổ thường (bấm biểu tượng ở thanh taskbar thì lên trước, chọn app khác thì app đó lên trước)
  if (settings.getFull().pinned) win.setAlwaysOnTop(true, 'floating');
  win.loadFile(path.join(__dirname, 'index.html'));
  win.on('closed', () => {
    if (phrWin && !phrWin.isDestroyed()) phrWin.close(); // đóng cửa sổ chính thì cửa sổ câu hay dùng đóng theo
    if (recWin && !recWin.isDestroyed()) recWin.close(); // cửa sổ ghi màn hình cũng vậy (đang ghi thì nó lưu file xong rồi mới đóng)
  });
}

// Cửa sổ riêng "Câu hay dùng": có nút thu nhỏ / phóng to / đóng như cửa sổ thường, kéo đi đâu cũng được, mở lại thì đưa cửa sổ cũ lên
let phrWin = null;
ipcMain.handle('phrases:open', () => {
  if (phrWin && !phrWin.isDestroyed()) {
    if (phrWin.isMinimized()) phrWin.restore();
    phrWin.focus();
    return true;
  }
  phrWin = new BrowserWindow({
    width: 520,
    height: 700,
    minWidth: 300,
    minHeight: 260,
    title: 'Câu hay dùng – BSTcall Translator',
    backgroundColor: '#0f172a',
    autoHideMenuBar: true,
    webPreferences: { preload: path.join(__dirname, 'phrases-preload.js'), contextIsolation: true, nodeIntegration: false },
  });
  phrWin.loadFile(path.join(__dirname, 'phrases.html'));
  phrWin.on('closed', () => (phrWin = null));
  return true;
});
// Cửa sổ riêng "Ghi màn hình": chọn màn hình, ghi hình + tiếng khách + tiếng mình ra MP4 (card đồ hoạ mã hoá, rất nhẹ)
let recWin = null;
let recScreenId = null; // màn hình cho lần getDisplayMedia kế tiếp của cửa sổ ghi
let recFile = null; // { path, stream, size }
const recDir = () => settings.getFull().recDir || path.join(app.getPath('videos'), 'BSTcall');
ipcMain.handle('rec:open', () => {
  if (recWin && !recWin.isDestroyed()) {
    if (recWin.isMinimized()) recWin.restore();
    recWin.focus();
    return true;
  }
  recWin = new BrowserWindow({
    width: 420,
    height: 740,
    minWidth: 340,
    minHeight: 420,
    title: 'Ghi màn hình – BSTcall Translator',
    icon: path.join(__dirname, 'icon.png'),
    backgroundColor: '#0f172a',
    autoHideMenuBar: true,
    // đang ghi thì cửa sổ nằm dưới/thu nhỏ vẫn phải chạy đủ nhịp
    webPreferences: { preload: path.join(__dirname, 'recorder-preload.js'), contextIsolation: true, nodeIntegration: false, backgroundThrottling: false },
  });
  recWin.loadFile(path.join(__dirname, 'recorder.html'));
  recWin.on('closed', () => {
    recWin = null;
    closeRecFile();
    send('rec:state', false);
  });
  return true;
});
ipcMain.handle('rec:screens', async () => {
  const { screen } = require('electron');
  const displays = screen.getAllDisplays();
  const primary = screen.getPrimaryDisplay().id;
  const sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: 384, height: 216 } });
  return sources.map((s, i) => {
    const d = displays.find((x) => String(x.id) === s.display_id) || displays[i] || {};
    const sz = d.size || {};
    const sf = d.scaleFactor || 1;
    return {
      id: s.id,
      name: s.name,
      width: Math.round((sz.width || 0) * sf),
      height: Math.round((sz.height || 0) * sf),
      primary: d.id === primary,
      thumb: s.thumbnail.toDataURL(),
    };
  });
});
ipcMain.handle('rec:choose', (_e, id) => {
  recScreenId = id;
  return true;
});
ipcMain.handle('rec:begin', (_e, ext) => {
  closeRecFile();
  const dir = recDir();
  fs.mkdirSync(dir, { recursive: true });
  const d = new Date();
  const p2 = (n) => String(n).padStart(2, '0');
  const name = `Hop ${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())} ${p2(d.getHours())}-${p2(d.getMinutes())}-${p2(d.getSeconds())}.${ext === 'webm' ? 'webm' : 'mp4'}`;
  const file = path.join(dir, name);
  recFile = { path: file, stream: fs.createWriteStream(file), size: 0 };
  return file;
});
ipcMain.on('rec:chunk', (_e, buf) => {
  if (!recFile) return;
  const b = Buffer.from(buf);
  recFile.size += b.length;
  recFile.stream.write(b);
});
function closeRecFile() {
  const f = recFile;
  recFile = null;
  if (!f) return Promise.resolve(null);
  return new Promise((res) => f.stream.end(() => res({ file: f.path, size: f.size })));
}
ipcMain.handle('rec:end', () => closeRecFile());
ipcMain.handle('rec:getDir', () => recDir());
ipcMain.handle('rec:pickDir', async () => {
  const r = await dialog.showOpenDialog(recWin || win, { properties: ['openDirectory', 'createDirectory'], defaultPath: recDir() });
  if (r.canceled || !r.filePaths[0]) return null;
  settings.save({ recDir: r.filePaths[0] });
  return r.filePaths[0];
});
ipcMain.handle('rec:openDir', () => {
  fs.mkdirSync(recDir(), { recursive: true });
  return shell.openPath(recDir());
});
ipcMain.handle('rec:pin', (_e, on) => {
  if (!recWin || recWin.isDestroyed()) return false;
  recWin.setAlwaysOnTop(!!on, 'floating');
  return recWin.isAlwaysOnTop();
});
ipcMain.on('rec:state', (_e, on) => send('rec:state', !!on));

ipcMain.handle('phrases:pin', (_e, on) => {
  if (!phrWin || phrWin.isDestroyed()) return false;
  phrWin.setAlwaysOnTop(!!on, 'floating');
  return phrWin.isAlwaysOnTop();
});

app.whenReady().then(() => {
  // Tài liệu dự án luôn TẮT mỗi lần mở app cho đỡ tốn token; cần thì bấm "Tài liệu: TẮT" để bật trong phiên này
  settings.save({ useDocs: false });
  // Khi trang gọi getDisplayMedia: trả về màn hình chính + âm thanh hệ thống (loopback, Windows)
  session.defaultSession.setDisplayMediaRequestHandler(async (_request, callback) => {
    try {
      const sources = await desktopCapturer.getSources({ types: ['screen'] });
      // Cửa sổ Ghi màn hình xin đúng màn hình người dùng chọn; nơi khác (nghe tiếng máy) lấy màn hình đầu
      const fromRec = recWin && !recWin.isDestroyed() && _request.frame && _request.frame.processId === recWin.webContents.mainFrame.processId;
      const pick = (fromRec && sources.find((s) => s.id === recScreenId)) || sources[0];
      callback({ video: pick, audio: 'loopback' });
    } catch (err) {
      console.error(err);
      callback({});
    }
  });
  session.defaultSession.setPermissionRequestHandler((_wc, permission, cb) => {
    cb(permission === 'media' || permission === 'display-capture');
  });

  createWindow();
  // Đọc tài liệu của hồ sơ đang chọn
  win.webContents.once('did-finish-load', () => {
    reloadKnowledge().catch((err) => send('error', 'Đọc tài liệu dự án lỗi: ' + err.message));
  });
  initUpdater();
  // Nạp sẵn bộ nghe tiếng Việt ở chế độ nền, để lần bấm "Tôi nói" đầu tiên không phải chờ
  setTimeout(() => {
    getViStt()
      .start()
      .catch((err) => console.error('Nạp sẵn Whisper lỗi:', err));
  }, 3000);
  try {
    globalShortcut.register(HOTKEY, () => send('me:toggle'));
  } catch (err) {
    console.error('Không đăng ký được phím tắt', err);
  }
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  ducker.stop(); // trả âm lượng các app khác về như cũ
  stopSession();
  if (localStt) localStt.destroy();
  if (viStt) viStt.destroy();
  globalShortcut.unregisterAll();
  if (process.platform !== 'darwin') app.quit();
});

// ---------------- IPC ----------------

ipcMain.handle('settings:get', () => settings.getPublic());
ipcMain.handle('lic:check', (_e, o) => require('./license-online').check(o || {}));
ipcMain.handle('lic:request', (_e, n) => require('./license-online').request(n));
ipcMain.handle('settings:save', (_e, data) => {
  const before = JSON.stringify(activeProfile());
  const out = settings.save(data);
  const now = activeProfile();
  if (JSON.stringify(now) !== before) {
    // đổi hồ sơ hoặc đổi thư mục -> đọc lại tài liệu; chỉ đổi ghi chú -> cập nhật ngay
    const foldersChanged = !now || knowledge.profileId !== now.id || JSON.stringify((JSON.parse(before || 'null') || {}).folders) !== JSON.stringify(now.folders);
    if (foldersChanged) reloadKnowledge().catch((err) => send('error', 'Đọc tài liệu dự án lỗi: ' + err.message));
    else attachProject();
  } else if ('useDocs' in data) attachProject();
  return out;
});
ipcMain.handle('app:platform', () => process.platform);

ipcMain.handle('window:pin', (_e, pinned) => {
  win.setAlwaysOnTop(!!pinned, 'floating');
  settings.save({ pinned: !!pinned });
  return win.isAlwaysOnTop();
});

ipcMain.handle('mic:permission', async () => {
  if (process.platform === 'darwin') {
    return systemPreferences.askForMediaAccess('microphone');
  }
  return true;
});

ipcMain.handle('session:start', async () => {
  const cfg = settings.getFull();
  needAiKey(cfg);
  const useDeepgram = cfg.sttEngine === 'deepgram';
  const auto = cfg.sttEngine === 'auto'; // tự động: Groq online (nếu có key) -> card đồ hoạ -> CPU, không đứt quãng
  const useGroq = cfg.sttEngine === 'groq' || (auto && !!cfg.groqKey);
  if (useDeepgram && !cfg.deepgramKey) throw new Error('Chưa nhập Deepgram API key (bấm ⚙️ Cài đặt).');
  if (useGroq && !cfg.groqKey) throw new Error('Chưa nhập Groq API key (bấm ⚙️ Cài đặt).');

  stopSession();
  assistant = newAssistant(cfg);
  recent = [];
  recentBytes = 0;
  attachProject();
  liveClientOn = cfg.liveClient !== false;
  live = new LiveClient({ assistant, send, enabled: liveClientOn });

  if (useDeepgram) {
    const keyterms = (cfg.glossary || '')
      .split('\n')
      .map((l) => l.split('=')[0].trim())
      .filter(Boolean);
    dg = new DeepgramStream({ apiKey: cfg.deepgramKey, language: cfg.sttLanguage || 'en', keyterms });
  } else if (useGroq) {
    // nhắc Whisper: từ điển thuật ngữ + tên riêng / mã (B12, RFI-023, T20...) lấy từ ghi chú hồ sơ đang chọn
    const terms = [...(cfg.glossary || '').split('\n').map((l) => l.split('=')[0].trim()).filter(Boolean)];
    const ap = activeProfile();
    for (const t of noteTerms(ap ? profileNotes(ap) : '')) if (!terms.some((x) => x.toLowerCase() === t.toLowerCase())) terms.push(t);
    // bộ dự phòng trên máy (card đồ hoạ nếu có, không thì CPU) nạp sẵn ở nền để lúc Groq hết hạn mức là chạy ngay
    if (!localStt) localStt = new LocalSTT({ modelDir: MODEL_DIR, gpu: await gpuWanted(cfg) });
    localStt.host.start().then(markGpu).catch(() => {});
    dg = new GroqSTT({ apiKey: cfg.groqKey, language: cfg.sttLanguage || 'en', prompt: terms.length ? 'Terms: ' + terms.join(', ') + '.' : '',
      getLocalHost: () => localStt.host,
    });
  } else {
    if (!localStt) localStt = new LocalSTT({ modelDir: MODEL_DIR, gpu: await gpuWanted(cfg) });
    dg = localStt;
  }
  dg.removeAllListeners();
  dg.on('status', (s) => send('status', s));
  dg.on('error', (msg) => send('error', msg));
  dg.on('interim', (text, seg) => clientInterim(text, seg));
  dg.on('utterance', (text, seg) => handleUtterance(text, seg));
  dg.on('revise', (r) => handleRevise(r));
  if (useGroq) dg.on('mode', (local) => send('engine', engineLabel(local)));
  await dg.connect();
  if (dg === localStt) {
    send('engine', engineLabel(true));
    markGpu();
  } else if (useGroq) send('engine', engineLabel(false));
  else send('engine', 'Nhận giọng: online');
  return true;
});

function engineLabel(local) {
  const dev = localStt && localStt.host.device === 'gpu' ? 'card đồ hoạ' : 'CPU';
  if (!local) return 'Nhận giọng: online (Groq), dự phòng ' + (localStt && localStt.host.ready ? dev : 'trên máy');
  return 'Nhận giọng: ' + dev + (dg && dg !== localStt ? ' (Groq tạm không dùng được)' : '');
}
function markGpu() {
  if (settings.getFull().gpuState === 'trying') settings.save({ gpuState: localStt.host.device === 'gpu' ? 'ok' : 'bad' });
}

// Có card đồ hoạ rời thì thử chạy nhận giọng bằng card (chỉ Windows). Đánh dấu "đang thử" trước khi nạp:
// nếu driver làm app sập thì lần sau tự bỏ qua card, không bị kẹt.
const { execFile } = require('child_process');
function gpuNames() {
  return new Promise((resolve) => {
    if (process.platform !== 'win32') return resolve('');
    execFile('powershell', ['-NoProfile', '-Command', '(Get-CimInstance Win32_VideoController).Name -join "|"'], { timeout: 6000, windowsHide: true }, (err, out) => resolve(err ? '' : String(out)));
  });
}
async function gpuWanted(cfg) {
  if (cfg.useGpu === false || process.platform !== 'win32') return false;
  if (cfg.gpuState === 'bad') return false;
  if (cfg.gpuState === 'trying') {
    settings.save({ gpuState: 'bad' }); // lần trước thử card mà app sập
    return false;
  }
  const names = await gpuNames();
  if (!/NVIDIA|GeForce|RTX|GTX|Quadro|Radeon\s+(RX|Pro|VII)|\bArc\b/i.test(names)) return false;
  settings.save({ gpuState: 'trying' });
  return true;
}

ipcMain.handle('session:stop', () => {
  stopSession();
  return true;
});

// Giữ 30 giây âm thanh khách gần nhất để nghe lại khi lỡ câu
const REPLAY_BYTES = 30 * 16000 * 2;
let recent = [];
let recentBytes = 0;
ipcMain.on('audio:chunk', (_e, buf) => {
  const b = Buffer.from(buf);
  recent.push(b);
  recentBytes += b.length;
  while (recentBytes > REPLAY_BYTES && recent.length > 1) recentBytes -= recent.shift().length;
  if (dg) dg.sendAudio(b);
});
ipcMain.handle('audio:replay', () => Buffer.concat(recent));

// Hỏi nhanh tài liệu dự án
ipcMain.handle('doc:ask', (_e, q) => {
  ensureAssistant();
  assistant.askDocs(String(q || ''), {
    onDelta: (d) => send('ask:delta', d),
    onDone: () => send('ask:done', true),
    onError: (msg) => send('error', msg),
  });
  return true;
});

// Biên bản: lưu thành tệp Word (.doc, Word mở được) hoặc mở email mới
ipcMain.handle('export:word', async (_e, { html, name }) => {
  const r = await dialog.showSaveDialog(win, {
    title: 'Lưu biên bản',
    defaultPath: path.join(app.getPath('documents'), String(name || 'bien-ban.doc').replace(/[\\/:*?"<>|]+/g, '-')),
    filters: [{ name: 'Word', extensions: ['doc'] }],
  });
  if (r.canceled || !r.filePath) return '';
  fs.writeFileSync(r.filePath, '\ufeff' + String(html), 'utf8');
  return r.filePath;
});
// Trang lấy API key: chỉ mở đúng 3 địa chỉ cố định này
const KEY_PAGES = {
  anthropic: 'https://console.anthropic.com/settings/keys',
  groq: 'https://console.groq.com/keys',
  gemini: 'https://aistudio.google.com/apikey',
  azure: 'https://portal.azure.com/#create/Microsoft.CognitiveServicesSpeechServices',
  azureSignup: 'https://azure.microsoft.com/free/',
};
// Nghe dịch: hạ tiếng các app khác (tiếng khách trong cuộc gọi) để tiếng đọc nổi lên; 1 = trả về như cũ
const ducker = new (require('./duck').Ducker)(path.join(app.getPath('userData'), 'duck-state.txt'));
// lần trước app bị tắt ngang lúc đang hạ tiếng: trả âm lượng các app khác ngay; không thì nạp sẵn sau 8 s để bấm Nghe dịch là có tác dụng ngay
app.whenReady().then(() => setTimeout(() => ducker.start(), ducker.needsRestore() ? 0 : 8000));
ipcMain.handle('tts:duck', (_e, level) => {
  ducker.set(level);
  return true;
});
// Nghe dịch: đọc bản dịch tiếng Việt bằng Azure Speech, giọng nữ miền Bắc vi-VN-HoaiMyNeural. Trả về MP3 cho giao diện phát.
const ttsEsc = (s) => String(s).replace(/[<>&'"]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', "'": '&apos;', '"': '&quot;' })[c]);
ipcMain.handle('tts:speak', async (_e, { text, rate } = {}) => {
  const cfg = settings.getFull();
  if (!cfg.azureKey) throw new Error('Chưa nhập key Azure Speech để nghe dịch (bấm ⚙️ Cài đặt).');
  const region = String(cfg.azureRegion || 'southeastasia').trim().toLowerCase();
  if (!/^[a-z0-9]+$/.test(region)) throw new Error('Vùng (region) Azure Speech không hợp lệ, ví dụ: southeastasia.');
  const r = Math.max(-50, Math.min(100, Math.round(Number(rate) || 0)));
  const t = String(text || '').slice(0, 3000);
  const ssml = `<speak version='1.0' xml:lang='vi-VN'><voice name='vi-VN-HoaiMyNeural'><prosody rate='${r >= 0 ? '+' : ''}${r}%'>${ttsEsc(t)}</prosody></voice></speak>`;
  let res;
  try {
    res = await fetch(`https://${region}.tts.speech.microsoft.com/cognitiveservices/v1`, {
      method: 'POST',
      headers: { 'Ocp-Apim-Subscription-Key': cfg.azureKey, 'Content-Type': 'application/ssml+xml', 'X-Microsoft-OutputFormat': 'audio-24khz-48kbitrate-mono-mp3', 'User-Agent': 'BSTcall' },
      body: ssml,
    });
  } catch {
    throw new Error('Không kết nối được Azure Speech (kiểm tra mạng hoặc vùng).');
  }
  if (!res.ok) {
    const msg = { 400: 'Azure Speech từ chối câu đọc (400).', 401: 'Key Azure Speech không đúng, hoặc key không thuộc vùng đã chọn.', 403: 'Key Azure Speech không có quyền, hoặc sai vùng.', 429: 'Azure Speech đang quá hạn mức, thử lại sau ít phút.' }[res.status];
    throw new Error(msg || 'Azure Speech lỗi ' + res.status + '.');
  }
  return new Uint8Array(await res.arrayBuffer());
});
ipcMain.handle('key:page', (_e, k) => (KEY_PAGES[k] ? shell.openExternal(KEY_PAGES[k]).then(() => true) : false));
ipcMain.handle('export:mail', (_e, { subject, body }) => {
  const url = 'mailto:?subject=' + encodeURIComponent(String(subject || '')) + '&body=' + encodeURIComponent(String(body || '').slice(0, 1500));
  return shell.openExternal(url).then(() => true);
});

// ---------- "Tôi nói": bạn nói tiếng Việt -> câu tiếng Anh để đọc cho khách ----------

function getViStt() {
  if (!viStt) {
    viStt = new EngineHost({
      modelDir: MODEL_DIR,
      modelId: 'onnx-community/whisper-small',
      options: { language: 'vietnamese', task: 'transcribe' },
    });
  }
  return viStt;
}

// Bấm ghi âm: mở phiên nghe trực tiếp (me-live.js). Có Groq key thì nhận giọng bằng Groq, không thì nạp Whisper trên máy ngay
let meLive = null;
let liveGen = 0;
ipcMain.handle('me:prepare', () => {
  const cfg = settings.getFull();
  const gen = ++liveGen;
  try {
    ensureAssistant();
  } catch {}
  assistant?.abortLive();
  meLive = new (require('./me-live').MeLive)({
    groqKey: cfg.groqKey,
    getLocal: getViStt,
    onText: (vi) => {
      if (gen !== liveGen) return;
      send('me:live', { vi });
      assistant?.translateLive(vi, (en) => {
        if (gen === liveGen) send('me:liveEn', { en });
      });
    },
    onError: (msg) => send('error', msg),
  });
  if (!cfg.groqKey)
    getViStt()
      .start()
      .catch((err) => send('error', 'Không nạp được bộ nghe tiếng Việt: ' + (err.message || err)));
  return true;
});

// Âm thanh micro mới (mỗi 0,25 s) trong lúc bạn đang nói
ipcMain.on('me:pcm', (_e, buf) => {
  try {
    meLive?.push(new Int16Array(buf));
  } catch {}
});

// Nhận âm thanh bạn vừa nói (PCM 16-bit, 16 kHz)
ipcMain.handle('me:voice', async (_e, buf) => {
  ensureAssistant();
  const live = meLive;
  meLive = null;
  liveGen++; // bỏ kết quả tạm còn đang chờ: bản cuối sẽ thay
  assistant.abortLive();
  const id = ++mineId;
  // Đã nghe trực tiếp từng đoạn: chỉ còn chờ đoạn cuối, không nghe lại cả câu
  if (live) {
    const vi = await live.finish().catch(() => '');
    if (vi) {
      translateMine(id, vi);
      return true;
    }
  }
  const pcm = new Int16Array(buf);
  if (pcm.length < 16000 * 0.4) {
    send('me:empty', { id });
    return true;
  }
  const audio = new Float32Array(pcm.length);
  for (let i = 0; i < pcm.length; i++) audio[i] = pcm[i] / 32768;
  send('me:recognizing', { id });
  const host = getViStt();
  try {
    await host.start();
  } catch (err) {
    send('error', 'Không nạp được bộ nghe tiếng Việt: ' + (err.message || err));
    send('me:empty', { id });
    return true;
  }
  const res = await host.transcribe(audio);
  if (res.error) send('error', 'Nghe tiếng Việt lỗi: ' + res.error);
  const vi = (res.text || '').trim();
  if (!vi) {
    send('me:empty', { id });
    return true;
  }
  translateMine(id, vi);
  return true;
});

// Gõ tay câu tiếng Việt (hoặc tiếng Anh) rồi bấm "Tôi nói"
ipcMain.handle('me:text', (_e, text) => {
  ensureAssistant();
  translateMine(++mineId, text);
  return true;
});

function translateMine(id, vi) {
  send('me:recognized', { id, vi });
  assistant.translateMine(vi, {
    onDelta: (delta) => send('me:delta', { id, delta }),
    onDone: (en) => send('me:done', { id, en }),
    onError: (msg) => send('error', msg),
  });
}

function ensureAssistant() {
  if (assistant) return;
  const cfg = settings.getFull();
  needAiKey(cfg);
  assistant = newAssistant(cfg);
  attachProject();
}

// Dịch / gợi ý trả lời: mặc định dùng Claude (cần key Anthropic, tính phí theo lượt dùng);
// chọn 'groq' trong Cài đặt thì dùng Groq (chung key Groq đã nhập cho bộ nhận giọng, có gói miễn phí) thay cho Claude.
function needAiKey(cfg) {
  if (cfg.aiProvider === 'groq') {
    if (!cfg.groqKey) throw new Error('Chưa nhập Groq API key (bấm ⚙️ Cài đặt).');
  } else if (cfg.aiProvider === 'gemini') {
    if (!cfg.geminiKey) throw new Error('Chưa nhập Google Gemini API key (bấm ⚙️ Cài đặt).');
  } else if (cfg.aiProvider === 'anthropic') {
    if (!cfg.anthropicKey) throw new Error('Chưa nhập Anthropic API key (bấm ⚙️ Cài đặt). Không có key Claude? Chọn "Tự động" hoặc "Groq (miễn phí)" ở mục AI trong Cài đặt.');
  } else if (!cfg.anthropicKey && !cfg.groqKey && !cfg.geminiKey) {
    // 'auto': cần ít nhất một key
    throw new Error('Chưa nhập key AI nào (Claude, Groq hoặc Gemini; bấm ⚙️ Cài đặt). Cần ít nhất một key để dịch/gợi ý trả lời.');
  }
}

function newAssistant(cfg) {
  return new Assistant({
    apiKey: cfg.anthropicKey,
    provider: cfg.aiProvider,
    groqKey: cfg.groqKey,
    groqModel: cfg.groqModel,
    groqTranslateModel: cfg.groqTranslateModel,
    geminiKey: cfg.geminiKey,
    geminiModel: cfg.geminiModel,
    geminiTranslateModel: cfg.geminiTranslateModel,
    model: cfg.model,
    translateModel: cfg.translateModel,
    context: cfg.context,
    glossary: cfg.glossary,
    onUsage: (u) => send('usage', u),
  });
}

// Chữ tạm của khách: hiện ngay, và (nếu bật) dịch tạm liên tục sang tiếng Việt (src/live-client.js)
let liveClientOn = true;
let live = null;
function clientInterim(text, seg) {
  if (live) live.interim(text, seg);
  else send('transcript:interim', text || '');
}

// Biên bản cuộc họp
ipcMain.handle('meeting:summary', (_e, text) => {
  ensureAssistant();
  assistant.summarize(String(text || ''), {
    onDelta: (delta) => send('summary:delta', delta),
    onDone: () => send('summary:done', true),
    onError: (msg) => send('error', msg),
  });
  return true;
});

// ---------- Tự cập nhật từ GitHub Releases ----------
// Mỗi lần mở app: kiểm tra bản mới, tự tải về ở chế độ nền (chỉ tải phần thay đổi),
// tải xong thì báo; bấm "Khởi động lại để cập nhật" hoặc lần sau tắt app sẽ tự cài.

let updater = null;
let updateState = { state: 'idle', version: app.getVersion() };

function setUpdate(patch) {
  updateState = { ...updateState, ...patch };
  send('update:state', updateState);
}

// sau khi đã lên bản mới: xoá file cài cũ trình cập nhật để lại (thư mục <tên app>-updater trong LocalAppData), giữ bản mới hơn đang chờ cài.
// Lúc app vừa mở, trình cài có thể còn giữ file: xoá từng file một, rồi làm lại sau 1 phút và 5 phút.
function cleanUpdCache() {
  const run = () => {
    try {
      const dir = path.join(process.env.LOCALAPPDATA || app.getPath('temp'), 'call-translator-updater');
      if (!fs.existsSync(dir)) return;
      const newer = (a, b) => { const x = a.split('.').map(Number), y = b.split('.').map(Number); for (let i = 0; i < 3; i++) { if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0); } return false; };
      const pend = path.join(dir, 'pending');
      try { const info = JSON.parse(fs.readFileSync(path.join(pend, 'update-info.json'), 'utf8')); const m = /(\d+\.\d+\.\d+)/.exec(info.fileName || ''); if (m && newer(m[1], app.getVersion())) return; } catch (e) {}
      const del = f => { try { fs.rmSync(f, { recursive: true, force: true }); } catch (e) {} };
      if (fs.existsSync(pend)) { for (const f of fs.readdirSync(pend)) del(path.join(pend, f)); del(pend); }
      del(path.join(dir, 'installer.exe'));
    } catch (e) {}
  };
  run(); setTimeout(run, 60 * 1000); setTimeout(run, 5 * 60 * 1000);
}

function initUpdater() {
  if (!app.isPackaged) return; // đang chạy từ mã nguồn thì bỏ qua
  cleanUpdCache();
  try {
    ({ autoUpdater: updater } = require('electron-updater'));
  } catch (err) {
    console.error('Không nạp được electron-updater', err);
    return;
  }
  updater.autoDownload = true;
  updater.autoInstallOnAppQuit = true;
  updater.on('checking-for-update', () => setUpdate({ state: 'checking' }));
  updater.on('update-not-available', () => setUpdate({ state: 'latest', checkedAt: Date.now() }));
  updater.on('update-available', (info) => setUpdate({ state: 'downloading', newVersion: info.version, percent: 0 }));
  updater.on('download-progress', (p) => setUpdate({ state: 'downloading', percent: Math.round(p.percent || 0) }));
  updater.on('update-downloaded', (info) =>
    setUpdate({ state: 'ready', newVersion: info.version, notes: plainNotes(info.releaseNotes) }),
  );
  updater.on('error', (err) => setUpdate({ state: 'error', message: (err && err.message) || String(err) }));
  setTimeout(() => updater.checkForUpdates().catch(() => {}), 5000);
  // app để mở cả ngày thì 4 tiếng kiểm tra lại một lần
  setInterval(() => updater.checkForUpdates().catch(() => {}), 4 * 60 * 60 * 1000);
}

function plainNotes(n) {
  if (!n) return '';
  const text = Array.isArray(n) ? n.map((x) => x.note || '').join('\n') : String(n);
  return text.replace(/<[^>]+>/g, '').trim().slice(0, 600);
}

ipcMain.handle('update:get', () => updateState);
ipcMain.handle('update:check', async () => {
  if (!updater) {
    setUpdate({ state: 'dev' });
    return updateState;
  }
  try {
    await updater.checkForUpdates();
  } catch (err) {
    setUpdate({ state: 'error', message: err.message || String(err) });
  }
  return updateState;
});
ipcMain.handle('update:install', () => {
  if (updater && updateState.state === 'ready') {
    stopSession();
    setImmediate(() => updater.quitAndInstall(true, true)); // cài im lặng rồi tự mở lại app
  }
  return true;
});

// ---------- Hồ sơ dự án / khách hàng ----------

let knowledge = { profileId: '', text: '', stats: null }; // tài liệu đã đọc của hồ sơ đang chọn
let loadingToken = 0;

function activeProfile() {
  const cfg = settings.getFull();
  return (cfg.profiles || []).find((p) => p.id === cfg.activeProfile) || null;
}

// Ghi chú chính (về khách hàng, đứng đầu vì bản dịch chỉ lấy 800 ký tự đầu) + các ô "Ghi chú thêm" (extraNotes), mỗi ô một mục có tiêu đề
function profileNotes(p) {
  const parts = [];
  if (p.notes) parts.push(p.notes);
  for (const n of p.extraNotes || []) {
    if (n && n.text) parts.push(`--- ${n.title || 'Ghi chú'} ---\n${n.text}`);
  }
  return parts.join('\n\n');
}

// Từ đáng nhắc cho bộ nhận giọng: tên riêng viết hoa (không phải đầu câu) và mã có cả chữ lẫn số, tối đa 40 từ
function noteTerms(text) {
  const out = new Map();
  const add = (w) => {
    if (w.length >= 2 && w.length <= 30 && !out.has(w.toLowerCase())) out.set(w.toLowerCase(), w);
  };
  for (const m of text.matchAll(/\b[A-Za-z]+[-_]?\d+[A-Za-z0-9-]*\b|\b\d+[A-Za-z]+\b/g)) add(m[0]);
  // chỉ từ tiếng Anh (không dấu), bỏ chữ hoa đầu câu
  for (const m of text.matchAll(/(?<![.!?:\n]\s*)(?<=[ \t(,])[A-Z][a-z]+(?: [A-Z][a-z]+)*(?![\p{L}])/gu)) add(m[0]);
  return [...out.values()].slice(0, 40);
}

function attachProject() {
  if (!assistant) return;
  const p = activeProfile();
  if (!p) return assistant.setProject(null);
  assistant.setProject({
    name: p.name,
    notes: profileNotes(p),
    // tài liệu ít: gửi hết (docs); nhiều: chỉ gửi đoạn liên quan mỗi lần gọi (index)
    ...(settings.getFull().useDocs === true && knowledge.profileId === p.id ? { docs: knowledge.text, index: knowledge.index } : {}),
  });
}

// Đọc lại toàn bộ thư mục của hồ sơ đang chọn
async function reloadKnowledge() {
  const p = activeProfile();
  const token = ++loadingToken;
  if (!p || !(p.folders || []).length) {
    knowledge = { profileId: p ? p.id : '', text: '', stats: null };
    attachProject();
    send('knowledge:status', { profileId: p?.id || '', stats: null });
    return null;
  }
  send('knowledge:progress', { profileId: p.id, done: 0, total: 0, file: '' });
  let last = 0;
  const res = await loadKnowledge(p.folders, (prog) => {
    if (Date.now() - last > 150 || prog.done === prog.total) {
      last = Date.now();
      send('knowledge:progress', { profileId: p.id, ...prog });
    }
  }, { cacheFile: path.join(app.getPath('userData'), 'knowledge-cache.json') }); // đọc một lần rồi nhớ, chỉ đọc lại file mới/đã sửa
  if (token !== loadingToken) return null; // đã chọn hồ sơ khác trong lúc đang đọc
  const stats = {
    files: res.used.length,
    approxTokens: res.approxTokens,
    mode: res.mode, // 'full': gửi hết; 'search': chỉ gửi đoạn liên quan
    perCallTokens: res.mode === 'full' ? res.approxTokens : 8000, // đo thật: ~16k ký tự đoạn tài liệu ≈ 8k token (bảng số liệu tốn token hơn chữ thường)
    chunks: res.chunks,
    fromCache: res.fromCache,
    readNow: res.readNow,
    used: res.used.slice(0, 200),
    skipped: res.skipped.slice(0, 200),
    loadedAt: Date.now(),
  };
  knowledge = { profileId: p.id, text: res.text, index: res.index, stats };
  attachProject();
  send('knowledge:status', { profileId: p.id, stats });
  return stats;
}

ipcMain.handle('profile:pickFolders', async () => {
  const r = await dialog.showOpenDialog(win, {
    title: 'Chọn thư mục dự án',
    properties: ['openDirectory', 'multiSelections'],
  });
  return r.canceled ? [] : r.filePaths;
});

ipcMain.handle('profile:reload', () => reloadKnowledge());

ipcMain.handle('profile:status', () => {
  const p = activeProfile();
  return { profileId: p?.id || '', stats: p && knowledge.profileId === p.id ? knowledge.stats : null };
});

// Lưu nội dung cuộc họp ra file (.txt hoặc .md)
ipcMain.handle('log:export', async (_e, { text, name }) => {
  const r = await dialog.showSaveDialog(win, {
    title: 'Lưu nội dung cuộc họp',
    defaultPath: path.join(app.getPath('documents'), String(name || 'cuoc-hop.txt').replace(/[\\/:*?"<>|]+/g, '-')),
    filters: [{ name: 'Văn bản', extensions: ['txt'] }, { name: 'Markdown', extensions: ['md'] }],
  });
  if (r.canceled || !r.filePath) return '';
  fs.writeFileSync(r.filePath, '\ufeff' + String(text), 'utf8');
  return r.filePath;
});

ipcMain.handle('app:hotkey', () => HOTKEY.replace('CommandOrControl', process.platform === 'darwin' ? 'Cmd' : 'Ctrl'));

// Dịch / gợi ý lại một câu bất kỳ người dùng gõ tay (thử khi không có cuộc gọi)
ipcMain.handle('conversation:manual', (_e, text) => {
  ensureAssistant();
  handleUtterance(text);
  return true;
});

function stopSession() {
  if (assistant) assistant.stop();
  if (live) live.stop();
  send('translation:interim', '');
  if (dg) {
    dg.close();
    dg = null;
  }
  send('status', 'stopped');
}

const segIds = new Map(); // đoạn nói (seg) -> id dòng trên màn hình
const dropped = new Set(); // id dòng đã gộp vào bản nghe lại: bỏ các chữ dịch cũ còn đang về

function handleUtterance(text, seg) {
  const id = ++utteranceId;
  if (seg !== undefined) {
    segIds.set(seg, id);
    if (segIds.size > 300) segIds.delete(segIds.keys().next().value);
  }
  send('transcript:final', { id, text });
  if (live) live.final(seg);
  else send('translation:interim', '');
  let first = true;
  assistant.process(text, {
    onTranslation: (delta) => {
      if (dropped.has(id)) return;
      // bản dịch tạm của đoạn này giữ trên màn hình tới khi bản dịch chốt bắt đầu hiện
      if (first && live) live.finalShown(seg);
      first = false;
      send('translation:delta', { id, delta });
    },
    onTranslationDone: () => !dropped.has(id) && send('translation:done', { id }),
    onSuggestions: (list) => send('suggestions', { id, list }),
    onError: (msg) => send('error', msg),
  });
}

// Groq nghe lại cả lượt và ra chữ khác: gộp các dòng của lượt đó thành một dòng chữ đúng hơn, dịch lại,
// và gợi ý trả lời (nếu chưa hiện) dựa trên chữ mới.
function handleRevise({ segs, text, old }) {
  if (!assistant) return;
  const ids = segs.map((s) => segIds.get(s)).filter(Boolean);
  if (!ids.length) return;
  const id = ++utteranceId; // id mới: bản dịch mới không lẫn với chữ dịch cũ còn đang về
  ids.forEach((x) => dropped.add(x));
  segIds.set(segs[0], id);
  send('transcript:revise', { ids, id, text });
  assistant.reviseTurn(old, text, {
    onTranslation: (delta) => send('translation:delta', { id, delta }),
    onTranslationDone: () => send('translation:done', { id }),
    onSuggestions: (list) => send('suggestions', { id, list }),
    onError: (msg) => send('error', msg),
  });
}
