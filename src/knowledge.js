// Đọc tài liệu dự án trên máy (PDF, Word, Excel, CSV, txt, md, email .msg/.eml,
// bảng thống kê Revit xuất ra) thành văn bản để gửi kèm cho Claude khi gợi ý trả lời.
const fs = require('fs');
const path = require('path');

const MAX_TOTAL_CHARS = 400_000; // ~100k token: đủ nhiều mà chi phí vẫn hợp lý
const MAX_FILE_CHARS = 60_000; // 1 file quá dài thì chỉ lấy phần đầu
const MAX_FILE_BYTES = 40 * 1024 * 1024; // bỏ qua file > 40 MB
const MAX_FILES_SCANNED = 3000;
const MAX_DEPTH = 6;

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

// Đọc tất cả thư mục của một hồ sơ. Trả về văn bản đã ghép + thống kê để hiện cho người dùng.
async function loadKnowledge(folders, onProgress = () => {}) {
  const files = listFiles(folders.filter((f) => fs.existsSync(f)));
  const used = [];
  const skipped = [];
  let total = 0;
  let text = '';
  for (let i = 0; i < files.length; i++) {
    const f = files[i];
    const rel = relName(f.path, folders);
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
    try {
      t = tidy(await extractText(f.path));
    } catch (err) {
      skipped.push({ file: rel, reason: 'không đọc được: ' + (err.message || err).slice(0, 80) });
      continue;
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
    total += t.length;
    used.push({ file: rel, chars: t.length, cut });
  }
  onProgress({ done: files.length, total: files.length, file: '' });
  return { text: text.trim(), used, skipped, chars: total, approxTokens: Math.round(total / 3.5) };
}

function relName(full, folders) {
  for (const f of folders) {
    if (full.startsWith(f)) return path.join(path.basename(f), path.relative(f, full));
  }
  return path.basename(full);
}

module.exports = { loadKnowledge, extractText, SUPPORTED };
