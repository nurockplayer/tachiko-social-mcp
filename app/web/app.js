const MODES = {
  ignore: '忽略：不監看、不產生草稿，也不能送出。',
  suggest: '建議：只產生草稿供參考，永不送出。',
  confirm: '確認：產生草稿，經你核准後才送出（預設）。',
  auto: '自動：產生草稿後直接送出，不經審核。',
};
const MODE_LABEL = { ignore: '忽略', suggest: '建議', confirm: '確認', auto: '自動' };
const PLATFORM = { line: 'LINE', discord: 'Discord', instagram: 'Instagram' };

const $ = id => document.getElementById(id);
const state = { chats: [], current: null, thread: [], draft: null, draftKey: '', threadKey: '', onlyPending: false };

function h(tag, props = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === 'class') el.className = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (v !== false && v != null) el[k] = v;
  }
  el.append(...kids.flat().filter(k => k != null && k !== false));
  return el;
}

async function api(path, method = 'GET', body) {
  const response = await fetch(path, {
    method,
    headers: body ? { 'content-type': 'application/json' } : {},
    body: body && JSON.stringify(body),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw Object.assign(new Error(data.error ?? `HTTP ${response.status}`), { status: response.status });
  return data;
}
const chatPath = (name, rest) => `/chats/${encodeURIComponent(name)}/${rest}`;

let toastTimer;
function toast(text) {
  const el = $('toast');
  el.textContent = text;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, 5000);
}

function explain(error) {
  if (error.status === 502) return '送出結果不確定。請先到 LINE 確認對話是否已送出，確認前不要重送。';
  if (error.status === 409) return '草稿已被更新或已處理（版本衝突）。已重新整理，請確認最新內容後再操作。';
  if (error.status === 403) return '此聯絡人的模式不允許這個操作。';
  return `操作失敗：${error.message}`;
}

// Chat list ---------------------------------------------------------------

function activity(chat) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(chat.time);
  return m ? Number(m[1]) * 60 + Number(m[2]) : -1;
}

function renderChats() {
  const list = $('chats');
  const top = list.scrollTop;
  const rows = state.chats
    .filter(c => !state.onlyPending || c.pending_drafts > 0)
    .sort((a, b) => activity(b) - activity(a) || a.name.localeCompare(b.name));
  list.replaceChildren(...rows.map(chat => h('li', {
    class: chat.name === state.current ? 'active' : '',
    onclick: () => openChat(chat.name),
  },
  h('div', { class: 'row' },
    h('span', { class: 'name' }, chat.name),
    chat.platform && h('span', { class: 'badge' }, PLATFORM[chat.platform] ?? chat.platform),
    chat.pending_drafts > 0 && h('span', { class: 'badge pending' }, `${chat.pending_drafts} 草稿`),
    h('span', { class: `badge mode-${chat.mode}` }, MODE_LABEL[chat.mode] ?? chat.mode)),
  h('div', { class: 'row' },
    h('span', { class: 'preview', style: 'flex:1' }, chat.preview),
    h('span', { class: 'preview' }, chat.time)))));
  if (!rows.length) list.append(h('li', { class: 'empty' }, '沒有符合的對話。'));
  list.scrollTop = top;
}

async function refreshChats() {
  state.chats = await api('/chats');
  renderChats();
}

// Detail ------------------------------------------------------------------

function openChat(name) {
  state.current = name;
  state.draft = null;
  state.draftKey = '';
  state.threadKey = '\0';
  $('app').classList.add('open');
  renderChats();
  const detail = $('detail');
  detail.replaceChildren(
    h('div', { class: 'head' },
      h('button', { class: 'back', onclick: () => { state.current = null; $('app').classList.remove('open'); renderChats(); } }, '‹ 返回'),
      h('h2', {}, name)),
    h('div', { id: 'thread', class: 'thread' }),
    h('div', { class: 'tools', id: 'tools' }),
    h('div', { id: 'uncertain' }),
    h('div', { id: 'draft' }),
    h('div', { id: 'settings' }));
  renderTools();
  loadSettings(name);
  refreshDetail();
}

function renderTools() {
  const tools = $('tools');
  const button = h('button', {
    onclick: async () => {
      button.disabled = true;
      try {
        const name = state.current;
        const thread = await api(chatPath(name, 'load-thread'), 'POST');
        if (name !== state.current) return;
        state.thread = thread;
        renderThread();
        toast('已載入完整對話');
      } catch (e) {
        toast(explain(e));
      } finally {
        button.disabled = false;
      }
    },
  }, '載入完整對話');
  tools.replaceChildren(button, h('span', { class: 'hint' }, ' 注意：這會在 LINE 開啟此對話，對方會看到已讀。'));
}

function renderThread() {
  const box = $('thread');
  if (!box) return;
  const key = JSON.stringify(state.thread);
  if (key === state.threadKey) return;
  const first = state.threadKey === '\0';
  state.threadKey = key;
  const atBottom = first || box.scrollHeight - box.scrollTop - box.clientHeight < 40;
  const top = box.scrollTop;
  const nodes = [];
  let day = null;
  for (const m of state.thread) {
    if (m.date && m.date !== day) {
      day = m.date;
      nodes.push(h('div', { class: 'date' }, day));
    }
    nodes.push(h('div', { class: `msg ${m.direction}` }, m.text, h('time', {}, m.time)));
  }
  if (!nodes.length) nodes.push(h('p', { class: 'empty' }, '尚無儲存的訊息。可按「載入完整對話」。'));
  box.replaceChildren(...nodes);
  box.scrollTop = atBottom ? box.scrollHeight : top;
}

async function refreshDetail() {
  const name = state.current;
  if (!name) return;
  const [thread, drafts] = await Promise.all([
    api(chatPath(name, 'messages')), api(`/drafts?chat=${encodeURIComponent(name)}`),
  ]);
  if (name !== state.current) return;
  state.thread = thread;
  renderThread();
  renderUncertain(drafts.filter(d => d.status === 'approved'));
  renderDraft(drafts.find(d => d.status === 'pending') ?? null);
}

function renderUncertain(drafts) {
  const slot = $('uncertain');
  if (!slot) return;
  const key = drafts.map(d => `${d.id}:${d.revision}`).join();
  if (slot.dataset.key === key) return;
  slot.dataset.key = key;
  slot.replaceChildren(...drafts.map(d => h('div', { class: 'card' },
    h('div', { class: 'note err' }, `送出結果不確定：寄給「${d.chat}」的這則草稿已送出但未確認。請先到 LINE 確認對話，確認前不要重送。`),
    h('p', { class: 'msg out' }, d.text))));
}

// Draft card --------------------------------------------------------------

function renderDraft(draft, force = false) {
  const slot = $('draft');
  if (!slot) return;
  force ||= state.forceDraft;
  state.forceDraft = false;
  const key = draft ? `${draft.id}:${draft.revision}:${draft.status}` : 'none';
  const area = slot.querySelector('textarea');
  if (!force && key === state.draftKey) return;
  if (!force && area && area.value !== state.draft?.text) {
    // Keep unsaved edits; a newer revision arrived underneath them.
    if (!slot.querySelector('.stale')) {
      slot.firstChild.prepend(h('div', { class: 'note stale' }, '有新的草稿版本。你的編輯已保留；',
        h('button', { onclick: () => renderDraft(state.pendingDraft ?? null, true) }, '放棄編輯並載入新版')));
    }
    state.pendingDraft = draft;
    return;
  }
  state.draftKey = key;
  state.draft = draft;
  slot.replaceChildren(draftCard(draft));
}

function draftCard(draft) {
  const name = state.current;
  const message = h('div', {});
  const note = (text, cls = '') => message.replaceChildren(h('div', { class: `note ${cls}` }, text));
  const generate = label => h('button', {
    class: draft ? '' : 'primary',
    onclick: async e => {
      e.target.disabled = true;
      try {
        await api(chatPath(name, 'drafts'), 'POST');
        await refreshAll();
      } catch (err) {
        note(explain(err), 'err');
        e.target.disabled = false;
      }
    },
  }, label);

  if (!draft) {
    return h('div', { class: 'card' }, h('h3', {}, '回覆草稿'), h('p', { class: 'hint' }, '目前沒有待確認的草稿。'), generate('產生草稿'), message);
  }
  const area = h('textarea', { value: draft.text, lang: 'zh-Hant', rows: 4 });
  const buttons = [];
  const lock = on => buttons.forEach(b => { b.disabled = on; });
  const guard = fn => async () => {
    lock(true);
    try {
      await fn();
    } catch (err) {
      note(explain(err), 'err');
      lock(false);
      await refreshAll().catch(() => {});
      return;
    }
    lock(false);
  };
  const send = h('button', {
    class: 'primary',
    onclick: guard(async () => {
      const text = area.value.trim();
      if (!text) throw new Error('內容不可為空');
      let current = draft;
      if (text !== draft.text) current = await api(`/drafts/${draft.id}`, 'PATCH', { revision: draft.revision, text });
      await api(`/drafts/${draft.id}/approve`, 'POST', { revision: current.revision });
      toast(`已送出給 ${name}`);
      await refreshAll(true);
    }),
  }, `送出給 ${name}`);
  const regen = h('button', {
    onclick: guard(async () => {
      await api(`/drafts/${draft.id}/regenerate`, 'POST', { revision: draft.revision });
      await refreshAll(true);
    }),
  }, '重新產生');
  const reject = h('button', {
    class: 'danger',
    onclick: guard(async () => {
      await api(`/drafts/${draft.id}/reject`, 'POST', { revision: draft.revision });
      await refreshAll(true);
    }),
  }, '捨棄');
  buttons.push(send, regen, reject);

  return h('div', { class: 'card' },
    h('h3', {}, '回覆草稿 → ', h('span', { class: 'to' }, name)),
    (draft.needs_review || draft.reason) && h('div', { class: 'note' },
      draft.needs_review && h('strong', {}, '需要你確認。'), draft.reason && ` ${draft.reason}`),
    area,
    h('div', { class: 'actions' }, send, regen, h('span', { class: 'spacer' }), reject),
    message);
}

async function refreshAll(force = false) {
  state.forceDraft = force;
  await refreshChats();
  await refreshDetail();
}

// Settings ----------------------------------------------------------------

async function loadSettings(name) {
  const slot = $('settings');
  const contact = await api(chatPath(name, 'contact')).catch(() => null);
  if (!contact || name !== state.current) return;
  const mode = h('select', {}, ...Object.entries(MODE_LABEL).map(([v, l]) => h('option', { value: v, selected: v === contact.mode }, l)));
  const explainer = h('p', { class: 'hint' }, MODES[contact.mode]);
  mode.onchange = () => { explainer.textContent = MODES[mode.value]; };
  const auto = h('input', { type: 'checkbox', checked: contact.auto_draft });
  const profile = h('textarea', { rows: 4, value: contact.profile, lang: 'zh-Hant', placeholder: '關係、語言、語氣備註，例如：同事；用日文；語氣禮貌簡短。' });
  const area = h('div', {});

  const save = async () => {
    try {
      const next = await api(chatPath(name, 'contact'), 'PATCH',
        { mode: mode.value, auto_draft: auto.checked, profile: profile.value });
      toast('設定已儲存');
      contact.mode = next.mode;
      area.replaceChildren();
      await refreshChats();
    } catch (e) {
      area.replaceChildren(h('div', { class: 'note err' }, explain(e)));
    }
  };
  const submit = h('button', {
    class: 'primary',
    onclick: () => {
      if (mode.value === 'auto' && contact.mode !== 'auto') {
        area.replaceChildren(h('div', { class: 'note err' },
          h('p', {}, `將「${name}」改為自動：之後草稿產生後會直接送出，不經你審核。確定嗎？`),
          h('button', { class: 'danger', onclick: save }, '確認改為自動送出'), ' ',
          h('button', { onclick: () => area.replaceChildren() }, '取消')));
      } else {
        save();
      }
    },
  }, '儲存設定');

  slot.replaceChildren(h('div', { class: 'card' }, h('h3', {}, '聯絡人設定'),
    h('label', { class: 'field' }, h('span', {}, '模式'), mode), explainer,
    h('label', { class: 'check' }, auto, ' 自動產生草稿（auto_draft）'),
    h('label', { class: 'field' }, h('span', {}, '風格說明（relationship / language / tone）'), profile),
    submit, area));
}

// Boot --------------------------------------------------------------------

$('only-pending').onchange = e => { state.onlyPending = e.target.checked; renderChats(); };
async function tick() {
  try {
    await refreshChats();
    await refreshDetail();
  } catch {
    /* hub briefly unreachable; try again next tick */
  }
}
tick();
setInterval(tick, 5000);
