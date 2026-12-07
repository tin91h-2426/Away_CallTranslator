// Chạy sau "npm install": thay thư viện ảnh "sharp" bằng bản rỗng (app chỉ cần âm thanh),
// để file exe build trên máy nào cũng chạy được trên Windows/Mac mà không cần binary của sharp.
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const stub = path.join(root, 'stubs', 'sharp');
const targets = [
  path.join(root, 'node_modules', 'sharp'),
  path.join(root, 'node_modules', '@huggingface', 'transformers', 'node_modules', 'sharp'),
];

for (const t of targets) {
  if (!fs.existsSync(path.dirname(t))) continue;
  fs.rmSync(t, { recursive: true, force: true });
  fs.mkdirSync(t, { recursive: true });
  for (const f of fs.readdirSync(stub)) fs.copyFileSync(path.join(stub, f), path.join(t, f));
  console.log('sharp stub ->', path.relative(root, t));
}
