// Dịch tạm câu khách khi họ còn đang nói ("dịch live").
// - Chữ tạm (tiếng Anh) hiện ngay mỗi lần bộ nhận giọng có chữ mới (~0,6 s một lần).
// - Bản dịch tạm: mỗi khi chữ tạm có thêm ≥ 2 từ thì gửi dịch lại cả đoạn đang nói. Cho chạy chồng tối đa 2 lượt
//   (lượt sau bắt đầu ít nhất 0,4 s sau lượt trước), để không phải ngồi chờ lượt trước xong (model ra chữ đầu mất ~0,8 s).
//   Lượt mới hơn dài bằng bản đang hiện (hoặc đã xong) thì thay vào và huỷ các lượt cũ hơn; chữ của lượt cũ về muộn thì bỏ.
// - Đoạn đã chốt: bản dịch tạm của đoạn đó vẫn giữ trên màn hình tới khi bản dịch chốt bắt đầu hiện (không bị trống ở giữa).
// seg: số thứ tự đoạn do bộ nhận giọng gửi kèm (Deepgram không gửi: coi như một đoạn chung).
const MIN_WORDS = 3;
const MIN_NEW_WORDS = 2;
const MAX_JOBS = 2;
const STAGGER_MS = 400;

const countWords = (s) => (s || '').split(/\s+/).filter(Boolean).length;

class LiveClient {
  constructor({ assistant, send, enabled = true }) {
    this.assistant = assistant;
    this.send = send;
    this.enabled = enabled;
    this.latest = null; // { text, seg } chữ tạm mới nhất
    this.jobs = []; // các lượt dịch đang chạy { seq, seg, at, handle }
    this.seq = 0;
    this.shownJob = 0; // seq của lượt đang hiện trên màn hình
    this.last = { seg: null, words: 0 }; // lần dịch gần nhất đã gửi đi
    this.shownSeg = undefined; // dòng bản dịch tạm đang thuộc đoạn nào
    this.shownText = ''; // bản dịch tạm đang hiện
    this.closed = new Set(); // các đoạn đã có bản dịch chốt hiện ra: bỏ mọi bản dịch tạm muộn của chúng
    this.timer = null;
  }

  interim(text, seg) {
    this.send('transcript:interim', text || '');
    const t = (text || '').trim();
    if (!t) return;
    this.latest = { text: t, seg };
    this.pump();
  }

  pump() {
    if (!this.enabled || !this.latest || !this.assistant) return;
    const { text, seg } = this.latest;
    if (this.closed.has(seg)) return;
    const words = countWords(text);
    if (words < MIN_WORDS) return;
    if (seg === this.last.seg && words < this.last.words + MIN_NEW_WORDS) return;
    if (this.jobs.length >= MAX_JOBS) return;
    const newest = this.jobs[this.jobs.length - 1];
    if (newest) {
      const wait = newest.at + STAGGER_MS - Date.now();
      if (wait > 0) {
        if (!this.timer) this.timer = setTimeout(() => ((this.timer = null), this.pump()), wait);
        return;
      }
    }
    this.last = { seg, words };
    const job = { seq: ++this.seq, seg, at: Date.now(), handle: null, vi: '' };
    this.jobs.push(job);
    job.handle = this.assistant.translateClientLive(
      text,
      (vi) => {
        job.vi = vi;
        this.show(job, false);
      },
      () => {
        const alive = this.jobs.includes(job);
        this.jobs = this.jobs.filter((x) => x !== job);
        if (alive) this.show(job, true);
        this.pump();
      },
    );
  }

  // Hiện bản dịch của một lượt. Lượt mới hơn của CÙNG đoạn chỉ thay lượt đang hiện khi đã dài bằng nó (hoặc đã dịch xong),
  // để dòng dịch không bị co lại về vài chữ đầu rồi mới dài ra (nhấp nháy).
  show(job, finished) {
    if (!job.vi || job.seq < this.shownJob || this.closed.has(job.seg)) return;
    if (job.seq > this.shownJob) {
      const sameSeg = this.shownSeg === job.seg;
      if (sameSeg && !finished && job.vi.length < this.shownText.length) return;
      this.shownJob = job.seq;
      for (const j of this.jobs.filter((x) => x.seq < job.seq)) this.abortJob(j); // lượt cũ hơn không cần nữa
    }
    this.shownSeg = job.seg;
    this.shownText = job.vi;
    this.send('translation:interim', job.vi);
  }

  abortJob(job) {
    this.jobs = this.jobs.filter((x) => x !== job);
    try {
      job.handle && job.handle.abort();
    } catch {}
  }

  // Đoạn seg vừa chốt (câu chốt đã gửi đi dịch). Các lượt dịch tạm của chính đoạn đó không cần nữa.
  final(seg) {
    if (seg === undefined) this.last = { seg: null, words: 0 }; // Deepgram: đoạn sau bắt đầu lại từ đầu
    if (this.latest && this.latest.seg === seg) this.latest = null;
    for (const j of this.jobs.filter((x) => x.seg === seg)) this.abortJob(j);
    this.pump();
  }

  // Bản dịch chốt của đoạn seg đã bắt đầu hiện: xoá bản dịch tạm nếu nó đang là của đoạn này
  finalShown(seg) {
    if (seg !== undefined) this.closed.add(seg);
    if (this.closed.size > 50) this.closed.delete(this.closed.values().next().value);
    if (this.shownSeg === seg) {
      this.shownSeg = undefined;
      this.shownText = '';
      this.send('translation:interim', '');
    }
  }

  stop() {
    clearTimeout(this.timer);
    this.timer = null;
    for (const j of [...this.jobs]) this.abortJob(j);
    this.latest = null;
    this.last = { seg: null, words: 0 };
    this.shownSeg = undefined;
    this.shownText = '';
    this.closed.clear();
    this.send('translation:interim', '');
  }
}

module.exports = { LiveClient };
