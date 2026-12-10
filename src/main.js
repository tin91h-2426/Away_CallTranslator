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
ipcMain.handle('phrases:pin', (_e, on) => {
  if (!phrWin || phrWin.isDestroyed()) return false;
  phrWin.setAlwaysOnTop(!!on, 'floating');
  return phrWin.isAlwaysOnTop();
});

app.whenReady().then(() => {
  // Khi trang gọi getDisplayMedia: trả về màn hình chính + âm thanh hệ thống (loopback, Windows)
  session.defaultSession.setDisplayMediaRequestHandler(async (_request, callback) => {
    try {
      const sources = await desktopCapturer.getSources({ types: ['screen'] });
      callback({ video: sources[0], audio: 'loopback' });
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
  stopSession();
  if (localStt) localStt.destroy();
  if (viStt) viStt.destroy();
  globalShortcut.unregisterAll();
  if (process.platform !== 'darwin') app.quit();
});

// ---------------- IPC ----------------

ipcMain.handle('settings:get', () => settings.getPublic());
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
    const terms = (cfg.glossary || '').split('\n').map((l) => l.split('=')[0].trim()).filter(Boolean);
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

// Bắt đầu nạp Whisper ngay khi bạn bấm ghi âm, để lúc bạn nói xong là dùng được luôn
ipcMain.handle('me:prepare', () => {
  liveLastVi = '';
  getViStt()
    .start()
    .catch((err) => send('error', 'Không nạp được bộ nghe tiếng Việt: ' + (err.message || err)));
  return true;
});

// Dịch trực tiếp khi bạn đang nói: giao diện gửi phần âm thanh đã ghi được mỗi vài giây,
// nhận chữ tiếng Việt tạm rồi dịch tạm sang tiếng Anh (bỏ qua nếu lần trước chưa xong).
let liveBusy = false;
let liveGen = 0;
let liveLastVi = '';
ipcMain.handle('me:interim', async (_e, buf) => {
  if (liveBusy) return false;
  const host = getViStt();
  if (!host.ready) return false;
  const pcm = new Int16Array(buf);
  if (pcm.length < 16000 * 1.2) return false;
  ensureAssistant();
  const audio = new Float32Array(pcm.length);
  for (let i = 0; i < pcm.length; i++) audio[i] = pcm[i] / 32768;
  liveBusy = true;
  const gen = ++liveGen;
  try {
    const res = await host.transcribe(audio);
    const vi = (res.text || '').trim();
    if (gen === liveGen && vi && vi !== liveLastVi) {
      liveLastVi = vi;
      send('me:live', { vi });
      assistant.translateLive(vi, (en) => {
        if (gen === liveGen) send('me:liveEn', { en });
      });
    }
  } catch {}
  liveBusy = false;
  return true;
});

// Nhận âm thanh bạn vừa nói (PCM 16-bit, 16 kHz)
ipcMain.handle('me:voice', async (_e, buf) => {
  ensureAssistant();
  liveGen++; // bỏ kết quả tạm còn đang chờ: bản cuối sẽ thay
  liveLastVi = '';
  assistant.abortLive();
  const id = ++mineId;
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
  } else if (cfg.aiProvider === 'anthropic') {
    if (!cfg.anthropicKey) throw new Error('Chưa nhập Anthropic API key (bấm ⚙️ Cài đặt). Không có key Claude? Chọn "Tự động" hoặc "Groq (miễn phí)" ở mục AI trong Cài đặt.');
  } else if (!cfg.anthropicKey && !cfg.groqKey) {
    // 'auto': cần ít nhất một trong hai key
    throw new Error('Chưa nhập key Anthropic hoặc Groq nào (bấm ⚙️ Cài đặt). Cần ít nhất một key để dịch/gợi ý trả lời.');
  }
}

function newAssistant(cfg) {
  return new Assistant({
    apiKey: cfg.anthropicKey,
    provider: cfg.aiProvider,
    groqKey: cfg.groqKey,
    groqModel: cfg.groqModel,
    groqTranslateModel: cfg.groqTranslateModel,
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

function initUpdater() {
  if (!app.isPackaged) return; // đang chạy từ mã nguồn thì bỏ qua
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

function attachProject() {
  if (!assistant) return;
  const p = activeProfile();
  if (!p) return assistant.setProject(null);
  assistant.setProject({
    name: p.name,
    notes: profileNotes(p),
    // tài liệu ít: gửi hết (docs); nhiều: chỉ gửi đoạn liên quan mỗi lần gọi (index)
    ...(settings.getFull().useDocs !== false && knowledge.profileId === p.id ? { docs: knowledge.text, index: knowledge.index } : {}),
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

function handleUtterance(text, seg) {
  const id = ++utteranceId;
  send('transcript:final', { id, text });
  if (live) live.final(seg);
  else send('translation:interim', '');
  let first = true;
  assistant.process(text, {
    onTranslation: (delta) => {
      // bản dịch tạm của đoạn này giữ trên màn hình tới khi bản dịch chốt bắt đầu hiện
      if (first && live) live.finalShown(seg);
      first = false;
      send('translation:delta', { id, delta });
    },
    onTranslationDone: () => send('translation:done', { id }),
    onSuggestions: (list) => send('suggestions', { id, list }),
    onError: (msg) => send('error', msg),
  });
}
