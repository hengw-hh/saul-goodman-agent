// Saul Web — main controller. No frameworks, no innerHTML with untrusted data.
import { renderMarkdown } from './markdown.js';
import { QUICK_CASES, demoReplyFor, streamDemo } from './demo.js';
import { loadCabinet, saveCabinet, newCase, loadSettings, saveSettings, getToken, setToken } from './store.js';

const $ = (id) => document.getElementById(id);
const els = {
  html: document.documentElement,
  sidebar: $('sidebar'),
  scrim: $('scrim'),
  drawerToggle: $('drawerToggle'),
  caseList: $('caseList'),
  quickGrid: $('quickGrid'),
  newCaseBtn: $('newCaseBtn'),
  neon: $('neon'),
  neonText: $('neonText'),
  themeBtn: $('themeBtn'),
  themeLabel: $('themeLabel'),
  metricsBtn: $('metricsBtn'),
  settingsBtn: $('settingsBtn'),
  metricsDialog: $('metricsDialog'),
  metricsSummary: $('metricsSummary'),
  metricsGrid: $('metricsGrid'),
  metricsTools: $('metricsTools'),
  metricsSpans: $('metricsSpans'),
  metricsWin24Btn: $('metricsWin24Btn'),
  metricsWin168Btn: $('metricsWin168Btn'),
  metricsRefreshBtn: $('metricsRefreshBtn'),
  caseFileNo: $('caseFileNo'),
  caseTitle: $('caseTitle'),
  caseMeta: $('caseMeta'),
  demoChip: $('demoChip'),
  exportBtn: $('exportBtn'),
  thread: $('thread'),
  threadInner: $('threadInner'),
  composer: $('composer'),
  input: $('input'),
  sendBtn: $('sendBtn'),
  stopBtn: $('stopBtn'),
  micBtn: $('micBtn'),
  composerHint: $('composerHint'),
  dialog: $('settingsDialog'),
  settingsForm: $('settingsForm'),
  stGateway: $('stGateway'),
  stToken: $('stToken'),
  stModel: $('stModel'),
  stPort: $('stPort'),
  recheckBtn: $('recheckBtn'),
  controlUiLink: $('controlUiLink'),
  demoToggle: $('demoToggle'),
  tokenInput: $('tokenInput'),
  tokenClearBtn: $('tokenClearBtn'),
  toast: $('toast'),
  approvalsBar: $('approvalsBar'),
  approvalsCount: $('approvalsCount'),
  approvalsList: $('approvalsList'),
  approvalsRefreshBtn: $('approvalsRefreshBtn'),
};

const state = {
  cabinet: loadCabinet(),
  settings: loadSettings(),
  health: null,
  stream: null, // { controller, caseId }
  metricsHours: 24,
  approvals: [],
  approvalsBusy: new Set(),
};

/* ---------------- helpers ---------------- */

function h(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v === undefined || v === null || v === false) continue;
    if (k === 'class') node.className = v;
    else if (k === 'text') node.textContent = v;
    else if (k.startsWith('on') && typeof v === 'function') node.addEventListener(k.slice(2), v);
    else if (k === 'dataset') Object.assign(node.dataset, v);
    else node.setAttribute(k, v === true ? '' : String(v));
  }
  for (const c of children.flat()) {
    if (c === null || c === undefined || c === false) continue;
    node.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return node;
}

function activeCase() {
  return state.cabinet.cases.find((c) => c.id === state.cabinet.activeId) ?? state.cabinet.cases[0];
}

function persist() {
  saveCabinet(state.cabinet);
}

function fmtTime(ts) {
  const d = new Date(ts);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

let toastTimer;
function toast(msg) {
  els.toast.textContent = msg;
  els.toast.hidden = false;
  els.toast.classList.remove('is-out');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    els.toast.classList.add('is-out');
    setTimeout(() => (els.toast.hidden = true), 250);
  }, 2200);
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    toast('已复制到剪贴板 · Copied!');
  } catch {
    const ta = h('textarea', { class: 'sr-only' });
    ta.value = text;
    document.body.append(ta);
    ta.select();
    document.execCommand('copy');
    ta.remove();
    toast('已复制');
  }
}

/* ---------------- theme & settings ---------------- */

function applyTheme() {
  els.html.dataset.theme = state.settings.theme;
  els.themeLabel.textContent = state.settings.theme === 'night' ? '牛皮纸' : '深夜';
}

function applyDemo() {
  els.demoChip.hidden = !state.settings.demo;
  els.composerHint.textContent = state.settings.demo
    ? 'DEMO MODE · 脚本回复，未调用真实模型'
    : 'Attorney–client privilege applies*';
}

/* ---------------- health / neon ---------------- */

async function checkHealth() {
  if (!state.health) {
    els.neon.dataset.state = 'checking';
    els.neonText.textContent = 'CHECKING · 正在开门';
    els.neonText.dataset.short = '…';
  }
  try {
    const r = await fetch('/api/health', { cache: 'no-store' });
    state.health = await r.json();
  } catch {
    state.health = { ok: false, gatewayOk: false, modelConfigured: false, tokenConfigured: false };
  }
  renderHealth();
}

function renderHealth() {
  const hh = state.health ?? {};
  const open = Boolean(hh.gatewayOk);
  els.neon.dataset.state = open ? 'open' : 'offline';
  els.neonText.textContent = open ? 'OPEN · 律所营业中' : 'OFFLINE · 暂未接入网关';
  els.neonText.dataset.short = open ? 'OPEN' : 'OFFLINE';
  els.neon.title = open
    ? `OpenClaw 网关在线${hh.modelConfigured ? '' : '（9Router Key 未配置）'}`
    : '未检测到 OpenClaw 网关，可在设置中开启演示模式';

  const yes = (ok, a, b) => h('span', { class: `pill ${ok ? 'pill--ok' : 'pill--warn'}`, text: ok ? a : b });
  els.stGateway.replaceChildren(yes(open, '在线 · /healthz OK', '离线'));
  els.stToken.replaceChildren(
    getToken() ? yes(true, '使用本页自定义 Token', '') : yes(hh.tokenConfigured, '服务端已配置', '未配置'),
  );
  els.stModel.replaceChildren(yes(hh.modelConfigured, 'SAUL_9ROUTER_API_KEY 已配置', '未配置（可用演示模式）'));
  els.stPort.textContent = hh.port ? String(hh.port) : '—';
  if (typeof hh.controlUiUrl === 'string' && /^https?:\/\//u.test(hh.controlUiUrl)) {
    els.controlUiLink.href = hh.controlUiUrl;
  }
}

/* ---------------- sidebar ---------------- */

function renderCases() {
  const active = activeCase();
  const items = state.cabinet.cases.map((c) => {
    const isActive = c.id === active.id;
    const count = c.messages.filter((m) => m.role === 'user').length;
    const title = h('span', { class: 'case__title', text: c.title });
    const row = h(
      'div',
      { class: `case${isActive ? ' is-active' : ''}${c.primary ? ' case--primary' : ''}`, role: 'listitem' },
      h(
        'button',
        {
          type: 'button',
          class: 'case__open',
          'aria-current': isActive ? 'true' : null,
          onclick: () => switchCase(c.id),
          ondblclick: () => !c.primary && startRename(c, row),
        },
        h('span', { class: 'case__tab mono', text: c.primary ? 'OWNER' : c.fileNo.slice(-4) }),
        h(
          'span',
          { class: 'case__body' },
          title,
          h('span', { class: 'case__sub' }, c.primary ? 'Owner 私密卷宗 · 联通 MEMORY.md' : `${count} 条陈述 · 隔离会话`),
        ),
      ),
      h(
        'span',
        { class: 'case__tools' },
        h('button', { type: 'button', class: 'icon-btn', title: '重命名', 'aria-label': `重命名 ${c.title}`, onclick: () => startRename(c, row) }, '✎'),
        c.primary
          ? null
          : h('button', { type: 'button', class: 'icon-btn icon-btn--danger', title: '删除卷宗', 'aria-label': `删除 ${c.title}`, onclick: () => deleteCase(c) }, '🗑'),
      ),
    );
    return row;
  });
  els.caseList.replaceChildren(h('div', { role: 'list' }, items));
}

function startRename(c, row) {
  const input = h('input', { class: 'input case__rename', maxlength: '80', 'aria-label': '卷宗名称' });
  input.value = c.title;
  const body = row.querySelector('.case__title');
  body.replaceWith(input);
  input.focus();
  input.select();
  let done = false;
  const commit = (save) => {
    if (done) return;
    done = true;
    const v = input.value.trim();
    if (save && v) c.title = v.slice(0, 80);
    persist();
    renderCases();
    renderDocket();
  };
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') commit(true);
    if (e.key === 'Escape') commit(false);
  });
  input.addEventListener('blur', () => commit(true));
  input.addEventListener('click', (e) => e.stopPropagation());
}

function deleteCase(c) {
  if (c.primary) return;
  if (!confirm(`销毁卷宗「${c.title}」？本地对话记录将被删除（网关侧会话不受影响）。`)) return;
  if (state.stream?.caseId === c.id) stopStreaming();
  state.cabinet.cases = state.cabinet.cases.filter((x) => x.id !== c.id);
  if (state.cabinet.activeId === c.id) state.cabinet.activeId = state.cabinet.cases[0].id;
  persist();
  renderAll();
  toast('卷宗已送进碎纸机 🗑');
}

function createCase() {
  const n = state.cabinet.cases.filter((c) => !c.primary).length + 1;
  const c = newCase(n);
  state.cabinet.cases.push(c);
  state.cabinet.activeId = c.id;
  persist();
  renderAll();
  closeDrawer();
  els.input.focus();
  toast(`已立案：${c.sessionKey}`);
}

function switchCase(id) {
  if (state.cabinet.activeId === id) return closeDrawer();
  state.cabinet.activeId = id;
  persist();
  renderAll();
  closeDrawer();
}

function renderQuick() {
  els.quickGrid.replaceChildren(
    ...QUICK_CASES.map((q) =>
      h(
        'button',
        { type: 'button', class: 'qcard', title: q.prompt, onclick: () => useQuick(q) },
        h('span', { class: 'qcard__icon', 'aria-hidden': 'true', text: q.icon }),
        h('span', { class: 'qcard__text' }, h('span', { class: 'qcard__tag mono', text: q.tag }), h('span', { class: 'qcard__title', text: q.title })),
      ),
    ),
  );
}

function useQuick(q) {
  closeDrawer();
  if (state.stream) {
    els.input.value = q.prompt;
    autoGrow();
    return toast('Saul 还在说话，案情已填入输入框');
  }
  sendMessage(q.prompt);
}

/* ---------------- docket + thread ---------------- */

function renderDocket() {
  const c = activeCase();
  els.caseFileNo.textContent = c.fileNo;
  els.caseTitle.textContent = c.title;
  els.caseMeta.textContent = c.primary ? `${c.sessionKey} · Owner 私密 · MEMORY.md` : `${c.sessionKey} · 隔离会话`;
  document.title = `${c.title} · Better Call Saul!`;
}

function welcomeCard() {
  return h(
    'section',
    { class: 'welcome' },
    h(
      'div',
      { class: 'billboard' },
      h('span', { class: 'billboard__bolt', 'aria-hidden': 'true' }),
      h('p', { class: 'billboard__kicker', text: 'Did you know that you have rights?' }),
      h('p', { class: 'billboard__line', text: 'The Constitution says you do.' }),
      h('p', { class: 'billboard__line', text: 'And so do I.' }),
      h('p', { class: 'billboard__cta', text: 'Better Call Saul!' }),
      h('p', { class: 'billboard__phone mono', text: '(505) 503-4455' }),
    ),
    h(
      'div',
      { class: 'welcome__memo' },
      h('p', {}, h('strong', { text: '欢迎光临律所。' }), ' 美甲店后屋，空调有点吵，但这里的律师从不挂你电话。'),
      h('p', { text: '从左侧挑一个快捷案情，或者直接把你的麻烦写在下面的陈述纸上。' }),
      h('p', { class: 'mono welcome__fine', text: 'Suite 160 · 9800 Montgomery Blvd NE · Albuquerque, NM' }),
    ),
    h(
      'div',
      { class: 'welcome__quick' },
      QUICK_CASES.map((q) => h('button', { type: 'button', class: 'chip chip--quick', onclick: () => useQuick(q) }, `${q.icon} ${q.title}`)),
    ),
  );
}

/* ---------------- voice (minimal) ---------------- */

const voice = { rec: null, audio: null, url: '', btn: null };

/** Encode Float32 mono samples to 16 kHz PCM16 WAV. */
function encodeWav(chunks, srcRate) {
  const total = chunks.reduce((n, c) => n + c.length, 0);
  const input = new Float32Array(total);
  let off = 0;
  for (const c of chunks) { input.set(c, off); off += c.length; }
  const rate = 16000;
  const ratio = srcRate / rate;
  const len = Math.floor(total / ratio);
  const buf = new ArrayBuffer(44 + len * 2);
  const v = new DataView(buf);
  const str = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
  str(0, 'RIFF'); v.setUint32(4, 36 + len * 2, true); str(8, 'WAVE');
  str(12, 'fmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, rate, true); v.setUint32(28, rate * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
  str(36, 'data'); v.setUint32(40, len * 2, true);
  for (let i = 0; i < len; i++) {
    const s = Math.max(-1, Math.min(1, input[Math.floor(i * ratio)]));
    v.setInt16(44 + i * 2, s < 0 ? s * 0x8000 : s * 0x7fff, true);
  }
  return new Blob([buf], { type: 'audio/wav' });
}

async function toggleRecording() {
  if (voice.rec) return stopRecording();
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: true });
  } catch {
    return toast('麦克风被拒之门外——在浏览器里给律所开个权限吧');
  }
  const ctx = new AudioContext();
  const src = ctx.createMediaStreamSource(stream);
  const node = ctx.createScriptProcessor(4096, 1, 1);
  const chunks = [];
  node.onaudioprocess = (e) => chunks.push(new Float32Array(e.inputBuffer.getChannelData(0)));
  src.connect(node);
  node.connect(ctx.destination);
  const started = Date.now();
  const tick = () => {
    const s = Math.floor((Date.now() - started) / 1000);
    els.micBtn.textContent = `⏹ 录音中 0:${String(s).padStart(2, '0')}`;
    if (s >= 60) stopRecording();
  };
  voice.rec = { stream, ctx, node, src, chunks, timer: setInterval(tick, 250) };
  els.micBtn.classList.add('is-recording');
  tick();
}

async function stopRecording() {
  const r = voice.rec;
  if (!r) return;
  voice.rec = null;
  clearInterval(r.timer);
  r.node.disconnect();
  r.src.disconnect();
  r.stream.getTracks().forEach((t) => t.stop());
  const wav = encodeWav(r.chunks, r.ctx.sampleRate);
  r.ctx.close();
  els.micBtn.classList.remove('is-recording');
  els.micBtn.textContent = '…';
  els.micBtn.disabled = true;
  try {
    const res = await fetch('/api/voice/stt', { method: 'POST', headers: { 'Content-Type': 'audio/wav' }, body: wav });
    const j = await res.json().catch(() => ({}));
    if (!res.ok || !j.ok) return toast(j?.error?.message ?? '转写失败，Saul 没听清');
    if (!j.text) return toast('没听到内容，再说一遍？');
    els.input.value = els.input.value ? `${els.input.value} ${j.text}` : j.text;
    autoGrow();
    els.input.focus();
  } catch {
    toast('语音服务连不上');
  } finally {
    els.micBtn.textContent = '🎤';
    els.micBtn.disabled = false;
  }
}

function stopSpeaking() {
  voice.audio?.pause();
  if (voice.url) URL.revokeObjectURL(voice.url);
  if (voice.btn) voice.btn.textContent = '🔊 播报';
  voice.audio = null;
  voice.url = '';
  voice.btn = null;
}

async function toggleSpeak(msg, btn) {
  const wasMine = voice.btn === btn;
  stopSpeaking();
  if (wasMine) return;
  voice.btn = btn;
  btn.textContent = '…';
  try {
    const res = await fetch('/api/voice/tts', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text: msg.content }) });
    if (voice.btn !== btn) return;
    if (!res.ok || !(res.headers.get('content-type') ?? '').startsWith('audio/')) {
      const j = await res.json().catch(() => ({}));
      stopSpeaking();
      return toast(j?.error?.message ?? '播报暂不可用，请看文字版');
    }
    voice.url = URL.createObjectURL(await res.blob());
    voice.audio = new Audio(voice.url);
    voice.audio.onended = stopSpeaking;
    btn.textContent = '⏹ 停止';
    await voice.audio.play();
  } catch {
    if (voice.btn === btn) stopSpeaking();
    toast('播报失败，请看文字版');
  }
}

function makeMessageTools(msg, isLastAssistant) {
  return h(
    'footer',
    { class: 'msg__tools' },
    h('button', { type: 'button', class: 'tool', onclick: () => copyText(msg.content) }, '⧉ 复制'),
    msg.content && !msg.error ? h('button', { type: 'button', class: 'tool tool--speak', onclick: (e) => toggleSpeak(msg, e.currentTarget) }, '🔊 播报') : null,
    isLastAssistant ? h('button', { type: 'button', class: 'tool', onclick: regenerate }, '↻ 重新生成') : null,
    msg.error && !state.settings.demo
      ? h('button', { type: 'button', class: 'tool tool--accent', onclick: () => setDemo(true, true) }, '▶ 开启演示模式')
      : null,
    msg.demo ? h('span', { class: 'stamp stamp--demo', text: 'DEMO' }) : null,
    msg.stopped ? h('span', { class: 'stamp stamp--void', text: 'OBJECTION · 已中止' }) : null,
  );
}

function messageNode(c, msg, idx) {
  const isUser = msg.role === 'user';
  const isLastAssistant = !isUser && idx === c.messages.length - 1;
  if (isUser) {
    return h(
      'article',
      { class: 'msg msg--user', dataset: { idx: String(idx) } },
      h('header', { class: 'msg__head mono' }, h('span', { text: 'CLIENT STATEMENT' }), h('time', { datetime: new Date(msg.ts).toISOString(), text: fmtTime(msg.ts) })),
      h('div', { class: 'msg__body msg__body--plain', text: msg.content }),
    );
  }
  const body = h('div', { class: 'msg__body md' });
  if (msg.content) body.append(renderMarkdown(msg.content, { onCopyCode: copyText }));
  const tools = makeMessageTools(msg, isLastAssistant);
  return h(
    'article',
    { class: `msg msg--saul${msg.error ? ' msg--error' : ''}${msg.pending ? ' is-pending' : ''}`, dataset: { idx: String(idx) } },
    h(
      'header',
      { class: 'msg__head' },
      h('span', { class: 'msg__who' }, h('span', { 'aria-hidden': 'true', text: '⚖️' }), ' SAUL GOODMAN'),
      h('span', { class: 'msg__file mono', text: `${c.fileNo} · EXH. ${String(Math.ceil((idx + 1) / 2)).padStart(2, '0')}` }),
      h('time', { class: 'mono', datetime: new Date(msg.ts).toISOString(), text: fmtTime(msg.ts) }),
    ),
    msg.pending && !msg.content ? h('div', { class: 'typing', 'aria-label': 'Saul 正在翻卷宗' }, h('span'), h('span'), h('span'), h('em', { text: ' Saul 正在翻卷宗…' })) : body,
    msg.pending ? null : tools,
  );
}

function scrollThreadToBottom() {
  els.thread.scrollTo({ top: els.thread.scrollHeight, behavior: 'instant' });
}

function patchAssistantNode(c, idx, { finalize = false } = {}) {
  const msg = c.messages[idx];
  if (!msg) return;
  const nearBottom = els.thread.scrollHeight - els.thread.scrollTop - els.thread.clientHeight < 160;
  const existing = els.threadInner.querySelector(`article.msg[data-idx="${idx}"]`);
  if (!existing) {
    els.threadInner.append(messageNode(c, msg, idx));
    if (nearBottom) scrollThreadToBottom();
    return;
  }

  // Update body strictly in-place so the card DOM node never unmounts or replays its CSS entrance animation.
  let body = existing.querySelector('.msg__body.md');
  const typing = existing.querySelector('.typing');
  if (msg.content) {
    if (!body) {
      body = h('div', { class: 'msg__body md' });
      if (typing) typing.replaceWith(body);
      else existing.append(body);
    }
    body.replaceChildren(renderMarkdown(msg.content, { onCopyCode: copyText }));
  }

  if (finalize) {
    existing.classList.remove('is-pending');
    existing.classList.toggle('msg--error', Boolean(msg.error));
    // Remove stale "重新生成" buttons on earlier assistant messages without re-rendering them.
    for (const btn of els.threadInner.querySelectorAll('.msg__tools .tool')) {
      if (btn.textContent?.includes('重新生成')) btn.remove();
    }
    const oldFooter = existing.querySelector('footer.msg__tools');
    const nextFooter = makeMessageTools(msg, idx === c.messages.length - 1);
    if (oldFooter) oldFooter.replaceWith(nextFooter);
    else existing.append(nextFooter);
  }

  if (nearBottom) scrollThreadToBottom();
}

function renderThread({ keepScroll = false } = {}) {
  const c = activeCase();
  const nearBottom = els.thread.scrollHeight - els.thread.scrollTop - els.thread.clientHeight < 120;
  if (!c.messages.length) {
    els.threadInner.replaceChildren(welcomeCard());
    els.thread.scrollTop = 0;
    return;
  }
  els.threadInner.replaceChildren(...c.messages.map((m, i) => messageNode(c, m, i)));
  if (!keepScroll || nearBottom) scrollThreadToBottom();
}

let rafPending = false;
function scheduleStreamRender(c) {
  if (rafPending) return;
  rafPending = true;
  requestAnimationFrame(() => {
    rafPending = false;
    if (activeCase().id !== c.id) return;
    patchAssistantNode(c, c.messages.length - 1);
  });
}

function renderAll() {
  renderCases();
  renderDocket();
  const existingWelcome = els.threadInner.querySelector('.welcome');
  if (existingWelcome) {
    renderThread();
  } else {
    // Append only the new user + pending assistant cards without re-mounting previous messages.
    const userIdx = c.messages.length - 2;
    const assistantIdx = c.messages.length - 1;
    if (userIdx >= 0 && !els.threadInner.querySelector(`article.msg[data-idx="${userIdx}"]`)) {
      els.threadInner.append(messageNode(c, c.messages[userIdx], userIdx));
    }
    els.threadInner.append(messageNode(c, msg, assistantIdx));
    scrollThreadToBottom();
  }
  updateComposer();
}

/* ---------------- chat ---------------- */

function updateComposer() {
  const busy = Boolean(state.stream);
  els.stopBtn.hidden = !busy;
  els.sendBtn.disabled = busy;
  els.composer.classList.toggle('is-busy', busy);
}

function autoGrow() {
  els.input.style.height = 'auto';
  els.input.style.height = `${Math.min(els.input.scrollHeight, 220)}px`;
}

async function sendMessage(text) {
  const content = String(text ?? '').trim();
  if (!content || state.stream) return;
  const c = activeCase();
  c.messages.push({ role: 'user', content, ts: Date.now() });
  els.input.value = '';
  autoGrow();
  await runAssistant(c);
}

function regenerate() {
  if (state.stream) return;
  const c = activeCase();
  if (c.messages.at(-1)?.role === 'assistant') {
    const oldIdx = c.messages.length - 1;
    c.messages.pop();
    els.threadInner.querySelector(`article.msg[data-idx="${oldIdx}"]`)?.remove();
  }
  if (c.messages.at(-1)?.role !== 'user') return;
  runAssistant(c);
}

function stopStreaming() {
  state.stream?.controller.abort();
}

async function runAssistant(c) {
  const validMsgs = c.messages.filter((m) => !m.error && m.content);
  const lastUser = [...validMsgs].reverse().find((m) => m.role === 'user');
  const lastUserContent = lastUser?.content ?? validMsgs.at(-1)?.content ?? '';
  const deltaMessages = lastUserContent ? [{ role: 'user', content: lastUserContent }] : [];
  const msg = { role: 'assistant', content: '', ts: Date.now(), pending: true, demo: state.settings.demo };
  c.messages.push(msg);
  const controller = new AbortController();
  state.stream = { controller, caseId: c.id };
  persist();
  const existingWelcome = els.threadInner.querySelector('.welcome');
  if (existingWelcome) {
    renderThread();
  } else {
    // Append only the new user + pending assistant cards without re-mounting previous messages.
    const userIdx = c.messages.length - 2;
    const assistantIdx = c.messages.length - 1;
    if (userIdx >= 0 && !els.threadInner.querySelector(`article.msg[data-idx="${userIdx}"]`)) {
      els.threadInner.append(messageNode(c, c.messages[userIdx], userIdx));
    }
    els.threadInner.append(messageNode(c, msg, assistantIdx));
    scrollThreadToBottom();
  }
  updateComposer();

  const onDelta = (d) => {
    msg.content += d;
    scheduleStreamRender(c);
  };

  try {
    if (state.settings.demo) {
      await streamDemo(demoReplyFor(lastUserContent), onDelta, controller.signal);
    } else {
      await streamGateway(c.sessionKey, deltaMessages, onDelta, controller.signal);
    }
    if (!msg.content.trim()) throw new Error('网关返回了空回复。Saul 罕见地无话可说。');
  } catch (err) {
    if (err?.name === 'AbortError') {
      msg.stopped = true;
      if (!msg.content) msg.content = '_（客户打断了陈述。Saul 整理了一下领带。）_';
    } else {
      msg.error = true;
      msg.content = `### ⚠️ 庭审暂停\n\n${err?.message ?? String(err)}\n\n> 没接网关也没关系——打开**演示模式**，照样体验 Saul 的嘴皮子。`;
    }
  } finally {
    msg.pending = false;
    state.stream = null;
    persist();
    if (activeCase().id === c.id) patchAssistantNode(c, c.messages.length - 1, { finalize: true });
    renderCases();
    updateComposer();
    loadApprovals();
  }
}

/** POST /api/chat and parse the OpenAI-compatible SSE stream. */
async function streamGateway(sessionKey, messages, onDelta, signal) {
  const headers = { 'Content-Type': 'application/json' };
  const token = getToken();
  if (token) headers['x-saul-gateway-token'] = token;
  const res = await fetch('/api/chat', {
    method: 'POST',
    headers,
    body: JSON.stringify({ sessionKey, messages, historyMode: 'session_delta' }),
    signal,
  });
  if (!res.ok) {
    let message = `HTTP ${res.status}`;
    try {
      const j = await res.json();
      message = j?.error?.message ?? message;
      if (j?.error?.detail) message += `\n\n\`上游详情：${String(j.error.detail).replace(/`/gu, "'").slice(0, 300)}\``;
    } catch {
      /* non-JSON */
    }
    throw new Error(message);
  }
  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
  let buf = '';
  let eventName = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += value;
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).replace(/\r$/u, '');
      buf = buf.slice(nl + 1);
      if (!line) {
        eventName = '';
        continue;
      }
      if (line.startsWith('event:')) {
        eventName = line.slice(6).trim();
        continue;
      }
      if (!line.startsWith('data:')) continue;
      const data = line.slice(5).trim();
      if (data === '[DONE]') return;
      let j;
      try {
        j = JSON.parse(data);
      } catch {
        continue;
      }
      if (eventName === 'error' || j.error) {
        throw new Error(j.error?.message ?? '流式响应中断');
      }
      const delta = j.choices?.[0]?.delta?.content ?? j.choices?.[0]?.message?.content ?? '';
      if (delta) onDelta(delta);
    }
  }
}

/* ---------------- export ---------------- */

function exportCase() {
  const c = activeCase();
  if (!c.messages.length) return toast('卷宗还是空的，没东西可导出');
  const lines = [
    `# ${c.title}`,
    '',
    `- **卷宗编号**：${c.fileNo}`,
    `- **会话键**：\`${c.sessionKey}\``,
    `- **导出时间**：${fmtTime(Date.now())}`,
    '- **律所**：Law Offices of Saul Goodman & Associates · (505) 503-4455',
    '',
    '---',
    '',
  ];
  for (const m of c.messages) {
    lines.push(m.role === 'user' ? `## 🧾 客户陈述 · ${fmtTime(m.ts)}` : `## ⚖️ SAUL GOODMAN · ${fmtTime(m.ts)}${m.demo ? '（演示）' : ''}`);
    lines.push('', m.content, '');
  }
  lines.push('---', '', '*Saul 的回复仅供娱乐与参考，不构成法律意见。*', '');
  const blob = new Blob([lines.join('\n')], { type: 'text/markdown;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const safeName = `${c.fileNo.replace(/[^\w-]+/gu, '_')}_${c.title.replace(/[\\/:*?"<>|\s]+/gu, '_')}`.slice(0, 100);
  const a = h('a', { href: url, download: `${safeName}.md` });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  toast('卷宗已导出 · 记得锁进保险柜');
}

/* ---------------- drawer (narrow screens) ---------------- */

function openDrawer() {
  els.sidebar.classList.add('is-open');
  els.scrim.hidden = false;
  els.drawerToggle.setAttribute('aria-expanded', 'true');
}
function closeDrawer() {
  els.sidebar.classList.remove('is-open');
  els.scrim.hidden = true;
  els.drawerToggle.setAttribute('aria-expanded', 'false');
}

/* ---------------- settings dialog ---------------- */

function setDemo(on, announce = false) {
  state.settings.demo = on;
  saveSettings(state.settings);
  applyDemo();
  renderThread({ keepScroll: true });
  if (announce) toast(on ? '演示模式已开启 · DEMO MODE' : '演示模式已关闭，接入真实网关');
}

function openSettings() {
  els.demoToggle.checked = state.settings.demo;
  els.tokenInput.value = getToken();
  renderHealth();
  els.dialog.showModal();
  checkHealth();
}

/* ---------------- observability dialog ---------------- */

function fmtPct(rate) {
  return `${Math.round((Number(rate) || 0) * 100)}%`;
}

function renderMetricsData(m) {
  if (!m || !m.ok) {
    els.metricsSummary.textContent = '无法读取 /api/metrics';
    els.metricsGrid.replaceChildren();
    els.metricsTools.replaceChildren();
    els.metricsSpans.replaceChildren();
    return;
  }
  els.metricsSummary.textContent = m.dbAvailable
    ? `最近 ${m.windowHours}h · 共 ${m.totalSpans} 条脱敏 Span（SQLite 滚动遥测）`
    : `最近 ${m.windowHours}h · 尚无遥测数据（对话或触发工具后自动生成）`;

  const card = (k, v, sub) =>
    h(
      'div',
      { class: 'metric-card' },
      h('div', { class: 'metric-card__k mono', text: k }),
      h('div', { class: 'metric-card__v', text: v }),
      h('div', { class: 'metric-card__sub mono', text: sub }),
    );

  const webTtft = m.turns?.webTtftMs?.sampleCount
    ? `Web TTFT P50 ${m.turns.webTtftMs.p50}ms / P95 ${m.turns.webTtftMs.p95}ms`
    : 'Web TTFT 暂无样本';
  const ragTop = m.rag?.top1Score?.sampleCount
    ? `Top1 avg ${m.rag.top1Score.avg} · P50 ${m.rag.top1Score.p50} · ≥0.65:${m.rag.scoreBuckets?.['>=0.65'] ?? 0}`
    : 'Top1 暂无命中样本';
  const ttsMargin =
    m.tts?.englishChars?.minMarginTo900 !== null && m.tts?.englishChars?.minMarginTo900 !== undefined
      ? `EN max ${m.tts.englishChars.max}c · 距900余量 ${m.tts.englishChars.minMarginTo900}c`
      : '尚无语音合成样本';

  els.metricsGrid.replaceChildren(
    card(
      'TURNS / TTFT',
      `${m.turns?.count ?? 0} 轮 (${fmtPct(m.turns?.okRate)})`,
      `Turn P50 ${m.turns?.latencyMs?.p50 ?? 0}ms / P95 ${m.turns?.latencyMs?.p95 ?? 0}ms · ${webTtft}`,
    ),
    card(
      'RAG RECALL',
      `${m.rag?.count ?? 0} 次 · 命中 ${fmtPct(m.rag?.hitRate)}`,
      `${ragTop} · P50 ${m.rag?.latencyMs?.p50 ?? 0}ms`,
    ),
    card(
      'TOOLS & TAINT',
      `${m.tools?.total ?? 0} 次 · 成功 ${fmtPct(m.tools?.okRate)}`,
      `防注入污点拦截 ${m.tools?.taintBlocked ?? 0} 次`,
    ),
    card(
      'TTS & VOICE',
      `${m.tts?.count ?? 0} 次 · 缓存 ${fmtPct(m.tts?.cacheHitRate)}`,
      `降级 ${m.tts?.fallbackCount ?? 0} · 熔断 ${m.tts?.circuitOpenCount ?? 0} · ${ttsMargin}`,
    ),
    card(
      'KV CACHE & PREFIX',
      `${m.kvCache?.llmCalls ?? 0} 次 · 命中 ${fmtPct(m.kvCache?.cacheHitRate)}`,
      `前缀稳定 ${fmtPct(m.kvCache?.prefixStableRate)} (变异 ${m.kvCache?.prefixMutations ?? 0}) · 均长 ${m.kvCache?.avgSystemPromptChars ?? 0}c`,
    ),
    card(
      'CONTEXT & COMPACTION',
      `峰值占用 ${fmtPct(m.kvCache?.maxContextUtilization)}`,
      `裁剪 ${m.contextPrune?.count ?? 0} 次省 ${m.contextPrune?.totalSavedBytes ?? 0}B · 压缩 ${m.compaction?.count ?? 0} 次省 ${m.compaction?.totalSavedTokens ?? 0} tok`,
    ),
  );

  const toolEntries = Object.entries(m.tools?.byTool ?? {});
  if (toolEntries.length === 0) {
    els.metricsTools.replaceChildren(h('span', { class: 'pill pill--warn', text: '窗口内暂无工具调用记录' }));
  } else {
    els.metricsTools.replaceChildren(
      ...toolEntries.map(([name, st]) =>
        h('span', {
          class: `pill ${st.error > 0 ? 'pill--warn' : 'pill--ok'} mono`,
          text: `${name}: ${st.ok}/${st.total} ok${st.refused ? ` · ${st.refused} refused` : ''}${st.error ? ` · ${st.error} err` : ''}`,
        }),
      ),
    );
  }

  const spans = Array.isArray(m.recentSpans) ? m.recentSpans : [];
  if (spans.length === 0) {
    els.metricsSpans.replaceChildren(h('div', { class: 'span-row mono', text: '暂无最近 Span 记录。' }));
  } else {
    els.metricsSpans.replaceChildren(
      ...spans.map((sp) => {
        const badgeCls = sp.status === 'ok' ? 'pill--ok' : 'pill--warn';
        const attrPreview = Object.entries(sp.attributes ?? {})
          .slice(0, 4)
          .map(([k, v]) => `${k}=${v}`)
          .join(' ');
        return h(
          'div',
          { class: 'span-row mono' },
          h(
            'span',
            { class: 'span-row__main' },
            h('span', { class: `pill ${badgeCls}`, text: sp.status }),
            h('strong', { text: `${sp.kind}:${sp.name}` }),
            attrPreview ? h('span', { text: attrPreview }) : null,
          ),
          h('span', { class: 'span-row__meta', text: `${sp.durationMs}ms · ${fmtTime(sp.startTimeMs)}` }),
        );
      }),
    );
  }
}

async function loadMetrics(hours = state.metricsHours) {
  state.metricsHours = hours;
  els.metricsSummary.textContent = '正在刷新本地观测指标…';
  try {
    const r = await fetch(`/api/metrics?hours=${encodeURIComponent(hours)}`, { cache: 'no-store' });
    const data = await r.json();
    renderMetricsData(data);
  } catch {
    renderMetricsData(null);
  }
}

function openMetrics() {
  els.metricsDialog.showModal();
  loadMetrics(state.metricsHours);
}

/* ---------------- HITL approvals tray ---------------- */

const TAINT_LABELS = {
  vision_image: '图片/合同识图',
  web_lookup: '联网检索',
  rag_recall: '剧集回忆',
  external_tool: '外部工具',
  compaction_summary: '历史摘要压缩',
};

const SCOPE_LABELS = {
  private: '私有卷宗',
  public: '公开卷宗',
};

const ACTION_LABELS = {
  add: '写入',
  forget: '遗忘',
};

function approvalHeaders(extra = {}) {
  const headers = { ...extra };
  const token = getToken();
  if (token) headers['x-saul-gateway-token'] = token;
  return headers;
}

function fmtCountdown(expiresAt) {
  const remainingSec = Math.max(0, Math.floor((Number(expiresAt) - Date.now()) / 1000));
  const mm = String(Math.floor(remainingSec / 60)).padStart(2, '0');
  const ss = String(remainingSec % 60).padStart(2, '0');
  return `剩余 ${mm}:${ss}`;
}

function updateApprovalCountdowns() {
  if (!els.approvalsList) return;
  for (const el of els.approvalsList.querySelectorAll('[data-expires-at]')) {
    el.textContent = fmtCountdown(el.dataset.expiresAt);
  }
}

function renderApprovals() {
  if (!els.approvalsBar || !els.approvalsList || !els.approvalsCount) return;
  const items = Array.isArray(state.approvals) ? state.approvals : [];
  if (items.length === 0) {
    els.approvalsBar.hidden = true;
    els.approvalsCount.textContent = '0';
    els.approvalsList.replaceChildren();
    return;
  }
  els.approvalsBar.hidden = false;
  els.approvalsCount.textContent = `${items.length} 待签`;
  const cards = items.map((item) => {
    const busy = state.approvalsBusy.has(item.id);
    const taintLabel = TAINT_LABELS[item.taintSource] ?? String(item.taintSource || '外部工具');
    const scopeLabel = SCOPE_LABELS[item.scope] ?? String(item.scope || '');
    const actionLabel = ACTION_LABELS[item.action] ?? String(item.action || '');
    return h(
      'article',
      { class: 'approval-card', dataset: { approvalId: item.id } },
      h(
        'div',
        { class: 'approval-card__meta' },
        h('span', { class: 'approval-badge approval-badge--id mono', text: item.id }),
        h('span', { class: 'approval-badge approval-badge--taint', text: taintLabel }),
        h('span', { class: 'approval-badge approval-badge--scope', text: `${scopeLabel} · ${actionLabel}` }),
        h('span', { class: 'approval-badge approval-badge--lock', text: '仅 Owner 审批' }),
        h('span', { class: 'approval-card__countdown mono', dataset: { expiresAt: String(item.expiresAt) }, text: fmtCountdown(item.expiresAt) }),
      ),
      h('p', { class: 'approval-card__preview', text: item.preview || '（无预览）' }),
      h(
        'div',
        { class: 'approval-card__actions' },
        h(
          'button',
          {
            type: 'button',
            class: 'btn approval-btn approval-btn--approve',
            disabled: busy,
            onclick: () => decideApproval(item.id, 'approve'),
          },
          busy ? '处理中…' : '批准写入',
        ),
        h(
          'button',
          {
            type: 'button',
            class: 'btn approval-btn approval-btn--reject',
            disabled: busy,
            onclick: () => decideApproval(item.id, 'reject'),
          },
          '拒绝',
        ),
      ),
    );
  });
  els.approvalsList.replaceChildren(...cards);
}

async function loadApprovals() {
  if (!els.approvalsBar) return;
  try {
    const r = await fetch('/api/approvals?status=pending', {
      cache: 'no-store',
      headers: approvalHeaders(),
    });
    if (!r.ok) {
      if (r.status === 401 || r.status === 403) {
        state.approvals = [];
        renderApprovals();
      }
      return;
    }
    const data = await r.json().catch(() => null);
    state.approvals = Array.isArray(data?.items) ? data.items : [];
    renderApprovals();
  } catch {
    /* ignore transient network errors */
  }
}

async function decideApproval(id, action) {
  if (state.approvalsBusy.has(id)) return;
  state.approvalsBusy.add(id);
  renderApprovals();
  try {
    const r = await fetch(`/api/approvals/${encodeURIComponent(id)}/${action}`, {
      method: 'POST',
      headers: approvalHeaders({ 'Content-Type': 'application/json' }),
    });
    const data = await r.json().catch(() => ({}));
    if (!r.ok || !data?.ok) {
      toast(data?.error?.message ?? `审批操作失败（HTTP ${r.status}）`);
    } else if (action === 'approve') {
      toast(`已批准 ${id} · 卷宗已归档 ✅`);
    } else {
      toast(`已拒绝 ${id} · 未写入记忆`);
    }
  } catch {
    toast('审批请求失败，请检查本机服务');
  } finally {
    state.approvalsBusy.delete(id);
    await loadApprovals();
  }
}

/* ---------------- wire up ---------------- */

els.composer.addEventListener('submit', (e) => {
  e.preventDefault();
  sendMessage(els.input.value);
});
els.input.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    sendMessage(els.input.value);
  }
});
els.input.addEventListener('input', autoGrow);
els.stopBtn.addEventListener('click', stopStreaming);
els.micBtn.addEventListener('click', toggleRecording);
els.newCaseBtn.addEventListener('click', createCase);
els.exportBtn.addEventListener('click', exportCase);
els.drawerToggle.addEventListener('click', () => (els.sidebar.classList.contains('is-open') ? closeDrawer() : openDrawer()));
els.scrim.addEventListener('click', closeDrawer);
els.themeBtn.addEventListener('click', () => {
  state.settings.theme = state.settings.theme === 'night' ? 'kraft' : 'night';
  saveSettings(state.settings);
  applyTheme();
});
els.metricsBtn.addEventListener('click', openMetrics);
els.metricsWin24Btn.addEventListener('click', () => loadMetrics(24));
els.metricsWin168Btn.addEventListener('click', () => loadMetrics(168));
els.metricsRefreshBtn.addEventListener('click', () => loadMetrics(state.metricsHours));
els.approvalsRefreshBtn?.addEventListener('click', loadApprovals);
els.settingsBtn.addEventListener('click', openSettings);
els.recheckBtn.addEventListener('click', checkHealth);
els.tokenClearBtn.addEventListener('click', () => {
  els.tokenInput.value = '';
});
els.dialog.addEventListener('close', () => {
  if (els.dialog.returnValue !== 'save') return;
  setToken(els.tokenInput.value.trim());
  if (els.demoToggle.checked !== state.settings.demo) setDemo(els.demoToggle.checked);
  renderHealth();
  toast('设置已盖章生效 ✅');
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    if (state.stream) stopStreaming();
    closeDrawer();
  }
});

applyTheme();
applyDemo();
renderQuick();
renderAll();
checkHealth();
loadApprovals();
setInterval(checkHealth, 30_000);
setInterval(() => {
  if (!document.hidden) loadApprovals();
}, 15_000);
setInterval(() => {
  if (!document.hidden && state.approvals.length > 0) updateApprovalCountdowns();
}, 1_000);
