// Cửa sổ "Ghi màn hình": ghi một màn hình (chọn được khi có nhiều màn hình) + tiếng khách (âm thanh máy) + tiếng mình (micro)
// ra file MP4 (H.264, card đồ hoạ mã hoá nên rất nhẹ). Ghi từng giây xuống đĩa: app tắt đột ngột vẫn còn phần đã ghi.
const $ = (id) => document.getElementById(id);
let screens = [];
let recorder = null;
let streams = [];
let audioCtx = null;
let startedAt = 0;
let bytes = 0;
let tick = null;
let writing = Promise.resolve();

const MIME = ['video/mp4;codecs=avc1.640028,opus', 'video/mp4;codecs=avc1,opus', 'video/webm;codecs=h264,opus', 'video/webm;codecs=vp8,opus'];
const pickMime = () => MIME.find((m) => MediaRecorder.isTypeSupported(m)) || 'video/webm';

function msg(t, bad = false) {
  $('recMsg').textContent = t;
  $('recMsg').classList.toggle('bad', bad);
}

async function loadScreens() {
  const keep = $('recScreen').value || localStorage.getItem('rec.screen');
  screens = await window.rec.screens();
  $('recScreen').innerHTML = '';
  screens.forEach((s, i) => {
    const o = document.createElement('option');
    o.value = s.id;
    o.textContent = `Màn hình ${i + 1}${s.primary ? ' (chính)' : ''} – ${s.width}×${s.height}`;
    $('recScreen').appendChild(o);
  });
  if (screens.some((s) => s.id === keep)) $('recScreen').value = keep;
  showThumb();
}

function showThumb() {
  const s = screens.find((x) => x.id === $('recScreen').value);
  $('recThumb').src = s ? s.thumb : '';
  localStorage.setItem('rec.screen', $('recScreen').value);
}

async function loadMics() {
  try {
    const tmp = await navigator.mediaDevices.getUserMedia({ audio: true }); // để thấy được tên micro
    tmp.getTracks().forEach((t) => t.stop());
  } catch {}
  const devs = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'audioinput');
  const keep = localStorage.getItem('rec.mic') || 'default';
  $('recMicSel').innerHTML = '';
  for (const d of devs) {
    const o = document.createElement('option');
    o.value = d.deviceId;
    o.textContent = d.label || 'Micro';
    $('recMicSel').appendChild(o);
  }
  if (!devs.length) {
    const o = document.createElement('option');
    o.value = '';
    o.textContent = 'Không thấy micro nào (chưa cắm, hoặc Windows chặn quyền micro)';
    $('recMicSel').appendChild(o);
  }
  if (devs.some((d) => d.deviceId === keep)) $('recMicSel').value = keep;
}

// Mở micro đã chọn; micro đó không còn thì thử micro mặc định; không có micro nào thì trả null (vẫn ghi hình + tiếng khách)
async function openMic() {
  const opt = { echoCancellation: true, noiseSuppression: true };
  const id = $('recMicSel').value;
  if (id) {
    try { return await navigator.mediaDevices.getUserMedia({ audio: { ...opt, deviceId: { exact: id } } }); } catch {}
  }
  try { return await navigator.mediaDevices.getUserMedia({ audio: opt }); } catch { return null; }
}

const fmt = (ms) => new Date(ms).toISOString().slice(11, 19);
const mb = (b) => (b < 1048576 * 1000 ? (b / 1048576).toFixed(0) + ' MB' : (b / 1073741824).toFixed(2) + ' GB');

async function start() {
  const screen = screens.find((s) => s.id === $('recScreen').value);
  if (!screen) return msg('Không thấy màn hình nào để ghi.', true);
  const fps = Number($('recFps').value);
  const wantSys = $('recSys').checked;
  const wantMic = $('recMic').checked;
  msg('Đang bắt đầu…');
  try {
    await window.rec.choose(screen.id);
    // Windows: tiếng máy chỉ lấy được kèm hình màn hình (loopback). Ghi tối đa 1920×1080 cho nhẹ (màn 4K cũng thu nhỏ về 1080p).
    const disp = await navigator.mediaDevices.getDisplayMedia({
      audio: true,
      video: { width: { max: 1920 }, height: { max: 1080 }, frameRate: { ideal: fps, max: fps } },
    });
    streams = [disp];
    const tracks = [...disp.getVideoTracks()];
    const sources = [];
    if (wantSys && disp.getAudioTracks().length) sources.push(new MediaStream(disp.getAudioTracks()));
    let noMic = false;
    if (wantMic) {
      const mic = await openMic();
      if (mic) {
        streams.push(mic);
        sources.push(mic);
      } else noMic = true;
    }
    if (sources.length) {
      // trộn tiếng khách + tiếng mình thành một kênh tiếng trong file
      audioCtx = new AudioContext();
      const dst = audioCtx.createMediaStreamDestination();
      for (const s of sources) audioCtx.createMediaStreamSource(s).connect(dst);
      tracks.push(...dst.stream.getAudioTracks());
    }
    const mime = pickMime();
    const file = await window.rec.begin(mime.includes('mp4') ? 'mp4' : 'webm');
    bytes = 0;
    writing = Promise.resolve();
    recorder = new MediaRecorder(new MediaStream(tracks), { mimeType: mime, videoBitsPerSecond: fps > 15 ? 4_000_000 : 2_500_000, audioBitsPerSecond: 128_000 });
    recorder.ondataavailable = (e) => {
      if (!e.data.size) return;
      bytes += e.data.size;
      writing = writing.then(async () => window.rec.chunk(new Uint8Array(await e.data.arrayBuffer())));
    };
    // người dùng bấm "Dừng chia sẻ" của Windows / màn hình bị rút ra: dừng ghi cho gọn
    disp.getVideoTracks()[0].onended = () => recorder && stop();
    recorder.start(1000);
    startedAt = Date.now();
    tick = setInterval(update, 500);
    setRecording(true);
    msg('Đang ghi: ' + file.split(/[\\/]/).pop() + (noMic ? '. Không mở được micro nên chỉ ghi hình và tiếng máy. Kiểm tra micro đã cắm chưa, và Windows: Cài đặt → Quyền riêng tư → Micro → cho phép ứng dụng dùng micro.' : ''), noMic);
  } catch (err) {
    cleanup();
    setRecording(false);
    msg('Không bắt đầu ghi được: ' + (err.message || err), true);
  }
}

function update() {
  $('recTime').textContent = fmt(Date.now() - startedAt);
  $('recSize').textContent = mb(bytes);
  document.title = `● ${fmt(Date.now() - startedAt)} – Ghi màn hình`;
}

async function stop() {
  if (!recorder) return;
  const r = recorder;
  recorder = null;
  await new Promise((res) => {
    r.onstop = res;
    try {
      r.stop();
    } catch {
      res();
    }
  });
  await writing;
  cleanup();
  const out = await window.rec.end();
  setRecording(false);
  document.title = 'Ghi màn hình – BSTcall Translator';
  msg(out && out.file ? `Đã lưu: ${out.file.split(/[\\/]/).pop()} (${mb(out.size)})` : 'Đã dừng.');
}

function cleanup() {
  clearInterval(tick);
  streams.forEach((s) => s.getTracks().forEach((t) => t.stop()));
  streams = [];
  if (audioCtx) audioCtx.close().catch(() => {});
  audioCtx = null;
}

function setRecording(on) {
  $('recBtn').textContent = on ? '⏹ Dừng ghi' : '⏺ Bắt đầu ghi';
  $('recBtn').classList.toggle('on', on);
  $('recDot').classList.toggle('on', on);
  for (const id of ['recScreen', 'recRefresh', 'recSys', 'recMic', 'recMicSel', 'recFps', 'recPickDir']) $(id).disabled = on;
  if (!on) $('recSize').textContent = '';
  window.rec.state(on);
}

$('recBtn').onclick = () => (recorder ? stop() : start());
$('recScreen').onchange = showThumb;
$('recRefresh').onclick = loadScreens;
$('recMicSel').onchange = () => localStorage.setItem('rec.mic', $('recMicSel').value);
$('recFps').onchange = () => localStorage.setItem('rec.fps', $('recFps').value);
for (const id of ['recSys', 'recMic']) $(id).onchange = () => localStorage.setItem('rec.' + id, $(id).checked ? '1' : '0');
$('recPickDir').onclick = async () => ($('recDir').value = (await window.rec.pickDir()) || $('recDir').value);
$('recOpenDir').onclick = () => window.rec.openDir();
$('recPin').onclick = async () => $('recPin').classList.toggle('active', await window.rec.pin(!$('recPin').classList.contains('active')));

// Đóng cửa sổ khi đang ghi: dừng và lưu file cho xong rồi mới đóng
window.addEventListener('beforeunload', (e) => {
  if (!recorder) return;
  e.returnValue = false;
  stop().then(() => window.close());
});

(async () => {
  $('recFps').value = localStorage.getItem('rec.fps') || '15';
  for (const id of ['recSys', 'recMic']) $(id).checked = localStorage.getItem('rec.' + id) !== '0';
  $('recDir').value = await window.rec.getDir();
  await Promise.all([loadScreens(), loadMics()]);
})();
