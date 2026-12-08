// Nhận giọng nói tiếng Anh bằng Groq (Whisper-large-v3-turbo online, có gói miễn phí): nhanh và chính xác hơn mô hình chạy trên máy.
// Dùng lại cách cắt đoạn của LocalSTT; chỉ khác chỗ nhận dạng là gửi đoạn âm thanh (WAV 16 kHz) lên Groq.
// Gói miễn phí giới hạn số yêu cầu mỗi phút nên: không có chữ chạy tạm, đoạn cắt dài hơn một chút, bị chặn thì tự thử lại một lần.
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
  constructor({ apiKey, language = 'en', prompt = '' }) {
    super({ modelDir: null });
    this.apiKey = apiKey;
    this.language = (language || 'en').split('-')[0];
    this.prompt = prompt; // thuật ngữ riêng: Whisper dùng để nhận đúng từ lạ
    this.interimEvery = Infinity; // không gọi nhận giọng tạm: tiết kiệm hạn mức
    this.softCutSec = 4;
    this.maxSegmentSec = 9;
    // thay bộ nhận giọng trên máy bằng gọi Groq
    this.host = { ready: true, start: async () => {}, destroy() {}, transcribe: (audio) => this.call(audio) };
  }

  async connect() {
    this.resetVad();
    if (!this.apiKey) throw new Error('Chưa nhập Groq API key (bấm ⚙️ Cài đặt).');
    this.emit('status', 'listening');
  }

  async call(audio, retry = true) {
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
        return this.call(audio, false);
      }
      if (!res.ok) {
        const t = await res.text().catch(() => '');
        const why = res.status === 401 ? 'Groq API key không hợp lệ.' : res.status === 429 ? 'Groq hết hạn mức miễn phí, chờ một lúc hoặc đổi sang chạy trên máy.' : `Groq lỗi ${res.status}: ${t.slice(0, 120)}`;
        return { text: '', error: why };
      }
      const j = await res.json();
      return { text: (j.text || '').trim() };
    } catch (err) {
      return { text: '', error: 'Không nối được Groq: ' + (err.message || err) };
    }
  }
}

module.exports = { GroqSTT, wav16k };
