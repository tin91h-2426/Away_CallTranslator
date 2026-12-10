// Bản quyền online: app gửi mã máy lên server quản lý (Away_BSTlicense, Cloudflare), nhận về trạng thái CÓ CHỮ KÝ.
// Chủ app bật / tắt từng máy trên trang quản lý; app kiểm khi mở, khi bắt đầu nghe và 3 giờ một lần.
// Mất mạng: dùng câu trả lời có chữ ký gần nhất (lưu ở userData) tối đa 7 ngày (hạn `g` do server đặt).
const { app } = require('electron');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');

const PRODUCT = 'bstcall';
const SERVER = process.env.CT_LIC_URL || 'https://bst-license.bstsoft.workers.dev'; // server quản lý bản quyền (repo Away_BSTlicense)
const PUB = {"kty":"EC","crv":"P-256","x":"ROrFBxlRrOCwmMSBrPdwWRpzE_JnZA8bV0FLnFzti8g","y":"cS5iKKfM8ATGFjZ8_OdvnLNYjhJfc-gx3RACnRdauDU"}; // nửa công khai của khoá ký trên server
const RECHECK_MS = 60 * 60e3; // không gọi server quá 1 lần/giờ (trừ khi bắt buộc)

const cacheFile = () => path.join(app.getPath('userData'), 'lic-online.json');
let midP = null;
let lastNet = 0;
let lastErr = null;
let inflight = null;

// Mã máy: băm từ MachineGuid của Windows (không đổi khi cài lại app); không đọc được thì tạo ngẫu nhiên và nhớ lại.
function machineId() {
  if (midP) return midP;
  midP = new Promise((resolve) => {
    const done = (g) => resolve(crypto.createHash('sha256').update('bst-machine:' + g).digest('hex').slice(0, 32));
    const fallback = () => {
      const f = path.join(app.getPath('userData'), 'machine-id');
      try {
        return fs.readFileSync(f, 'utf8').trim();
      } catch {
        const r = crypto.randomBytes(16).toString('hex');
        try { fs.writeFileSync(f, r); } catch {}
        return r;
      }
    };
    if (process.platform !== 'win32') return done(fallback());
    execFile('reg', ['query', 'HKLM\\SOFTWARE\\Microsoft\\Cryptography', '/v', 'MachineGuid'], { windowsHide: true, timeout: 5000 }, (e, out) => {
      const m = !e && /MachineGuid\s+REG_SZ\s+([\w-]+)/i.exec(out || '');
      done(m ? m[1].toLowerCase() : fallback());
    });
  });
  return midP;
}

async function verify(o, mid) {
  try {
    const key = await crypto.webcrypto.subtle.importKey('jwk', PUB, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
    const good = await crypto.webcrypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, key, Buffer.from(String(o.s), 'base64url'), Buffer.from(String(o.d)));
    if (!good) return null;
    const d = JSON.parse(o.d);
    return d.p === PRODUCT && d.m === mid ? d : null;
  } catch {
    return null;
  }
}

async function fetchOnce(mid, k, t0) {
  const c = crypto.randomBytes(8).toString('hex');
  const ac = new AbortController();
  const to = setTimeout(() => ac.abort(), 8000);
  try {
    const r = await fetch(SERVER.replace(/\/+$/, '') + '/v1/check', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ p: PRODUCT, m: mid, n: os.hostname(), u: os.userInfo().username, v: app.getVersion(), k: k || undefined, t0: t0 || undefined, c }),
      signal: ac.signal,
    });
    const o = await r.json();
    const d = o && o.d ? await verify(o, mid) : null;
    if (!d || d.c !== c) throw new Error('câu trả lời của server không hợp lệ');
    fs.writeFileSync(cacheFile(), JSON.stringify({ d: o.d, s: o.s }));
    lastErr = null;
  } catch (e) {
    lastErr = e.name === 'AbortError' || e.name === 'TypeError' ? 'không kết nối được server bản quyền (mất mạng?)' : e.message || String(e);
  } finally {
    clearTimeout(to);
    lastNet = Date.now();
  }
}

// { mid, state: {s, ok, left, exp, who, ts, g} | null, stale: true khi có lần kiểm trước nhưng quá 7 ngày chưa kiểm lại, err }
async function check({ k, t0, force } = {}) {
  const mid = await machineId();
  if (force || Date.now() - lastNet > RECHECK_MS) {
    inflight = inflight || fetchOnce(mid, k, t0).finally(() => (inflight = null));
    await inflight;
  }
  let cached = null;
  try {
    cached = JSON.parse(fs.readFileSync(cacheFile(), 'utf8'));
  } catch {}
  const d = cached && (await verify(cached, mid));
  const now = Date.now();
  const fresh = d && now < d.g && now > d.ts - 864e5; // lùi đồng hồ máy quá 1 ngày so với lần kiểm cũng không tính
  // có file mà sai chữ ký / quá hạn cũng tính là "đã từng kiểm online" -> khoá, không quay về dùng thử trên máy
  return { mid, state: fresh ? d : null, stale: !!cached && !fresh, err: lastErr };
}

// Người dùng bấm "Xin kích hoạt": gửi tên họ gõ, trang quản lý hiện máy này "Đang chờ kích hoạt"
async function request(name) {
  const mid = await machineId();
  const ac = new AbortController();
  const to = setTimeout(() => ac.abort(), 8000);
  try {
    const r = await fetch(SERVER.replace(/\/+$/, '') + '/v1/request', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ p: PRODUCT, m: mid, name: String(name || '').slice(0, 80) }),
      signal: ac.signal,
    });
    const o = await r.json();
    return { ok: !!o.ok, err: o.ok ? null : 'máy này đã được kích hoạt hoặc chưa ghi nhận trên server' };
  } catch {
    return { ok: false, err: 'không kết nối được server bản quyền (mất mạng?)' };
  } finally {
    clearTimeout(to);
  }
}

module.exports = { check, machineId, request };
