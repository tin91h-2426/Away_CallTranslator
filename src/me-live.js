// "Tôi nói" nghe trực tiếp: giao diện gửi âm thanh micro mới mỗi 0,25 s (PCM 16 kHz). Ở đây cắt thành đoạn ngắn ngay chỗ bạn
// ngừng một chút (0,3 s) hoặc tối đa ~4 s, nhận giọng từng đoạn ngay khi cắt (Groq Whisper ~0,5 s nếu có key; không có key,
// Groq hết hạn mức hay mất mạng thì Whisper trên máy), ghép chữ theo đúng thứ tự và báo onText(cả câu đến giờ) để dịch tạm.
// Bấm Xong: chỉ còn đoạn cuối phải nghe, không nghe lại cả câu -> chốt gần như ngay.
const { groqTranscribe } = require('./groq-stt');

const SR = 16000;
const FRAME = 480; // 30 ms
const PAUSE_FRAMES = 10; // ngừng 0,3 s thì cắt
const MIN_SEG = 1.2 * SR; // đoạn ngắn hơn chừng này thì chưa cắt ở chỗ ngừng
const MAX_SEG = 4.5 * SR; // dài tới đây thì cắt ở chỗ nhỏ tiếng nhất trong 1,5 s cuối
// Whisper hay "ảo giác" những câu này khi đoạn âm thanh gần như im lặng
const HALLU = /(subscribe|đăng k[ýí] (cho )?kênh|ghiền mì gõ|cảm ơn (các bạn )?đã (theo dõi|xem)|hẹn gặp lại (các bạn )?(trong|ở)|la la school|thanks for watching)/i;

class MeLive {
  constructor({ groqKey, getLocal, onText, onError }) {
    this.groqKey = groqKey || '';
    this.getLocal = getLocal;
    this.onText = onText || (() => {});
    this.onError = onError || (() => {});
    this.cool = 0;
    this.cur = []; // các khung 30 ms của đoạn đang nghe: { a: Float32Array, rms }
    this.curSpeech = 0;
    this.silence = 0;
    this.noise = null;
    this.tail = new Float32Array(0);
    this.seq = 0;
    this.texts = new Map(); // seq -> chữ (đã xong)
    this.pending = new Set();
    this.shown = '';
  }

  push(int16) {
    const f = new Float32Array(this.tail.length + int16.length);
    f.set(this.tail, 0);
    for (let i = 0; i < int16.length; i++) f[this.tail.length + i] = int16[i] / 32768;
    let o = 0;
    for (; o + FRAME <= f.length; o += FRAME) this.frame(f.subarray(o, o + FRAME).slice());
    this.tail = f.slice(o);
  }

  frame(a) {
    let s = 0;
    for (let i = 0; i < a.length; i++) s += a[i] * a[i];
    const rms = Math.sqrt(s / a.length);
    // ồn nền: xuống nhanh, lên rất chậm (không tự leo lên thành tiếng nói)
    this.noise = this.noise == null ? rms : rms < this.noise ? this.noise * 0.8 + rms * 0.2 : this.noise * 0.999 + rms * 0.001;
    const speech = rms > Math.max(0.006, this.noise * 2.5);
    this.cur.push({ a, rms });
    if (speech) {
      this.curSpeech++;
      this.silence = 0;
    } else this.silence++;
    const len = this.cur.length * FRAME;
    if (!this.curSpeech) {
      // chưa nói gì: chỉ giữ 0,3 s im lặng đầu đoạn
      if (this.cur.length > PAUSE_FRAMES) this.cur.shift();
      return;
    }
    if (this.silence >= PAUSE_FRAMES && len >= MIN_SEG) return this.cut(this.cur.length);
    if (len >= MAX_SEG) {
      const from = Math.max(1, this.cur.length - 50);
      let best = this.cur.length;
      for (let i = from; i < this.cur.length; i++) if (this.cur[i].rms < this.cur[best - 1].rms) best = i + 1;
      this.cut(best);
    }
  }

  cut(n) {
    const take = this.cur.slice(0, n);
    const speech = this.curSpeech;
    this.cur = this.cur.slice(n);
    this.curSpeech = this.cur.length ? this.curSpeech : 0;
    if (!this.cur.length) this.silence = 0;
    if (speech < 5) return; // dưới 0,15 s có tiếng: bỏ (tiếng gõ phím, thở...)
    const audio = new Float32Array(take.length * FRAME);
    take.forEach((f, i) => audio.set(f.a, i * FRAME));
    const seq = ++this.seq;
    const p = this.recognize(audio).then((text) => {
      this.texts.set(seq, text);
      this.pending.delete(p);
      this.emit();
    });
    this.pending.add(p);
  }

  // chữ các đoạn đã xong, liền nhau từ đầu (đoạn sau xong trước thì chờ đoạn trước)
  joined() {
    const out = [];
    for (let i = 1; i <= this.seq && this.texts.has(i); i++) if (this.texts.get(i)) out.push(this.texts.get(i));
    return out.join(' ').replace(/\s+/g, ' ').trim();
  }

  emit() {
    const t = this.joined();
    if (t && t !== this.shown) {
      this.shown = t;
      this.onText(t);
    }
  }

  async recognize(audio) {
    const prompt = this.joined().slice(-200);
    let r = null;
    if (this.groqKey && Date.now() > this.cool) {
      r = await groqTranscribe(this.groqKey, 'vi', audio, prompt);
      if (r.fallback) {
        this.cool = Date.now() + (r.fallback === 'key' ? 864e5 : 60e3);
        this.onError(r.error + ' Đang dùng bộ nghe trên máy.');
        r = null;
      }
    }
    if (!r) {
      try {
        const host = this.getLocal();
        if (!host.ready) await host.start();
        r = await host.transcribe(audio);
      } catch (err) {
        r = { text: '', error: err.message || String(err) };
      }
    }
    const t = (r.text || '').replace(/\s+/g, ' ').trim();
    return !t || /^[\W_]+$/.test(t) || HALLU.test(t) ? '' : t;
  }

  // Bấm Xong: nghe nốt đoạn đang dở, chờ các đoạn còn đang nhận, trả cả câu
  async finish() {
    if (this.curSpeech) this.cut(this.cur.length);
    while (this.pending.size) await Promise.all([...this.pending]);
    return this.joined();
  }
}

module.exports = { MeLive };
