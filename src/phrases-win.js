// Cửa sổ "Câu hay dùng": cửa sổ riêng (thu nhỏ / phóng to / kéo đi đâu cũng được), không dính gì tới cửa sổ chính.
// Bấm câu = sao chép tiếng Anh. Câu của người dùng lưu ở localStorage 'ct.phrases'.
const $ = (id) => document.getElementById(id);
let myPhrases = [];
try {
  myPhrases = JSON.parse(localStorage.getItem('ct.phrases') || '[]');
} catch {}
const savePhrases = () => localStorage.setItem('ct.phrases', JSON.stringify(myPhrases));
const norm = (s) => s.normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/đ/g, 'd').toLowerCase();

function render() {
  const q = norm($('phrSearch').value.trim());
  const box = $('phrList');
  box.innerHTML = '';
  const groups = [...(myPhrases.length ? [['⭐ Câu của tôi', myPhrases, true]] : []), ...window.PHRASES.map(([t, l]) => [t, l, false])];
  for (const [title, list, mine] of groups) {
    const items = list.map((p, i) => [p, i]).filter(([p]) => !q || norm(p[0] + ' ' + p[1]).includes(q));
    if (!items.length) continue;
    const h = document.createElement('h4');
    h.textContent = title;
    box.appendChild(h);
    for (const [p, i] of items) {
      const b = document.createElement('button');
      b.className = 'sug';
      b.innerHTML = '<div class="en"></div><div class="vi"></div>';
      b.querySelector('.en').textContent = p[0];
      b.querySelector('.vi').textContent = p[1] || '';
      if (mine) {
        const x = document.createElement('span');
        x.className = 'del';
        x.textContent = '✕ xoá';
        x.onclick = (e) => {
          e.stopPropagation();
          myPhrases.splice(i, 1);
          savePhrases();
          render();
        };
        b.appendChild(x);
      }
      b.onclick = async () => {
        await navigator.clipboard.writeText(p[0]).catch(() => {});
        box.querySelectorAll('.sug').forEach((e) => e.classList.remove('copied'));
        b.classList.add('copied');
      };
      box.appendChild(b);
    }
  }
  if (!box.children.length) box.innerHTML = '<div class="empty">Không có câu nào khớp.</div>';
}
$('phrSearch').oninput = render;
$('phrAdd').onclick = () => {
  const en = $('phrEn').value.trim();
  if (!en) return;
  myPhrases.unshift([en, $('phrVi').value.trim()]);
  savePhrases();
  $('phrEn').value = $('phrVi').value = '';
  render();
};
$('phrPin').onclick = async () => {
  const on = !$('phrPin').classList.contains('active');
  const now = await window.api.pinPhrases(on);
  $('phrPin').classList.toggle('active', now);
};
// đổi câu ở cửa sổ khác (hiếm) thì làm mới
window.addEventListener('storage', () => {
  try {
    myPhrases = JSON.parse(localStorage.getItem('ct.phrases') || '[]');
  } catch {}
  render();
});
render();
$('phrSearch').focus();
