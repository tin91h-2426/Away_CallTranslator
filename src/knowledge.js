// Đọc tài liệu dự án trên máy (PDF, Word, Excel, CSV, txt, md, email .msg/.eml,
// bảng thống kê Revit xuất ra) thành văn bản để gửi kèm cho Claude khi gợi ý trả lời.
// - Đọc một lần rồi nhớ: chữ của từng file lưu vào cacheFile (theo đường dẫn + kích thước + ngày sửa);
//   lần sau chỉ đọc lại file mới hoặc đã sửa.
// - Tài liệu ít (<= FULL_SEND_CHARS) thì gửi hết như cũ; nhiều thì cắt thành đoạn nhỏ, mỗi lần gọi AI
//   chỉ gửi các đoạn liên quan nhất tới câu đang nói/hỏi (tìm theo từ khoá, BM25), tốn ít token hơn nhiều.
const fs = require('fs');
const path = require('path');

const MAX_TOTAL_CHARS = 3_000_000; // giới hạn kho tài liệu của một hồ sơ (không gửi hết, chỉ gửi đoạn liên quan)
const MAX_FILE_CHARS = 300_000; // 1 file quá dài thì chỉ lấy phần đầu
const FULL_SEND_CHARS = 24_000; // tổng tài liệu nhỏ hơn mức này (~7k token) thì gửi hết như trước
const CHUNK_CHARS = 1200; // mỗi đoạn tài liệu
const CACHE_VERSION = 1;
const MAX_FILE_BYTES = 40 * 1024 * 1024; // bỏ qua file > 40 MB
const MAX_FILES_SCANNED = 3000;
// Chỉ đọc thư mục đã chọn + 1 lớp thư mục con (không đọc sâu hơn): thư mục dự án thường có rất nhiều lớp con
// (bản cũ, backup, file gửi đi…), đọc hết thì tốn thời gian và tốn token.
const MAX_DEPTH = 1;

const TEXT_EXT = new Set(['.txt', '.md', '.csv', '.tsv', '.json', '.log']);
const SUPPORTED = new Set([...TEXT_EXT, '.pdf', '.docx', '.xlsx', '.xlsm', '.msg', '.eml']);
const SKIP_DIRS = new Set(['node_modules', '.git', '$recycle.bin', 'backup', 'backups', 'revit_temp']);

// Liệt kê file được hỗ trợ trong các thư mục, mới sửa gần đây xếp trước
function listFiles(folders) {
  const out = [];
  const seen = new Set();
  const walk = (dir, depth) => {
    if (depth > MAX_DEPTH || out.length >= MAX_FILES_SCANNED) return;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (out.length >= MAX_FILES_SCANNED) return;
      const full = path.join(dir, e.name);
      if (e.name.startsWith('.') || e.name.startsWith('~$')) continue;
      if (e.isDirectory()) {
        if (!SKIP_DIRS.has(e.name.toLowerCase())) walk(full, depth + 1);
      } else if (e.isFile() && SUPPORTED.has(path.extname(e.name).toLowerCase())) {
        if (seen.has(full)) continue;
        seen.add(full);
        try {
          const st = fs.statSync(full);
          out.push({ path: full, root: dir, size: st.size, mtime: st.mtimeMs });
        } catch {}
      }
    }
  };
  for (const f of folders) walk(f, 0);
  out.sort((a, b) => b.mtime - a.mtime);
  return out;
}

async function extractText(file) {
  const ext = path.extname(file).toLowerCase();
  if (TEXT_EXT.has(ext)) return fs.readFileSync(file, 'utf8');

  if (ext === '.docx') {
    const mammoth = require('mammoth');
    const r = await mammoth.extractRawText({ path: file });
    return r.value;
  }

  if (ext === '.xlsx' || ext === '.xlsm') {
    const ExcelJS = require('exceljs');
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.readFile(file);
    const parts = [];
    wb.eachSheet((ws) => {
      const rows = [];
      ws.eachRow({ includeEmpty: false }, (row) => {
        const cells = [];
        row.eachCell({ includeEmpty: true }, (c) => cells.push(cellText(c.value)));
        if (cells.some((x) => x !== '')) rows.push(cells.join('\t'));
      });
      if (rows.length) parts.push(`## Sheet: ${ws.name}\n${rows.join('\n')}`);
    });
    return parts.join('\n\n');
  }

  if (ext === '.pdf') {
    const { getDocumentProxy, extractText: pdfText } = await import('unpdf');
    const pdf = await getDocumentProxy(new Uint8Array(fs.readFileSync(file)));
    const { text } = await pdfText(pdf, { mergePages: true });
    return text;
  }

  if (ext === '.msg') {
    const MsgReader = require('@kenjiuno/msgreader').default;
    const buf = fs.readFileSync(file);
    const d = new MsgReader(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength)).getFileData();
    const to = (d.recipients || []).map((r) => r.name || r.email).filter(Boolean).join(', ');
    return [
      `From: ${d.senderName || ''} ${d.senderEmail ? `<${d.senderEmail}>` : ''}`,
      to ? `To: ${to}` : '',
      d.messageDeliveryTime || d.clientSubmitTime ? `Date: ${d.messageDeliveryTime || d.clientSubmitTime}` : '',
      `Subject: ${d.subject || ''}`,
      '',
      d.body || '',
    ]
      .filter((l) => l !== null)
      .join('\n');
  }

  if (ext === '.eml') {
    const raw = fs.readFileSync(file, 'utf8');
    const [head, ...rest] = raw.split(/\r?\n\r?\n/);
    const keep = head
      .split(/\r?\n/)
      .filter((l) => /^(from|to|date|subject):/i.test(l))
      .join('\n');
    // bỏ phần HTML / mã hoá base64 cho gọn
    const body = rest
      .join('\n\n')
      .replace(/<[^>]+>/g, ' ')
      .replace(/^[A-Za-z0-9+/=]{60,}$/gm, '');
    return `${keep}\n\n${body}`;
  }
  return '';
}

function cellText(v) {
  if (v === null || v === undefined) return '';
  if (v instanceof Date) return v.toISOString().slice(0, 10);
  if (typeof v === 'object') {
    if ('result' in v) return cellText(v.result); // công thức
    if ('text' in v) return String(v.text); // link
    if (v.richText) return v.richText.map((r) => r.text).join('');
    return '';
  }
  return String(v);
}

function tidy(text) {
  return text
    .replace(/\r/g, '')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/[ \t]{3,}/g, '  ')
    .trim();
}

function readCache(cacheFile) {
  try {
    const c = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
    if (c && c.version === CACHE_VERSION && c.files) return c;
  } catch {}
  return { version: CACHE_VERSION, files: {} };
}

function writeCache(cacheFile, cache) {
  try {
    fs.mkdirSync(path.dirname(cacheFile), { recursive: true });
    const tmp = cacheFile + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(cache));
    fs.renameSync(tmp, cacheFile);
  } catch {}
}

// Đọc tất cả thư mục của một hồ sơ. Trả về văn bản đã ghép, các đoạn để tìm, và thống kê để hiện cho người dùng.
// cacheFile: nơi lưu chữ đã đọc của từng file; file không đổi (cùng kích thước + ngày sửa) thì không đọc lại.
async function loadKnowledge(folders, onProgress = () => {}, { cacheFile } = {}) {
  const live = folders.filter((f) => fs.existsSync(f));
  const files = listFiles(live);
  const cache = cacheFile ? readCache(cacheFile) : { files: {} };
  const seen = new Set();
  let fromCache = 0;
  let readNow = 0;
  const used = [];
  const skipped = [];
  const chunks = [];
  let total = 0;
  let text = '';
  for (let i = 0; i < files.length; i++) {
    const f = files[i];
    const rel = relName(f.path, folders);
    seen.add(f.path);
    onProgress({ done: i, total: files.length, file: rel });
    if (total >= MAX_TOTAL_CHARS) {
      skipped.push({ file: rel, reason: 'vượt giới hạn dung lượng' });
      continue;
    }
    if (f.size > MAX_FILE_BYTES) {
      skipped.push({ file: rel, reason: 'file quá lớn' });
      continue;
    }
    let t = '';
    const hit = cache.files[f.path];
    if (hit && hit.size === f.size && hit.mtime === f.mtime) {
      t = hit.text;
      fromCache++;
    } else {
      try {
        t = tidy(await extractText(f.path));
      } catch (err) {
        skipped.push({ file: rel, reason: 'không đọc được: ' + (err.message || err).slice(0, 80) });
        continue;
      }
      if (t.length > MAX_FILE_CHARS) t = t.slice(0, MAX_FILE_CHARS + 1); // +1 để còn biết là đã cắt
      cache.files[f.path] = { size: f.size, mtime: f.mtime, text: t };
      readNow++;
    }
    if (!t) {
      skipped.push({ file: rel, reason: 'không có chữ (có thể là PDF dạng ảnh scan)' });
      continue;
    }
    let cut = false;
    if (t.length > MAX_FILE_CHARS) {
      t = t.slice(0, MAX_FILE_CHARS);
      cut = true;
    }
    if (total + t.length > MAX_TOTAL_CHARS) {
      t = t.slice(0, MAX_TOTAL_CHARS - total);
      cut = true;
    }
    const date = new Date(f.mtime).toISOString().slice(0, 10);
    text += `\n\n<file name="${rel}" modified="${date}"${cut ? ' truncated="true"' : ''}>\n${t}\n</file>`;
    for (const c of chunkText(t)) chunks.push({ file: rel, date, ...c });
    total += t.length;
    used.push({ file: rel, chars: t.length, cut });
  }
  if (cacheFile) {
    // bỏ khỏi bộ nhớ các file đã xoá/đổi tên trong chính các thư mục này (file của hồ sơ khác giữ nguyên)
    for (const p of Object.keys(cache.files)) {
      if (!seen.has(p) && live.some((d) => p.startsWith(d + path.sep))) delete cache.files[p];
    }
    if (readNow || fromCache < Object.keys(cache.files).length) writeCache(cacheFile, cache);
  }
  onProgress({ done: files.length, total: files.length, file: '' });
  const full = total <= FULL_SEND_CHARS;
  return {
    text: full ? text.trim() : '',
    index: full || !chunks.length ? null : new DocIndex(chunks),
    used,
    skipped,
    chars: total,
    approxTokens: Math.round(total / 3.5),
    chunks: chunks.length,
    fromCache,
    readNow,
    mode: full ? 'full' : 'search',
  };
}

// Cắt chữ của một file thành các đoạn ~CHUNK_CHARS theo dòng/đoạn văn. Bảng Excel: mỗi đoạn giữ lại tên sheet.
function chunkText(t) {
  const out = [];
  let buf = '';
  let sheet = '';
  let part = 0;
  const flush = () => {
    if (buf.trim()) out.push({ part: ++part, text: (sheet && !buf.startsWith(sheet) ? sheet + '\n' : '') + buf.trim() });
    buf = '';
  };
  for (let line of t.split('\n')) {
    if (line.startsWith('## Sheet: ')) {
      flush();
      sheet = line;
    }
    while (line.length > CHUNK_CHARS) {
      // một dòng rất dài (PDF gộp trang): cắt ở khoảng trắng gần nhất
      let cut = line.lastIndexOf(' ', CHUNK_CHARS);
      if (cut < CHUNK_CHARS / 2) cut = CHUNK_CHARS;
      buf += line.slice(0, cut);
      flush();
      line = line.slice(cut).trimStart();
    }
    if (buf.length + line.length + 1 > CHUNK_CHARS) flush();
    buf += line + '\n';
  }
  flush();
  return out;
}

const STOP = new Set(
  'the a an and or but of to in on at for from by with is are was were be been it its this that these those you your we our they them he she i me my us do does did can could will would should shall may might have has had not no yes so if then than as about into over up out what which who when where how why just also there here please okay ok well like get got let know think one'.split(' ')
);

// Từ tiếng Việt hay gặp khi hỏi về hồ sơ kết cấu/BIM (viết không dấu) -> từ tiếng Anh trong tài liệu.
// Câu hỏi tiếng Việt vẫn tìm được đoạn trong tài liệu tiếng Anh. Cụm 2-3 chữ đặt trước để khớp trước.
const VI_EN = {
  'dai coc': 'pile cap', 'dam mong': 'ground beam tie beam', 'cau thang': 'stair staircase', 'lo mo': 'opening', 'lo ky thuat': 'opening shaft',
  'ban ve': 'drawing drawings dwg', 'kich thuoc': 'size dimension', 'tra loi': 'answered response reply', 'be tong': 'concrete',
  'lop bao ve': 'cover', 'thong ke': 'schedule', 'tien do': 'schedule programme', 'mo hinh': 'model', 'kien truc': 'architect architectural',
  'ket cau': 'structural structure', 'nop': 'submit submission due', 'han': 'due deadline', 'ngay': 'date', 'thep': 'rebar reinforcement steel bar',
  'dam': 'beam', 'cot': 'column', 'san': 'slab floor', 'mong': 'foundation footing', 'coc': 'pile', 'vach': 'wall', 'tuong': 'wall',
  'loi': 'core', 'tang': 'level floor storey', 'truc': 'grid axis', 'doi': 'changed change revision revised', 'sua': 'revision revised',
  'mac': 'grade', 'noi': 'lap splice', 'ong': 'sleeve pipe', 'cua': 'door window', 'mai': 'roof', 'ham': 'basement', 'khach': 'client',
  'va cham': 'clash', 'dinh kem': 'attachment', 'thu': 'email', 'cao do': 'elevation level', 'chieu day': 'thickness', 'chieu cao': 'height depth',
};
const VI_KEYS = Object.keys(VI_EN).sort((a, b) => b.length - a.length);

const fold = (s) => s.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/đ/g, 'd');

function terms(s) {
  const out = [];
  for (const w of fold(s).match(/[\p{L}\p{N}]+(?:[._-][\p{L}\p{N}]+)*/gu) || []) {
    // "rfi-023", "2t16", "b12" giữ nguyên, và thêm cả từng phần ("rfi", "023")
    const parts = /[._-]/.test(w) ? [w, ...w.split(/[._-]/)] : [w];
    for (const p of parts) if (p && !STOP.has(p) && (p.length > 1 || /[a-z\d]/.test(p))) out.push(p);
  }
  return out;
}

// Câu hỏi: thêm từ tiếng Anh tương ứng cho từ tiếng Việt (gõ có dấu hay không dấu đều được)
function queryTerms(q) {
  let s = ' ' + fold(q).replace(/[^\p{L}\p{N}._-]+/gu, ' ') + ' ';
  const extra = [];
  for (const k of VI_KEYS) {
    if (s.includes(' ' + k + ' ')) {
      extra.push(VI_EN[k]);
      s = s.split(' ' + k + ' ').join(' ');
    }
  }
  return terms(s + ' ' + extra.join(' '));
}

// Tìm đoạn tài liệu liên quan bằng BM25 (từ khoá, số hiệu, mã cấu kiện...). Chạy trên máy, không tốn token.
class DocIndex {
  constructor(chunks) {
    this.chunks = chunks;
    this.tf = [];
    this.len = [];
    this.df = new Map();
    for (const c of chunks) {
      const m = new Map();
      const ts = terms(c.file + ' ' + c.text);
      for (const w of ts) m.set(w, (m.get(w) || 0) + 1);
      for (const w of m.keys()) this.df.set(w, (this.df.get(w) || 0) + 1);
      this.tf.push(m);
      this.len.push(ts.length || 1);
    }
    this.avg = this.len.reduce((a, b) => a + b, 0) / (this.len.length || 1);
  }

  // query: chữ để tìm (câu khách vừa nói, câu hỏi...); budget: số ký tự tối đa gửi đi
  search(query, budget) {
    const qs = new Map();
    for (const w of queryTerms(query)) qs.set(w, (qs.get(w) || 0) + 1);
    if (!qs.size) return [];
    const N = this.chunks.length;
    const k1 = 1.2;
    const b = 0.75;
    const scored = [];
    for (let i = 0; i < N; i++) {
      let s = 0;
      const m = this.tf[i];
      for (const [w, qn] of qs) {
        const f = m.get(w);
        if (!f) continue;
        const df = this.df.get(w);
        const idf = Math.log(1 + (N - df + 0.5) / (df + 0.5));
        s += qn * idf * ((f * (k1 + 1)) / (f + k1 * (1 - b + (b * this.len[i]) / this.avg)));
      }
      if (s > 0) scored.push([s, i]);
    }
    scored.sort((x, y) => y[0] - x[0]);
    const pick = [];
    let used = 0;
    for (const [, i] of scored) {
      const c = this.chunks[i];
      if (used + c.text.length > budget) {
        if (used > budget * 0.8) break;
        continue;
      }
      pick.push(i);
      used += c.text.length;
    }
    pick.sort((x, y) => x - y); // giữ thứ tự gốc: cùng file đứng cạnh nhau
    return pick.map((i) => this.chunks[i]);
  }
}

function relName(full, folders) {
  for (const f of folders) {
    if (full.startsWith(f)) return path.join(path.basename(f), path.relative(f, full));
  }
  return path.basename(full);
}

module.exports = { loadKnowledge, extractText, SUPPORTED, DocIndex, chunkText };
