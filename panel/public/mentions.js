// @ 提及候选：纯逻辑（token 识别 / 筛选 / 插入 / 按键判定）+ 零依赖 DOM 装配。
// 候选来源由调用方决定（面板 = index.peers，客户端 = agg.contacts 按当前 hub 过滤）；这里不发请求、不轮询。

const EMAIL_LOCAL_CHAR = /[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]/;
export const CARET_KEYS = ['ArrowLeft', 'ArrowRight', 'Home', 'End'];
export const MENTION_LIMIT = 12;

// 光标前最近的 '@' 只有在「不是邮箱 local-part 尾巴」且「@ 与光标之间没有空白/第二个 @」时才算提及 token。
export function mentionToken(value, caret) {
  const text = String(value ?? '');
  const end = Math.max(0, Math.min(Number.isFinite(caret) ? Math.trunc(caret) : text.length, text.length));
  const at = text.lastIndexOf('@', end - 1);
  if (at < 0 || at >= end) return null;   // 光标在 @ 之前（含 caret 0/负值被钳到 0）不算提及起点
  const before = at === 0 ? '' : text[at - 1];
  // 紧邻前一个字符像邮箱 local-part 的尾巴（或又是 @）就不算提及起点；CJK/空格/标点后开始照常。
  if (before && (before === '@' || EMAIL_LOCAL_CHAR.test(before))) return null;
  const query = text.slice(at + 1, end);
  if (/[\s@]/.test(query)) return null;
  return { from: at, to: end, query };
}

// 客户端投递范围：只留当前 hub 确实有的联系人，避免群发名单里出现这个 hub 不认识的 ID。
export function scopeCandidates(items, instance) {
  const list = Array.isArray(items) ? items : [];
  if (!instance) return list.slice();
  return list.filter((c) => Array.isArray(c && c.instances) && c.instances.includes(instance));
}

export function filterMentions(items, query, limit = MENTION_LIMIT) {
  const q = String(query ?? '').toLowerCase();
  const seen = new Set();
  const hits = [];
  for (const raw of Array.isArray(items) ? items : []) {
    const name = String((raw && raw.name) ?? '');
    if (!name || seen.has(name)) continue;
    const displayName = String((raw && raw.displayName) || name);
    const lName = name.toLowerCase();
    const lDisp = displayName.toLowerCase();
    let rank = -1;
    if (!q) rank = 0;
    else if (lName.startsWith(q) || lDisp.startsWith(q)) rank = 0;
    else if (lName.includes(q) || lDisp.includes(q)) rank = 1;
    if (rank < 0) continue;
    seen.add(name);
    hits.push({ name, displayName, rank, source: raw });
  }
  hits.sort((a, b) => a.rank - b.rank || String(a.displayName).localeCompare(String(b.displayName), 'zh-CN'));
  const max = Number(limit);
  return hits.slice(0, Number.isFinite(max) && max > 0 ? max : MENTION_LIMIT);
}

export function insertMention(value, token, name) {
  const text = String(value ?? '');
  const from = Math.max(0, Math.min(Number(token.from) || 0, text.length));
  const to = Math.max(from, Math.min(Number(token.to) || 0, text.length));
  // 必须保留 @ 前缀：面板群发是按 text 里是否含 "@名字" 来筛收件人的（panel/server.mjs）。
  const inserted = '@' + String(name) + (text[to] === ' ' ? '' : ' ');
  return { value: text.slice(0, from) + inserted + text.slice(to), caret: from + inserted.length };
}

// 选择动作前必须按当前光标复核 token：区间或查询与缓存不一致就是过期区间，绝不消费。
export function liveToken(value, caret, cached) {
  const tk = mentionToken(value, caret);
  if (!tk || !cached) return null;
  return tk.from === cached.from && tk.to === cached.to && tk.query === cached.query ? tk : null;
}

export function isImeEvent(e) {
  return Boolean(e && (e.isComposing || e.keyCode === 229 || e.key === 'Process'));
}

export function moveActive(total, active, delta) {
  const n = Number(total) || 0;
  if (!n) return -1;
  const a = Number(active);
  if (!Number.isFinite(a) || a < 0) return delta > 0 ? 0 : n - 1;
  return (a + (delta > 0 ? 1 : -1) + n) % n;
}

// 输入法组合中一律放行；菜单开着但没选中项时 Enter/Tab 也放行（保持原有发送与焦点行为）。
export function mentionKeyAction(key, state = {}) {
  if (state.composing) return 'pass';
  if (!state.open) return 'pass';
  if (key === 'Escape') return 'close';
  if (key === 'ArrowDown') return 'next';
  if (key === 'ArrowUp') return 'prev';
  if (key === 'Enter' || key === 'Tab') return Number(state.active) >= 0 ? 'insert' : 'pass';
  return 'pass';
}

export function createMentionMenu(opts) {
  const input = opts.input;
  if (!input) throw new Error('createMentionMenu: 缺少 input');
  const form = opts.anchor || input.closest('form') || input.parentElement;
  const readItems = typeof opts.items === 'function' ? opts.items : () => [];
  const limit = opts.limit;
  const emptyText = typeof opts.emptyText === 'function' ? opts.emptyText : () => '没有匹配的联系人';
  const optionHint = typeof opts.optionHint === 'function' ? opts.optionHint : () => null;
  const listId = 'mention-list-' + (input.id || 'input');

  let popup = null, listbox = null, emptyEl = null;
  let items = [], active = -1, token = null, open = false, composing = false;

  input.setAttribute('role', 'combobox');
  input.setAttribute('aria-autocomplete', 'list');
  input.setAttribute('aria-haspopup', 'listbox');
  input.setAttribute('aria-expanded', 'false');
  ensureDom();   // 结构先建好（默认隐藏），aria-controls 从一开始就指向真实 listbox

  function caretPos() {
    return Number.isFinite(input.selectionStart) ? input.selectionStart : String(input.value ?? '').length;
  }

  function ensureDom() {
    if (popup) return;
    popup = document.createElement('div');
    popup.className = 'mention-popup';
    popup.hidden = true;
    listbox = document.createElement('div');
    listbox.className = 'mention-list';
    listbox.id = listId;
    listbox.setAttribute('role', 'listbox');
    listbox.setAttribute('aria-label', '联系人候选');
    emptyEl = document.createElement('div');
    emptyEl.className = 'mention-empty';
    emptyEl.setAttribute('role', 'status');
    emptyEl.hidden = true;
    popup.appendChild(listbox);
    popup.appendChild(emptyEl);
    (form || input).appendChild(popup);
    input.setAttribute('aria-controls', listId);
  }

  function render() {
    ensureDom();
    listbox.replaceChildren();
    if (!items.length) {
      emptyEl.textContent = emptyText();
      emptyEl.hidden = false;
      listbox.hidden = true;
    } else {
      emptyEl.hidden = true;
      listbox.hidden = false;
      items.forEach((it, i) => {
        const row = document.createElement('div');
        row.className = 'mention-option' + (i === active ? ' active' : '');
        row.id = listId + '-opt-' + i;
        row.setAttribute('role', 'option');
        row.setAttribute('aria-selected', i === active ? 'true' : 'false');
        const nameEl = document.createElement('span');
        nameEl.className = 'mention-name';
        nameEl.textContent = it.displayName;
        const idEl = document.createElement('span');
        idEl.className = 'mention-id';
        idEl.textContent = '@' + it.name;
        row.appendChild(nameEl);
        row.appendChild(idEl);
        const hint = optionHint(it);
        if (hint) row.title = it.name + ' · ' + hint;
        row.addEventListener('mousedown', (e) => e.preventDefault());
        row.addEventListener('click', (e) => { e.preventDefault(); choose(i); });
        listbox.appendChild(row);
      });
    }
    if (active >= 0 && items[active]) input.setAttribute('aria-activedescendant', listId + '-opt-' + active);
    else input.removeAttribute('aria-activedescendant');
    if (active >= 0) { const cur = listbox.querySelector('.mention-option.active'); if (cur) cur.scrollIntoView({ block: 'nearest' }); }   // 长列表里高亮项必须留在可视区
  }

  function openMenu() {
    ensureDom();
    popup.hidden = false;
    open = true;
    input.setAttribute('aria-expanded', 'true');
  }

  function close() {
    if (popup) popup.hidden = true;
    items = []; active = -1; token = null; open = false;
    input.setAttribute('aria-expanded', 'false');
    input.removeAttribute('aria-activedescendant');
  }

  function choose(i) {
    const it = items[i];
    if (!it || !token) return;
    if (input.disabled || input.readOnly) { close(); return; }
    const tk = liveToken(String(input.value ?? ''), caretPos(), token);
    if (!tk) { close(); return; }   // 光标已移走或文本已变：绝不消费过期区间
    const res = insertMention(String(input.value ?? ''), tk, it.name);
    input.value = res.value;
    try { input.setSelectionRange(res.caret, res.caret); } catch { /* 老浏览器不支持就只改值 */ }
    close();
    input.focus();
  }

  function refresh() {
    if (input.disabled || input.readOnly) { close(); return; }
    const tk = mentionToken(String(input.value ?? ''), caretPos());
    if (!tk) { close(); return; }
    token = tk;
    items = filterMentions(readItems(), tk.query, limit);
    active = items.length ? 0 : -1;
    render();
    openMenu();
  }

  input.addEventListener('input', () => { if (!composing) refresh(); });
  input.addEventListener('click', () => refresh());
  // ←/→/Home/End 移光标后默认动作才生效，所以 keyup 再按新光标重算：移出提及就关闭，移回就重新出候选。
  input.addEventListener('keyup', (e) => { if (!composing && CARET_KEYS.includes(e.key)) refresh(); });
  // 组合期间候选会跟着拼音串抖动，先收起来；compositionend 再按最终文本刷新。
  input.addEventListener('compositionstart', () => { composing = true; close(); });
  input.addEventListener('compositionend', () => { composing = false; refresh(); });
  input.addEventListener('blur', () => close());
  input.addEventListener('keydown', (e) => {
    const action = mentionKeyAction(e.key, { composing: composing || isImeEvent(e), open, active });
    if (action === 'pass') return;
    e.preventDefault();
    if (action === 'close') { close(); return; }
    if (action === 'next') { active = moveActive(items.length, active, 1); render(); return; }
    if (action === 'prev') { active = moveActive(items.length, active, -1); render(); return; }
    choose(active);
  });

  return { close, refresh, isOpen: () => open, count: () => items.length, activeIndex: () => active };
}
