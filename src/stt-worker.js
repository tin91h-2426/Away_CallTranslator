// Luồng phụ chạy bộ nhận giọng nói, để giao diện không bị khựng khi đang nhận dạng.
const { parentPort, workerData } = require('worker_threads');
const path = require('path');
const { createEngine } = require(path.join(workerData.srcDir, 'stt-engine.js'));

const engine = createEngine();
const ready = engine.init(workerData.modelDir, workerData.modelId, workerData.options);

parentPort.on('message', async ({ id, audio }) => {
  try {
    await ready;
    parentPort.postMessage({ id, text: await engine.transcribe(audio) });
  } catch (err) {
    parentPort.postMessage({ id, error: err.message || String(err) });
  }
});

ready
  .then(() => parentPort.postMessage({ ready: true }))
  .catch((err) => parentPort.postMessage({ fatal: err.message || String(err) }));
