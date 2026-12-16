// localStorage-backed case file cabinet.

const CASES_KEY = 'saul-web:cases:v1';
const SETTINGS_KEY = 'saul-web:settings:v1';
const TOKEN_KEY = 'saul-web:gateway-token'; // sessionStorage only
export const PRIMARY_SESSION_KEY = 'agent:main:main';

function rid(len = 8) {
  const bytes = crypto.getRandomValues(new Uint8Array(len));
  return Array.from(bytes, (b) => 'abcdefghijkmnpqrstuvwxyz23456789'[b % 32]).join('');
}

function fileNo(seed) {
  let h = 0;
  for (const ch of seed) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return `FILE #ABQ-${String(2004 + (h % 20))}-${String(h % 10000).padStart(4, '0')}`;
}

function primaryCase() {
  return {
    id: 'main',
    title: 'Owner 私密卷宗',
    sessionKey: PRIMARY_SESSION_KEY,
    primary: true,
    fileNo: 'FILE #ABQ-2004-SG',
    createdAt: Date.now(),
    messages: [],
  };
}

function safeParse(raw, fallback) {
  try {
    return raw ? JSON.parse(raw) : fallback;
  } catch {
    return fallback;
  }
}

function normalizeCaseSessionKey(rawKey, id) {
  const safeId = String(id).replace(/[^A-Za-z0-9_-]/gu, '') || rid(8);
  const raw = String(rawKey ?? '');
  if (/^agent:saul:web:case:([A-Za-z0-9_-]+)$/u.test(raw)) {
    return raw.replace(/^agent:saul:web:case:/u, 'agent:main:web:group:case-');
  }
  return /^agent:main:[A-Za-z0-9:_.-]{1,140}$/u.test(raw) ? raw : `agent:main:web:group:case-${safeId}`;
}

export function loadCabinet() {
  const data = safeParse(localStorage.getItem(CASES_KEY), null);
  let cases = Array.isArray(data?.cases) ? data.cases.filter((c) => c && typeof c.id === 'string') : [];
  cases = cases.map((c) => ({
    ...c,
    title: String(c.title ?? '未命名卷宗').slice(0, 80),
    primary: Boolean(c.primary),
    sessionKey: c.primary ? PRIMARY_SESSION_KEY : normalizeCaseSessionKey(c.sessionKey, c.id),
    fileNo: typeof c.fileNo === 'string' ? c.fileNo.slice(0, 40) : fileNo(c.id),
    messages: Array.isArray(c.messages)
      ? c.messages
          .filter((m) => m && typeof m.content === 'string' && (m.role === 'user' || m.role === 'assistant'))
          .map((m) => ({ ...m, pending: false, ts: Number(m.ts) || Date.now() }))
      : [],
  }));
  if (!cases.some((c) => c.primary)) cases.unshift(primaryCase());
  const activeId = cases.some((c) => c.id === data?.activeId) ? data.activeId : cases[0].id;
  return { cases, activeId };
}

export function saveCabinet(cabinet) {
  try {
    localStorage.setItem(CASES_KEY, JSON.stringify(cabinet));
  } catch {
    /* quota exceeded — keep running in memory */
  }
}

export function newCase(n) {
  const id = rid(8);
  return {
    id,
    title: `新案件 #${n}`,
    sessionKey: `agent:main:web:group:case-${id}`,
    primary: false,
    fileNo: fileNo(id),
    createdAt: Date.now(),
    messages: [],
  };
}

export function loadSettings() {
  const s = safeParse(localStorage.getItem(SETTINGS_KEY), {});
  return {
    theme: s.theme === 'kraft' ? 'kraft' : 'night',
    demo: Boolean(s.demo),
    demoAuto: s.demoAuto !== false,
  };
}

export function saveSettings(settings) {
  localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
}

export function getToken() {
  return sessionStorage.getItem(TOKEN_KEY) ?? '';
}

export function setToken(token) {
  if (token) sessionStorage.setItem(TOKEN_KEY, token);
  else sessionStorage.removeItem(TOKEN_KEY);
}
