// Chạy một mô hình nhận giọng nói ngay trên máy (không cần mạng, không cần key).
// Dùng được cả trong luồng phụ (stt-worker.js) lẫn chạy thẳng trong tiến trình chính.
//  - 'onnx-community/moonshine-base-ONNX': tiếng Anh, rất nhanh (nghe khách)
//  - 'onnx-community/whisper-small'      : nhiều thứ tiếng, dùng để nghe bạn nói tiếng Việt

const os = require('os');
// Chỉ dùng một nửa số nhân (tối đa 4): chạy hết các nhân thì Teams, chuột và cả máy bị khựng
const THREADS = Math.max(2, Math.min(4, Math.floor((os.cpus().length || 4) / 2)));

function createEngine() {
  let asr = null;
  let opts = {};

  let device = 'cpu';
  let load = null;

  async function loadCpu() {
    const { pipeline } = await import('@huggingface/transformers');
    asr = await pipeline('automatic-speech-recognition', load.modelId, { dtype: 'q8', device: 'cpu', session_options: { intraOpNumThreads: THREADS, interOpNumThreads: 1 } });
    device = 'cpu';
    // Chạy thử 1 lần cho "nóng máy" để câu đầu tiên không bị chậm
    await asr(new Float32Array(16000), opts);
  }

  // gpu = true: thử chạy bằng card đồ hoạ (DirectML, mô hình fp16); lỗi gì cũng quay về CPU như cũ
  async function loadGpu() {
    const { pipeline } = await import('@huggingface/transformers');
    asr = await pipeline('automatic-speech-recognition', load.modelId, { dtype: 'fp16', device: 'dml' });
    await asr(new Float32Array(16000), opts);
    device = 'gpu';
  }

  async function init(modelDir, modelId, options = {}, gpu = false) {
    const { env } = await import('@huggingface/transformers');
    env.allowRemoteModels = false; // chỉ dùng mô hình đóng gói sẵn trong app
    env.localModelPath = modelDir;
    opts = options;
    load = { modelId };
    if (gpu) {
      try {
        await loadGpu();
        return device;
      } catch (err) {
        console.error('Không chạy được bằng card đồ hoạ, dùng CPU:', err);
        asr = null;
      }
    }
    await loadCpu();
    return device;
  }

  async function run(audio) {
    const extra = audio.length > 30 * 16000 ? { chunk_length_s: 30, stride_length_s: 5 } : {};
    const out = await asr(audio, { ...opts, ...extra });
    return (out.text || '').trim();
  }

  async function transcribe(audio) {
    try {
      return await run(audio.slice());
    } catch (err) {
      if (device !== 'gpu') throw err;
      // card đồ hoạ lỗi giữa chừng: quay về CPU rồi thử lại câu này
      console.error('Card đồ hoạ lỗi khi nhận giọng, chuyển sang CPU:', err);
      await loadCpu();
      return run(audio);
    }
  }

  return { init, transcribe, get device() { return device; } };
}

module.exports = { createEngine };
