import { Sync, deriveRoom, newSecret, isValidSecret, b64u } from './sync.js';

// ---------- 작은 도구들 ----------
const $ = (id) => document.getElementById(id);
const el = (tag, cls, text) => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
};

const LS = {
  get(k, d) {
    try { const v = localStorage.getItem(k); return v == null ? d : JSON.parse(v); } catch { return d; }
  },
  set(k, v) {
    try { localStorage.setItem(k, JSON.stringify(v)); return true; } catch { return false; }
  },
  del(k) { try { localStorage.removeItem(k); } catch {} },
};
const K_ROOMS = 'jmg1:rooms';
// 주소만 열면 모두가 들어오는 오늘의 장부 키(공개 저장소에 있음, 하루용).
const FIXED_SECRET = 'LnzEWwT_YJBfHmGzkJh_LA';

// 오늘 장부의 기본값. 모든 기기가 같은 id·같은 시각으로 넣으므로 동시에 열어도 겹치지 않고,
// 누가 이름을 고치거나 지우면(더 늦은 시각) 그쪽이 이긴다.
const DEFAULT_TITLE = '조문객 부의록';
// 구분은 세 가지뿐: 봉투 / 봉투/방명록 / 방명록
const KIND_LABEL = { env: '봉투', both: '봉투/방명록', book: '방명록' };
function flagsOf(r) {
  let env = typeof r.env === 'boolean' ? r.env : r.kind !== 'book';
  let book = typeof r.book === 'boolean' ? r.book : r.kind !== 'env';
  if (!env && !book) env = true;
  return { env, book, kind: env && book ? 'both' : env ? 'env' : 'book' };
}
function kindMatch(g, f) {
  if (!f) return true;
  if (f === 'hasEnv') return g.kind !== 'book';
  if (f === 'hasBook') return g.kind !== 'env';
  return g.kind === f;
}
const SIDE_GROUP_ORDER = ['자녀', '며느리', '친손', '기타'];
const DEFAULT_SIDES = [
  ['자녀', ['유시연', '유홍연', '유수연', '유선연', '유금희', '유익', '유중연', '유대연']],
  ['며느리', ['우상화', '진영덕', '김선옥', '이연희', 'ban srey kong']],
  ['친손', ['유지영', '유도혁', '유지혜', '유형호', '유아름', '유지원', '유성준', '유한비']],
];
const SEED_TIME = 1795900000000; // 2026-11-29

function seedDefaults() {
  const recs = [{ id: '_meta', t: 'm', title: DEFAULT_TITLE, updatedAt: SEED_TIME }];
  let i = 0;
  for (const [grp, names] of DEFAULT_SIDES) {
    for (const label of names) {
      i++;
      recs.push({ id: 'sd' + String(i).padStart(2, '0'), t: 's', label, grp, deleted: false, createdAt: SEED_TIME + i, updatedAt: SEED_TIME + i });
    }
  }
  for (const raw of recs) {
    const r = sanitize(raw);
    if (r && !getRec(r.id)) putRec(r);
  }
}
const K_NICK = 'jmg1:nick';
const K_DEVICE = 'jmg1:device';
const K_MODE = 'jmg1:mode';
const K_DAY = 'jmg1:day';
const DAY_LABEL = { 1: '첫날', 2: '둘째날', 3: '셋째날' };
const dayLabel = (d) => DAY_LABEL[d] || (d ? d + '일차' : '');
const roomKey = (pk) => 'jmg1:room:' + pk;
const sideKey = (pk) => 'jmg1:side:' + pk;

const randomId = () => b64u(crypto.getRandomValues(new Uint8Array(12)));

let deviceId = LS.get(K_DEVICE, null);
if (typeof deviceId !== 'string' || !/^[A-Za-z0-9_-]{8,40}$/.test(deviceId)) {
  deviceId = randomId();
  LS.set(K_DEVICE, deviceId);
}

const won = (n) => (Number(n) || 0).toLocaleString('ko-KR') + '원';
const shortWon = (n) => {
  n = Number(n) || 0;
  if (n === 0) return '봉투 없음';
  if (n % 10000 === 0) return (n / 10000).toLocaleString('ko-KR') + '만원';
  return won(n);
};
const timeStr = (ms) => {
  const d = new Date(ms);
  const p = (x) => String(x).padStart(2, '0');
  return `${d.getMonth() + 1}/${d.getDate()} ${p(d.getHours())}:${p(d.getMinutes())}`;
};
const fullTime = (ms) => {
  const d = new Date(ms);
  const p = (x) => String(x).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
};

// "5" -> 5만원, "50000" -> 5만원, "5만" / "5만원" / "3.5" 모두 허용. 빈 값은 null(미입력).
function parseAmount(raw) {
  let s = String(raw ?? '').replace(/[\s,원]/g, '');
  if (s === '') return null;
  let mul = 0; // 0 = 단위 없음
  if (s.endsWith('만')) { s = s.slice(0, -1); mul = 10000; }
  else if (s.endsWith('천')) { s = s.slice(0, -1); mul = 1000; }
  if (!/^\d+(\.\d+)?$/.test(s)) return NaN;
  const v = Number(s);
  if (!Number.isFinite(v)) return NaN;
  // 단위가 없으면: 1000 이상은 원 단위(50000), 그보다 작으면 만원 단위(5 = 5만원)
  const amount = mul ? Math.round(v * mul) : (v >= 1000 ? Math.round(v) : Math.round(v * 10000));
  if (amount < 0 || amount > 1e10) return NaN;
  return amount;
}
// 입력칸에 다시 넣을 때 같은 금액으로 읽히는 표기
const amountToInput = (n) => {
  if (!n) return '0';
  if (n % 10000 === 0) return (n / 10000 >= 1000 ? (n / 10000) + '만' : String(n / 10000));
  if (n < 1000) return (n / 1000) + '천';
  return String(n); // 만원 단위가 아니면 원 그대로(1000 이상이므로 원으로 읽힘)
};

const CHO = 'ㄱㄲㄴㄷㄸㄹㅁㅂㅃㅅㅆㅇㅈㅉㅊㅋㅌㅍㅎ';
const chosung = (s) => [...s].map((c) => {
  const code = c.charCodeAt(0) - 0xac00;
  return code >= 0 && code < 11172 ? CHO[Math.floor(code / 588)] : c;
}).join('');
const isChoQuery = (q) => /^[ㄱ-ㅎ]+$/.test(q);
const norm = (s) => String(s || '').replace(/\s+/g, '').toLowerCase();

// ---------- 기록 검증 ----------
const MAX_TIME = 4102444800000; // 2100년
const CTRL_RE = new RegExp('[\\u0000-\\u001f\\u007f\\u2028\\u2029]', 'g');
function str(v, max) {
  return typeof v === 'string' ? v.replace(CTRL_RE, ' ').trim().slice(0, max) : '';
}
function sanitize(r) {
  if (!r || typeof r !== 'object' || Array.isArray(r)) return null;
  const id = typeof r.id === 'string' ? r.id : '';
  if (!/^[A-Za-z0-9_-]{1,40}$/.test(id)) return null;
  const updatedAt = Number(r.updatedAt);
  // 먼 미래 시각은 거부(시계가 크게 틀린 기기나 악의적 기록이 영원히 이기는 것을 막음)
  if (!Number.isFinite(updatedAt) || updatedAt <= 0 || updatedAt > Math.min(MAX_TIME, Date.now() + 7 * 864e5)) return null;
  let createdAt = Number(r.createdAt);
  if (!Number.isFinite(createdAt) || createdAt <= 0 || createdAt > MAX_TIME) createdAt = updatedAt;
  if (r.t === 'm') {
    if (id !== '_meta') return null;
    return { id, t: 'm', title: str(r.title, 60), updatedAt };
  }
  if (id === '_meta') return null;
  if (r.t === 's') {
    return { id, t: 's', label: str(r.label, 30), grp: str(r.grp, 10), deleted: r.deleted === true, createdAt, updatedAt };
  }
  if (r.t === 'i') {
    return { id, t: 'i', label: str(r.label, 20), deleted: r.deleted === true, createdAt, updatedAt };
  }
  if (r.t === 'c') {
    const ok = (v) => typeof v === 'string' && /^[A-Za-z0-9_-]{1,40}$/.test(v);
    if (!ok(r.person) || !ok(r.item)) return null;
    return { id, t: 'c', person: r.person, item: r.item, on: r.on === true, by: str(r.by, 20), createdAt, updatedAt };
  }
  if (r.t === 'x') {
    // 지출: 내용 · 금액 · 메모
    let amount = Math.round(Number(r.amount));
    if (!Number.isFinite(amount) || amount < 0 || amount > 1e10) amount = 0;
    return { id, t: 'x', item: str(r.item, 40), amount, memo: str(r.memo, 100), by: str(r.by, 20), deleted: r.deleted === true, createdAt, updatedAt };
  }
  if (r.t === 'g') {
    let amount = Math.round(Number(r.amount));
    if (!Number.isFinite(amount) || amount < 0 || amount > 1e10) amount = 0;
    const side = typeof r.side === 'string' && /^[A-Za-z0-9_-]{0,40}$/.test(r.side) ? r.side : '';
    return {
      id, t: 'g',
      name: str(r.name, 40), amount, side,
      relation: str([str(r.relation, 100), str(r.memo, 100)].filter(Boolean).join(' / '), 160), memo: '', by: str(r.by, 20),
      ...flagsOf(r),
      day: Number.isInteger(r.day) && r.day >= 0 && r.day <= 9 ? r.day : 0, // 첫날=1, 둘째날=2 …
      deleted: r.deleted === true, createdAt, updatedAt,
    };
  }
  return null;
}

const canonical = (r) => JSON.stringify(Object.keys(r).sort().map((k) => [k, r[k]]));

// ---------- 상태 ----------
const state = {
  room: null,
  sync: null,
  meta: null,
  sides: new Map(),
  guests: new Map(),
  items: new Map(),   // 체크리스트 항목
  checks: new Map(),  // 체크(사람×항목)
  expenses: new Map(), // 지출
  numbers: new Map(),
  side: '',
  filterSide: '__all',
  search: '',
  // 받는 분 빠르게 지정 (명부 탭)
  assign: false,
  assignSide: '',
  assignPicking: true,
  assignOnlyUnknown: true,
  assignKeep: new Set(),
  sort: 'name', // 명부 기본: 이름 가나다순
  mode: LS.get(K_MODE, 'env') === 'book' ? 'book' : 'env',
  kindFilter: '',
  dayFilter: 0,
  day: (() => { const d = Number(LS.get(K_DAY, 2)); return d >= 1 && d <= 3 ? d : 2; })(),
  online: [],
  editingId: null,
  sessionDirty: new Set(),
  storageWarned: false,
};

function getRec(id) {
  if (id === '_meta') return state.meta;
  return state.guests.get(id) || state.sides.get(id) || state.items.get(id) || state.checks.get(id) || state.expenses.get(id) || null;
}
function putRec(r) {
  if (r.t === 'm') state.meta = r;
  else if (r.t === 's') state.sides.set(r.id, r);
  else if (r.t === 'i') state.items.set(r.id, r);
  else if (r.t === 'c') state.checks.set(r.id, r);
  else if (r.t === 'x') state.expenses.set(r.id, r);
  else state.guests.set(r.id, r);
}
function allRecords() {
  const out = [...state.sides.values(), ...state.guests.values(), ...state.items.values(), ...state.checks.values(), ...state.expenses.values()];
  if (state.meta) out.unshift(state.meta);
  return out;
}

// 들어온 기록을 병합한다. 검증된 들어온 기록을 반환(무효면 null).
function merge(raw) {
  const r = sanitize(raw);
  if (!r) return null;
  const cur = getRec(r.id);
  if (cur && cur.t !== r.t) return null;
  if (!cur || r.updatedAt > cur.updatedAt || (r.updatedAt === cur.updatedAt && canonical(r) > canonical(cur))) {
    putRec(r);
    scheduleSave();
    scheduleRender();
  }
  return r;
}

// 내가 만든 변경: 저장 + 전송.
function commit(next) {
  const cur = getRec(next.id);
  next.updatedAt = Math.max(Date.now(), cur ? cur.updatedAt + 1 : 0);
  const r = sanitize(next);
  if (!r) return null;
  putRec(r);
  if (r.t === 'g') computeNumbers();
  state.sessionDirty.add(r.id);
  saveNow();
  scheduleRender();
  if (state.sync) state.sync.publish(r);
  return r;
}

// ---------- 저장 ----------
let saveTimer = null;
function scheduleSave() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(saveNow, 400);
}
function saveNow() {
  clearTimeout(saveTimer);
  if (!state.room) return;
  const acked = state.sync ? state.sync.ackedObject() : state.ackedInit || {};
  const ok = LS.set(roomKey(state.room.pk), { v: 1, records: allRecords(), acked });
  if (!ok && !state.storageWarned) {
    state.storageWarned = true;
    toast('이 기기에 저장하지 못했습니다(저장 공간 부족 또는 사생활 보호 모드). 인터넷 연결을 유지하세요.');
  }
  rememberRoom();
}
function rememberRoom() {
  if (!state.room) return;
  const rooms = LS.get(K_ROOMS, []).filter((x) => x && x.secret !== state.room.secret);
  rooms.unshift({ secret: state.room.secret, title: state.meta?.title || '', at: Date.now() });
  LS.set(K_ROOMS, rooms.slice(0, 20));
}
function loadLocal(pk) {
  const data = LS.get(roomKey(pk), null);
  if (!data || !Array.isArray(data.records)) return;
  state.ackedInit = {};
  if (data.acked && typeof data.acked === 'object' && !Array.isArray(data.acked)) {
    for (const [k, v] of Object.entries(data.acked)) {
      if (/^[A-Za-z0-9_-]{1,40}$/.test(k) && Number.isFinite(v)) state.ackedInit[k] = v;
    }
  }
  for (const raw of data.records) {
    const r = sanitize(raw);
    if (r) {
      const cur = getRec(r.id);
      if (!cur || r.updatedAt > cur.updatedAt) putRec(r);
    }
  }
}

// ---------- 화면 공통 ----------
let toastTimer = null;
// msg가 배열이면 [윗줄(굵게), 아랫줄] 두 줄로 보여준다.
function toast(msg, actionLabel, action) {
  const t = $('toast');
  t.replaceChildren();
  if (Array.isArray(msg)) {
    const box = el('div', 'toast-text');
    box.append(el('div', 'toast-main', msg[0]), el('div', 'toast-sub', msg[1]));
    t.append(box);
  } else {
    t.append(el('span', null, msg));
  }
  if (actionLabel) {
    const b = el('button', 'toast-btn', actionLabel);
    b.type = 'button';
    b.onclick = () => { t.hidden = true; action(); };
    t.append(b);
  }
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, actionLabel ? 7000 : 3500);
}

let renderPending = false;
function scheduleRender() {
  if (renderPending) return;
  renderPending = true;
  // requestAnimationFrame은 백그라운드 탭에서 멈추므로 타이머를 쓴다.
  setTimeout(() => { renderPending = false; renderAll(); }, 40);
}

function activeSides() {
  return [...state.sides.values()].filter((s) => !s.deleted && s.label)
    .sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : 1));
}
function sideLabel(id) {
  if (!id) return '모름';
  const s = state.sides.get(id);
  return s && s.label ? s.label : '모름';
}
function liveGuests() {
  return [...state.guests.values()].filter((g) => !g.deleted && g.name);
}
function computeNumbers() {
  const all = [...state.guests.values()].sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : 1));
  state.numbers = new Map(all.map((g, i) => [g.id, i + 1]));
}

// 같은 이름이 둘 이상이면(동명이인) 그때만 날짜를 붙여 구분한다.
let nameCount = new Map();
function countNames() {
  nameCount = new Map();
  for (const g of liveGuests()) { const n = norm(g.name); nameCount.set(n, (nameCount.get(n) || 0) + 1); }
}
const isNamesake = (g) => !!g.day && (nameCount.get(norm(g.name)) || 0) > 1;

function renderAll() {
  computeNumbers();
  countNames();
  const title = state.meta?.title || '조문객 부의록';
  $('room-title').textContent = title;
  document.title = title;
  // 받는 분이 아직 없으면 맨 위에 한 번에 넣는 칸을 보여준다.
  $('setup-form').hidden = activeSides().length > 0;
  $('btn-nick').textContent = '✎ ' + (getNick() || '입력자');
  $('tab-count').textContent = String(liveGuests().length);
  renderKindChips();
  renderDayChips();
  renderAmountChips();
  renderSideChips();
  renderRelationList();
  renderLatest();
  renderList();
  renderSummary();
  renderShareAdmin();
  renderChecklist();
  renderExpenses();
  renderStatus();
  checkDup();
}

// ---------- 입력 탭 ----------
const AMOUNTS = [50000, 100000, 150000, 200000, 300000];

// 입력 방식: 봉투 등록 / 방명록 등록 (기기마다 기억)
const MODE_LABEL = { env: '봉투', book: '방명록' };
function renderKindChips() {
  const box = $('kind-chips');
  if (!box.childElementCount) {
    for (const m of ['env', 'book']) {
      const b = el('button', 'chip', MODE_LABEL[m] + ' 등록');
      b.type = 'button';
      b.dataset.mode = m;
      b.onclick = () => {
        state.mode = m;
        LS.set(K_MODE, m);
        renderKindChips();
        checkDup();
        $('f-name').focus();
      };
      box.append(b);
    }
  }
  for (const b of box.children) b.classList.toggle('on', b.dataset.mode === state.mode);
  const env = state.mode === 'env';
  // 방명록에는 금액도, 받는 분도 없다
  $('amount-field').hidden = !env;
  $('side-more').hidden = !env;
  $('f-name').placeholder = env ? '봉투에 적힌 이름' : '방명록에 적힌 이름';
  markSideChips();
}

// 입력 날짜: 첫날 / 둘째날 / 셋째날 (기기마다 기억)
function renderDayChips() {
  const box = $('day-chips');
  if (!box.childElementCount) {
    for (const d of [1, 2, 3]) {
      const b = el('button', 'chip', DAY_LABEL[d]);
      b.type = 'button';
      b.dataset.day = String(d);
      b.onclick = () => {
        state.day = d;
        LS.set(K_DAY, d);
        renderDayChips();
        checkDup();
      };
      box.append(b);
    }
  }
  for (const b of box.children) b.classList.toggle('on', Number(b.dataset.day) === state.day);
}

function renderAmountChips() {
  const box = $('amount-chips');
  const cur = parseAmount($('f-amount').value);
  if (!box.childElementCount) {
    for (const a of AMOUNTS) {
      const b = el('button', 'chip', (a / 10000) + '만');
      b.type = 'button';
      b.dataset.amount = String(a);
      b.onclick = () => {
        $('f-amount').value = amountToInput(a);
        updateAmountPreview();
        renderAmountChips();
      };
      box.append(b);
    }
  }
  for (const b of box.children) b.classList.toggle('on', cur === Number(b.dataset.amount));
}

function updateAmountPreview() {
  const v = parseAmount($('f-amount').value);
  const p = $('amount-preview');
  if (v === null) p.textContent = '';
  else if (Number.isNaN(v)) p.textContent = '숫자로 입력하세요';
  else p.textContent = '= ' + won(v);
  p.classList.toggle('error', Number.isNaN(v));
}

function markSideChips() {
  for (const b of $('side-chips').querySelectorAll('button[data-side]')) b.classList.toggle('on', b.dataset.side === state.side);
  // 지금 누구 손님으로 들어가는지 버튼에 항상 보이게 한다.
  $('side-current').textContent = sideLabel(state.side);
  const label = (state.mode === 'book' ? '방명록' : '봉투') + ' 등록';
  $('btn-save').textContent = state.mode === 'env' && state.side ? label + ' → ' + sideLabel(state.side) : label;
}

function renderSideChips() {
  const box = $('side-chips');
  const sides = activeSides();
  if (state.side && !sides.some((s) => s.id === state.side)) state.side = '';
  const key = JSON.stringify(sides.map((s) => [s.id, s.label, s.grp]));
  if (box.dataset.key === key) { markSideChips(); return; }
  box.dataset.key = key;
  box.replaceChildren();
  const mk = (id, label) => {
    const b = el('button', 'chip', label);
    b.type = 'button';
    b.dataset.side = id;
    b.onclick = () => {
      state.side = id;
      if (state.room) LS.set(sideKey(state.room.pk), id);
      markSideChips();
    };
    return b;
  };
  const head = el('div', 'chip-group');
  head.append(mk('', '모름'));
  box.append(head);
  // 자녀 / 며느리 / 친손 / 기타 묶음으로 보여준다.
  const groups = new Map();
  for (const s of sides) {
    const g = s.grp || '기타';
    if (!groups.has(g)) groups.set(g, []);
    groups.get(g).push(s);
  }
  const order = [...SIDE_GROUP_ORDER.filter((g) => groups.has(g)), ...[...groups.keys()].filter((g) => !SIDE_GROUP_ORDER.includes(g))];
  for (const g of order) {
    const row = el('div', 'chip-group');
    if (groups.size > 1) row.append(el('span', 'chip-group-label', g));
    for (const s of groups.get(g)) row.append(mk(s.id, s.label));
    box.append(row);
  }
  const tail = el('div', 'chip-group');
  if (groups.size > 1) tail.append(el('span', 'chip-group-label', ''));
  box.append(tail);
  const add = el('button', 'chip add', '+ 추가');
  add.type = 'button';
  add.onclick = () => {
    const label = str(prompt('받는 분(상주) 이름을 입력하세요\n예: 장남 김OO') || '', 30);
    if (!label) return;
    const r = addSide(label);
    if (r) { state.side = r.id; LS.set(sideKey(state.room.pk), r.id); renderSideChips(); }
  };
  tail.append(add);
  markSideChips();
}

function addSide(label) {
  const exists = activeSides().find((s) => norm(s.label) === norm(label));
  if (exists) return exists;
  const now = Date.now();
  return commit({ id: 's' + randomId(), t: 's', label, deleted: false, createdAt: now });
}

function renderRelationList() {
  const counts = new Map();
  for (const g of liveGuests()) if (g.relation) counts.set(g.relation, (counts.get(g.relation) || 0) + 1);
  const top = [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 50);
  const dl = $('relation-list');
  dl.replaceChildren(...top.map(([v]) => { const o = el('option'); o.value = v; return o; }));
}

function guestRow(g, opts = {}) {
  const li = el('li', 'row');
  li.tabIndex = 0;
  li.setAttribute('role', 'button');
  const main = el('div', 'row-main');
  const no = el('span', 'no', '#' + (state.numbers.get(g.id) || '?'));
  const name = el('span', 'name', g.name);
  const amt = el('span', 'amt' + (!g.env || g.amount === 0 ? ' zero' : ''), g.env ? shortWon(g.amount) : '-');
  main.append(no, name, amt);
  const sub = el('div', 'row-sub');
  // 봉투 ✓ / 방명록 ✓ 표시
  if (g.env) sub.append(el('span', 'tag env', '봉투 ✓'));
  if (g.book) sub.append(el('span', 'tag book', '방명록 ✓'));
  if (isNamesake(g)) sub.append(el('span', 'tag day', dayLabel(g.day)));
  const bits = [];
  if (g.side) bits.push(sideLabel(g.side));
  if (g.relation) bits.push(g.relation);
  if (bits.length) sub.append(el('span', null, bits.join(' · ')));
  const meta = el('div', 'row-meta');
  let metaText = (g.by || '익명') + ' · ' + timeStr(g.createdAt);
  if (g.deleted) metaText += ' · 삭제됨 ' + timeStr(g.updatedAt);
  else if (state.sync && !state.sync.isAcked(g)) metaText += ' · 전송 대기';
  if (g.deleted) li.classList.add('deleted');
  meta.textContent = metaText;
  li.append(main, sub, meta);
  if (state.assign && !g.deleted && !opts.latest) {
    li.classList.add('assign-row');
    if (state.assignSide && sideOf(g) === state.assignSide) li.classList.add('assigned');
    const tap = () => assignTap(g.id);
    li.onclick = tap;
    li.onkeydown = (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); tap(); } };
    return li;
  }
  const open = () => openEdit(g.id);
  li.onclick = open;
  li.onkeydown = (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); open(); } };
  return li;
}

function renderLatest() {
  const list = liveGuests().sort((a, b) => b.updatedAt - a.updatedAt).slice(0, 8);
  const ul = $('latest-list');
  if (!list.length) {
    ul.replaceChildren(el('li', 'empty', '아직 등록된 조문객이 없습니다.'));
    return;
  }
  ul.replaceChildren(...list.map((g) => guestRow(g, { latest: true })));
}

function guestSummary(g) {
  const flags = [g.env ? '봉투 ' + shortWon(g.amount) : null, g.book ? '방명록' : null].filter(Boolean).join(' + ');
  return `#${state.numbers.get(g.id)} ${g.name} · ${flags}${g.day ? ' · ' + dayLabel(g.day) : ''}${g.relation ? ' · ' + g.relation : ''}`;
}

// 같은 이름 확인: 반대쪽(봉투↔방명록)에만 있는 분이면 연결 대상.
function sameName(name) {
  const n = norm(name);
  return n ? liveGuests().filter((g) => norm(g.name) === n) : [];
}

// 날짜가 없는 옛 기록은 어느 날짜와도 연결될 수 있다.
const sameDay = (g) => !g.day || g.day === state.day;

function checkDup() {
  const box = $('dup-warn');
  const same = sameName($('f-name').value);
  if (!same.length) { box.hidden = true; return; }
  const flag = state.mode;
  const other = MODE_LABEL[flag === 'env' ? 'book' : 'env'];
  const linkable = same.filter((g) => !g[flag] && sameDay(g));
  box.replaceChildren();
  if (linkable.length === 1) {
    box.append(el('b', null, `${other}에 같은 이름이 있어요 → 등록하면 한 분으로 연결합니다`));
  } else if (linkable.length > 1) {
    box.append(el('b', null, `같은 이름이 ${linkable.length}명 있어요. 어느 분인지 눌러 주세요`));
  } else {
    box.append(el('b', null, `같은 이름이 이미 ${MODE_LABEL[flag]}로 등록돼 있어요 (중복인지 확인)`));
  }
  for (const g of same.slice(0, 5)) {
    if (linkable.length > 1 && !g[flag]) {
      const b = el('button', 'btn small link-btn', guestSummary(g) + '  ← 이 분');
      b.type = 'button';
      b.onclick = () => doEntry(g.id);
      box.append(b);
    } else {
      box.append(el('div', null, guestSummary(g)));
    }
  }
  if (linkable.length) {
    const b = el('button', 'btn small', '다른 사람이에요 (새로 등록)');
    b.type = 'button';
    b.onclick = () => doEntry('new');
    box.append(b);
  }
  box.hidden = false;
}

function submitEntry(e) {
  e.preventDefault();
  // 봉투 등록 중 이름칸에서 엔터(일부 안드로이드 키보드)로 제출되면 저장하지 말고 금액칸으로.
  if (state.mode === 'env' && !e.submitter && document.activeElement === $('f-name') && $('f-amount').value === '') {
    $('f-amount').focus();
    return;
  }
  doEntry(null);
}

// target: null = 자동(반대쪽에 같은 이름이 한 분이면 연결), 'new' = 새로 등록, 그 밖 = 연결할 기록 id
function doEntry(target) {
  const name = str($('f-name').value, 40);
  if (!name) { $('f-name').focus(); return; }
  const env = state.mode === 'env';
  let amount = 0;
  if (env) {
    amount = parseAmount($('f-amount').value);
    if (Number.isNaN(amount)) { toast('금액을 숫자로 입력하세요 (예: 5 = 5만원)'); $('f-amount').focus(); return; }
    if (amount === null) amount = 0;
  }
  const rel = str($('f-relation').value, 160);
  if (target === null) {
    const linkable = sameName(name).filter((g) => !g[state.mode] && sameDay(g));
    if (linkable.length === 1) target = linkable[0].id;
    else if (linkable.length > 1) { checkDup(); toast('같은 이름이 여러 명이에요. 위에서 어느 분인지 골라 주세요'); return; }
    else target = 'new';
  }

  let r;
  let before = null;
  if (target !== 'new') {
    const g = state.guests.get(target);
    if (!g || g.deleted) { toast('연결할 기록을 찾지 못했습니다. 다시 시도하세요'); return; }
    before = { env: g.env, book: g.book, amount: g.amount, side: g.side, relation: g.relation };
    const relation = !rel || norm(g.relation).includes(norm(rel)) ? g.relation : str([g.relation, rel].filter(Boolean).join(' / '), 160);
    r = commit({
      ...g, [state.mode]: true, relation,
      ...(env ? { amount, side: state.side || g.side } : {}),
    });
  } else {
    r = commit({
      id: 'g' + randomId(), t: 'g', name, amount, side: env ? state.side : '',
      env, book: !env, relation: rel, memo: '', day: state.day,
      by: getNick() || '익명', deleted: false, createdAt: Date.now(),
    });
  }
  if (!r) return;

  $('f-name').value = '';
  $('f-amount').value = '';
  $('f-relation').value = '';
  state.side = '';
  markSideChips();
  $('side-more').open = false;
  updateAmountPreview();
  renderAmountChips();
  checkDup();
  $('f-name').focus();

  const top = `${r.name} · ${r.env ? shortWon(r.amount) : '방명록'}`;
  const bottom = before
    ? '봉투 ✓ 방명록 ✓ 연결 완료'
    : (env ? '봉투' : '방명록') + ' 등록 완료' + (r.side ? ' → ' + sideLabel(r.side) : '');
  toast([top, bottom], '취소', () => {
    const cur = state.guests.get(r.id);
    if (!cur) return;
    if (before) {
      if (commit({ ...cur, ...before })) toast(`${cur.name} 연결을 취소했습니다`);
    } else if (!cur.deleted && commit({ ...cur, deleted: true })) {
      toast(`${cur.name} 등록을 취소했습니다 (명부 › 휴지통에서 되살릴 수 있음)`);
    }
  });
}

// ---------- 받는 분 빠르게 지정 ----------
// 받는 분을 하나 골라 두고, 명부에서 이름을 누르면 팝업 없이 바로 지정된다. 다시 누르면 '모름'으로 되돌린다.
function setAssign(on) {
  state.assign = on;
  state.assignKeep.clear();
  if (on) {
    state.filterSide = '__all';
    state.assignPicking = !state.assignSide;
  }
  renderList();
}

function assignTap(id) {
  const g = state.guests.get(id);
  if (!g || g.deleted) return;
  if (!state.assignSide) {
    state.assignPicking = true;
    renderAssign();
    toast('먼저 위에서 받는 분을 고르세요');
    return;
  }
  const to = sideOf(g) === state.assignSide ? '' : state.assignSide;
  state.assignKeep.add(id);
  commit({ ...g, side: to });
  toast(to ? `${g.name} → ${sideLabel(to)}` : `${g.name} → 모름 (취소)`);
}

function renderAssign() {
  $('btn-assign').hidden = state.assign || state.filterSide === '__trash';
  $('assign-panel').hidden = !state.assign;
  $('filter-chips').hidden = state.assign;
  if (!state.assign) return;
  const sides = activeSides();
  if (state.assignSide && !sides.some((s) => s.id === state.assignSide)) state.assignSide = '';
  const picking = state.assignPicking || !state.assignSide;
  $('assign-chips').hidden = !picking;
  $('assign-current').textContent = state.assignSide ? sideLabel(state.assignSide) : '받는 분을 고르세요';
  $('assign-change').hidden = picking;
  $('assign-unknown').checked = state.assignOnlyUnknown;
  const box = $('assign-chips');
  const key = JSON.stringify(sides.map((s) => [s.id, s.label, s.grp]));
  if (box.dataset.key !== key) {
    box.dataset.key = key;
    box.replaceChildren();
    const groups = new Map();
    for (const s of sides) {
      const g = s.grp || '기타';
      if (!groups.has(g)) groups.set(g, []);
      groups.get(g).push(s);
    }
    const order = [...SIDE_GROUP_ORDER.filter((g) => groups.has(g)), ...[...groups.keys()].filter((g) => !SIDE_GROUP_ORDER.includes(g))];
    for (const g of order) {
      const row = el('div', 'chip-group');
      if (groups.size > 1) row.append(el('span', 'chip-group-label', g));
      for (const s of groups.get(g)) {
        const b = el('button', 'chip', s.label);
        b.type = 'button';
        b.dataset.side = s.id;
        b.onclick = () => {
          state.assignSide = s.id;
          state.assignPicking = false;
          renderList();
        };
        row.append(b);
      }
      box.append(row);
    }
  }
  for (const b of box.querySelectorAll('button[data-side]')) b.classList.toggle('on', b.dataset.side === state.assignSide);
}

// ---------- 명부 탭 ----------
function renderFilterChips() {
  const box = $('filter-chips');
  // 받는 분 이름 버튼은 두지 않는다(봉투에 받는 분이 거의 없음). 합계 탭에서 누르면 그 분만 걸러 볼 수 있다.
  const opts = [['__all', '전체'], ['__trash', '휴지통']];
  if (state.filterSide !== '__all' && state.filterSide !== '__trash') {
    opts.splice(1, 0, [state.filterSide, sideLabel(state.filterSide) + ' ✕']);
  }
  if (!opts.some(([id]) => id === state.filterSide)) state.filterSide = '__all';
  // 바뀐 게 없으면 다시 만들지 않는다(누르는 중에 버튼이 바뀌어 터치가 씹히는 것 방지).
  const key = JSON.stringify([opts, state.filterSide, state.sort, state.kindFilter, state.dayFilter]);
  if (box.dataset.key === key) return;
  box.dataset.key = key;
  box.replaceChildren();
  for (const [id, label] of opts) {
    const b = el('button', 'chip' + (state.filterSide === id ? ' on' : '') + (id === '__trash' ? ' trash' : ''), label);
    b.type = 'button';
    // 이미 걸린 받는 분 버튼(✕)을 다시 누르면 전체로 돌아간다.
    b.onclick = () => { state.filterSide = state.filterSide === id && id !== '__all' ? '__all' : id; renderList(); };
    box.append(b);
  }
  const sel = el('select', 'sort');
  sel.setAttribute('aria-label', '정렬');
  for (const [v, l] of [['name', '이름 ㄱ→ㅎ'], ['nameDesc', '이름 ㅎ→ㄱ'], ['amount', '금액 많은순'], ['amountAsc', '금액 적은순'], ['new', '최신순'], ['no', '번호순']]) {
    const o = el('option', null, l);
    o.value = v;
    sel.append(o);
  }
  sel.value = state.sort;
  sel.onchange = () => { state.sort = sel.value; renderList(); };
  const ks = el('select', 'sort');
  ks.setAttribute('aria-label', '구분');
  for (const [v, l] of [['', '구분 전체'], ['env', '봉투'], ['both', '봉투/방명록'], ['book', '방명록']]) {
    const o = el('option', null, l);
    o.value = v;
    ks.append(o);
  }
  ks.value = state.kindFilter;
  ks.onchange = () => { state.kindFilter = ks.value; renderList(); };
  box.append(ks);
  const ds = el('select', 'sort');
  ds.setAttribute('aria-label', '날짜');
  for (const [v, l] of [[0, '날짜 전체'], [1, '첫날'], [2, '둘째날'], [3, '셋째날']]) {
    const o = el('option', null, l);
    o.value = String(v);
    ds.append(o);
  }
  ds.value = String(state.dayFilter);
  ds.onchange = () => { state.dayFilter = Number(ds.value); renderList(); };
  box.append(ds);
  box.append(sel);
}

function matches(g, q) {
  if (!q) return true;
  if (isChoQuery(q)) return chosung(g.name.replace(/\s+/g, '')).includes(q);
  const nq = norm(q);
  return norm(g.name).includes(nq) || norm(g.relation).includes(nq) || norm(g.memo).includes(nq)
    || norm(g.by).includes(nq) || norm(sideLabel(g.side)).includes(nq) || (g.day && norm(dayLabel(g.day)).includes(nq));
}

function sideOf(g) {
  // 지워진 상주에 속한 기록은 '모름'으로 본다.
  const s = state.sides.get(g.side);
  return s && !s.deleted && s.label ? g.side : '';
}

function unackedKey() {
  return state.sync ? allRecords().filter((r) => !state.sync.isAcked(r)).map((r) => r.id).join(',') : '';
}

// 이름/금액 머리줄: 누를 때마다 정렬 방향이 바뀐다.
function markSortHead() {
  const s = state.sort;
  $('sort-name').textContent = '이름' + (s === 'name' ? ' ▲' : s === 'nameDesc' ? ' ▼' : '');
  $('sort-amount').textContent = '금액' + (s === 'amount' ? ' ▼' : s === 'amountAsc' ? ' ▲' : '');
  $('sort-name').classList.toggle('on', s === 'name' || s === 'nameDesc');
  $('sort-amount').classList.toggle('on', s === 'amount' || s === 'amountAsc');
}

function setSort(sort) {
  state.sort = sort;
  renderList();
}

function renderList() {
  state.unackedKey = unackedKey(); // 이 상태로 그렸다는 표시
  if (state.assign) state.filterSide = '__all';
  renderFilterChips();
  markSortHead();
  const q = state.search.trim();
  const trash = state.filterSide === '__trash';
  const base = trash
    ? [...state.guests.values()].filter((g) => g.deleted && g.name)
    : liveGuests().filter((g) => (state.filterSide === '__all' || sideOf(g) === state.filterSide) && kindMatch(g, state.kindFilter) && (!state.dayFilter || g.day === state.dayFilter))
      .filter((g) => !(state.assign && state.assignOnlyUnknown) || sideOf(g) === '' || state.assignKeep.has(g.id));
  const list = base.filter((g) => matches(g, q));
  renderAssign();
  const no = (g) => state.numbers.get(g.id) || 0;
  const sorters = {
    new: (a, b) => b.createdAt - a.createdAt,
    no: (a, b) => no(a) - no(b),
    name: (a, b) => a.name.localeCompare(b.name, 'ko') || no(a) - no(b),
    nameDesc: (a, b) => b.name.localeCompare(a.name, 'ko') || no(a) - no(b),
    amountAsc: (a, b) => a.amount - b.amount || a.name.localeCompare(b.name, 'ko'),
    amount: (a, b) => b.amount - a.amount || a.name.localeCompare(b.name, 'ko'),
  };
  list.sort(trash ? (a, b) => b.updatedAt - a.updatedAt : (sorters[state.sort] || sorters.new));
  const total = list.reduce((s, g) => s + g.amount, 0);
  $('list-sum').textContent = trash
    ? `삭제된 기록 ${list.length}건 · 누르면 되살립니다`
    : `${list.length}명 · 합계 ${won(total)}`;
  const ul = $('full-list');
  if (!list.length) {
    ul.replaceChildren(el('li', 'empty', q ? '검색 결과가 없습니다.' : trash ? '삭제된 기록이 없습니다.' : '아직 등록된 조문객이 없습니다.'));
    return;
  }
  ul.replaceChildren(...list.map((g) => guestRow(g)));
}

function restoreGuest(id) {
  const g = state.guests.get(id);
  if (!g || !g.deleted) return;
  if (!confirm(`${g.name} (${shortWon(g.amount)}) 기록을 되살릴까요?`)) return;
  if (commit({ ...g, deleted: false })) toast(`${g.name} 기록을 되살렸습니다`);
}

// ---------- 수정 창 ----------
function editFormValues() {
  return {
    name: $('e-name').value,
    amount: $('e-amount').value,
    kind: $('e-kind').value,
    day: $('e-day').value,
    side: $('e-side').value,
    relation: $('e-relation').value,
  };
}

function updateEditPreview() {
  const v = parseAmount($('e-amount').value);
  const p = $('e-amount-preview');
  p.textContent = v === null ? '= 봉투 없음' : Number.isNaN(v) ? '숫자로 입력하세요' : '= ' + won(v);
  p.classList.toggle('error', Number.isNaN(v));
}

function openEdit(id) {
  const g = state.guests.get(id);
  if (!g) return;
  if (g.deleted) { restoreGuest(id); return; }
  state.editingId = id;
  $('e-name').value = g.name;
  $('e-kind').value = g.kind;
  $('e-day').value = String(g.day || 0);
  $('e-amount').value = amountToInput(g.amount);
  const sel = $('e-side');
  sel.replaceChildren();
  const opts = activeSides().map((s) => [s.id, s.label]);
  if (g.side && !opts.some(([sid]) => sid === g.side)) {
    const s = state.sides.get(g.side);
    opts.push([g.side, (s?.label || '알 수 없음') + (s?.deleted ? ' (삭제됨)' : '')]);
  }
  opts.unshift(['', '모름']);
  for (const [v, l] of opts) { const o = el('option', null, l); o.value = v; sel.append(o); }
  sel.value = g.side;
  $('e-relation').value = g.relation;
  $('e-info').textContent = `#${state.numbers.get(g.id)} · ${g.by || '익명'} 입력 · ${fullTime(g.createdAt)}`
    + (g.updatedAt - g.createdAt > 1000 ? ` · 마지막 수정 ${fullTime(g.updatedAt)}` : '');
  updateEditPreview();
  // 연 순간의 값을 기억해 두고, 저장할 때는 사용자가 바꾼 칸만 반영한다.
  state.editStart = editFormValues();
  $('edit-dialog').showModal();
}

function saveEdit(e) {
  e.preventDefault();
  const g = state.guests.get(state.editingId);
  if (!g || g.deleted) { $('edit-dialog').close(); toast('다른 분이 이 기록을 삭제했습니다'); return; }
  const now = editFormValues();
  const start = state.editStart || {};
  const patch = {};
  if (now.name !== start.name) {
    const name = str(now.name, 40);
    if (!name) { $('e-name').focus(); return; }
    patch.name = name;
  }
  if (now.amount !== start.amount) {
    let amount = parseAmount(now.amount);
    if (Number.isNaN(amount)) { toast('금액을 숫자로 입력하세요'); $('e-amount').focus(); return; }
    patch.amount = amount === null ? 0 : amount;
  }
  if (now.side !== start.side) patch.side = now.side;
  if (now.kind !== start.kind) {
    patch.env = now.kind !== 'book';
    patch.book = now.kind !== 'env';
    if (now.kind === 'book') patch.amount = 0;
  }
  if (now.relation !== start.relation) patch.relation = str(now.relation, 160);
  if (now.day !== start.day) patch.day = Number(now.day) || 0;
  $('edit-dialog').close();
  if (!Object.keys(patch).length) return;
  if (commit({ ...g, ...patch })) toast('수정했습니다');
  else toast('수정하지 못했습니다. 다시 시도하세요.');
}

function deleteEdit() {
  const g = state.guests.get(state.editingId);
  if (!g) return;
  if (!confirm(`${g.name} (${shortWon(g.amount)}) 기록을 삭제할까요?\n(명부 › 휴지통에서 되살릴 수 있습니다)`)) return;
  $('edit-dialog').close();
  if (!commit({ ...g, deleted: true })) { toast('삭제하지 못했습니다'); return; }
  toast(`${g.name} 삭제됨`, '되돌리기', () => {
    const cur = state.guests.get(g.id);
    if (cur && cur.deleted) commit({ ...cur, deleted: false });
  });
}

// ---------- 합계 탭 ----------
function table(id, head, rows, onRow) {
  const t = $(id);
  t.replaceChildren();
  const thead = el('thead');
  const tr = el('tr');
  for (const h of head) tr.append(el('th', null, h));
  thead.append(tr);
  const tbody = el('tbody');
  rows.forEach((r, idx) => {
    const row = el('tr');
    r.forEach((c, i) => row.append(el('td', i > 0 ? 'num' : null, c)));
    if (onRow) {
      row.className = 'clickable';
      row.tabIndex = 0;
      row.onclick = () => onRow(idx);
      row.onkeydown = (e) => { if (e.key === 'Enter') onRow(idx); };
    }
    tbody.append(row);
  });
  if (!rows.length) {
    const row = el('tr');
    const td = el('td', 'empty', '없음');
    td.colSpan = head.length;
    row.append(td);
    tbody.append(row);
  }
  t.append(thead, tbody);
}

function renderSummary() {
  const list = liveGuests();
  const total = list.reduce((s, g) => s + g.amount, 0);
  const env = list.filter((g) => g.kind !== 'book').length;
  const book = list.filter((g) => g.kind !== 'env').length;
  const stats = $('stats');
  stats.replaceChildren();
  const stat = (label, value) => {
    const d = el('div', 'stat');
    d.append(el('div', 'stat-label', label), el('div', 'stat-value', value));
    return d;
  };
  stats.append(stat('조문객', list.length + '명'), stat('봉투', env + '건'), stat('방명록', book + '명'), stat('부의금 합계', won(total)));
  const spent = liveExpenses().reduce((s, x) => s + x.amount, 0);
  if (spent) stats.append(stat('지출 합계', won(spent)), stat('남은 돈', won(total - spent)));
  const kinds = ['env', 'both', 'book'];
  const kindRows = kinds.map((k) => {
    const gs = list.filter((g) => g.kind === k);
    return [KIND_LABEL[k], gs.length + '명', k === 'book' ? '-' : won(gs.reduce((s, g) => s + g.amount, 0))];
  });
  const days = [...new Set(list.map((g) => g.day || 0))].sort((a, b) => (a || 99) - (b || 99));
  const dayRows = days.map((d) => {
    const gs = list.filter((g) => (g.day || 0) === d);
    return [d ? dayLabel(d) : '날짜 없음', gs.length + '명', won(gs.reduce((s, g) => s + g.amount, 0))];
  });
  table('by-day', ['날짜', '인원', '부의금'], dayRows, (i) => {
    state.dayFilter = days[i] || 0;
    state.kindFilter = '';
    state.filterSide = '__all';
    state.search = '';
    $('search').value = '';
    showTab('list');
    renderList();
  });
  table('by-kind', ['구분', '인원', '금액'], kindRows, (i) => {
    state.kindFilter = kinds[i];
    state.filterSide = '__all';
    state.search = '';
    $('search').value = '';
    showTab('list');
    renderList();
  });

  const bySide = new Map();
  for (const g of list) {
    const k = sideOf(g);
    const v = bySide.get(k) || { n: 0, sum: 0 };
    v.n++; v.sum += g.amount;
    bySide.set(k, v);
  }
  const sideKeys = [...activeSides().map((s) => s.id), ''].filter((k) => bySide.has(k));
  const sideRows = sideKeys.map((k) => [sideLabel(k), bySide.get(k).n + '명', won(bySide.get(k).sum)]);
  table('by-side', ['받는 분', '인원', '금액'], sideRows, (i) => {
    state.filterSide = sideKeys[i];
    state.search = '';
    $('search').value = '';
    state.sort = 'name';
    showTab('list');
    renderList();
  });
  renderSideLists();
  renderKindLists();
  renderKakao();
  renderFullKakao();

  const byAmt = new Map();
  for (const g of list) byAmt.set(g.amount, (byAmt.get(g.amount) || 0) + 1);
  const amtRows = [...byAmt.entries()].sort((a, b) => b[0] - a[0])
    .map(([a, n]) => [shortWon(a), n + '건', won(a * n)]);
  table('by-amount', ['금액', '건수', '소계'], amtRows);

  const byUser = new Map();
  for (const g of list) {
    const k = g.by || '익명';
    const v = byUser.get(k) || { n: 0, sum: 0 };
    v.n++; v.sum += g.amount;
    byUser.set(k, v);
  }
  const userRows = [...byUser.entries()].sort((a, b) => b[1].n - a[1].n)
    .map(([k, v]) => [k, v.n + '건', won(v.sum)]);
  table('by-user', ['입력자', '건수', '금액'], userRows);
}

// 받는 분(형제)별로 묶은 명단: [{ key, label, guests, sum }]
// envOnly: 엑셀·인쇄·카톡 추출은 봉투 낸 분만(구분이 '방명록'인 분은 뺀다)
function groupsBySide(envOnly = true) {
  const list = envOnly ? sortedForExport() : sortedGuests();
  const keys = [...activeSides().map((s) => s.id), ''];
  return keys.map((key) => {
    const guests = list.filter((g) => sideOf(g) === key);
    return { key, label: sideLabel(key), guests, sum: guests.reduce((s, g) => s + g.amount, 0) };
  }).filter((grp) => grp.guests.length);
}

const openGroups = new Set();
function renderSideLists() {
  const box = $('side-lists');
  box.replaceChildren();
  const groups = groupsBySide(false);
  if (!groups.length) { box.append(el('p', 'muted', '아직 없습니다.')); return; }
  for (const grp of groups) {
    const det = el('details', 'side-group');
    det.open = openGroups.has(grp.key);
    det.ontoggle = () => { if (det.open) openGroups.add(grp.key); else openGroups.delete(grp.key); };
    const sum = el('summary');
    sum.append(el('span', 'sg-name', grp.label), el('span', 'sg-sum', `${grp.guests.length}명 · ${won(grp.sum)}`));
    det.append(sum);
    const ul = el('ul', 'sg-list');
    for (const g of grp.guests) {
      const li = el('li');
      li.append(
        el('span', 'no', '#' + state.numbers.get(g.id)),
        el('span', 'sg-guest', g.name + (g.relation ? ` (${g.relation})` : '') + (g.memo ? ` – ${g.memo}` : '')),
        el('span', 'amt' + (g.amount ? '' : ' zero'), shortWon(g.amount)),
      );
      li.onclick = () => openEdit(g.id);
      ul.append(li);
    }
    det.append(ul);
    box.append(det);
  }
}

// 나눈 명단(봉투 / 봉투/방명록 / 방명록) + 합친 명단 (화면 보기용, 가나다순)
function renderKindLists() {
  const box = $('kind-lists');
  box.replaceChildren();
  const all = sortedGuests();
  const lists = [
    { key: '__env', label: '봉투', guests: all.filter((g) => g.kind === 'env'), money: true, tags: false },
    { key: '__envbook', label: '봉투/방명록', guests: all.filter((g) => g.kind === 'both'), money: true, tags: false },
    { key: '__book', label: '방명록', guests: all.filter((g) => g.kind === 'book'), money: false, tags: false },
    { key: '__all', label: '합친 명단', guests: all, money: true, tags: true },
  ];
  for (const L of lists) {
    const det = el('details', 'side-group');
    det.open = openGroups.has(L.key);
    det.ontoggle = () => { if (det.open) openGroups.add(L.key); else openGroups.delete(L.key); };
    const sum = el('summary');
    const total = L.guests.reduce((s, g) => s + g.amount, 0);
    sum.append(el('span', 'sg-name', L.label), el('span', 'sg-sum', `${L.guests.length}명` + (L.money ? ` · ${won(total)}` : '')));
    det.append(sum);
    const ul = el('ul', 'sg-list');
    if (!L.guests.length) ul.append(el('li', 'muted', '아직 없습니다.'));
    L.guests.forEach((g, i) => {
      const li = el('li');
      const who = el('span', 'sg-guest', `${i + 1}. ${g.name}` + (g.relation ? ` (${g.relation})` : ''));
      if (L.tags) who.append(' ', el('span', 'tag ' + (g.kind === 'book' ? 'book' : 'env'), KIND_LABEL[g.kind]));
      li.append(who);
      if (L.money) li.append(el('span', 'amt' + (g.env && g.amount ? '' : ' zero'), g.env ? shortWon(g.amount) : '-'));
      li.onclick = () => openEdit(g.id);
      ul.append(li);
    });
    det.append(ul);
    box.append(det);
  }
}

// ---------- 체크리스트 ----------
function activeItems() {
  return [...state.items.values()].filter((i) => !i.deleted && i.label)
    .sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : 1));
}
const checkId = (person, item) => 'k' + person + item;
function isChecked(person, item) {
  const c = state.checks.get(checkId(person, item));
  return !!(c && c.on);
}

function toggleCheck(person, item) {
  const id = checkId(person, item);
  const cur = state.checks.get(id);
  commit({ id, t: 'c', person, item, on: !(cur && cur.on), by: getNick() || '익명', createdAt: cur ? cur.createdAt : Date.now() });
}

function renderChecklist() {
  const people = activeSides();
  const items = activeItems();
  const table = $('check-table');
  const key = JSON.stringify([people.map((p) => [p.id, p.label, p.grp]), items.map((i) => [i.id, i.label])]);
  if (table.dataset.key !== key) {
    table.dataset.key = key;
    table.replaceChildren();
    const thead = el('thead');
    const hr = el('tr');
    hr.append(el('th', null, '이름'));
    for (const it of items) {
      const th = el('th', 'ck-col');
      const lab = el('div', 'ck-label', it.label);
      const cnt = el('div', 'ck-count');
      cnt.dataset.item = it.id;
      const del = el('button', 'ck-del', '✕');
      del.type = 'button';
      del.title = it.label + ' 항목 지우기';
      del.onclick = () => {
        if (!confirm(`'${it.label}' 항목을 지울까요?`)) return;
        commit({ ...it, deleted: true });
      };
      th.append(lab, cnt, del);
      hr.append(th);
    }
    thead.append(hr);
    const tbody = el('tbody');
    let lastGrp = null;
    for (const p of people) {
      const grp = p.grp || '기타';
      if (grp !== lastGrp) {
        lastGrp = grp;
        const gr = el('tr', 'ck-grp');
        const td = el('td', null, grp);
        td.colSpan = items.length + 1;
        gr.append(td);
        tbody.append(gr);
      }
      const tr = el('tr');
      tr.append(el('td', 'ck-name', p.label));
      for (const it of items) {
        const td = el('td', 'ck-cell');
        const b = el('button', 'ck-box');
        b.type = 'button';
        b.dataset.person = p.id;
        b.dataset.item = it.id;
        b.setAttribute('aria-label', `${p.label} ${it.label}`);
        b.onclick = () => toggleCheck(p.id, it.id);
        td.append(b);
        tr.append(td);
      }
      tbody.append(tr);
    }
    table.append(thead, tbody);
  }
  // 체크 표시와 개수만 그 자리에서 바꾼다(누르는 중에 버튼이 바뀌지 않게).
  for (const b of table.querySelectorAll('.ck-box')) {
    const on = isChecked(b.dataset.person, b.dataset.item);
    b.classList.toggle('on', on);
    b.textContent = on ? '✓' : '';
    b.setAttribute('aria-pressed', on ? 'true' : 'false');
  }
  for (const c of table.querySelectorAll('.ck-count')) {
    const n = people.filter((p) => isChecked(p.id, c.dataset.item)).length;
    c.textContent = `${n}/${people.length}`;
  }
  $('check-empty').hidden = people.length > 0;
}

// ---------- 카톡용 글 ----------
function kakaoAmount(g) {
  if (!g.env || !g.amount) return '';
  return ' ' + (g.amount % 10000 === 0 ? (g.amount / 10000).toLocaleString('ko-KR') + '만' : won(g.amount));
}

function kakaoText(scope) {
  const all = sortedForExport();
  const groups = groupsBySide()
    .filter((grp) => scope === '__all' || grp.key === scope)
    .map((grp) => ({ ...grp, guests: [...grp.guests].sort((a, b) => a.name.localeCompare(b.name, 'ko')) }));
  const list = groups.flatMap((grp) => grp.guests);
  const total = list.reduce((s, g) => s + g.amount, 0);
  const lines = [];
  lines.push(`[${state.meta?.title || '부의록'}]`);
  if (scope !== '__all' && scope) lines.push(`받는 분: ${sideLabel(scope)}`);
  lines.push(`${timeStr(Date.now())} 기준 · ${list.length}명 · 부의금 ${won(total)}`);
  // 받는 분을 모르는 분은 머리줄 없이 맨 앞에, 받는 분이 적힌 분만 ■ 묶음으로.
  for (const grp of [...groups].sort((x, y) => (x.key ? 1 : 0) - (y.key ? 1 : 0))) {
    if (!grp.guests.length) continue;
    lines.push('');
    if (grp.key) lines.push(`■ ${grp.label} · ${grp.guests.length}명 · ${won(grp.sum)}`);
    grp.guests.forEach((g, i) => {
      // 카톡에는 '이름' 또는 '이름 금액'만 (구분·메모 없이)
      lines.push(`${i + 1}. ${g.name}${isNamesake(g) ? `(${dayLabel(g.day)})` : ''}${kakaoAmount(g)}`);
    });
  }
  if (!all.length) lines.push('', '아직 등록된 분이 없습니다.');
  return lines.join('\n');
}

function renderKakao() {
  const sel = $('kakao-scope');
  const opts = [['__all', '전체 명부'], ...groupsBySide().map((grp) => [grp.key, (grp.key ? grp.label : '받는 분 모름') + ` (${grp.guests.length}명)`])];
  const key = JSON.stringify(opts);
  if (sel.dataset.key !== key) {
    const prev = sel.value || '__all';
    sel.dataset.key = key;
    sel.replaceChildren(...opts.map(([v, l]) => { const o = el('option', null, l); o.value = v; return o; }));
    sel.value = opts.some(([v]) => v === prev) ? prev : '__all';
  }
  $('kakao-preview').textContent = kakaoText(sel.value);
}

async function copyKakao(full = false) {
  const text = full === true ? withFull(kakaoText)('__all') : kakaoText($('kakao-scope').value);
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const ta = el('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.append(ta);
    ta.select();
    document.execCommand('copy');
    ta.remove();
  }
  toast(['카톡용 명부를 복사했습니다', '카톡 대화방에 붙여넣기 하세요']);
}

// 엑셀·인쇄·받는 분별 명단·카톡 모두 이름 가나다순(같은 이름은 입력 순서)
function sortedGuests() {
  const no = (g) => state.numbers.get(g.id) || 0;
  return liveGuests().sort((a, b) => a.name.localeCompare(b.name, 'ko') || no(a) - no(b));
}
// 추출(엑셀·인쇄·카톡)에는 봉투 낸 분만 넣는다. 방명록 정보는 넣지 않는다.
// 숨은 화면(명부 탭 10초 안에 20번)에서 뽑을 때만 방명록까지 포함한다.
let exportFull = false;
function sortedForExport() {
  return exportFull ? sortedGuests() : sortedGuests().filter((g) => g.env);
}
function withFull(fn) {
  return (...args) => {
    exportFull = true;
    try { return fn(...args); } finally { exportFull = false; }
  };
}
const kindCol = () => (exportFull ? ['구분'] : []);
const kindVal = (g) => (exportFull ? [KIND_LABEL[g.kind]] : []);

// 명부 탭을 10초 안에 20번 누르면 숨은 화면을 연다.
const secretTaps = [];
function secretTap() {
  const now = Date.now();
  secretTaps.push(now);
  while (secretTaps.length && now - secretTaps[0] > 10000) secretTaps.shift();
  if (secretTaps.length < 20) return;
  secretTaps.length = 0;
  $('full-card').hidden = false;
  renderFullKakao();
  showTab('summary');
  $('full-card').scrollIntoView({ block: 'start' });
  toast(['숨은 화면을 열었습니다', '방명록 포함 추출']);
}
function renderFullKakao() {
  if ($('full-card').hidden) return;
  $('full-preview').textContent = withFull(kakaoText)('__all');
}

function csvCell(v) {
  let s = String(v ?? '');
  // 엑셀 수식 주입 방지
  if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
  return '"' + s.replace(/"/g, '""') + '"';
}

function safeFileName(s) {
  return (s || '부의록').replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').slice(0, 60);
}

function download(name, mime, content) {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = el('a');
  a.href = url;
  a.download = name;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

function exportCsv() {
  const rows = [['번호', '이름', ...kindCol(), '금액(원)', '받는 분', '관계/소속/메모', '입력자', '입력 시각', '날짜']];
  for (const g of sortedForExport()) {
    rows.push([state.numbers.get(g.id), g.name, ...kindVal(g), g.amount, sideLabel(sideOf(g)), g.relation, g.by, fullTime(g.createdAt), dayLabel(g.day)]);
  }
  const csv = '﻿' + rows.map((r) => r.map(csvCell).join(',')).join('\r\n') + '\r\n';
  const d = new Date();
  const stamp = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`;
  download(`${safeFileName(state.meta?.title)}_부의록${exportFull ? '_방명록포함' : ''}_${stamp}.csv`, 'text/csv;charset=utf-8', csv);
}

function dateStamp() {
  const d = new Date();
  return `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`;
}

function exportCsvBySide() {
  const rows = [['받는 분', '번호', '이름', ...kindCol(), '금액(원)', '관계/소속/메모', '입력자', '입력 시각', '날짜']];
  const pad = kindCol().map(() => '');
  let total = 0;
  let count = 0;
  for (const grp of groupsBySide()) {
    for (const g of grp.guests) {
      rows.push([grp.label, state.numbers.get(g.id), g.name, ...kindVal(g), g.amount, g.relation, g.by, fullTime(g.createdAt), dayLabel(g.day)]);
    }
    rows.push([`${grp.label} 소계`, '', `${grp.guests.length}명`, ...pad, grp.sum, '', '', '']);
    rows.push([]);
    total += grp.sum;
    count += grp.guests.length;
  }
  rows.push(['총계', '', `${count}명`, ...pad, total, '', '', '']);
  const csv = '﻿' + rows.map((r) => r.map(csvCell).join(',')).join('\r\n') + '\r\n';
  download(`${safeFileName(state.meta?.title)}_받는분별${exportFull ? '_방명록포함' : ''}_${dateStamp()}.csv`, 'text/csv;charset=utf-8', csv);
}

function printBySide() {
  const area = $('print-area');
  area.replaceChildren();
  const groups = groupsBySide();
  groups.forEach((grp, i) => {
    const sec = el('section', 'print-group');
    if (i > 0) sec.classList.add('page-break');
    sec.append(el('h1', null, `${state.meta?.title || '부의록'} — ${grp.label}`));
    sec.append(el('p', null, `${grp.guests.length}명 · 합계 ${won(grp.sum)} · ${fullTime(Date.now())} 기준`));
    const t = el('table', 'table');
    const thead = el('thead');
    const tr = el('tr');
    for (const h of ['번호', '이름', ...kindCol(), '금액', '관계/소속/메모']) tr.append(el('th', null, h));
    thead.append(tr);
    const tbody = el('tbody');
    for (const g of grp.guests) {
      const row = el('tr');
      [state.numbers.get(g.id), g.name, ...kindVal(g), g.amount ? won(g.amount) : '-', g.relation]
        .forEach((c, j) => row.append(el('td', j === 2 + kindCol().length ? 'num' : null, String(c ?? ''))));
      tbody.append(row);
    }
    t.append(thead, tbody);
    sec.append(t);
    area.append(sec);
  });
  window.print();
}

function exportBackup() {
  const data = { app: 'jomungaek', v: 1, room: state.room.pk, title: state.meta?.title || '', exportedAt: Date.now(), records: allRecords() };
  download(`${safeFileName(state.meta?.title)}_백업.json`, 'application/json', JSON.stringify(data, null, 1));
}

async function importBackup(file) {
  if (!file) return;
  if (file.size > 20 * 1024 * 1024) { toast('파일이 너무 큽니다'); return; }
  let data;
  try { data = JSON.parse(await file.text()); } catch { toast('백업 파일을 읽을 수 없습니다'); return; }
  if (!data || data.app !== 'jomungaek' || !Array.isArray(data.records)) { toast('이 앱의 백업 파일이 아닙니다'); return; }
  if (data.room !== state.room.pk) {
    const t = str(data.title, 60) || '이름 없음';
    if (!confirm(`이 백업은 다른 장부('${t}')의 것입니다.\n지금 장부에 합치면 함께 쓰는 모든 분께 반영됩니다. 합칠까요?`)) return;
  }
  let changed = 0;
  for (const raw of data.records) {
    const r = sanitize(raw);
    if (!r) continue;
    const before = getRec(r.id);
    merge(r);
    const after = getRec(r.id);
    if (after && after !== before) {
      changed++;
      if (state.sync) state.sync.publish(after);
    }
  }
  saveNow();
  toast(`백업에서 ${changed}건을 반영했습니다`);
}

function printList() {
  const area = $('print-area');
  area.replaceChildren();
  area.append(el('h1', null, (state.meta?.title || '부의록') + ' 부의록'));
  const list = sortedForExport();
  const total = list.reduce((s, g) => s + g.amount, 0);
  area.append(el('p', null, `${list.length}명 · 합계 ${won(total)} · ${fullTime(Date.now())} 기준`));
  const t = el('table', 'table');
  const tr = el('tr');
  for (const h of ['번호', '이름', ...kindCol(), '금액', '받는 분', '관계/소속/메모']) tr.append(el('th', null, h));
  const thead = el('thead');
  thead.append(tr);
  const tbody = el('tbody');
  for (const g of list) {
    const row = el('tr');
    [state.numbers.get(g.id), g.name, ...kindVal(g), g.amount ? won(g.amount) : '-', sideLabel(sideOf(g)), g.relation]
      .forEach((c, i) => row.append(el('td', i === 2 + kindCol().length ? 'num' : null, String(c ?? ''))));
    tbody.append(row);
  }
  t.append(thead, tbody);
  area.append(t);
  window.print();
}

// ---------- 공유 탭 ----------
function shareUrl() {
  const base = location.origin + location.pathname;
  return state.room.secret === FIXED_SECRET ? base : base + '#k=' + state.room.secret;
}

function renderShare() {
  const url = shareUrl();
  $('share-link').value = url;
  const box = $('qr');
  if (box.dataset.url !== url && window.qrcode) {
    try {
      const q = window.qrcode(0, 'M');
      q.addData(url);
      q.make();
      box.innerHTML = q.createSvgTag(5, 8);
      box.dataset.url = url;
    } catch { box.textContent = 'QR을 만들 수 없습니다'; }
  } else if (!window.qrcode) {
    box.textContent = 'QR을 불러오지 못했습니다 (링크를 복사해 보내세요)';
  }
  $('btn-share').hidden = !navigator.share;
}

function renderShareAdmin() {
  const ul = $('side-admin');
  ul.replaceChildren();
  const sides = activeSides();
  if (!sides.length) ul.append(el('li', 'muted', '아직 없습니다. 아래에서 추가하세요.'));
  for (const s of sides) {
    const li = el('li');
    li.append(el('span', 'side-name', s.label));
    const rn = el('button', 'btn small', '이름 변경');
    rn.type = 'button';
    rn.onclick = () => {
      const label = str(prompt('새 이름', s.label) || '', 30);
      if (label && label !== s.label) commit({ ...s, label });
    };
    const del = el('button', 'btn small danger', '삭제');
    del.type = 'button';
    del.onclick = () => {
      const n = liveGuests().filter((g) => g.side === s.id).length;
      if (!confirm(`'${s.label}'을(를) 목록에서 지울까요?` + (n ? `\n이 분께 등록된 ${n}건은 '모름'으로 보입니다.` : ''))) return;
      commit({ ...s, deleted: true });
    };
    li.append(rn, del);
    ul.append(li);
  }
  const te = $('title-edit');
  if (document.activeElement !== te) te.value = state.meta?.title || '';
}

function renderStatus() {
  const sync = state.sync;
  if (!sync) return;
  const st = sync.status();
  const pending = allRecords().filter((r) => !sync.isAcked(r)).length;
  const dot = $('sync-dot');
  let text, cls;
  if (st.open === 0) { cls = 'bad'; text = navigator.onLine === false ? '오프라인 · 이 기기에 저장 중' : '서버 연결 중… · 이 기기에 저장 중'; }
  else if (st.synced === 0) { cls = 'wait'; text = '명부 받아오는 중…'; }
  else if (pending > 0) { cls = 'wait'; text = `전송 중 ${pending}건`; }
  else { cls = 'ok'; text = '실시간 공유 중 · 저장됨'; }
  dot.className = 'dot ' + cls;
  $('sync-text').textContent = text;
  $('online-users').textContent = state.online.length ? '함께: ' + [...new Set(state.online)].join(', ') : '';

  const ul = $('relay-status');
  ul.replaceChildren(...st.relays.map((r) => {
    const label = r.status === 'open' ? (r.synced ? '연결됨' : '받는 중') : r.status === 'connecting' ? '연결 시도' : '끊김';
    const li = el('li', null, `${r.url.replace('wss://', '')} — ${label}${r.queue ? ` (보낼 것 ${r.queue})` : ''}`);
    return li;
  }));
}

// ---------- 입력자 ----------
function getNick() { return str(LS.get(K_NICK, ''), 20); }
function askNick(force) {
  if (!force && getNick()) return;
  $('nick-input').value = getNick();
  $('nick-dialog').showModal();
  setTimeout(() => $('nick-input').focus(), 50);
}

// ---------- 지출 ----------
function liveExpenses() {
  return [...state.expenses.values()].filter((x) => !x.deleted && x.item)
    .sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : 1));
}
function guestTotal() { return liveGuests().reduce((s, g) => s + g.amount, 0); }

function renderExpenses() {
  const xs = liveExpenses();
  const income = guestTotal();
  const spent = xs.reduce((s, x) => s + x.amount, 0);
  const stats = $('x-stats');
  stats.replaceChildren();
  const stat = (label, value, cls) => {
    const d = el('div', 'stat' + (cls ? ' ' + cls : ''));
    d.append(el('div', 'stat-label', label), el('div', 'stat-value', value));
    return d;
  };
  stats.append(stat('부의금', won(income)), stat('지출', won(spent)), stat('남은 돈', won(income - spent), 'wide'));
  $('x-count').textContent = xs.length ? `${xs.length}건 · ${won(spent)}` : '';
  $('x-empty').hidden = xs.length > 0;
  $('x-list').replaceChildren(...xs.map((x, i) => {
    const li = el('li', 'row');
    li.tabIndex = 0;
    li.setAttribute('role', 'button');
    const main = el('div', 'row-main');
    main.append(el('span', 'no', String(i + 1)), el('span', 'name', x.item), el('span', 'amt', shortWon(x.amount)));
    li.append(main);
    if (x.memo) li.append(el('div', 'row-sub', x.memo));
    let meta = (x.by || '익명') + ' · ' + timeStr(x.createdAt);
    if (state.sync && !state.sync.isAcked(x)) meta += ' · 전송 대기';
    li.append(el('div', 'row-meta', meta));
    const open = () => openExpense(x.id);
    li.onclick = open;
    li.onkeydown = (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); open(); } };
    return li;
  }));
  $('x-preview').textContent = expenseText();
}

function amountPreview(input, out) {
  const a = parseAmount(input.value);
  out.textContent = a == null ? '' : Number.isNaN(a) ? '금액을 다시 확인하세요' : '= ' + won(a);
}

function addExpense(e) {
  e.preventDefault();
  const item = str($('x-item').value, 40);
  const amount = parseAmount($('x-amount').value);
  if (!item) { toast('무엇에 쓴 돈인지 적어 주세요'); $('x-item').focus(); return; }
  if (amount == null || Number.isNaN(amount) || amount <= 0) { toast('금액을 확인하세요'); $('x-amount').focus(); return; }
  const r = commit({ id: 'x' + randomId(), t: 'x', item, amount, memo: str($('x-memo').value, 100), by: getNick() || '익명', deleted: false, createdAt: Date.now() });
  if (!r) { toast('저장하지 못했습니다'); return; }
  $('x-form').reset();
  $('x-amount-preview').textContent = '';
  toast(`지출 ${item} ${won(amount)} 추가`);
  $('x-item').focus();
}

let editingExpense = null;
function openExpense(id) {
  const x = state.expenses.get(id);
  if (!x) return;
  editingExpense = id;
  $('xe-item').value = x.item;
  $('xe-amount').value = amountToInput(x.amount);
  $('xe-memo').value = x.memo;
  amountPreview($('xe-amount'), $('xe-amount-preview'));
  $('xe-info').textContent = `${x.by || '익명'} · ${fullTime(x.createdAt)} 입력`;
  $('x-dialog').showModal();
}
function saveExpense(e) {
  e.preventDefault();
  const x = state.expenses.get(editingExpense);
  if (!x) { $('x-dialog').close(); return; }
  const item = str($('xe-item').value, 40);
  const amount = parseAmount($('xe-amount').value);
  if (!item) { toast('내용을 적어 주세요'); return; }
  if (amount == null || Number.isNaN(amount) || amount <= 0) { toast('금액을 확인하세요'); return; }
  const memo = str($('xe-memo').value, 100);
  $('x-dialog').close();
  if (item === x.item && amount === x.amount && memo === x.memo) return;
  commit({ ...x, item, amount, memo });
  toast('지출을 고쳤습니다');
}
function deleteExpense() {
  const x = state.expenses.get(editingExpense);
  if (!x) return;
  if (!confirm(`지출 '${x.item}' (${won(x.amount)})을 삭제할까요?`)) return;
  $('x-dialog').close();
  commit({ ...x, deleted: true });
  toast(`${x.item} 삭제됨`, '되돌리기', () => {
    const cur = state.expenses.get(x.id);
    if (cur) commit({ ...cur, deleted: false });
  });
}

function expenseText() {
  const xs = liveExpenses();
  const income = guestTotal();
  const spent = xs.reduce((s, x) => s + x.amount, 0);
  const lines = [`[${state.meta?.title || '부의록'} 지출]`, ''];
  xs.forEach((x, i) => lines.push(`${i + 1}. ${x.item} ${won(x.amount)}${x.memo ? ' (' + x.memo + ')' : ''}`));
  if (xs.length) lines.push('');
  lines.push(`부의금 ${won(income)}`, `지출 ${won(spent)}`, `남은 돈 ${won(income - spent)}`);
  return lines.join('\n');
}
async function copyExpense() {
  const text = expenseText();
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const ta = el('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.append(ta);
    ta.select();
    document.execCommand('copy');
    ta.remove();
  }
  toast(['지출 내역을 복사했습니다', '카톡 대화방에 붙여넣기 하세요']);
}
function exportExpenseCsv() {
  const xs = liveExpenses();
  const income = guestTotal();
  const spent = xs.reduce((s, x) => s + x.amount, 0);
  const rows = [['번호', '내용', '금액(원)', '메모', '입력자', '입력 시각']];
  xs.forEach((x, i) => rows.push([i + 1, x.item, x.amount, x.memo, x.by, fullTime(x.createdAt)]));
  rows.push([], ['', '부의금 합계', income], ['', '지출 합계', spent], ['', '남은 돈', income - spent]);
  const csv = '\ufeff' + rows.map((r) => r.map(csvCell).join(',')).join('\r\n') + '\r\n';
  const d = new Date();
  const stamp = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`;
  download(`${safeFileName(state.meta?.title)}_지출_${stamp}.csv`, 'text/csv;charset=utf-8', csv);
}

// ---------- 명부 완전히 지우기 ----------
// 모든 기록을 '빈 삭제 기록'으로 덮어쓴다. 서버(릴레이)에는 기록마다 최신본 하나만 남으므로
// 내용이 서버에서도 사라지고, 다른 기기도 다음에 열 때 빈 기록을 받아 비워진다.
function wipeAll() {
  const typed = prompt('명부·휴지통·체크·지출을 모든 기기에서 지웁니다. 되돌릴 수 없습니다.\n(먼저 엑셀이나 백업 파일로 저장해 두세요)\n\n지우려면 "전부 삭제"라고 입력하세요.');
  if (typed == null) return;
  if (typed.replace(/\s+/g, '') !== '전부삭제') { toast('입력이 달라 지우지 않았습니다'); return; }
  let n = 0;
  for (const r of allRecords()) {
    let next = null;
    if (r.t === 'g' && (r.name || r.amount || r.relation || r.by || r.side || !r.deleted)) {
      next = { id: r.id, t: 'g', name: '', amount: 0, side: '', relation: '', memo: '', by: '', env: true, book: false, day: 0, deleted: true, createdAt: r.createdAt };
    } else if (r.t === 'x' && (r.item || r.amount || r.memo || r.by || !r.deleted)) {
      next = { id: r.id, t: 'x', item: '', amount: 0, memo: '', by: '', deleted: true, createdAt: r.createdAt };
    } else if (r.t === 'c' && (r.on || r.by)) {
      next = { ...r, on: false, by: '' };
    } else if (r.t === 's' && !r.id.startsWith('sd') && (r.label || !r.deleted)) {
      next = { ...r, label: '', grp: '', deleted: true };
    }
    if (next && commit(next)) n++;
  }
  state.search = '';
  $('search').value = '';
  state.filterSide = '__all';
  renderAll();
  toast([`${n}건을 지웠습니다`, '다른 기기에도 곧 반영됩니다']);
}

// ---------- 장례 가이드: 체크 표시는 이 기기에만 저장 ----------
const K_GUIDE = 'jmg1:guide';
function setupGuide() {
  const boxes = [...document.querySelectorAll('#pane-guide input[type=checkbox]')];
  const saved = new Set(LS.get(K_GUIDE, []));
  boxes.forEach((b, i) => {
    b.checked = saved.has(i);
    b.onchange = () => LS.set(K_GUIDE, boxes.map((x, j) => (x.checked ? j : -1)).filter((j) => j >= 0));
  });
  $('btn-guide-reset').onclick = () => {
    if (!confirm('가이드의 체크 표시를 모두 지울까요?')) return;
    boxes.forEach((b) => { b.checked = false; });
    LS.del(K_GUIDE);
  };
}

// ---------- 탭 ----------
function showTab(name) {
  for (const t of document.querySelectorAll('.tab')) t.classList.toggle('active', t.dataset.tab === name);
  for (const p of document.querySelectorAll('.pane')) p.classList.toggle('active', p.id === 'pane-' + name);
  if (name === 'share') renderShare();
  if (name === 'entry' && matchMedia('(min-width: 900px)').matches) $('f-name').focus();
}

// ---------- 방 열기 ----------
async function openRoom(secret) {
  let room;
  try { room = await deriveRoom(secret); } catch { showHome('링크가 올바르지 않습니다. 공유받은 링크 전체를 다시 확인하세요.'); return; }
  state.room = room;
  loadLocal(room.pk);
  if (secret === FIXED_SECRET) seedDefaults();
  // 체크리스트 기본 항목 (모든 기기가 같은 id·시각이라 겹치지 않는다)
  ['상복 대여', '머리 삔', '완장', '상의', '하의', '넥타이', '와이셔츠'].forEach((label, i) => {
    const id = 'it' + String(i + 1).padStart(2, '0');
    if (!getRec(id)) putRec(sanitize({ id, t: 'i', label, deleted: false, createdAt: SEED_TIME + i, updatedAt: SEED_TIME + i }));
  });
  state.side = ''; // 봉투에 받는 분이 없는 경우가 대부분이라 늘 '모름'으로 시작
  $('home').hidden = true;
  $('app').hidden = false;
  state.sync = new Sync(room, {
    deviceId,
    getNick,
    acked: state.ackedInit,
    getLocal: allRecords,
    getRecord: getRec,
    onAckChange: () => scheduleSave(),
    onRecord: (rec) => merge(rec),
    onStatus: () => scheduleStatus(),
    onPresence: (list) => { state.online = list; scheduleStatus(); },
  });
  state.sync.start();
  // 머리줄 높이가 바뀌면(이름이 길거나 접속자가 많을 때) 아래 고정 영역 위치를 맞춘다.
  const top = document.querySelector('.topbar');
  const setTop = () => document.documentElement.style.setProperty('--top-h', top.offsetHeight + 'px');
  setTop();
  if (window.ResizeObserver) new ResizeObserver(setTop).observe(top);
  rememberRoom();
  renderAll();
  askNick(false);
}

let statusPending = false;
function scheduleStatus() {
  if (statusPending) return;
  statusPending = true;
  setTimeout(() => {
    statusPending = false;
    renderStatus();
    // "전송 대기" 표시가 바뀐 경우에만 목록을 다시 그린다.
    if (unackedKey() !== state.unackedKey) {
      renderList();
      renderLatest();
    }
  }, 400);
}

function showHome(error) {
  $('app').hidden = true;
  $('home').hidden = false;
  document.title = '조문객 부의록';
  $('join-error').textContent = error || '장부를 열지 못했습니다.';
}

function parseSecretFrom(text) {
  const s = String(text || '').trim();
  const m = s.match(/[#&?]k=([A-Za-z0-9_-]{22})(?![A-Za-z0-9_-])/);
  if (m) return m[1];
  if (isValidSecret(s)) return s;
  return null;
}

// 첫 화면에서 형제(받는 분) 이름을 한 번에 넣는다.
function setupSides(e) {
  e.preventDefault();
  const labels = $('setup-sides').value.split(/[,，、\n]/).map((x) => str(x, 30)).filter(Boolean).slice(0, 30);
  if (!labels.length) { $('setup-sides').focus(); return; }
  let first = null;
  for (const label of labels) {
    const r = addSide(label);
    if (r && !first) first = r;
  }
  $('setup-sides').value = '';
  if (first) { state.side = first.id; LS.set(sideKey(state.room.pk), first.id); }
  renderAll();
  $('f-name').focus();
  toast(`받는 분 ${labels.length}명을 추가했습니다`);
}

// ---------- 시작 ----------
function bind() {
  $('setup-form').addEventListener('submit', setupSides);
  $('btn-retry').onclick = () => location.reload();
  $('nick-skip').onclick = () => { LS.set(K_NICK, '익명'); $('nick-dialog').close(); renderAll(); };
  setupGuide();
  for (const t of document.querySelectorAll('.tab')) t.onclick = () => { showTab(t.dataset.tab); if (t.dataset.tab === 'list') secretTap(); };

  $('entry-form').addEventListener('submit', submitEntry);
  $('f-name').addEventListener('input', checkDup);
  $('f-name').addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.isComposing && e.keyCode !== 229) {
      e.preventDefault();
      if (state.mode === 'book') doEntry(null); else $('f-amount').focus();
    }
  });
  $('f-amount').addEventListener('input', () => { updateAmountPreview(); renderAmountChips(); });

  $('search').addEventListener('input', (e) => { state.search = e.target.value; renderList(); });
  $('btn-assign').onclick = () => setAssign(true);
  $('btn-assign-done').onclick = () => setAssign(false);
  $('assign-change').onclick = () => { state.assignPicking = true; renderAssign(); };
  $('assign-unknown').onchange = (e) => { state.assignOnlyUnknown = e.target.checked; state.assignKeep.clear(); renderList(); };

  $('edit-form').addEventListener('submit', saveEdit);
  $('e-cancel').onclick = () => $('edit-dialog').close();
  $('e-amount').addEventListener('input', updateEditPreview);
  $('e-delete').onclick = deleteEdit;

  $('x-form').addEventListener('submit', addExpense);
  $('x-amount').addEventListener('input', () => amountPreview($('x-amount'), $('x-amount-preview')));
  $('xe-amount').addEventListener('input', () => amountPreview($('xe-amount'), $('xe-amount-preview')));
  $('x-edit-form').addEventListener('submit', saveExpense);
  $('xe-cancel').onclick = () => $('x-dialog').close();
  $('xe-delete').onclick = deleteExpense;
  $('btn-x-kakao').onclick = copyExpense;
  $('btn-x-csv').onclick = exportExpenseCsv;
  $('btn-wipe').onclick = wipeAll;

  $('nick-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const n = str($('nick-input').value, 20);
    if (!n) return;
    LS.set(K_NICK, n);
    $('nick-dialog').close();
    renderAll();
    if (state.sync) state.sync.sendPresence();
  });
  $('btn-nick').onclick = () => askNick(true);

  $('btn-csv').onclick = exportCsv;
  $('btn-kakao').onclick = () => copyKakao();
  $('btn-full-kakao').onclick = () => copyKakao(true);
  $('btn-full-csv-side').onclick = withFull(exportCsvBySide);
  $('btn-full-csv').onclick = withFull(exportCsv);
  $('btn-full-print-side').onclick = withFull(printBySide);
  $('btn-full-print').onclick = withFull(printList);
  $('btn-full-hide').onclick = () => { $('full-card').hidden = true; };
  $('check-add-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const label = str($('check-add').value, 20);
    if (!label) return;
    if (activeItems().some((i) => norm(i.label) === norm(label))) { toast('이미 있는 항목입니다'); return; }
    commit({ id: 'i' + randomId(), t: 'i', label, deleted: false, createdAt: Date.now() });
    $('check-add').value = '';
  });
  $('sort-name').onclick = () => setSort(state.sort === 'name' ? 'nameDesc' : 'name');
  $('sort-amount').onclick = () => setSort(state.sort === 'amount' ? 'amountAsc' : 'amount');
  $('kakao-scope').onchange = renderKakao;
  $('btn-csv-side').onclick = exportCsvBySide;
  $('btn-print-side').onclick = printBySide;
  $('btn-backup').onclick = exportBackup;
  $('file-import').addEventListener('change', (e) => { importBackup(e.target.files[0]); e.target.value = ''; });
  $('btn-print').onclick = printList;

  $('btn-copy').onclick = async () => {
    const url = shareUrl();
    try { await navigator.clipboard.writeText(url); toast('링크를 복사했습니다. 카카오톡 등에 붙여넣으세요.'); }
    catch { $('share-link').select(); document.execCommand('copy'); toast('링크를 복사했습니다'); }
  };
  $('btn-share').onclick = async () => {
    try { await navigator.share({ title: (state.meta?.title || '부의록') + ' 부의록', text: '함께 부의록을 정리해요', url: shareUrl() }); } catch {}
  };
  $('share-link').onfocus = (e) => e.target.select();

  $('side-add-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const label = str($('side-add').value, 30);
    if (!label) return;
    addSide(label);
    $('side-add').value = '';
  });
  $('title-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const title = str($('title-edit').value, 60);
    if (!title) return;
    commit({ ...(state.meta || { id: '_meta', t: 'm' }), title });
    $('title-edit').blur();
    toast('장부 이름을 바꿨습니다');
  });

  window.addEventListener('hashchange', () => location.reload());
  window.addEventListener('pagehide', saveNow);
  document.addEventListener('visibilitychange', () => { if (document.hidden) saveNow(); });
  window.addEventListener('beforeunload', (e) => {
    if (!state.sync) return;
    const unsent = [...state.sessionDirty].map(getRec).filter((r) => r && !state.sync.isAcked(r));
    if (unsent.length) { e.preventDefault(); e.returnValue = ''; }
  });
  // 다른 탭에서 같은 장부를 고친 경우 반영
  window.addEventListener('storage', (e) => {
    if (!state.room || e.key !== roomKey(state.room.pk) || !e.newValue) return;
    try {
      const data = JSON.parse(e.newValue);
      if (Array.isArray(data.records)) for (const r of data.records) merge(r);
    } catch {}
  });
}

function start() {
  bind();
  if ('serviceWorker' in navigator && location.protocol === 'https:') {
    navigator.serviceWorker.register('sw.js').catch(() => {});
  }
  if (!window.NostrTools) {
    showHome('필요한 파일을 불러오지 못했습니다. 인터넷에 연결한 뒤 다시 시도하세요.');
    return;
  }
  // 주소만 열면 오늘 쓰는 하나의 장부로 바로 들어간다. (#k=…가 붙어 있으면 그 장부)
  openRoom(parseSecretFrom(location.hash) || FIXED_SECRET);
}

start();
