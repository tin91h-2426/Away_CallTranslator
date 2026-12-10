// Nhận giọng nói tiếng Anh ngay trên máy.
// - Tự phát hiện lúc khách bắt đầu / ngừng nói (dựa vào độ lớn âm thanh).
// - Trong lúc khách đang nói: nhận dạng tạm để hiện chữ chạy.
// - Khi khách ngừng ~0,45 giây (hoặc nghỉ ngắn sau khi đã nói hơn 3 giây): nhận dạng đoạn đó và phát sự kiện 'utterance',
//   để mỗi lần chỉ dịch một đoạn ngắn và hiện lên ngay.
// Âm thanh vào: PCM 16-bit mono 16 kHz, mỗi gói ~100 ms (từ audio-worklet.js).
const { EventEmitter } = require('events');
const { EngineHost } = require('./engine-host');

const SR = 16000;
const SILENCE_END_MS = 450; // im lặng bao lâu thì coi là hết câu
const SOFT_CUT_SEC = 3; // đã nói quá ngần này giây thì chỉ cần nghỉ rất ngắn là cắt, để dịch từng đoạn ngắn
const SOFT_CUT_SILENCE_MS = 220;
const MAX_SEGMENT_SEC = 7; // nói liền không nghỉ thì cắt ở đây
const MIN_SPEECH_MS = 350; // ngắn hơn thì bỏ (tiếng gõ phím, tiếng động…)
const INTERIM_EVERY_MS = 600; // bao lâu cập nhật chữ chạy một lần (Moonshine trên CPU mất 0,06–0,26 s mỗi lượt)
const PREROLL_CHUNKS = 3; // giữ lại ~300 ms trước khi phát hiện tiếng nói
const TURN_END_MS = 900; // khách im lặng chừng này sau đoạn cuối = hết một lượt nói (lớp con Groq nghe lại cả lượt, xem onTurnEnd)

class LocalSTT extends EventEmitter {
  constructor({ modelDir, gpu }) {
    super();
    this.host = modelDir ? new EngineHost({ modelDir, modelId: 'onnx-community/moonshine-base-ONNX', gpu }) : null;
    this.interimBusy = false;
    this.finalQueue = []; // [{ seg, audio }] chờ nhận dạng
    this.finalsRunning = 0;
    this.parallelFinals = 1; // nhận dạng trên máy: một luồng; Groq (online) gửi song song được
    this.done = new Map(); // thứ tự -> { seg, res } đã nhận dạng xong, chờ phát ra theo đúng thứ tự
    this.finalSeq = 0;
    this.nextEmit = 1;
    this.segNo = 0; // số thứ tự đoạn (đoạn nói đang dở có số this.segNo)
    this.interimEvery = INTERIM_EVERY_MS; // các lớp con (Groq) đổi được
    this.softCutSec = SOFT_CUT_SEC;
    this.maxSegmentSec = MAX_SEGMENT_SEC;
    this.turn = []; // các đoạn đã chốt trong lượt nói hiện tại: { seq, seg, audio }
    this.idleMs = 0;
    this.recentText = ''; // chữ đã nhận gần đây (Whisper dùng làm ngữ cảnh cho đoạn sau)
    this.texts = new Map(); // seg -> chữ đã phát ra (để so với bản nghe lại cả lượt)
    this.resetVad();
  }

  // Lớp con (Groq) dùng: hết một lượt nói (khách im lặng TURN_END_MS sau đoạn cuối)
  onTurnEnd() {}

  get ready() {
    return this.host.ready;
  }

  resetVad() {
    this.noise = 0.003;
    this.speaking = false;
    this.segment = [];
    this.segSamples = 0;
    this.speechMs = 0;
    this.silenceMs = 0;
    this.sinceInterim = 0;
    this.preroll = [];
  }

  // Khởi động bộ nhận dạng (lần đầu mất vài giây để nạp mô hình)
  async connect() {
    this.resetVad();
    if (!this.ready) {
      this.emit('status', 'loading');
      try {
        await this.host.start();
      } catch (err) {
        const msg = 'Không nạp được bộ nhận giọng nói: ' + (err.message || err);
        this.emit('error', msg);
        throw new Error(msg);
      }
    }
    this.emit('status', 'listening');
  }

  transcribe(audio) {
    return this.host.transcribe(audio);
  }

  sendAudio(buf) {
    if (!this.ready) return;
    const chunk = new Int16Array(buf.buffer, buf.byteOffset, Math.floor(buf.byteLength / 2)).slice();
    const ms = (chunk.length / SR) * 1000;

    let sum = 0;
    for (let i = 0; i < chunk.length; i++) {
      const v = chunk[i] / 32768;
      sum += v * v;
    }
    const rms = Math.sqrt(sum / chunk.length);
    const threshold = Math.max(0.008, this.noise * 4);

    if (!this.speaking) {
      // cập nhật mức ồn nền khi không có ai nói: xuống nhanh, lên rất chậm. (Trước đây lên nhanh như xuống, nên các đoạn nói nhỏ/đầu câu
      // dưới ngưỡng bị tính vào "ồn nền", ngưỡng leo dần 0,004 -> 0,018 và cả đoạn khách nói 14 giây bị bỏ qua không nhận dạng.)
      if (rms < this.noise) this.noise = this.noise * 0.7 + rms * 0.3;
      else this.noise = this.noise * 0.997 + Math.min(rms, 0.05) * 0.003;
      this.preroll.push(chunk);
      if (this.preroll.length > PREROLL_CHUNKS) this.preroll.shift();
      this.idleMs += ms;
      if (this.turn.length && this.idleMs >= TURN_END_MS && rms <= threshold) {
        const turn = this.turn;
        this.turn = [];
        this.onTurnEnd(turn);
      }
      if (rms > threshold) {
        this.idleMs = 0;
        this.speaking = true;
        this.segNo++;
        this.segment = [...this.preroll];
        this.segSamples = this.segment.reduce((n, c) => n + c.length, 0);
        this.preroll = [];
        this.speechMs = ms;
        this.silenceMs = 0;
        this.sinceInterim = 0;
      }
      return;
    }

    this.segment.push(chunk);
    this.segSamples += chunk.length;
    this.sinceInterim += ms;
    if (rms > threshold * 0.7) {
      this.speechMs += ms + this.silenceMs;
      this.silenceMs = 0;
    } else {
      this.silenceMs += ms;
    }

    const endSilence = this.segSamples >= this.softCutSec * SR ? SOFT_CUT_SILENCE_MS : SILENCE_END_MS;
    if (this.silenceMs >= endSilence || this.segSamples >= this.maxSegmentSec * SR) {
      this.endSegment();
    } else if (this.sinceInterim >= this.interimEvery && this.canInterim()) {
      this.sinceInterim = 0;
      this.runInterim();
    }
  }

  // Chữ tạm chạy khi rảnh; nhận giọng trên máy chỉ có một luồng nên câu chốt được ưu tiên
  canInterim() {
    return !this.interimBusy && (this.parallelFinals > 1 || (this.finalsRunning === 0 && !this.finalQueue.length));
  }

  // Lớp con (Groq) đổi được: chữ tạm lấy từ bộ nhận giọng trên máy
  interimCall(audio) {
    return this.transcribe(audio);
  }

  merged() {
    const out = new Float32Array(this.segSamples);
    let o = 0;
    for (const c of this.segment) {
      for (let i = 0; i < c.length; i++) out[o++] = c[i] / 32768;
    }
    return out;
  }

  async runInterim() {
    this.interimBusy = true;
    const seg = this.segNo;
    let res;
    try {
      res = await this.interimCall(this.merged());
    } catch {
      res = {};
    }
    this.interimBusy = false;
    // đoạn này chốt rồi (hoặc đã sang đoạn khác) thì bỏ chữ tạm cũ
    const text = cleanText((res && res.text) || '');
    if (this.speaking && this.segNo === seg && text) this.emit('interim', text, seg);
    this.drain();
  }

  endSegment() {
    const keep = this.speechMs >= MIN_SPEECH_MS;
    const audio = keep ? this.merged() : null;
    this.speaking = false;
    this.segment = [];
    this.segSamples = 0;
    this.speechMs = 0;
    this.silenceMs = 0;
    this.idleMs = 0;
    if (audio) {
      const item = { seq: ++this.finalSeq, seg: this.segNo, audio };
      this.finalQueue.push(item);
      this.turn.push(item);
      this.drain();
    } else {
      this.emit('interim', '', this.segNo);
    }
  }

  // Nhận dạng các đoạn đã chốt (song song tới parallelFinals đoạn), phát 'utterance' theo đúng thứ tự nói
  drain() {
    while (this.finalsRunning < this.parallelFinals && this.finalQueue.length && this.ready && !(this.parallelFinals === 1 && this.interimBusy)) {
      const item = this.finalQueue.shift();
      this.finalsRunning++;
      Promise.resolve()
        .then(() => this.transcribe(item.audio))
        .catch((err) => ({ error: err.message || String(err) }))
        .then((res) => {
          this.finalsRunning--;
          this.done.set(item.seq, { seg: item.seg, res: res || {} });
          this.flush();
          this.drain();
        });
    }
  }

  flush() {
    while (this.done.has(this.nextEmit)) {
      const { seg, res } = this.done.get(this.nextEmit);
      this.done.delete(this.nextEmit++);
      if (res.error) this.emit('error', 'Nhận giọng nói lỗi: ' + res.error);
      const text = cleanText(res.text || '');
      if (!this.speaking) this.emit('interim', '', seg);
      if (text) {
        this.texts.set(seg, text);
        if (this.texts.size > 200) this.texts.delete(this.texts.keys().next().value);
        this.recentText = (this.recentText + ' ' + text).slice(-400);
        this.emit('utterance', text, seg);
      }
    }
    this.afterFlush();
  }

  afterFlush() {}

  // Dừng nghe: nhận dạng nốt câu đang dở, giữ mô hình trong bộ nhớ để lần sau bật nhanh
  close() {
    if (this.speaking) this.endSegment();
    this.turn = [];
    this.emit('status', 'stopped');
  }

  destroy() {
    this.host.destroy();
  }
}

// Bỏ các kết quả rác hay gặp khi chỉ có tiếng động
function cleanText(t) {
  const s = t.replace(/\s+/g, ' ').trim();
  if (!s || /^[\W_]+$/.test(s)) return '';
  // lặp một cụm từ nhiều lần liền nhau -> mô hình "ảo giác"
  const words = s.split(' ');
  if (words.length >= 6 && new Set(words.map((w) => w.toLowerCase())).size <= 2) return '';
  return s;
}

module.exports = { LocalSTT, cleanText };
