// Quản lý một mô hình nhận giọng nói: ưu tiên chạy ở luồng phụ, nếu máy không cho
// (vd. lỗi đường dẫn viết tắt C:\Users\NGUYEN~1.ABC) thì tự chạy thẳng trong tiến trình chính.
const { Worker } = require('worker_threads');
const path = require('path');
const fs = require('fs');

// Đổi đường dẫn viết tắt kiểu Windows cũ sang đường dẫn đầy đủ
function realDir(p) {
  try {
    return fs.realpathSync.native(p);
  } catch {
    return p;
  }
}

class EngineHost {
  constructor({ modelDir, modelId, options, gpu }) {
    this.gpu = !!gpu;
    this.device = 'cpu';
    this.modelDir = modelDir;
    this.modelId = modelId;
    this.options = options || {};
    this.worker = null;
    this.engine = null;
    this.ready = false;
    this.starting = null;
    this.reqId = 0;
    this.pending = new Map();
  }

  // Gọi nhiều lần cũng chỉ nạp mô hình 1 lần
  start() {
    if (this.ready) return Promise.resolve();
    if (!this.starting) {
      this.starting = this.doStart().finally(() => {
        this.starting = null;
      });
    }
    return this.starting;
  }

  async doStart() {
    const srcDir = realDir(__dirname);
    const modelDir = realDir(this.modelDir);
    try {
      await this.startWorker(srcDir, modelDir);
    } catch (err) {
      console.error('Worker không chạy được, chuyển sang chạy trực tiếp:', err);
      if (this.worker) this.worker.terminate();
      this.worker = null;
      const { createEngine } = require(path.join(srcDir, 'stt-engine.js'));
      this.engine = createEngine();
      this.device = await this.engine.init(modelDir, this.modelId, this.options, this.gpu);
    }
    this.ready = true;
  }

  startWorker(srcDir, modelDir) {
    return new Promise((resolve, reject) => {
      const worker = new Worker(path.join(srcDir, 'stt-worker.js'), {
        workerData: { srcDir, modelDir, modelId: this.modelId, options: this.options, gpu: this.gpu },
      });
      this.worker = worker;
      let started = false;
      worker.on('message', (msg) => {
        if (msg.ready) {
          started = true;
          this.device = msg.device || 'cpu';
          resolve();
        } else if (msg.fatal) {
          reject(new Error(msg.fatal));
        } else {
          const cb = this.pending.get(msg.id);
          this.pending.delete(msg.id);
          if (cb) cb(msg);
        }
      });
      worker.on('error', (err) => {
        if (!started) reject(err);
        else console.error('Lỗi luồng nhận giọng nói:', err);
      });
      worker.on('exit', () => {
        if (this.worker === worker) {
          this.worker = null;
          this.ready = false;
          for (const cb of this.pending.values()) cb({ error: 'bộ nhận giọng nói đã dừng' });
          this.pending.clear();
        }
        if (!started) reject(new Error('worker thoát khi đang khởi động'));
      });
    });
  }

  // Trả về { text } hoặc { error }
  async transcribe(audio) {
    if (!this.ready) return { error: 'bộ nhận giọng nói chưa sẵn sàng' };
    if (this.worker) {
      return new Promise((resolve) => {
        const id = ++this.reqId;
        this.pending.set(id, resolve);
        this.worker.postMessage({ id, audio }, [audio.buffer]);
      });
    }
    try {
      return { text: await this.engine.transcribe(audio) };
    } catch (err) {
      return { error: err.message || String(err) };
    }
  }

  destroy() {
    const w = this.worker;
    this.worker = null;
    this.ready = false;
    if (w) w.terminate();
  }
}

module.exports = { EngineHost, realDir };
