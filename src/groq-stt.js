// Nhận giọng nói tiếng Anh bằng Groq (Whisper-large-v3-turbo online, có gói miễn phí): nhanh và chính xác hơn mô hình chạy trên máy.
// Mỗi đoạn gửi kèm lời nhắc = thuật ngữ + câu khách vừa nói trước đó; hết lượt nói thì nghe lại cả lượt (onTurnEnd -> 'revise').
// Dùng lại cách cắt đoạn của LocalSTT; chỉ khác chỗ nhận dạng là gửi đoạn âm thanh (WAV 16 kHz) lên Groq.
// Gói miễn phí giới hạn số yêu cầu (2000 lượt/ngày) nên: chữ chạy tạm lấy từ bộ nhận giọng trên máy, chỉ câu chốt mới gửi Groq,
// đoạn cắt dài hơn một chút, bị chặn thì tự thử lại một lần.
const { LocalSTT, cleanText } = require('./local-stt');

const URL = 'https://api.groq.com/openai/v1/audio/transcriptions';
const MODEL = 'whisper-large-v3-turbo';
const MAX_REHEAR_SEC = 28; // nghe lại tối đa chừng này giây cuối của lượt (Whisper nghe tốt nhất dưới 30 s)
const MAX_CALLS_PER_MIN = 14; // phút vừa qua đã gọi chừng này lần thì thôi nghe lại (gói miễn phí chặn khoảng 20 lượt/phút)

const words = (s) => s.toLowerCase().replace(/[^a-z0-9' ]+/g, ' ').split(/\s+/).filter(Boolean).join(' ');
const sameWords = (a, b) => words(a) === words(b);

function wav16k(audio) {
  const n = audio.length;
  const buf = Buffer.alloc(44 + n * 2);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + n * 2, 4);
  buf.write('WAVEfmt ', 8);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(16000, 24);
  buf.writeUInt32LE(32000, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i++) buf.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(audio[i] * 32767))), 44 + i * 2);
  return buf;
}

// Gửi một đoạn âm thanh lên Groq Whisper. Trả { text } hoặc { text:'', error, fallback: 'key'|'quota'|'' }
async function groqTranscribe(apiKey, language, audio, prompt) {
  try {
    const form = new FormData();
    form.append('file', new Blob([wav16k(audio)], { type: 'audio/wav' }), 'a.wav');
    form.append('model', MODEL);
    form.append('language', language);
    form.append('temperature', '0');
    form.append('response_format', 'json');
    if (prompt) form.append('prompt', prompt);
    const res = await fetch(URL, { method: 'POST', headers: { Authorization: `Bearer ${apiKey}` }, body: form });
    if (!res.ok) {
      const t = await res.text().catch(() => '');
      const why = res.status === 401 ? 'Groq API key không hợp lệ.' : res.status === 429 ? 'Groq hết hạn mức miễn phí.' : `Groq lỗi ${res.status}: ${t.slice(0, 120)}`;
      const fallback = res.status === 401 || res.status === 403 ? 'key' : res.status === 429 || res.status >= 500 ? 'quota' : '';
      return { text: '', error: why, fallback, status: res.status, retryAfter: Number(res.headers.get('retry-after')) || 0 };
    }
    const j = await res.json();
    return { text: (j.text || '').trim() };
  } catch (err) {
    return { text: '', error: 'Không nối được Groq: ' + (err.message || err), fallback: 'quota' };
  }
}

class GroqSTT extends LocalSTT {
  constructor({ apiKey, language = 'en', prompt = '', getLocalHost, rehear = true }) {
    super({ modelDir: null });
    this.getLocalHost = getLocalHost; // trả về bộ nhận giọng trên máy dùng khi Groq hết hạn mức
    this.cooldownUntil = 0;
    this.warned = false;
    this.apiKey = apiKey;
    this.language = (language || 'en').split('-')[0];
    this.prompt = prompt; // thuật ngữ riêng: Whisper dùng để nhận đúng từ lạ
    this.rehear = rehear; // nghe lại cả lượt nói (xem onTurnEnd)
    this.calls = []; // thời điểm các lần gọi Groq trong phút vừa qua
    this.pendingRevise = [];
    this.setLocalMode(false);
    // thay bộ nhận giọng trên máy bằng gọi Groq
    this.host = { ready: true, start: async () => {}, destroy() {}, transcribe: (audio) => this.call(audio) };
  }

  // false = câu chốt nhận bằng Groq (đoạn dài hơn để tiết kiệm hạn mức: gói miễn phí 2000 lượt/ngày), gửi song song tối đa 3 đoạn;
  //         chữ chạy tạm vẫn lấy từ bộ nhận giọng trên máy (Moonshine, 0,1–0,3 s/lượt, không tốn hạn mức Groq) nếu đã nạp xong.
  // true  = nhận giọng trên máy hoàn toàn như bình thường.
  setLocalMode(local) {
    this.localMode = local;
    this.emit('mode', local);
    this.parallelFinals = local ? 1 : 3;
    this.softCutSec = local ? 3 : 4;
    this.maxSegmentSec = local ? 7 : 9;
  }

  // Hết một lượt nói có từ 2 đoạn trở lên: gửi lại CẢ lượt cho Whisper nghe một lần (nghe trọn câu thì đúng hơn nghe từng mẩu 3-4 s),
  // khác bản đã hiện thì phát 'revise' { segs, text } để main.js thay chữ + dịch lại. Bỏ qua khi đang dùng máy dự phòng
  // hoặc phút vừa qua đã gọi Groq nhiều (gói miễn phí giới hạn số lượt mỗi phút).
  async onTurnEnd(turn) {
    if (!this.rehear || this.localMode || Date.now() < this.cooldownUntil) return;
    let items = turn.slice();
    const sec = () => items.reduce((n, it) => n + it.audio.length, 0) / 16000;
    while (items.length > 2 && sec() > MAX_REHEAR_SEC) items.shift();
    if (items.length < 2 || sec() > MAX_REHEAR_SEC) return;
    const now = Date.now();
    this.calls = this.calls.filter((t) => now - t < 60000);
    if (this.calls.length >= MAX_CALLS_PER_MIN) return;
    const gap = new Float32Array(1600); // 0,1 s im lặng giữa các đoạn
    const parts = [];
    for (const it of items) parts.push(it.audio, gap);
    const audio = new Float32Array(parts.reduce((n, p) => n + p.length, 0));
    let o = 0;
    for (const p of parts) {
      audio.set(p, o);
      o += p.length;
    }
    const r = await this.groqCall(audio, false, this.termPrompt('')); // cả lượt đã đủ ngữ cảnh: chỉ nhắc thuật ngữ
    if (!r || r.error || !r.text) return;
    this.pendingRevise.push({ maxSeq: items[items.length - 1].seq, segs: items.map((it) => it.seg), text: cleanText(r.text) });
    this.afterFlush();
  }

  // Phát bản nghe lại sau khi các đoạn của lượt đó đã hiện xong (đúng thứ tự), và chỉ khi khác thật sự
  afterFlush() {
    while (this.pendingRevise.length && this.nextEmit > this.pendingRevise[0].maxSeq) {
      const rv = this.pendingRevise.shift();
      const segs = rv.segs.filter((s) => this.texts.has(s));
      if (!rv.text || !segs.length) continue;
      const old = segs.map((s) => this.texts.get(s)).join(' ');
      if (sameWords(old, rv.text)) continue;
      for (const s of segs.slice(1)) this.texts.delete(s);
      this.texts.set(segs[0], rv.text);
      this.emit('revise', { segs, text: rv.text, old });
    }
  }

  // Lời nhắc cho Whisper: thuật ngữ (từ điển + ghi chú hồ sơ) + câu khách vừa nói trước đó (ngữ cảnh để đoán từ)
  termPrompt(context) {
    const terms = this.prompt ? this.prompt.slice(0, 500) : '';
    const ctx = (context || '').trim().slice(-300);
    return `${terms}${terms && ctx ? ' ' : ''}${ctx}`.trim();
  }

  // Chữ tạm: luôn từ bộ nhận giọng trên máy (chưa nạp xong thì chưa có chữ tạm)
  async interimCall(audio) {
    const host = this.getLocalHost && this.getLocalHost();
    if (!host || !host.ready) return { text: '' };
    return host.transcribe(audio);
  }

  async localCall(audio) {
    try {
      const host = this.getLocalHost();
      if (!host.ready) await host.start();
      return await host.transcribe(audio);
    } catch (err) {
      return { text: '', error: 'Nhận giọng trên máy lỗi: ' + (err.message || err) };
    }
  }

  // Groq hết hạn mức / lỗi key / mất mạng -> tự chuyển sang nhận giọng trên máy (hết hạn mức theo phút thì sau 2 phút thử Groq lại)
  async call(audio) {
    if (Date.now() < this.cooldownUntil) return this.localCall(audio);
    if (this.localMode) this.setLocalMode(false);
    const r = await this.groqCall(audio);
    if (!r.fallback) return r;
    this.cooldownUntil = Date.now() + (r.fallback === 'key' ? 3600e3 * 24 : 120e3);
    this.setLocalMode(true);
    if (!this.warned || r.fallback === 'key') {
      this.warned = true;
      this.emit('error', r.error + ' Đã tự chuyển sang nhận giọng trên máy.');
    }
    return this.localCall(audio);
  }

  async connect() {
    this.resetVad();
    if (!this.apiKey) throw new Error('Chưa nhập Groq API key (bấm ⚙️ Cài đặt).');
    this.emit('status', 'listening');
  }

  // prompt: lời nhắc riêng cho lần gọi này; mặc định = thuật ngữ + chữ khách nói ngay trước đó
  async groqCall(audio, retry = true, prompt) {
    this.calls.push(Date.now());
    const p = prompt !== undefined ? prompt : this.termPrompt(this.recentText);
    const r = await groqTranscribe(this.apiKey, this.language, audio, p);
    if (r.status === 429 && retry) {
      await new Promise((res) => setTimeout(res, Math.min(8, r.retryAfter || 3) * 1000));
      return this.groqCall(audio, false, prompt);
    }
    return r;
  }
}

module.exports = { GroqSTT, wav16k, groqTranscribe };
