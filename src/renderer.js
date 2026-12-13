// Giao diện: chọn nguồn âm thanh, gửi âm thanh sang tiến trình chính, hiển thị dịch + gợi ý.
const $ = (id) => document.getElementById(id);
const SYSTEM_AUDIO = '__system__';
const SYSTEM_AUDIO_MIC = '__system_mic__'; // âm thanh hệ thống gộp chung với micro (micro của bạn cũng bị dịch lẫn vào, chỉ chọn khi cần)

let running = false;
let mediaStream = null;
let micExtraStream = null; // chỉ dùng khi nguồn là "hệ thống + micro", để dừng track lúc Dừng nghe
let audioCtx = null;
let sysGain = null; // bù lại tiếng hệ thống cho bộ nhận giọng khi Nghe dịch đang hạ tiếng các app khác
let platform = 'win32';
const turns = new Map(); // id -> phần tử .vi
// Nhật ký cuộc họp để lưu ra file: [{ t, who: 'client' | 'me', en, vi }]
let log = [];
const logById = new Map();
let meLog = null;
let exported = true;

// ---------- Nguồn âm thanh ----------

async function loadSources() {
  const sel = $('sourceSel');
  const previous = sel.value || localStorage.getItem('source');
  sel.innerHTML = '';
  if (platform === 'win32') {
    // Trên Windows mặc định chỉ dùng âm thanh hệ thống (tiếng phát ra loa/tai nghe, tức giọng khách qua
    // Teams), để khung "Khách nói → Bản dịch" không bao giờ dịch nhầm giọng của bạn. Không liệt kê micro
    // đứng riêng ở đây (dùng riêng qua nút "🎤 Tôi nói"); có thêm một lựa chọn gộp chung hệ thống + micro
    // cho ai cần, nhưng không đặt làm mặc định vì giọng người dùng sẽ bị dịch lẫn vào.
    sel.add(new Option('🔊 Âm thanh hệ thống (chỉ giọng khách, không lấy micro của bạn)', SYSTEM_AUDIO));
    sel.add(new Option('🔊🎙 Âm thanh hệ thống + micro của bạn (gộp chung — giọng bạn cũng bị dịch)', SYSTEM_AUDIO_MIC));
    sel.value = previous === SYSTEM_AUDIO_MIC ? SYSTEM_AUDIO_MIC : SYSTEM_AUDIO;
    sel.title = 'Mặc định chỉ nghe âm thanh hệ thống (giọng khách qua Teams), không lấy micro của bạn. Chọn lựa chọn gộp chung nếu muốn micro của bạn cũng được ghi vào cùng lúc — khi đó giọng bạn cũng sẽ hiện trong khung "Khách nói → Bản dịch".';
    return;
  }
  let devices = [];
  try {
    // Cần xin quyền 1 lần để thấy tên thiết bị
    await window.api.micPermission();
    const tmp = await navigator.mediaDevices.getUserMedia({ audio: true });
    tmp.getTracks().forEach((t) => t.stop());
    devices = await navigator.mediaDevices.enumerateDevices();
  } catch {
    devices = await navigator.mediaDevices.enumerateDevices().catch(() => []);
  }
  for (const d of devices.filter((d) => d.kind === 'audioinput')) {
    sel.add(new Option('🎙 ' + (d.label || 'Thiết bị ' + d.deviceId.slice(0, 6)), d.deviceId));
  }
  const values = [...sel.options].map((o) => o.value);
  if (previous && values.includes(previous)) {
    sel.value = previous;
  } else if (platform !== 'win32') {
    // macOS: ưu tiên thiết bị ảo BlackHole nếu có
    const bh = [...sel.options].find((o) => /blackhole|loopback|soundflower/i.test(o.text));
    if (bh) sel.value = bh.value;
  }
}

async function openStream(source) {
  if (source === SYSTEM_AUDIO || source === SYSTEM_AUDIO_MIC) {
    // Windows chỉ cho lấy tiếng hệ thống kèm một track hình màn hình. Xin hình nhỏ nhất và 1 khung/giây:
    // quay cả màn hình 30 khung/giây liên tục là thủ phạm làm máy giật, chuột lag.
    const stream = await navigator.mediaDevices.getDisplayMedia({
      audio: true,
      video: { width: { max: 320 }, height: { max: 180 }, frameRate: { max: 1 } },
    });
    // Chỉ cần tiếng; giữ track hình nhưng tắt đi (dừng hẳn có thể làm mất tiếng)
    stream.getVideoTracks().forEach((t) => {
      t.enabled = false;
      t.applyConstraints({ width: 320, height: 180, frameRate: 1 }).catch(() => {});
    });
    if (!stream.getAudioTracks().length) throw new Error('Không bắt được âm thanh hệ thống.');
    return stream;
  }
  return navigator.mediaDevices.getUserMedia({
    audio: {
      deviceId: source ? { exact: source } : undefined,
      echoCancellation: false,
      noiseSuppression: false,
      autoGainControl: false,
    },
  });
}

async function startAudio() {
  const source = $('sourceSel').value;
  localStorage.setItem('source', source);
  mediaStream = await openStream(source);
  audioCtx = new AudioContext();
  await audioCtx.audioWorklet.addModule('audio-worklet.js');
  const node = new AudioWorkletNode(audioCtx, 'pcm-downsampler');
  node.port.onmessage = (e) => {
    // đang đọc bản dịch ra loa mặc định: gửi im lặng để bộ nhận giọng không nghe lại chính tiếng đọc
    window.api.sendAudio(ttsGated() ? new ArrayBuffer(e.data.pcm.byteLength) : e.data.pcm);
    $('meterBar').style.width = Math.min(100, e.data.level * 300) + '%';
  };
  const src = audioCtx.createMediaStreamSource(new MediaStream(mediaStream.getAudioTracks()));
  sysGain = audioCtx.createGain();
  sysGain.gain.value = ttsBoost();
  src.connect(sysGain).connect(node);
  if (source === SYSTEM_AUDIO_MIC) {
    // createMediaStreamSource chỉ lấy track đầu tiên của một MediaStream, nên để gộp micro vào cùng lúc
    // phải mở một stream micro riêng và nối thêm một source node nữa vào cùng node: Web Audio tự cộng
    // các input nối vào cùng một node, nên hai nguồn hoà lại thành một luồng âm thanh duy nhất.
    micExtraStream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
    });
    const micSrc = audioCtx.createMediaStreamSource(new MediaStream(micExtraStream.getAudioTracks()));
    micSrc.connect(node);
  }
  // Nối vào đầu ra nhưng tắt tiếng để worklet luôn chạy, không phát lại âm thanh
  const mute = audioCtx.createGain();
  mute.gain.value = 0;
  node.connect(mute).connect(audioCtx.destination);
}

function stopAudio() {
  if (mediaStream) mediaStream.getTracks().forEach((t) => t.stop());
  if (micExtraStream) micExtraStream.getTracks().forEach((t) => t.stop());
  if (audioCtx) audioCtx.close();
  mediaStream = null;
  micExtraStream = null;
  audioCtx = null;
  $('meterBar').style.width = '0';
}

// ---------- Bản quyền: 30 ngày dùng thử, sau đó cần khoá để Bắt đầu nghe ----------
// Khoá ký ECDSA P-256 ngoại tuyến, định dạng CT1-<payload mã hoá>.<chữ ký>; nửa bí mật ECDSA do
// chủ app giữ (calltranslator-private-key.json, không có trong repo), tạo khoá bằng tools/keygen.html.
// Payload (tên khách, hạn dùng…) còn được mã hoá AES-GCM trước khi ký, để dán khoá vào không ai
// giải mã base64 đọc thẳng được nội dung (chỉ không tự tạo được khoá giả, vẫn nhờ chữ ký ECDSA).
const TRIAL_DAYS = 30;
const LIC_PUB = {
  key_ops: ['verify'],
  ext: true,
  kty: 'EC',
  x: 'VSLDk60thdw3D5d1s6MKcp8AfLSWd10rkS1DtQU_NAM',
  y: 'TyeGOB2l02ZOnKpWTOCIOThcl0uEm8QmfxYZ-syoQoY',
  crv: 'P-256',
};
const LIC_AES = { key_ops: ['encrypt', 'decrypt'], ext: true, alg: 'A256GCM', kty: 'oct', k: 'OVmCtDrWz3L1wCQ1-b0nWZ_AYQNEcq-NBlE3aA53-eE' };
const LIC = { who: null, exp: null, ok: false, left: TRIAL_DAYS, id: null, mid: '', on: null, stale: false, err: null };
const licB64d = (t) => Uint8Array.from(atob(t.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
async function licReadKey(k) {
  try {
    k = String(k || '').replace(/\s+/g, '');
    if (k.slice(0, 4) !== 'CT1-') return null;
    const [pl, sg] = k.slice(4).split('.');
    const blob = licB64d(pl);
    const pub = await crypto.subtle.importKey('jwk', LIC_PUB, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
    if (!(await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, pub, licB64d(sg), blob))) return null;
    const iv = blob.slice(0, 12);
    const ct = blob.slice(12);
    const aes = await crypto.subtle.importKey('jwk', LIC_AES, { name: 'AES-GCM' }, false, ['decrypt']);
    const data = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, aes, ct);
    const o = JSON.parse(new TextDecoder().decode(data));
    return o && typeof o.n === 'string' ? o : null;
  } catch {
    return null;
  }
}
const licDayNow = () => {
  const d = new Date();
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
};
async function licLoad(force) {
  let k = null;
  let t0 = 0;
  try {
    k = localStorage.getItem('ct.lic');
    t0 = +localStorage.getItem('ct.t0');
    if (!t0) {
      t0 = Date.now();
      localStorage.setItem('ct.t0', t0);
    }
  } catch {
    t0 = Date.now();
  }
  const o = await licReadKey(k);
  LIC.who = o ? o.n : null;
  LIC.exp = o ? o.e || null : null;
  LIC.id = o ? o.i || null : null;
  LIC.ok = !!o && (!o.e || o.e >= licDayNow());
  LIC.left = Math.max(0, TRIAL_DAYS - Math.floor(Math.abs(Date.now() - t0) / 864e5));
  // Bản quyền online (server quản lý): có câu trả lời còn hạn thì theo server; khoá cũ (nếu có) gửi lên để server tự kích hoạt máy này
  try {
    const r = await window.api.licCheck({ k: LIC.ok ? k : null, t0, force: !!force });
    LIC.mid = r.mid || '';
    LIC.on = r.state || null;
    LIC.stale = !!r.stale;
    LIC.err = r.err || null;
    if (LIC.on) {
      localStorage.setItem('ct.onl', '1');
      localStorage.setItem('ct.contact', LIC.on.contact || '');
    }
  } catch {}
  return LIC;
}
// Đã từng kiểm online: chỉ theo server (quá 7 ngày không kiểm được thì khoá). Chưa từng kết nối được: dùng thử / khoá cũ trên máy.
const licFree = () => (LIC.on ? LIC.on.ok : LIC.stale || localStorage.getItem('ct.onl') === '1' ? false : LIC.ok || LIC.left > 0);
function licWhy() {
  const o = LIC.on;
  if (o && o.s === 'blocked') return 'Máy này đã bị tắt bản quyền. Liên hệ người cấp nếu cần dùng lại.';
  if (o && o.s === 'active') return 'Bản quyền máy này đã hết hạn' + (o.exp ? ' ngày ' + licVnDate(o.exp) : '') + '. Liên hệ người cấp để gia hạn.';
  if (o) return 'Đã hết ' + TRIAL_DAYS + ' ngày dùng thử. Bấm "Xin kích hoạt" trong ⚙️ Cài đặt → Bản quyền.';
  if (LIC.stale || localStorage.getItem('ct.onl') === '1') return 'Đã quá 7 ngày chưa kiểm tra được bản quyền. Kết nối mạng rồi bấm "Kiểm tra lại" trong ⚙️ Cài đặt.';
  return 'Đã hết ' + TRIAL_DAYS + ' ngày dùng thử. Mở ⚙️ Cài đặt để kích hoạt.';
}
const licVnDate = (d) => (d ? d.split('-').reverse().join('/') : '');
function renderLicStatus() {
  const st = $('licStatus');
  $('licMid').textContent = LIC.mid ? 'Mã máy: ' + LIC.mid.slice(0, 12) : '';
  const o0 = LIC.on;
  const contact = (o0 && o0.contact) || localStorage.getItem('ct.contact') || '';
  $('licContact').textContent = contact;
  $('licContact').classList.toggle('hidden', !contact || !!(o0 && o0.s === 'active' && o0.ok));
  const canReq = !!(o0 && o0.s === 'trial');
  $('licReq').classList.toggle('hidden', !canReq || !!o0.req);
  $('licReqDone').classList.toggle('hidden', !(canReq && o0.req));
  if (!$('licReqName').value) $('licReqName').value = localStorage.getItem('ct.rqname') || '';
  // đã quản lý online thì không cần dán khoá nữa
  $('licKeyBox').classList.toggle('hidden', !!(LIC.on || LIC.stale));
  $('licErr').textContent = LIC.err && !LIC.on ? 'Chưa kiểm tra được online: ' + LIC.err + '.' : '';
  const o = LIC.on;
  if (o) {
    st.textContent = !o.ok
      ? licWhy()
      : o.s === 'active'
        ? 'Đã kích hoạt' + (o.who ? ' cho ' + o.who : '') + '. ' + (o.exp ? 'Hạn dùng đến ' + licVnDate(o.exp) + '.' : 'Không giới hạn thời gian.')
        : 'Bản dùng thử: còn ' + o.left + ' ngày.';
    return;
  }
  if (LIC.stale || localStorage.getItem('ct.onl') === '1') {
    st.textContent = licWhy();
    return;
  }
  $('licRemove').hidden = !LIC.who;
  st.textContent = LIC.ok
    ? 'Đã kích hoạt. Cấp cho: ' + LIC.who + (LIC.id ? ' (số ' + LIC.id + ')' : '') + '. ' + (LIC.exp ? 'Hạn dùng đến ' + licVnDate(LIC.exp) + '.' : 'Không giới hạn thời gian.')
    : LIC.who
      ? 'Khoá cấp cho ' + LIC.who + ' đã hết hạn ngày ' + licVnDate(LIC.exp) + '. Cần khoá mới để dùng tiếp.'
      : LIC.left
        ? 'Bản dùng thử: còn ' + LIC.left + ' ngày.'
        : 'Đã hết ' + TRIAL_DAYS + ' ngày dùng thử. Nhập khoá bản quyền để dùng tiếp.';
}
$('licActivate').onclick = async () => {
  const k = $('licKey').value.trim();
  if (!k) return;
  const o = await licReadKey(k);
  if (!o) {
    showError('Khoá không hợp lệ. Hãy dán lại đầy đủ cả dòng khoá.');
    return;
  }
  try {
    localStorage.setItem('ct.lic', k.replace(/\s+/g, ''));
  } catch {}
  await licLoad();
  renderLicStatus();
  $('licKey').value = '';
};
$('licRecheck').onclick = async () => {
  $('licRecheck').disabled = true;
  await licLoad(true);
  renderLicStatus();
  $('licRecheck').disabled = false;
};
// Xin kích hoạt: gửi tên, trang quản lý hiện máy này "Đang chờ kích hoạt"
$('licReqBtn').onclick = async () => {
  const n = $('licReqName').value.trim();
  if (!n) {
    $('licReqName').focus();
    showError('Nhập tên của bạn trước khi bấm Xin kích hoạt.');
    return;
  }
  localStorage.setItem('ct.rqname', n);
  $('licReqBtn').disabled = true;
  const r = await window.api.licRequest(n).catch(() => ({ ok: false }));
  await licLoad(true);
  renderLicStatus();
  $('licReqBtn').disabled = false;
  if (!r.ok) showError('Chưa gửi được yêu cầu: ' + (r.err || 'thử lại sau.'));
};
$('licReqName').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') $('licReqBtn').click();
});
// kiểm tra online khi mở app và 3 giờ một lần: máy bị tắt bản quyền thì dừng ngay cả khi đang nghe
async function licTick(force) {
  await licLoad(force);
  if (!licFree()) {
    if (running) await toggle();
    showError(licWhy());
  }
}
setTimeout(() => licTick(true), 3000);
setInterval(() => licTick(true), 3 * 3600e3);
$('licRemove').onclick = async () => {
  try {
    localStorage.removeItem('ct.lic');
  } catch {}
  await licLoad();
  renderLicStatus();
};

// ---------- Bắt đầu / dừng ----------

async function toggle() {
  hideError();
  if (running) {
    running = false;
    stopAudio();
    await window.api.stop();
    setRunningUI(false);
    if (log.length) showSaveBar();
    offerUpdate();
    return;
  }
  await licLoad();
  if (!licFree()) {
    showError(licWhy());
    openSettings();
    return;
  }
  $('saveBar').classList.add('hidden');
  $('btnStart').disabled = true;
  try {
    await window.api.start();
    await startAudio();
    running = true;
    setRunningUI(true);
  } catch (err) {
    stopAudio();
    await window.api.stop();
    showError(cleanErr(err));
  } finally {
    $('btnStart').disabled = false;
  }
}

function setRunningUI(on) {
  $('btnStart').textContent = on ? '■ Dừng' : '▶ Bắt đầu nghe';
  $('btnStart').classList.toggle('stop', on);
  $('sourceSel').disabled = on;
}

function setStatus(s) {
  const map = {
    loading: 'Đang nạp bộ nhận giọng nói…',
    listening: 'Đang nghe…',
    reconnecting: 'Đang kết nối lại…',
    stopped: 'Đang dừng',
  };
  $('statusText').textContent = map[s] || s;
  $('dot').className = 'dot ' + s;
}

// ---------- Hiển thị ----------

function addTurn({ id, text }, me = false) {
  $('convEmpty')?.remove();
  const div = document.createElement('div');
  div.className = 'turn' + (me ? ' me' : '');
  const en = document.createElement('div');
  en.className = 'en';
  en.textContent = text;
  div.appendChild(en);
  if (!me) {
    const vi = document.createElement('div');
    vi.className = 'vi pending';
    div.appendChild(vi);
    turns.set(id, vi);
  }
  $('conv').prepend(div);
  scrollConv();
}

// Câu mới nhất nằm trên cùng
function scrollConv() {
  $('conv').scrollTop = 0;
}

// Gợi ý trước (bị thay vì khách nói tiếp) không mất hẳn: giữ lại vài bộ gần nhất bên dưới.
const MAX_SUG_HISTORY = 3; // gợi ý của các câu hỏi trước: chỉ giữ câu ngắn (dòng 1), ẩn câu dài cho đỡ rối
let sugHistory = []; // [{ id, list }], mới nhất ở đầu
let curSugId = null;
let curSugList = [];

function sugButton(s, box) {
  const b = document.createElement('button');
  b.className = 'sug';
  const en = document.createElement('div');
  en.className = 'en';
  en.textContent = s.en;
  const vi = document.createElement('div');
  vi.className = 'vi';
  vi.textContent = s.vi;
  b.append(en, vi);
  if (s.src) {
    const src = document.createElement('div');
    src.className = 'src';
    src.textContent = s.src;
    b.appendChild(src);
  }
  b.onclick = async () => {
    await navigator.clipboard.writeText(s.en).catch(() => {});
    box.querySelectorAll('.sug').forEach((x) => x.classList.remove('copied'));
    b.classList.add('copied');
  };
  return b;
}

function renderSuggestions(list, id) {
  if (id !== curSugId) {
    // khách đã nói câu mới: cất bộ gợi ý trước (nếu đã hiện ra gì đó) vào lịch sử, không xóa mất
    if (curSugId !== null && curSugList.length) {
      sugHistory.unshift({ id: curSugId, list: curSugList });
      sugHistory = sugHistory.slice(0, MAX_SUG_HISTORY);
    }
    curSugId = id;
  }
  curSugList = list;

  const box = $('suggestions');
  box.innerHTML = '';
  for (const s of list) box.appendChild(sugButton(s, box));

  const hist = $('sugHistory');
  hist.innerHTML = '';
  for (const batch of sugHistory) {
    const label = document.createElement('div');
    label.className = 'hist-label';
    label.textContent = 'Gợi ý trước:';
    hist.appendChild(label);
    for (const s of batch.list.slice(0, 1)) hist.appendChild(sugButton(s, hist)); // chỉ câu trả lời ngắn
  }
}

function showError(msg) {
  $('errorBox').textContent = '⚠️ ' + msg;
  $('errorBox').classList.remove('hidden');
}
function hideError() {
  $('errorBox').classList.add('hidden');
}
function cleanErr(err) {
  return String(err?.message || err).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');
}

// ---------- Cài đặt ----------

async function openSettings() {
  const s = await window.api.getSettings();
  $('setDeepgram').value = '';
  $('setAnthropic').value = '';
  $('dgSet').textContent = s.deepgramKeySet ? '✓ đã lưu' : '';
  $('setGroq').value = '';
  $('gqSet').textContent = s.groqKeySet ? '✓ đã lưu' : '';
  $('groqBox').classList.toggle('hidden', !['groq', 'auto'].includes(s.sttEngine));
  $('anSet').textContent = s.anthropicKeySet ? '✓ đã lưu' : '';
  $('setAiProvider').value = s.aiProvider || 'auto';
  showAiBoxes(s.aiProvider || 'auto');
  $('setGemini').value = '';
  $('gmSet').textContent = s.geminiKeySet ? '✓ đã lưu' : '';
  $('setGeminiModel').value = s.geminiModel || 'gemini-flash-latest';
  $('setGeminiTranslateModel').value = s.geminiTranslateModel || 'gemini-flash-lite-latest';
  $('setGroqAi').value = '';
  $('gqSet2').textContent = s.groqKeySet ? '✓ đã lưu' : '';
  $('setGroqModel').value = s.groqModel || 'openai/gpt-oss-120b';
  $('setGroqTranslateModel').value = s.groqTranslateModel || 'openai/gpt-oss-120b';
  $('setModel').value = s.model;
  $('setTranslateModel').value = s.translateModel || 'claude-haiku-5-5';
  $('setLang').value = s.sttLanguage;
  $('setEngine').value = s.sttEngine;
  $('dgBox').classList.toggle('hidden', s.sttEngine !== 'deepgram');
  $('setContext').value = s.context;
  $('setGlossary').value = s.glossary || '';
  $('setLiveClient').checked = s.liveClient !== false;
  $('setGpu').checked = s.useGpu !== false;
  $('setAzure').value = '';
  $('azSet').textContent = s.azureKeySet ? '✓ đã lưu' : '';
  $('setAzureRegion').value = s.azureRegion || 'southeastasia';
  ttsSettingsLoad();
  $('licKey').value = '';
  await licLoad();
  renderLicStatus();
  $('settingsModal').classList.remove('hidden');
}

async function saveSettings() {
  await window.api.saveSettings({
    deepgramKey: $('setDeepgram').value,
    groqKey: $('setGroqAi').value || $('setGroq').value,
    anthropicKey: $('setAnthropic').value,
    aiProvider: $('setAiProvider').value,
    groqModel: $('setGroqModel').value.trim(),
    groqTranslateModel: $('setGroqTranslateModel').value.trim(),
    geminiKey: $('setGemini').value,
    geminiModel: $('setGeminiModel').value.trim(),
    geminiTranslateModel: $('setGeminiTranslateModel').value.trim(),
    azureKey: $('setAzure').value,
    azureRegion: $('setAzureRegion').value.trim().toLowerCase() || 'southeastasia',
    model: $('setModel').value,
    translateModel: $('setTranslateModel').value,
    sttLanguage: $('setLang').value,
    sttEngine: $('setEngine').value,
    context: $('setContext').value,
    glossary: $('setGlossary').value,
    liveClient: $('setLiveClient').checked,
    useGpu: $('setGpu').checked,
    gpuState: 'auto', // bật lại thì cho thử card lần nữa
  });
  $('settingsModal').classList.add('hidden');
  if (running) showError('Đã lưu. Bấm Dừng rồi Bắt đầu lại để áp dụng.');
}

// ---------- Kéo đổi độ rộng 2 cột ----------
(() => {
  const cols = document.querySelector('.cols');
  const left = $('convPanel');
  const split = $('colsSplit');
  if (!cols || !left || !split) return;
  // cột phải luôn flex-grow 1 (basis 0, theo CSS); chỉ đổi flex-grow của cột trái, basis cũng 0,
  // để tỉ lệ ra đúng y hệt dù container rộng hẹp bao nhiêu, và áp lại sau khi tải trang không bị lệch.
  const apply = (pct) => {
    pct = Math.max(20, Math.min(80, pct));
    left.style.flex = `${pct / (100 - pct)} 1 0`;
  };
  const saved = parseFloat(localStorage.getItem('ct.colsLeft'));
  if (saved >= 20 && saved <= 80) apply(saved);
  let dragging = false;
  split.addEventListener('pointerdown', (e) => {
    dragging = true;
    split.classList.add('active');
    split.setPointerCapture(e.pointerId);
  });
  split.addEventListener('pointermove', (e) => {
    if (!dragging) return;
    const r = cols.getBoundingClientRect();
    apply(((e.clientX - r.left) / r.width) * 100);
  });
  const stop = () => {
    if (!dragging) return;
    dragging = false;
    split.classList.remove('active');
    const r = cols.getBoundingClientRect();
    const pct = (left.getBoundingClientRect().width / r.width) * 100;
    localStorage.setItem('ct.colsLeft', pct.toFixed(1));
  };
  split.addEventListener('pointerup', stop);
  split.addEventListener('pointercancel', stop);
})();

// Màu chữ bản dịch: mặc định vàng; chọn trong Cài đặt là áp dụng ngay, lưu ở localStorage ct.viColor
(() => {
  const DEF = '#facc15';
  const apply = (c) => {
    if (!/^#[0-9a-f]{6}$/i.test(c || '')) c = DEF;
    document.documentElement.style.setProperty('--vi-color', c);
    $('viColorPick').value = c;
    for (const b of document.querySelectorAll('#viColors .swatch')) b.classList.toggle('on', b.dataset.c.toLowerCase() === c.toLowerCase());
    return c;
  };
  const choose = (c) => localStorage.setItem('ct.viColor', apply(c));
  apply(localStorage.getItem('ct.viColor'));
  for (const b of document.querySelectorAll('#viColors .swatch')) b.onclick = () => choose(b.dataset.c);
  $('viColorPick').oninput = (e) => choose(e.target.value);
})();

// ---------- Nghe dịch: đọc bản dịch bằng giọng Hoài My (Azure Speech, gọi qua main.js) ----------
const tts = { on: false, q: [], busy: false, audio: null, read: new Set(), gateUntil: 0, speaking: false };
function ttsGated() {
  return tts.speaking || Date.now() < tts.gateUntil;
}
function ttsBtn() {
  const b = $('btnTts');
  b.classList.toggle('on', tts.on);
  b.textContent = tts.on ? '🔊 Đang nghe dịch' : '🔈 Nghe dịch';
}
function ttsStop() {
  tts.q = [];
  if (tts.audio) tts.audio.pause();
}
// mặc định đọc nhanh (+25%) cho kịp khách nói; bật Nghe dịch thì tiếng các app khác (tiếng khách) nhỏ lại còn 35%, giọng đọc to 100%
const ttsRate = () => (localStorage.getItem('ct.ttsRate') === null ? 25 : Number(localStorage.getItem('ct.ttsRate')) || 0);
const ttsVol = () => (localStorage.getItem('ct.ttsVol2') === null ? 100 : Math.max(5, Math.min(100, Number(localStorage.getItem('ct.ttsVol2')) || 100)));
const ttsDuckLvl = () => (localStorage.getItem('ct.ttsDuck') === null ? 35 : Math.max(5, Math.min(100, Number(localStorage.getItem('ct.ttsDuck')) || 35)));
// tiếng khách bị hạ trước khi vào âm thanh hệ thống: khuếch đại lại cho bộ nhận giọng nghe như cũ
const ttsBoost = () => (tts.on ? 100 / ttsDuckLvl() : 1);
function ttsApplyDuck() {
  window.api.ttsDuck(tts.on ? ttsDuckLvl() / 100 : 1).catch(() => {});
  if (sysGain) sysGain.gain.value = ttsBoost();
}
function ttsFetch(text) {
  const p = window.api.ttsSpeak(text, ttsRate());
  p.catch(() => {}); // lỗi được báo lúc tới lượt đọc
  return p;
}
function ttsSay(text) {
  text = String(text || '').trim();
  if (!text) return;
  // lấy tiếng ngay khi có câu (song song với câu đang đọc), tới lượt là phát liền
  tts.q.push({ text, p: ttsFetch(text) });
  if (tts.q.length > 4) tts.q.splice(0, tts.q.length - 4); // đọc chậm hơn khách nói: bỏ câu cũ, giữ câu mới
  ttsNext();
}
async function ttsPlay(item) {
  const buf = await (typeof item === 'string' ? ttsFetch(item) : item.p);
  const url = URL.createObjectURL(new Blob([buf], { type: 'audio/mpeg' }));
  const a = new Audio(url);
  a.volume = ttsVol() / 100;
  tts.audio = a;
  const sink = localStorage.getItem('ct.ttsSink') || '';
  if (sink && a.setSinkId) await a.setSinkId(sink).catch(() => {});
  const gate = !sink || sink === 'default'; // loa mặc định: tiếng đọc lọt vào âm thanh hệ thống đang nghe
  try {
    tts.speaking = gate;
    await new Promise((res) => {
      a.onended = a.onerror = a.onpause = res;
      a.play().catch(res);
    });
  } finally {
    tts.speaking = false;
    if (gate) tts.gateUntil = Date.now() + 350;
    tts.audio = null;
    URL.revokeObjectURL(url);
  }
}
async function ttsNext() {
  if (tts.busy || !tts.q.length) return;
  tts.busy = true;
  try {
    await ttsPlay(tts.q.shift());
  } catch (e) {
    showError(cleanErr(e));
    tts.on = false;
    tts.q = [];
    ttsBtn();
    ttsApplyDuck();
  } finally {
    tts.busy = false;
    if (tts.on) ttsNext();
  }
}
$('btnTts').onclick = async () => {
  if (tts.on) {
    tts.on = false;
    ttsStop();
    ttsBtn();
    ttsApplyDuck();
    return;
  }
  const s = await window.api.getSettings();
  if (!s.azureKeySet) {
    showError('Nghe dịch cần key Azure Speech (miễn phí 500.000 ký tự mỗi tháng): bấm link ① đăng ký, ② tạo key, rồi dán key vào ô bên dưới.');
    await openSettings();
    $('ttsKeyLbl').scrollIntoView({ block: 'center' });
    $('setAzure').focus();
    return;
  }
  tts.on = true;
  // không đọc lại các câu đã có trên màn hình, chỉ đọc từ câu dịch tiếp theo
  for (const id of turns.keys()) tts.read.add(id);
  ttsBtn();
  ttsApplyDuck();
};
async function ttsSettingsLoad() {
  const r = ttsRate();
  $('ttsRate').value = r;
  $('ttsRateVal').textContent = (r > 0 ? '+' : '') + r + '%';
  $('ttsVol').value = ttsVol();
  $('ttsVolVal').textContent = ttsVol() + '%';
  $('ttsDuck').value = ttsDuckLvl();
  $('ttsDuckVal').textContent = ttsDuckLvl() + '%';
  const sel = $('ttsSink');
  sel.textContent = '';
  const def = document.createElement('option');
  def.value = '';
  def.textContent = 'Loa / tai nghe mặc định của Windows';
  sel.appendChild(def);
  try {
    for (const d of await navigator.mediaDevices.enumerateDevices()) {
      if (d.kind !== 'audiooutput' || d.deviceId === 'default' || d.deviceId === 'communications') continue;
      const o = document.createElement('option');
      o.value = d.deviceId;
      o.textContent = d.label || 'Thiết bị phát ' + (sel.length);
      sel.appendChild(o);
    }
  } catch {}
  sel.value = localStorage.getItem('ct.ttsSink') || '';
  if (sel.value !== (localStorage.getItem('ct.ttsSink') || '')) sel.value = '';
}
$('ttsRate').oninput = (e) => {
  const r = Number(e.target.value) || 0;
  localStorage.setItem('ct.ttsRate', String(r));
  $('ttsRateVal').textContent = (r > 0 ? '+' : '') + r + '%';
};
$('ttsDuck').oninput = (e) => {
  localStorage.setItem('ct.ttsDuck', String(e.target.value));
  $('ttsDuckVal').textContent = e.target.value + '%';
  if (tts.on) ttsApplyDuck();
};
$('ttsVol').oninput = (e) => {
  localStorage.setItem('ct.ttsVol2', String(e.target.value));
  $('ttsVolVal').textContent = e.target.value + '%';
  if (tts.audio) tts.audio.volume = ttsVol() / 100;
};
$('ttsSink').onchange = (e) => localStorage.setItem('ct.ttsSink', e.target.value);
$('btnTtsTest').onclick = async () => {
  const b = $('btnTtsTest');
  b.disabled = true;
  try {
    // key vừa dán mà chưa bấm Lưu thì lưu trước để thử được ngay
    if ($('setAzure').value || $('setAzureRegion').value.trim()) {
      const s = await window.api.saveSettings({ azureKey: $('setAzure').value, azureRegion: $('setAzureRegion').value.trim().toLowerCase() || 'southeastasia' });
      $('setAzure').value = '';
      $('azSet').textContent = s.azureKeySet ? '✓ đã lưu' : '';
    }
    await ttsPlay('Xin chào anh. Móng M một cần đào sâu thêm hai trăm milimét về phía đông, anh kiểm tra lại giúp em nhé.');
  } catch (e) {
    showError(cleanErr(e));
  } finally {
    b.disabled = false;
  }
};

// ---------- Sự kiện ----------

window.api.on('status', setStatus);
window.api.on('error', showError);
window.api.on('transcript:interim', (t) => {
  $('interim').textContent = t;
});
window.api.on('translation:interim', (t) => {
  $('interimVi').textContent = t;
});
window.api.on('transcript:final', (d) => {
  // bản dịch tạm giữ lại tới khi bản dịch chốt bắt đầu hiện (main.js gửi translation:interim '' lúc đó)
  addTurn(d);
  const e = { t: new Date(), who: 'client', en: d.text, vi: '' };
  log.push(e);
  logById.set(d.id, e);
  logChanged();
});
// Bản nghe lại cả lượt: các dòng `ids` gộp thành một dòng (giữ chỗ của dòng cũ nhất), chữ Anh mới, bản dịch về lại theo `id` mới
window.api.on('transcript:revise', ({ ids, id, text }) => {
  const keep = ids[0];
  const vi = turns.get(keep);
  for (const x of ids) {
    const v = turns.get(x);
    if (v && x !== keep) v.parentElement.remove();
    turns.delete(x);
    const e = logById.get(x);
    if (e && x !== keep) {
      log.splice(log.indexOf(e), 1);
      logById.delete(x);
    }
  }
  if (ids.some((x) => tts.read.has(x))) tts.read.add(id); // đã đọc rồi thì không đọc lại bản sửa
  if (vi) {
    vi.parentElement.querySelector('.en').textContent = text;
    vi.textContent = '';
    vi.classList.add('pending');
    turns.set(id, vi);
  }
  const e = logById.get(keep);
  if (e) {
    e.en = text;
    e.vi = '';
    logById.delete(keep);
    logById.set(id, e);
  }
  logChanged();
});
window.api.on('translation:delta', ({ id, delta }) => {
  const el = turns.get(id);
  if (el) {
    el.textContent += delta;
    scrollConv();
  }
  const e = logById.get(id);
  if (e) e.vi += delta;
});
window.api.on('translation:done', ({ id }) => {
  const el = turns.get(id);
  el?.classList.remove('pending');
  if (tts.on && el && !tts.read.has(id)) {
    tts.read.add(id);
    ttsSay(el.textContent);
  }
});
window.api.on('suggestions', ({ id, list }) => renderSuggestions(list, id));

$('btnStart').onclick = toggle;
$('btnSettings').onclick = openSettings;
$('btnCancel').onclick = () => $('settingsModal').classList.add('hidden');
$('btnSave').onclick = saveSettings;
$('setEngine').onchange = () => {
  $('dgBox').classList.toggle('hidden', $('setEngine').value !== 'deepgram');
  $('groqBox').classList.toggle('hidden', !['groq', 'auto'].includes($('setEngine').value));
};
// Tự động: hiện cả 3 ô key (điền càng nhiều càng ít bị gián đoạn); chọn riêng một bên thì chỉ hiện ô key của bên đó
function showAiBoxes(v) {
  $('anBox').classList.toggle('hidden', !['auto', 'anthropic'].includes(v));
  $('aiGroqBox').classList.toggle('hidden', !['auto', 'groq'].includes(v));
  $('aiGeminiBox').classList.toggle('hidden', !['auto', 'gemini'].includes(v));
}
$('setAiProvider').onchange = () => showAiBoxes($('setAiProvider').value);
$('btnClear').onclick = () => {
  if (log.length && !exported && !confirm('Cuộc họp này chưa được lưu. Xoá luôn nội dung?')) return;
  $('conv').innerHTML = '';
  turns.clear();
  log = [];
  logById.clear();
  meLog = null;
  sugHistory = [];
  curSugId = null;
  curSugList = [];
  $('sugHistory').innerHTML = '';
  logChanged();
};
$('btnPin').onclick = async () => {
  const on = !$('btnPin').classList.contains('active');
  const now = await window.api.pin(on);
  $('btnPin').classList.toggle('active', now);
};
// Ô gõ tự nhận ngôn ngữ: tiếng Việt (có dấu, hoặc không dấu nhưng nhiều từ Việt hơn từ Anh) -> câu tiếng Anh của bạn;
// còn lại coi là câu tiếng Anh khách nói -> dịch + gợi ý trả lời
const VI_MARK = /[àáạảãâầấậẩẫăằắặẳẵèéẹẻẽêềếệểễìíịỉĩòóọỏõôồốộổỗơờớợởỡùúụủũưừứựửữỳýỵỷỹđ]/i;
const VI_WORDS = new Set('khong ko k co cua nhe nha nhá anh em chi duoc dc voi toi minh roi chua gi nay day vay thi nhung cung lam di den ve vao biet hieu muon gui xem sua tang dam cot san mong thep oi vang uh nhu sao bao nhieu khi luc nao ngay hom qua tuan truoc gio phut giup dum giùm hoi noi viet ban_ve con cai nhieu it lai them bot cho_em cho_anh giờ dang se da phai roi_nhe moi xong chua_xong'.split(' ').map((w) => w.replace('_', ' ')));
const EN_WORDS = new Set('the is are was were you we i it this that to of and or can could would should will please what how why when where which have has do does did for on in with be been not your our my me us they them there here about from at by an a'.split(' '));
function looksVietnamese(t) {
  if (VI_MARK.test(t)) return true;
  const w = t.toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').split(/\s+/).filter(Boolean);
  let vi = 0;
  let en = 0;
  for (const x of w) {
    if (VI_WORDS.has(x)) vi++;
    if (EN_WORDS.has(x)) en++;
  }
  return vi > en;
}
async function sendTyped() {
  const t = $('manualInput').value.trim();
  if (!t) return;
  hideError();
  try {
    if (looksVietnamese(t)) await window.api.meText(t);
    else await window.api.manual(t);
    $('manualInput').value = '';
  } catch (err) {
    showError(cleanErr(err));
  }
}
$('btnMine').onclick = () => {
  const t = $('manualInput').value.trim();
  if (t && !recording) {
    // Gõ tay tiếng Việt -> dịch ra tiếng Anh
    hideError();
    window.api.meText(t).catch((err) => showError(cleanErr(err)));
    $('manualInput').value = '';
    return;
  }
  toggleRecord();
};
// Enter: tự nhận tiếng Anh (khách) hay tiếng Việt (bạn)
$('manualInput').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') sendTyped();
});

// ---------- "Tôi nói": ghi âm mic của bạn ----------

let recording = false;
let micStream = null;
let micCtx = null;
let micChunks = [];
let micTimer = null;
let liveTimer = null;
let liveEn = '';
let micStart = 0;
let micSent = 0; // số khúc micChunks đã gửi cho main.js
function sendMicNew() {
  if (micSent >= micChunks.length) return;
  const take = micChunks.slice(micSent);
  micSent = micChunks.length;
  const pcm = new Int16Array(take.reduce((n, c) => n + c.length, 0));
  let o = 0;
  for (const c of take) {
    pcm.set(c, o);
    o += c.length;
  }
  window.api.mePcm(pcm.buffer);
}
let hotkeyLabel = 'Ctrl+Shift+Space';
const MAX_RECORD_SEC = 60;

async function toggleRecord() {
  if (recording) return stopRecord();
  hideError();
  try {
    await window.api.micPermission();
    micStream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    });
    micCtx = new AudioContext();
    await micCtx.audioWorklet.addModule('audio-worklet.js');
    const src = micCtx.createMediaStreamSource(micStream);
    const node = new AudioWorkletNode(micCtx, 'pcm-downsampler');
    micChunks = [];
    node.port.onmessage = (e) => micChunks.push(new Int16Array(e.data.pcm));
    const mute = micCtx.createGain();
    mute.gain.value = 0;
    src.connect(node).connect(mute).connect(micCtx.destination);
  } catch (err) {
    cleanupMic();
    showError('Không mở được micro: ' + cleanErr(err));
    return;
  }
  window.api.mePrepare(); // nạp bộ nghe tiếng Việt trong lúc bạn đang nói
  recording = true;
  liveEn = '';
  // Nghe trực tiếp: mỗi 0,25 s gửi phần âm thanh mới; main.js cắt đoạn ở chỗ ngừng, nhận giọng và dịch tạm ngay
  micSent = 0;
  liveTimer = setInterval(sendMicNew, 250);
  micStart = Date.now();
  $('btnMine').classList.add('recording');
  showMine({ label: '🎙 Đang nghe bạn nói tiếng Việt…', en: '', vi: `Nói xong bấm ⏹ hoặc ${hotkeyLabel}` });
  const tick = () => {
    const sec = Math.floor((Date.now() - micStart) / 1000);
    $('btnMine').textContent = `⏹ Xong (${sec}s)`;
    if (sec >= MAX_RECORD_SEC) stopRecord();
  };
  tick();
  micTimer = setInterval(tick, 500);
}

function cleanupMic() {
  clearInterval(micTimer);
  clearInterval(liveTimer);
  if (micStream) micStream.getTracks().forEach((t) => t.stop());
  if (micCtx) micCtx.close();
  micStream = null;
  micCtx = null;
}

async function stopRecord() {
  recording = false;
  // đợi thêm một chút để lấy nốt đoạn cuối
  await new Promise((r) => setTimeout(r, 250));
  cleanupMic();
  sendMicNew(); // gửi nốt phần cuối trước khi chốt
  $('btnMine').classList.remove('recording');
  $('btnMine').textContent = '🎤 Tôi nói';
  const total = micChunks.reduce((n, c) => n + c.length, 0);
  const pcm = new Int16Array(total);
  let o = 0;
  for (const c of micChunks) {
    pcm.set(c, o);
    o += c.length;
  }
  micChunks = [];
  showMine({ label: '⏳ Đang chốt câu…', en: liveEn, vi: '' });
  try {
    await window.api.meVoice(pcm.buffer);
  } catch (err) {
    showError(cleanErr(err));
    hideMine();
  }
}

const mineEls = {};
function showMine({ label, en, vi, pending }) {
  const box = $('mine');
  box.classList.remove('hidden');
  if (!mineEls.card) {
    const card = document.createElement('button');
    card.className = 'mine-card';
    mineEls.label = document.createElement('div');
    mineEls.label.className = 'label';
    mineEls.en = document.createElement('div');
    mineEls.en.className = 'en';
    mineEls.vi = document.createElement('div');
    mineEls.vi.className = 'vi';
    card.append(mineEls.label, mineEls.en, mineEls.vi);
    card.onclick = async () => {
      const text = mineEls.en.textContent.trim();
      if (!text) return;
      await navigator.clipboard.writeText(text).catch(() => {});
      card.classList.add('copied');
    };
    mineEls.card = card;
    box.appendChild(card);
  }
  mineEls.card.classList.remove('copied');
  mineEls.label.textContent = label;
  mineEls.en.textContent = en;
  mineEls.en.classList.toggle('pending', !!pending);
  mineEls.vi.textContent = vi;
  box.parentElement.scrollTop = 0;
}
function hideMine() {
  $('mine').classList.add('hidden');
}

let mineTurnVi = null;
// Dịch trực tiếp lúc đang nói: chữ tiếng Việt tạm và bản tiếng Anh tạm cập nhật liên tục
window.api.on('me:live', ({ vi }) => {
  if (!recording) return;
  showMine({ label: '🎙 Đang nghe và dịch trực tiếp…', en: liveEn, vi: 'Bạn nói: ' + vi, pending: true });
});
window.api.on('me:liveEn', ({ en }) => {
  if (!recording) return;
  liveEn = en;
  if (mineEls.en) mineEls.en.textContent = en;
});
window.api.on('me:toggle', () => toggleRecord());
window.api.on('me:recognizing', () => showMine({ label: '⏳ Đang nhận giọng nói…', en: '', vi: '' }));
window.api.on('me:empty', () =>
  showMine({ label: '🤔 Không nghe rõ', en: '', vi: 'Thử nói lại gần micro hơn, hoặc gõ câu tiếng Việt vào ô bên dưới.' }),
);
window.api.on('me:recognized', ({ vi }) => {
  meLog = { t: new Date(), who: 'me', en: '', vi };
  log.push(meLog);
  logChanged();
  showMine({ label: '🗣 Đọc câu này cho khách (bấm để copy)', en: '', vi: 'Bạn nói: ' + vi, pending: true });
  // thêm vào khung hội thoại
  $('convEmpty')?.remove();
  const div = document.createElement('div');
  div.className = 'turn me';
  const en = document.createElement('div');
  en.className = 'en';
  const v = document.createElement('div');
  v.className = 'vi-small';
  v.textContent = vi;
  div.append(en, v);
  $('conv').prepend(div);
  mineTurnVi = en;
  scrollConv();
});
window.api.on('me:delta', ({ delta }) => {
  if (meLog) meLog.en += delta;
  if (mineEls.en) mineEls.en.textContent += delta;
  if (mineTurnVi) mineTurnVi.textContent += delta;
});
window.api.on('me:done', ({ en }) => {
  if (meLog && en) meLog.en = en;
  meLog = null;
  if (mineEls.en) {
    mineEls.en.classList.remove('pending');
    if (en) mineEls.en.textContent = en;
  }
  if (mineTurnVi && en) mineTurnVi.textContent = en;
  mineTurnVi = null;
  scrollConv();
});
// Khách nói câu mới -> ẩn câu cũ của bạn để nhường chỗ cho gợi ý mới
window.api.on('transcript:final', () => hideMine());


// ---------- Lưu nội dung cuộc họp ----------

const pad = (n) => String(n).padStart(2, '0');
const hm = (d) => `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;

function logChanged() {
  $('btnExport').disabled = !log.length;
  $('btnSummary').disabled = !log.length;
  if (log.length) exported = false;
  else $('saveBar').classList.add('hidden');
}

function showSaveBar() {
  $('saveText').textContent = `Cuộc họp có ${log.length} đoạn ghi.`;
  $('saveBar').classList.remove('hidden');
}

function buildLogText() {
  const first = log[0].t;
  const last = log[log.length - 1].t;
  const mins = Math.max(1, Math.round((last - first) / 60000));
  const prof = profiles.find((p) => p.id === activeProfileId);
  const lines = [
    'NỘI DUNG CUỘC HỌP – BSTcall Translator',
    `Ngày: ${pad(first.getDate())}/${pad(first.getMonth() + 1)}/${first.getFullYear()}  ${hm(first)} – ${hm(last)} (khoảng ${mins} phút)`,
  ];
  if (prof) lines.push(`Dự án / khách hàng: ${prof.name}`);
  lines.push('Bản ghi tự động: có thể có chỗ nhận giọng nói sai, nhất là tên riêng và số.', '', '='.repeat(60), '');
  for (const e of log) {
    if (e.who === 'client') {
      lines.push(`[${hm(e.t)}] KHÁCH (tiếng Anh): ${e.en}`);
      if (e.vi.trim()) lines.push(`           Dịch: ${e.vi.trim()}`);
    } else {
      lines.push(`[${hm(e.t)}] TÔI (tiếng Việt): ${e.vi}`);
      if (e.en.trim()) lines.push(`           Đã nói với khách (tiếng Anh): ${e.en.trim()}`);
    }
    lines.push('');
  }
  return lines.join('\r\n');
}

async function exportLog() {
  if (!log.length) return;
  const d = log[0].t;
  const prof = profiles.find((p) => p.id === activeProfileId);
  const name = `Cuoc-hop ${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}${pad(d.getMinutes())}${prof ? ' ' + prof.name : ''}.txt`;
  try {
    const file = await window.api.exportLog({ text: buildLogText(), name });
    if (file) {
      exported = true;
      $('saveBar').classList.add('hidden');
      showError('✓ Đã lưu cuộc họp: ' + file);
      setTimeout(hideError, 6000);
    }
  } catch (err) {
    showError('Không lưu được: ' + cleanErr(err));
  }
}
$('btnExport').onclick = exportLog;

// Biên bản cuộc họp (AI viết từ bản ghi, hiện dần)
let sumBusy = false;
function openSummary() {
  if (!log.length || sumBusy) return;
  sumBusy = true;
  $('sumText').value = '';
  $('sumText').placeholder = 'Đang tạo biên bản…';
  $('sumModal').classList.remove('hidden');
  window.api.summary(buildLogText()).catch((err) => {
    sumBusy = false;
    showError('Không tạo được biên bản: ' + cleanErr(err));
    $('sumModal').classList.add('hidden');
  });
}
window.api.on('summary:delta', (d) => {
  $('sumText').value += d;
  $('sumText').scrollTop = $('sumText').scrollHeight;
});
window.api.on('summary:done', () => {
  sumBusy = false;
  if (!$('sumText').value.trim()) $('sumText').placeholder = 'Không tạo được biên bản, thử lại.';
});
$('btnSummary').onclick = openSummary;

// Biên bản -> Word (.doc) / email
function sumHtml() {
  const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const d = log[0]?.t || new Date();
  const prof = profiles.find((p) => p.id === activeProfileId);
  const body = esc($('sumText').value.trim())
    .split('\n')
    .map((l) => (/^[A-ZÀ-Ỹ][A-ZÀ-Ỹ0-9 ,/()\-–]{5,}$/.test(l.trim()) ? `<h3>${l.trim()}</h3>` : l.trim() ? `<p>${l}</p>` : ''))
    .join('\n');
  return `<html xmlns:o="urn:schemas-microsoft-com:office:office" xmlns:w="urn:schemas-microsoft-com:office:word"><head><meta charset="utf-8"><title>Biên bản cuộc họp</title><style>body{font-family:Calibri,Arial;font-size:11pt}h2{font-size:16pt}h3{font-size:12pt;margin:14pt 0 4pt;color:#1f4e79}p{margin:2pt 0}</style></head><body><h2>Biên bản cuộc họp</h2><p>Ngày: ${pad(d.getDate())}/${pad(d.getMonth() + 1)}/${d.getFullYear()}${prof ? ' – ' + esc(prof.name) : ''}</p>${body}<p><i>Soạn tự động từ bản ghi cuộc họp, cần kiểm lại tên, số liệu.</i></p></body></html>`;
}
function sumName(ext) {
  const d = log[0]?.t || new Date();
  const prof = profiles.find((p) => p.id === activeProfileId);
  return `Bien-ban ${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}${prof ? ' ' + prof.name : ''}.${ext}`;
}
$('sumWord').onclick = async () => {
  if (!$('sumText').value.trim()) return;
  try {
    const f = await window.api.exportWord({ html: sumHtml(), name: sumName('doc') });
    if (f) (showError('✓ Đã lưu biên bản Word: ' + f), setTimeout(hideError, 6000));
  } catch (err) {
    showError('Không lưu được: ' + cleanErr(err));
  }
};
$('sumMail').onclick = async () => {
  const t = $('sumText').value.trim();
  if (!t) return;
  try {
    await navigator.clipboard.writeText(t);
  } catch {}
  const prof = profiles.find((p) => p.id === activeProfileId);
  window.api.exportMail({ subject: 'Biên bản cuộc họp' + (prof ? ' – ' + prof.name : ''), body: t });
  showError('Đã mở email mới. Nếu nội dung bị cắt, bấm Ctrl+V để dán bản đầy đủ (đã sao chép sẵn).');
  setTimeout(hideError, 8000);
};

// Câu hay dùng: mở cửa sổ riêng (phrases.html)
$('btnPhrases').onclick = () => window.api.openPhrases();
// Ghi màn hình: cửa sổ riêng; nút ⏺ đỏ nhấp nháy khi đang ghi
$('btnRec').onclick = () => window.api.openRecorder();
document.querySelectorAll('.keylink').forEach((a) => { a.onclick = (e) => { e.preventDefault(); window.api.openKeyPage(a.dataset.key); }; });
window.api.on('rec:state', (on) => {
  $('btnRec').classList.toggle('recording', !!on);
  $('recLabel').textContent = on ? 'Đang quay' : 'Quay màn hình';
  $('btnRec').title = on ? 'Đang ghi màn hình – bấm để mở cửa sổ ghi' : 'Ghi màn hình + tiếng khách + tiếng của tôi (mở cửa sổ riêng, chọn màn hình)';
});

// Hỏi nhanh tài liệu dự án
let askBusy = false;
function askDocs() {
  const q = $('askInput').value.trim();
  if (!q || askBusy) return;
  askBusy = true;
  $('btnAsk').disabled = true;
  $('askOutText').textContent = '…';
  $('askOut').classList.remove('hidden');
  window.api.askDocs(q).catch((err) => {
    askBusy = false;
    $('btnAsk').disabled = false;
    $('askOutText').textContent = cleanErr(err);
  });
  let first = true;
  askFirst = () => first && !(first = false);
}
let askFirst = () => false;
window.api.on('ask:delta', (d) => {
  if (askFirst()) $('askOutText').textContent = '';
  $('askOutText').textContent += d;
});
window.api.on('ask:done', () => {
  askBusy = false;
  $('btnAsk').disabled = false;
});
$('btnAsk').onclick = askDocs;
$('askInput').addEventListener('keydown', (e) => e.key === 'Enter' && askDocs());
$('askClose').onclick = () => $('askOut').classList.add('hidden');

// Nghe lại 30 giây gần nhất của khách
let replayCtx = null;
$('btnReplay').onclick = async () => {
  try {
    const raw = await window.api.replay();
    const pcm = new Int16Array(raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength - (raw.byteLength % 2)));
    if (pcm.length < 16000) return showError('Chưa có âm thanh khách để nghe lại. Bấm Bắt đầu nghe trước.');
    replayCtx = replayCtx || new AudioContext();
    const buf = replayCtx.createBuffer(1, pcm.length, 16000);
    const ch = buf.getChannelData(0);
    for (let i = 0; i < pcm.length; i++) ch[i] = pcm[i] / 32768;
    const src = replayCtx.createBufferSource();
    src.buffer = buf;
    src.connect(replayCtx.destination);
    src.start();
    $('btnReplay').textContent = '⏹ Dừng';
    $('btnReplay').onclick = stopReplay;
    replaySrc = src;
    src.onended = resetReplay;
  } catch (err) {
    showError('Không phát lại được: ' + cleanErr(err));
  }
};
let replaySrc = null;
const replayStart = $('btnReplay').onclick;
function stopReplay() {
  try {
    replaySrc && replaySrc.stop();
  } catch {}
}
function resetReplay() {
  $('btnReplay').textContent = '🔁 30 giây';
  $('btnReplay').onclick = replayStart;
}

// Lượng AI đã dùng trong phiên
window.api.on('engine', (t) => {
  $('engine').textContent = t;
});
window.api.on('usage', (u) => {
  const k = (n) => (n >= 1000 ? (n / 1000).toFixed(n >= 10000 ? 0 : 1) + 'k' : String(n));
  $('usage').textContent = `AI: ${k(u.input)} vào · ${k(u.output)} ra · ${u.calls} lần${u.cached ? ' · ' + k(u.cached) + ' đệm' : ''}`;
});
$('saveSum').onclick = openSummary;
$('sumClose').onclick = () => $('sumModal').classList.add('hidden');
$('sumCopy').onclick = async () => {
  try {
    await navigator.clipboard.writeText($('sumText').value);
    $('sumCopy').textContent = '✓ Đã chép';
    setTimeout(() => ($('sumCopy').textContent = 'Sao chép'), 1500);
  } catch {}
};
$('sumSave').onclick = async () => {
  const t = $('sumText').value.trim();
  if (!t) return;
  const d = log[0]?.t || new Date();
  const prof = profiles.find((p) => p.id === activeProfileId);
  const name = `Bien-ban ${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}${prof ? ' ' + prof.name : ''}.txt`;
  try {
    const file = await window.api.exportLog({ text: t.replace(/\n/g, '\r\n'), name });
    if (file) showError('✓ Đã lưu biên bản: ' + file), setTimeout(hideError, 6000);
  } catch (err) {
    showError('Không lưu được: ' + cleanErr(err));
  }
};
$('saveBtn').onclick = exportLog;
$('saveClose').onclick = () => $('saveBar').classList.add('hidden');

// ---------- Hồ sơ dự án / khách hàng ----------

let profiles = [];
let activeProfileId = '';
let editing = null; // hồ sơ đang sửa trong bảng
let kStats = null;
let useDocs = false; // settings.useDocs: AI có đọc tài liệu dự án không

function newId() {
  return 'p' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
}

function renderProfileSelect() {
  const sel = $('profileSel');
  sel.innerHTML = '';
  sel.add(new Option('— Không dùng hồ sơ —', ''));
  for (const p of profiles) sel.add(new Option(p.name || '(chưa đặt tên)', p.id));
  sel.add(new Option('+ Tạo hồ sơ mới…', '__new__'));
  sel.value = activeProfileId;
}

async function saveProfiles() {
  await window.api.saveSettings({ profiles, activeProfile: activeProfileId });
  renderProfileSelect();
}

$('profileSel').onchange = async () => {
  const v = $('profileSel').value;
  if (v === '__new__') {
    $('profileSel').value = activeProfileId;
    openProfile(null);
    return;
  }
  activeProfileId = v;
  kStats = null;
  renderKStatus();
  await saveProfiles();
};

function openProfile(p) {
  editing = p ? JSON.parse(JSON.stringify(p)) : { id: newId(), name: '', notes: '', folders: [], isNew: true };
  if (!Array.isArray(editing.extraNotes)) editing.extraNotes = [];
  $('pName').value = editing.name;
  $('pNotes').value = editing.notes;
  $('pDelete').classList.toggle('hidden', !!editing.isNew);
  renderFolders();
  renderExtraNotes();
  $('profileModal').classList.remove('hidden');
  $('pName').focus();
}

function renderFolders() {
  const box = $('pFolders');
  box.innerHTML = '';
  if (!editing.folders.length) {
    box.innerHTML = '<div class="kstatus">Chưa có thư mục nào.</div>';
    return;
  }
  editing.folders.forEach((f, i) => {
    const row = document.createElement('div');
    row.className = 'folder';
    const span = document.createElement('span');
    span.textContent = '\u200E' + f + '\u200E'; // giữ đúng thứ tự dấu \ / khi hiển thị
    span.title = f;
    const del = document.createElement('button');
    del.textContent = '✕';
    del.title = 'Bỏ thư mục này';
    del.onclick = () => {
      editing.folders.splice(i, 1);
      renderFolders();
    };
    row.append(span, del);
    box.appendChild(row);
  });
}

// Ghi chú thêm của hồ sơ: nhiều ô, mỗi ô một ghi chú (tiêu đề + nội dung dán vào), lưu ở profile.extraNotes [{ title, text }]
function renderExtraNotes() {
  const box = $('pExtraNotes');
  box.innerHTML = '';
  editing.extraNotes.forEach((n, i) => {
    const card = document.createElement('div');
    card.className = 'extra-note';
    const head = document.createElement('div');
    head.className = 'extra-note-head';
    const title = document.createElement('input');
    title.type = 'text';
    title.value = n.title || '';
    title.placeholder = 'Tiêu đề (VD: Họp 10/12 – kết cấu tầng 3)';
    title.oninput = () => (n.title = title.value);
    const del = document.createElement('button');
    del.textContent = '✕';
    del.title = 'Xoá ghi chú này';
    del.onclick = () => {
      if ((n.text || '').trim() && !confirm('Xoá ghi chú "' + (n.title || 'không tiêu đề') + '"?')) return;
      editing.extraNotes.splice(i, 1);
      renderExtraNotes();
    };
    head.append(title, del);
    const ta = document.createElement('textarea');
    ta.rows = 4;
    ta.value = n.text || '';
    ta.placeholder = 'Dán nội dung ghi chú vào đây…';
    ta.oninput = () => (n.text = ta.value);
    card.append(head, ta);
    box.appendChild(card);
  });
}
$('pAddNote').onclick = () => {
  const d = new Date();
  editing.extraNotes.push({ title: `Ghi chú ${d.getDate()}/${d.getMonth() + 1}/${d.getFullYear()}`, text: '' });
  renderExtraNotes();
  const tas = $('pExtraNotes').querySelectorAll('textarea');
  const last = tas[tas.length - 1];
  last.scrollIntoView({ block: 'nearest' });
  last.focus();
};

$('btnProfile').onclick = () => openProfile(profiles.find((p) => p.id === activeProfileId) || null);
$('pAddFolder').onclick = async () => {
  const picked = await window.api.pickFolders();
  for (const f of picked) if (!editing.folders.includes(f)) editing.folders.push(f);
  renderFolders();
};
$('pCancel').onclick = () => $('profileModal').classList.add('hidden');
$('pSave').onclick = async () => {
  editing.name = $('pName').value.trim() || 'Hồ sơ ' + (profiles.length + 1);
  editing.notes = $('pNotes').value.trim();
  editing.extraNotes = editing.extraNotes
    .map((n) => ({ title: (n.title || '').trim(), text: (n.text || '').trim() }))
    .filter((n) => n.text);
  const { isNew, ...p } = editing;
  const i = profiles.findIndex((x) => x.id === p.id);
  if (i >= 0) profiles[i] = p;
  else profiles.push(p);
  activeProfileId = p.id;
  $('profileModal').classList.add('hidden');
  await saveProfiles();
  renderKStatus();
};
$('pDelete').onclick = async () => {
  if (!confirm(`Xoá hồ sơ "${editing.name}"? (Không xoá file trên máy)`)) return;
  profiles = profiles.filter((p) => p.id !== editing.id);
  if (activeProfileId === editing.id) activeProfileId = '';
  $('profileModal').classList.add('hidden');
  kStats = null;
  renderKStatus();
  await saveProfiles();
};

function renderKStatus(progress) {
  const el = $('kStatus');
  const p = profiles.find((x) => x.id === activeProfileId);
  if (!p) {
    el.textContent = '';
    return;
  }
  if (progress && progress.done < progress.total) {
    el.textContent = `📚 Đang đọc tài liệu ${progress.done}/${progress.total}… ${progress.file || ''}`;
    return;
  }
  if (!(p.folders || []).length) {
    const nExtra = (p.extraNotes || []).length;
    el.textContent = p.notes || nExtra ? '📝 Dùng ghi chú của hồ sơ' + (nExtra ? ` (+${nExtra} ghi chú thêm)` : '') + ' (chưa có thư mục tài liệu)' : '';
    return;
  }
  if (!kStats) {
    el.textContent = '📚 Đang đọc tài liệu…';
    return;
  }
  el.innerHTML = '';
  const tg = document.createElement('button');
  tg.type = 'button';
  tg.id = 'kToggle';
  tg.className = 'ktoggle' + (useDocs ? ' on' : '');
  tg.textContent = useDocs ? 'Tài liệu: BẬT' : 'Tài liệu: TẮT';
  tg.title = useDocs
    ? 'AI đang dùng tài liệu dự án khi gợi ý / hỏi nhanh / biên bản (tài liệu nhiều thì chỉ gửi đoạn liên quan). Bấm để tắt.'
    : 'AI không đọc tài liệu dự án, chỉ dùng ghi chú của hồ sơ (đỡ tốn token). Bấm để bật cho lần mở app này (mở lại app thì tự tắt).';
  tg.onclick = async () => {
    useDocs = !useDocs;
    renderKStatus();
    await window.api.saveSettings({ useDocs });
  };
  el.appendChild(tg);
  const tk = kStats.approxTokens < 1000 ? '<1k' : '~' + Math.round(kStats.approxTokens / 1000) + 'k';
  if (!useDocs) {
    el.append(` 📕 AI không đọc ${kStats.files} file tài liệu (${tk} token), chỉ dùng ghi chú`);
    return;
  }
  const a = document.createElement('a');
  const fmt = (n) => (n < 1000 ? '<1k' : '~' + Math.round(n / 1000) + 'k');
  a.textContent =
    kStats.mode === 'search'
      ? ` 📚 Đã học ${kStats.files} file (${tk} token) · mỗi lần chỉ gửi đoạn liên quan (${fmt(kStats.perCallTokens)} token) · bấm để xem`
      : ` 📚 AI đang dùng ${kStats.files} file (${tk} token) · bấm để xem`;
  if (kStats.readNow !== undefined) a.title = `Lần đọc này: ${kStats.readNow} file mới/đã sửa đọc lại, ${kStats.fromCache} file nhớ sẵn không cần đọc lại.`;
  a.onclick = openFiles;
  el.appendChild(a);
  if (kStats.skipped.length) el.append(` · bỏ qua ${kStats.skipped.length}`);
}

function openFiles() {
  const box = $('filesList');
  box.innerHTML = '';
  const add = (cls, text) => {
    const d = document.createElement('div');
    d.className = cls;
    d.textContent = text;
    box.appendChild(d);
  };
  const h = (t) => {
    const e = document.createElement('h3');
    e.textContent = t;
    box.appendChild(e);
  };
  h(`Đã đọc (${kStats?.used.length || 0})`);
  for (const u of kStats?.used || []) add('ok', u.file + (u.cut ? ' (lấy phần đầu)' : ''));
  if (kStats?.skipped.length) {
    h(`Bỏ qua (${kStats.skipped.length})`);
    for (const k of kStats.skipped) add('skip', `${k.file}: ${k.reason}`);
  }
  $('filesModal').classList.remove('hidden');
}
$('fClose').onclick = () => $('filesModal').classList.add('hidden');
$('fReload').onclick = async () => {
  $('filesModal').classList.add('hidden');
  kStats = null;
  renderKStatus();
  await window.api.reloadProject();
};

window.api.on('knowledge:progress', (prog) => {
  if (prog.profileId === activeProfileId) renderKStatus(prog);
});
window.api.on('knowledge:status', ({ profileId, stats }) => {
  if (profileId !== activeProfileId) return;
  kStats = stats;
  renderKStatus();
});


// ---------- Cập nhật ----------

let upd = { state: 'idle' };
let updDismissed = false;
let updManual = false; // người dùng tự bấm kiểm tra -> báo cả khi "đã là bản mới nhất"

function renderUpdate() {
  const bar = $('updateBar');
  const show = (text, ready = false) => {
    $('updateText').textContent = text;
    $('updateBtn').classList.toggle('hidden', !ready);
    bar.classList.toggle('hidden', updDismissed && !ready);
  };
  $('btnUpdate').classList.toggle('has-update', upd.state === 'ready');
  $('versionText').textContent = `Phiên bản ${upd.version || ''}`;
  switch (upd.state) {
    case 'checking':
      if (updManual) show('🔄 Đang kiểm tra bản mới…');
      break;
    case 'downloading':
      show(`⬇️ Đang tải bản ${upd.newVersion || 'mới'}… ${upd.percent || 0}%`);
      break;
    case 'ready':
      updDismissed = false;
      show(`✅ Bản ${upd.newVersion} đã sẵn sàng.`, true);
      offerUpdate();
      break;
    case 'latest':
      if (updManual) show(`✓ Bạn đang dùng bản mới nhất (${upd.version}).`);
      updManual = false;
      break;
    case 'error':
      if (updManual) show('⚠️ Không kiểm tra được cập nhật: ' + (upd.message || '').slice(0, 140));
      updManual = false;
      break;
    case 'dev':
      if (updManual) show('Đang chạy từ mã nguồn, không tự cập nhật.');
      updManual = false;
      break;
    default:
      bar.classList.add('hidden');
  }
}

// Mở app mà có bản mới đã tải xong: hiện hộp thông báo (không chen ngang khi đang nghe cuộc gọi: chờ lúc Dừng)
let updOffered = '';
function offerUpdate() {
  if (upd.state !== 'ready' || updOffered === upd.newVersion) return;
  if (running) return;
  updOffered = upd.newVersion;
  $('updModalText').textContent = `Bản ${upd.newVersion} đã tải xong (bạn đang dùng ${upd.version || 'bản cũ'}). Bấm cập nhật để cài ngay, app tự mở lại. Hoặc để sau: lần tắt app tiếp theo sẽ tự cài.`;
  $('updModalNotes').textContent = (upd.notes || '').slice(0, 1200);
  $('updModalNotes').classList.toggle('hidden', !upd.notes);
  $('updModal').classList.remove('hidden');
}
$('updLater').onclick = () => $('updModal').classList.add('hidden');
$('updNow').onclick = () => window.api.updateInstall();

window.api.on('update:state', (st) => {
  upd = st;
  renderUpdate();
});
$('btnUpdate').onclick = async () => {
  if (upd.state === 'ready') return window.api.updateInstall();
  updManual = true;
  updDismissed = false;
  upd = { ...upd, state: 'checking' };
  renderUpdate();
  upd = await window.api.updateCheck();
  renderUpdate();
};
$('updateBtn').onclick = () => window.api.updateInstall();
$('updateClose').onclick = () => {
  updDismissed = true;
  $('updateBar').classList.add('hidden');
};

(async () => {
  platform = await window.api.platform();
  hotkeyLabel = await window.api.hotkey();
  upd = await window.api.updateGet();
  renderUpdate();
  $('btnMine').title += ` Phím tắt (kể cả khi đang ở Teams): ${hotkeyLabel}`;
  await loadSources();
  navigator.mediaDevices.addEventListener?.('devicechange', () => {
    if (!running) loadSources();
  });
  const s = await window.api.getSettings();
  $('btnPin').classList.toggle('active', !!s.pinned);
  profiles = s.profiles || [];
  activeProfileId = s.activeProfile || '';
  useDocs = s.useDocs === true;
  renderProfileSelect();
  const ks = await window.api.projectStatus();
  if (ks.profileId === activeProfileId) kStats = ks.stats;
  renderKStatus();
  const needAi =
    (s.aiProvider === 'groq' ? !s.groqKeySet : s.aiProvider === 'anthropic' ? !s.anthropicKeySet : s.aiProvider === 'gemini' ? !s.geminiKeySet : !s.anthropicKeySet && !s.groqKeySet && !s.geminiKeySet) ||
    (s.sttEngine === 'deepgram' && !s.deepgramKeySet);
  if (needAi) openSettings();
})();
