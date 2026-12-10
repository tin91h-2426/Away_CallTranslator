// Nhận giọng nói tiếng Anh bằng Groq (Whisper-large-v3-turbo online, có gói miễn phí): nhanh và chính xác hơn mô hình chạy trên máy.
// Dùng lại cách cắt đoạn của LocalSTT; chỉ khác chỗ nhận dạng là gửi đoạn âm thanh (WAV 16 kHz) lên Groq.
// Gói miễn phí giới hạn số yêu cầu (2000 lượt/ngày) nên: chữ chạy tạm lấy từ bộ nhận giọng trên máy, chỉ câu chốt mới gửi Groq,
// đoạn cắt dài hơn một chút, bị chặn thì tự thử lại một lần.
const { LocalSTT } = require('./local-stt');

const URL = 'https://api.groq.com/openai/v1/audio/transcriptions';
const MODEL = 'whisper-large-v3-turbo';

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

class GroqSTT extends LocalSTT {
  constructor({ apiKey, language = 'en', prompt = '', getLocalHost }) {
    super({ modelDir: null });
    this.getLocalHost = getLocalHost; // trả về bộ nhận giọng trên máy dùng khi Groq hết hạn mức
    this.cooldownUntil = 0;
    this.warned = false;
    this.apiKey = apiKey;
    this.language = (language || 'en').split('-')[0];
    this.prompt = prompt; // thuật ngữ riêng: Whisper dùng để nhận đúng từ lạ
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

  async groqCall(audio, retry = true) {
    try {
      const form = new FormData();
      form.append('file', new Blob([wav16k(audio)], { type: 'audio/wav' }), 'a.wav');
      form.append('model', MODEL);
      form.append('language', this.language);
      form.append('temperature', '0');
      form.append('response_format', 'json');
      if (this.prompt) form.append('prompt', this.prompt.slice(0, 600));
      const res = await fetch(URL, { method: 'POST', headers: { Authorization: `Bearer ${this.apiKey}` }, body: form });
      if (res.status === 429 && retry) {
        const wait = Math.min(8, Number(res.headers.get('retry-after')) || 3);
        await new Promise((r) => setTimeout(r, wait * 1000));
        return this.groqCall(audio, false);
      }
      if (!res.ok) {
        const t = await res.text().catch(() => '');
        const why = res.status === 401 ? 'Groq API key không hợp lệ.' : res.status === 429 ? 'Groq hết hạn mức miễn phí.' : `Groq lỗi ${res.status}: ${t.slice(0, 120)}`;
        const fallback = res.status === 401 || res.status === 403 ? 'key' : res.status === 429 || res.status >= 500 ? 'quota' : '';
        return { text: '', error: why, fallback };
      }
      const j = await res.json();
      return { text: (j.text || '').trim() };
    } catch (err) {
      return { text: '', error: 'Không nối được Groq: ' + (err.message || err), fallback: 'quota' };
    }
  }
}

module.exports = { GroqSTT, wav16k };
