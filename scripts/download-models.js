// Tải các mô hình nhận giọng nói (chạy trên máy) từ Hugging Face vào thư mục models/.
// Chạy 1 lần trước khi build: npm run models
const fs = require('fs');
const path = require('path');
const https = require('https');

const MODELS = {
  'onnx-community/moonshine-base-ONNX': [
    'config.json',
    'generation_config.json',
    'preprocessor_config.json',
    'tokenizer.json',
    'tokenizer_config.json',
    'special_tokens_map.json',
    'onnx/encoder_model_quantized.onnx',
    'onnx/decoder_model_merged_quantized.onnx',
    // bản fp16 cho card đồ hoạ (DirectML)
    'onnx/encoder_model_fp16.onnx',
    'onnx/decoder_model_merged_fp16.onnx',
  ],
  'onnx-community/whisper-small': [
    'config.json',
    'generation_config.json',
    'preprocessor_config.json',
    'tokenizer.json',
    'tokenizer_config.json',
    'special_tokens_map.json',
    'added_tokens.json',
    'normalizer.json',
    'onnx/encoder_model_quantized.onnx',
    'onnx/decoder_model_merged_quantized.onnx',
  ],
};

function download(url, dest, redirects = 0) {
  return new Promise((resolve, reject) => {
    https
      .get(url, { headers: { 'User-Agent': 'call-translator-build' } }, (res) => {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && redirects < 10) {
          res.resume();
          return resolve(download(new URL(res.headers.location, url).toString(), dest, redirects + 1));
        }
        if (res.statusCode !== 200) {
          res.resume();
          return reject(new Error(`HTTP ${res.statusCode} ${url}`));
        }
        const tmp = dest + '.part';
        const out = fs.createWriteStream(tmp);
        res.pipe(out);
        out.on('finish', () => out.close(() => (fs.renameSync(tmp, dest), resolve())));
        out.on('error', reject);
      })
      .on('error', reject);
  });
}

(async () => {
  const root = path.join(__dirname, '..', 'models');
  for (const [repo, files] of Object.entries(MODELS)) {
    for (const f of files) {
      const dest = path.join(root, repo, f);
      if (fs.existsSync(dest) && fs.statSync(dest).size > 0) continue;
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      process.stdout.write(`tải ${repo}/${f} … `);
      await download(`https://huggingface.co/${repo}/resolve/main/${f}`, dest);
      console.log(`${(fs.statSync(dest).size / 1e6).toFixed(1)} MB`);
    }
  }
  console.log('Mô hình đã sẵn sàng trong', root);
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
