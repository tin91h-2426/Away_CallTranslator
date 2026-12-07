// Chạy một mô hình nhận giọng nói ngay trên máy (không cần mạng, không cần key).
// Dùng được cả trong luồng phụ (stt-worker.js) lẫn chạy thẳng trong tiến trình chính.
//  - 'onnx-community/moonshine-base-ONNX': tiếng Anh, rất nhanh (nghe khách)
//  - 'onnx-community/whisper-small'      : nhiều thứ tiếng, dùng để nghe bạn nói tiếng Việt

function createEngine() {
  let asr = null;
  let opts = {};

  async function init(modelDir, modelId, options = {}) {
    const { pipeline, env } = await import('@huggingface/transformers');
    env.allowRemoteModels = false; // chỉ dùng mô hình đóng gói sẵn trong app
    env.localModelPath = modelDir;
    opts = options;
    asr = await pipeline('automatic-speech-recognition', modelId, { dtype: 'q8', device: 'cpu' });
    // Chạy thử 1 lần cho "nóng máy" để câu đầu tiên không bị chậm
    await asr(new Float32Array(16000), opts);
  }

  async function transcribe(audio) {
    const extra = audio.length > 30 * 16000 ? { chunk_length_s: 30, stride_length_s: 5 } : {};
    const out = await asr(audio, { ...opts, ...extra });
    return (out.text || '').trim();
  }

  return { init, transcribe };
}

module.exports = { createEngine };
