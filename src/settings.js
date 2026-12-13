// Lưu cài đặt vào thư mục dữ liệu của app. API key được mã hoá bằng
// safeStorage (Windows DPAPI / macOS Keychain) nếu máy hỗ trợ.
const { app, safeStorage } = require('electron');
const fs = require('fs');
const path = require('path');

const DEFAULTS = {
  deepgramKey: '',
  groqKey: '',
  anthropicKey: '',
  aiProvider: 'auto', // 'auto' (khuyên dùng): Claude → Groq → Gemini, bên nào hết hạn mức/quá tải thì chuyển bên sau | 'anthropic' | 'groq' | 'gemini'
  groqModel: 'openai/gpt-oss-120b', // model Groq cho gợi ý trả lời / biên bản / hỏi tài liệu
  groqTranslateModel: 'openai/gpt-oss-120b', // model Groq cho dịch nhanh
  geminiKey: '',
  geminiModel: 'gemini-flash-latest', // Google Gemini (gói miễn phí) cho gợi ý / biên bản / hỏi tài liệu
  geminiTranslateModel: 'gemini-flash-lite-latest', // Gemini cho dịch nhanh
  azureKey: '', // Azure Speech: đọc bản dịch bằng giọng vi-VN-HoaiMyNeural (nút 🔈 Nghe dịch)
  azureRegion: 'southeastasia', // vùng của tài nguyên Speech trên Azure
  model: 'claude-opus-5-5',
  recDir: '', // thư mục lưu bản ghi màn hình (trống = Videos\BSTcall)
  pinned: false, // ghim luôn nổi trên cùng: mặc định tắt, cửa sổ hoạt động như app bình thường
  translateModel: 'claude-haiku-5-5', // dịch câu khách nói: model nhanh
  sttLanguage: 'en',
  sttEngine: 'auto', // 'local' = chạy trên máy (miễn phí) | 'groq' = Groq online (có gói miễn phí) | 'deepgram' = dịch vụ online
  context: '',
  glossary: '', // thuật ngữ riêng: mỗi dòng "term" hoặc "term = nghĩa tiếng Việt"
  useGpu: true, // nhận giọng bằng card đồ hoạ rời nếu máy có (NVIDIA/AMD/Intel Arc), không thì CPU
  sttAutoMigrated: false,
  gpuState: 'auto', // 'auto' | 'trying' (đang thử, nếu app sập giữa chừng thì lần sau thành 'bad') | 'ok' | 'bad'
  liveClient: true, // dịch tạm câu khách khi họ còn đang nói
  useDocs: false, // gửi nội dung thư mục tài liệu dự án cho AI (tắt = chỉ gửi ghi chú, đỡ tốn token). Mỗi lần mở app main.js đặt lại về false
  profiles: [], // [{ id, name, notes, folders: [] }] hồ sơ dự án / khách hàng
  activeProfile: '',
};

const SECRET_FIELDS = ['deepgramKey', 'groqKey', 'anthropicKey', 'geminiKey', 'azureKey'];

function file() {
  return path.join(app.getPath('userData'), 'settings.json');
}

function encrypt(value) {
  if (!value) return '';
  if (safeStorage.isEncryptionAvailable()) {
    return 'enc:' + safeStorage.encryptString(value).toString('base64');
  }
  return 'raw:' + value;
}

function decrypt(value) {
  if (!value) return '';
  if (value.startsWith('enc:')) {
    try {
      return safeStorage.decryptString(Buffer.from(value.slice(4), 'base64'));
    } catch {
      return '';
    }
  }
  if (value.startsWith('raw:')) return value.slice(4);
  return '';
}

function readStored() {
  try {
    const s = { ...DEFAULTS, ...JSON.parse(fs.readFileSync(file(), 'utf8')) };
    // một lần: đưa người dùng cũ (đang để 'local') sang chế độ tự động
    if (!s.sttAutoMigrated) {
      if (s.sttEngine === 'local') s.sttEngine = 'auto';
      s.sttAutoMigrated = true;
      try {
        fs.writeFileSync(file(), JSON.stringify(s, null, 2));
      } catch {}
    }
    return s;
  } catch {
    return { ...DEFAULTS };
  }
}

function getFull() {
  const s = readStored();
  for (const f of SECRET_FIELDS) s[f] = decrypt(s[f]);
  return s;
}

// Gửi cho giao diện: không trả key thật, chỉ báo đã có hay chưa
function getPublic() {
  const s = getFull();
  const out = { ...s };
  for (const f of SECRET_FIELDS) {
    out[f] = '';
    out[f + 'Set'] = !!s[f];
  }
  return out;
}

function save(data) {
  const stored = readStored();
  for (const key of Object.keys(DEFAULTS)) {
    if (!(key in data)) continue;
    if (SECRET_FIELDS.includes(key)) {
      // Ô để trống = giữ key cũ
      if (data[key]) stored[key] = encrypt(String(data[key]).trim());
    } else {
      stored[key] = data[key];
    }
  }
  fs.mkdirSync(path.dirname(file()), { recursive: true });
  fs.writeFileSync(file(), JSON.stringify(stored, null, 2));
  return getPublic();
}

module.exports = { getFull, getPublic, save };
