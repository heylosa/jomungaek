// 암호화 + Nostr 릴레이 동기화.
// 링크 속 비밀키(secret)에서 서명키와 AES 키를 만든다. 릴레이에는 암호문만 올라간다.

const NT = window.NostrTools;

export const RELAYS = [
  'wss://nos.lol',
  'wss://relay.primal.net',
  'wss://nostr.mom',
  'wss://offchain.pub',
  'wss://relay.snort.social',
  'wss://relay.nostr.net',
];

const KIND_RECORD = 30078;   // 교체형 이벤트: (작성자, d태그)마다 created_at이 가장 큰 1개만 남는다.
const KIND_PRESENCE = 20778; // 임시 이벤트: 릴레이가 저장하지 않고 전달만 한다.
const PAGE_LIMIT = 400;
const PUBLISH_TIMEOUT = 8000;
const SEND_GAP = 130;            // 릴레이마다 초당 약 7건 → created_at이 한 초에 몰리지 않는다.
const REPAIR_EVERY = 45000;      // 빠진 기록 주기 점검
const PAD = 256;                 // 암호문 길이로 내용 길이를 짐작하지 못하게 맞춤

const enc = new TextEncoder();
const dec = new TextDecoder();

export function b64u(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function unb64u(str) {
  if (typeof str !== 'string' || !/^[A-Za-z0-9_-]*$/.test(str)) throw new Error('bad base64');
  let s = str.replace(/-/g, '+').replace(/_/g, '/');
  while (s.length % 4) s += '=';
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function newSecret() {
  return b64u(crypto.getRandomValues(new Uint8Array(16)));
}

export function isValidSecret(s) {
  if (typeof s !== 'string' || !/^[A-Za-z0-9_-]{22}$/.test(s)) return false;
  try { return unb64u(s).length === 16; } catch { return false; }
}

export async function deriveRoom(secret) {
  if (!isValidSecret(secret)) throw new Error('잘못된 링크입니다');
  const base = await crypto.subtle.importKey('raw', unb64u(secret), 'HKDF', false, ['deriveBits', 'deriveKey']);
  const salt = enc.encode('jomungaek-v1');
  const sk = new Uint8Array(await crypto.subtle.deriveBits(
    { name: 'HKDF', hash: 'SHA-256', salt, info: enc.encode('nostr-sign') }, base, 256));
  const aesKey = await crypto.subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt, info: enc.encode('aes-gcm') }, base,
    { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  const pk = NT.getPublicKey(sk);
  return { secret, sk, pk, aesKey };
}

async function encryptJson(aesKey, obj, aad) {
  let text = JSON.stringify(obj);
  const pad = PAD - (enc.encode(text).length % PAD);
  if (pad < PAD) text += ' '.repeat(pad); // JSON 뒤 공백은 해석에 영향 없음
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: enc.encode(aad) }, aesKey, enc.encode(text)));
  return b64u(iv) + '.' + b64u(ct);
}

async function decryptJson(aesKey, content, aad) {
  if (typeof content !== 'string' || content.length > 20000) throw new Error('bad content');
  const parts = content.split('.');
  if (parts.length !== 2) throw new Error('bad content');
  const iv = unb64u(parts[0]);
  if (iv.length !== 12) throw new Error('bad iv');
  const pt = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv, additionalData: enc.encode(aad) }, aesKey, unb64u(parts[1]));
  return JSON.parse(dec.decode(pt));
}

function dTag(ev) {
  if (!Array.isArray(ev.tags)) return null;
  const t = ev.tags.find((x) => Array.isArray(x) && x[0] === 'd' && typeof x[1] === 'string');
  return t ? t[1] : null;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class Relay {
  constructor(url, hub) {
    this.url = url;
    this.hub = hub;
    this.ws = null;
    this.status = 'closed';
    this.backoff = 1500;
    this.pendingOk = new Map();
    this.chain = Promise.resolve();
    this.subs = new Map();
    this.remote = new Map();   // id -> 이 릴레이에 있다고 확인된 updatedAt
    this.seen = new Set();     // 이번 연결에서 받은 이벤트 id (쪽 넘김 종료 판단)
    this.synced = false;
    this.stopped = false;
    this.queue = new Set();    // 보낼 기록 id
    this.retry = new Map();    // id -> 실패 횟수
    this.draining = false;
    this.failStreak = 0;
  }

  connect() {
    if (this.ws || this.stopped) return;
    let ws;
    try { ws = new WebSocket(this.url); } catch { this.scheduleReconnect(); return; }
    this.ws = ws;
    this.status = 'connecting';
    this.synced = false;
    this.hub.emitStatus();
    const openTimer = setTimeout(() => { if (ws.readyState !== 1) this.drop(ws); }, 10000);
    ws.onopen = () => {
      clearTimeout(openTimer);
      if (this.ws !== ws) return;
      this.status = 'open';
      this.backoff = 1500;
      this.failStreak = 0;
      this.hub.emitStatus();
      this.hub.onRelayOpen(this);
    };
    ws.onmessage = (m) => {
      if (this.ws !== ws) return;
      if (typeof m.data !== 'string' || m.data.length > 100000) return;
      let msg;
      try { msg = JSON.parse(m.data); } catch { return; }
      if (Array.isArray(msg)) this.handle(msg);
    };
    ws.onclose = () => { clearTimeout(openTimer); this.drop(ws); };
    ws.onerror = () => {};
  }

  // 연결을 버리고 다시 잡는다(죽은 소켓 포함).
  drop(ws) {
    if (ws && this.ws !== ws) return;
    const cur = this.ws;
    this.ws = null;
    if (cur) {
      cur.onopen = cur.onmessage = cur.onclose = cur.onerror = null;
      try { cur.close(); } catch {}
    }
    this.status = 'closed';
    this.synced = false;
    this.subs.clear();
    for (const cb of this.pendingOk.values()) cb(false);
    this.pendingOk.clear();
    this.hub.emitStatus();
    this.scheduleReconnect();
  }

  scheduleReconnect() {
    if (this.stopped) return;
    clearTimeout(this.reconnectTimer);
    const wait = this.backoff + Math.random() * 1000;
    this.backoff = Math.min(this.backoff * 2, 30000);
    this.reconnectTimer = setTimeout(() => this.connect(), wait);
  }

  // 화면이 다시 켜졌거나 인터넷이 돌아왔을 때: 끊긴 건 바로, 오래 잠들었으면 살아 보여도 새로 연결.
  kick(force) {
    if (this.stopped) return;
    if (this.ws && force) { this.backoff = 300; this.drop(this.ws); return; }
    if (!this.ws) { clearTimeout(this.reconnectTimer); this.backoff = 1500; this.connect(); }
  }

  stop() {
    this.stopped = true;
    clearTimeout(this.reconnectTimer);
    const cur = this.ws;
    this.ws = null;
    if (cur) { cur.onclose = null; try { cur.close(); } catch {} }
    this.status = 'closed';
  }

  isOpen() { return !!this.ws && this.ws.readyState === 1; }

  send(arr) {
    if (!this.isOpen()) return false;
    try { this.ws.send(JSON.stringify(arr)); return true; } catch { return false; }
  }

  handle(msg) {
    const type = msg[0];
    if (type === 'EVENT') {
      const sub = this.subs.get(msg[1]);
      const ev = msg[2];
      if (!sub || !ev || typeof ev !== 'object') return;
      this.chain = this.chain.then(() => this.hub.onEvent(ev, this, sub)).catch(() => {});
    } else if (type === 'EOSE') {
      const sub = this.subs.get(msg[1]);
      if (sub) this.chain = this.chain.then(() => this.hub.onEose(this, sub)).catch(() => {});
    } else if (type === 'OK') {
      const cb = this.pendingOk.get(msg[1]);
      if (cb) {
        this.pendingOk.delete(msg[1]);
        const reason = typeof msg[3] === 'string' ? msg[3] : '';
        cb(msg[2] === true || reason.startsWith('duplicate'));
      }
    } else if (type === 'CLOSED') {
      const sub = this.subs.get(msg[1]);
      if (sub) {
        this.subs.delete(msg[1]);
        // 구독이 거절되면 동기화 완료로 보지 않고 잠시 후 다시 연결한다.
        if (sub.kind === 'fetch') setTimeout(() => { if (this.ws) this.drop(this.ws); }, 5000);
      }
    }
  }

  req(filter, info) {
    const id = info.kind[0] + Math.random().toString(36).slice(2, 10);
    this.subs.set(id, { id, filter, ...info, count: 0, fresh: 0, min: Infinity });
    this.send(['REQ', id, filter]);
    return id;
  }

  close(subId) {
    this.subs.delete(subId);
    this.send(['CLOSE', subId]);
  }

  publish(ev) {
    return new Promise((resolve) => {
      if (!this.send(['EVENT', ev])) return resolve(false);
      const t = setTimeout(() => { if (this.pendingOk.delete(ev.id)) resolve(false); }, PUBLISH_TIMEOUT);
      this.pendingOk.set(ev.id, (ok) => { clearTimeout(t); resolve(ok); });
    });
  }

  enqueue(id) {
    this.queue.add(id);
    this.drain();
  }

  async drain() {
    if (this.draining) return;
    this.draining = true;
    try {
      while (this.queue.size && this.isOpen()) {
        const id = this.queue.values().next().value;
        this.queue.delete(id);
        const rec = this.hub.h.getRecord(id); // 항상 지금 가진 최신본을 보낸다
        if (!rec || (this.remote.get(id) || 0) >= rec.updatedAt) continue;
        let ev;
        try { ev = await this.hub.sign(rec); } catch { continue; }
        const ok = await this.publish(ev);
        if (ok) {
          this.failStreak = 0;
          this.retry.delete(id);
          if ((this.remote.get(id) || 0) < rec.updatedAt) this.remote.set(id, rec.updatedAt);
          this.hub.onAck(id, rec.updatedAt);
          await sleep(SEND_GAP);
        } else {
          // 실패: 잠시 뒤 다시. 연속으로 실패하면 소켓이 죽은 것으로 보고 새로 연결.
          const tries = (this.retry.get(id) || 0) + 1;
          this.retry.set(id, tries);
          setTimeout(() => { if (!this.stopped) this.enqueue(id); }, Math.min(60000, 2000 * 2 ** Math.min(tries, 5)));
          this.failStreak++;
          this.hub.emitStatus();
          if (this.failStreak >= 3) { this.failStreak = 0; if (this.ws) this.drop(this.ws); break; }
          await sleep(800);
        }
      }
    } finally {
      this.draining = false;
      this.hub.emitStatus();
    }
  }
}

export class Sync {
  // handlers: onRecord(rec)->검증된 들어온 기록|null, getRecord(id), getLocal(), getNick(),
  //           onStatus(), onPresence(list), onAckChange(), deviceId, acked(초기값 객체)
  constructor(room, handlers) {
    this.room = room;
    this.h = handlers;
    this.relays = RELAYS.map((u) => new Relay(u, this));
    this.lastCreated = new Map(); // id -> 본 것 중 가장 큰 created_at
    this.acked = new Map(Object.entries(handlers.acked || {}).filter(([, v]) => Number.isFinite(v)));
    this.presence = new Map();
    this.deviceId = handlers.deviceId;
    this.started = false;
    this.hiddenAt = 0;
  }

  start() {
    if (this.started) return;
    this.started = true;
    for (const r of this.relays) r.connect();
    this.timers = [
      setInterval(() => this.sendPresence(), 25000),
      setInterval(() => this.emitPresence(), 10000),
      setInterval(() => { for (const r of this.relays) if (r.synced) this.repair(r); }, REPAIR_EVERY),
    ];
    this.onOnline = () => { for (const r of this.relays) r.kick(true); };
    this.onVis = () => {
      if (document.hidden) { this.hiddenAt = Date.now(); return; }
      const slept = this.hiddenAt && Date.now() - this.hiddenAt > 10000;
      this.hiddenAt = 0;
      for (const r of this.relays) r.kick(slept);
      this.sendPresence();
    };
    window.addEventListener('online', this.onOnline);
    document.addEventListener('visibilitychange', this.onVis);
  }

  stop() {
    this.started = false;
    (this.timers || []).forEach(clearInterval);
    window.removeEventListener('online', this.onOnline);
    document.removeEventListener('visibilitychange', this.onVis);
    for (const r of this.relays) r.stop();
  }

  emitStatus() { this.h.onStatus && this.h.onStatus(); }

  status() {
    return {
      open: this.relays.filter((r) => r.status === 'open').length,
      synced: this.relays.filter((r) => r.synced).length,
      total: this.relays.length,
      relays: this.relays.map((r) => ({ url: r.url, status: r.status, synced: r.synced, queue: r.queue.size })),
    };
  }

  isAcked(rec) { return (this.acked.get(rec.id) || 0) >= rec.updatedAt; }

  ackedObject() { return Object.fromEntries(this.acked); }

  onAck(id, updatedAt) {
    if ((this.acked.get(id) || 0) < updatedAt) {
      this.acked.set(id, updatedAt);
      this.h.onAckChange && this.h.onAckChange();
    }
    this.emitStatus();
  }

  onRelayOpen(r) {
    r.remote = new Map();
    r.seen = new Set();
    r.req({ kinds: [KIND_RECORD], authors: [this.room.pk], limit: PAGE_LIMIT }, { kind: 'fetch', main: true });
    r.req({ kinds: [KIND_PRESENCE], authors: [this.room.pk], since: Math.floor(Date.now() / 1000) - 60 }, { kind: 'presence' });
    this.sendPresence(r);
  }

  async onEvent(ev, r, sub) {
    if (ev.pubkey !== this.room.pk) return;
    if (sub.kind === 'presence') {
      if (ev.kind !== KIND_PRESENCE) return;
      if (Math.abs(ev.created_at - Date.now() / 1000) > 120) return;
      if (!NT.verifyEvent(ev)) return;
      let p;
      try { p = await decryptJson(this.room.aesKey, ev.content, 'presence'); } catch { return; }
      if (!p || typeof p.device !== 'string' || typeof p.nick !== 'string') return;
      if (p.device === this.deviceId) return;
      if (this.presence.size > 50 && !this.presence.has(p.device)) return;
      this.presence.set(p.device.slice(0, 40), { nick: p.nick.slice(0, 20), at: Date.now() });
      this.emitPresence();
      return;
    }
    if (ev.kind !== KIND_RECORD || typeof ev.created_at !== 'number' || typeof ev.id !== 'string') return;
    const d = dTag(ev);
    if (!d) return;
    if (!NT.verifyEvent(ev)) return;
    sub.count++;
    if (!r.seen.has(ev.id)) { r.seen.add(ev.id); sub.fresh++; }
    if (ev.created_at < sub.min) sub.min = ev.created_at;
    if (ev.created_at > (this.lastCreated.get(d) || 0)) this.lastCreated.set(d, ev.created_at);
    let rec;
    try { rec = await decryptJson(this.room.aesKey, ev.content, d); } catch { return; }
    if (!rec || rec.id !== d) return;
    const incoming = this.h.onRecord(rec);
    if (!incoming) return;
    const u = incoming.updatedAt;
    if ((r.remote.get(d) || 0) < u) r.remote.set(d, u);
    this.onAck(d, u);
    // 이 릴레이가 가진 게 내 것보다 옛것이면 다시 올린다.
    const mine = this.h.getRecord(d);
    if (mine && r.synced && mine.updatedAt > u) r.enqueue(d);
  }

  onEose(r, sub) {
    if (sub.kind !== 'fetch') return;
    // 새 이벤트가 나오는 동안 더 오래된 쪽을 계속 받는다.
    if (sub.fresh > 0 && Number.isFinite(sub.min) && sub.count >= 1 && !(sub.until != null && sub.min > sub.until)) {
      if (sub.count < 10 && sub.main) {
        // 받은 게 적으면 이것이 전부다.
        this.finishFetch(r);
      } else {
        r.req({ kinds: [KIND_RECORD], authors: [this.room.pk], limit: PAGE_LIMIT, until: sub.min },
          { kind: 'fetch', main: false, until: sub.min });
      }
    } else {
      this.finishFetch(r);
    }
    if (!sub.main) r.close(sub.id);
  }

  finishFetch(r) {
    r.synced = true;
    this.repair(r);
    this.emitStatus();
  }

  // 이 릴레이에 없거나 옛것인 기록을 다시 올린다(오프라인 중 입력분 포함).
  repair(r) {
    for (const rec of this.h.getLocal()) {
      if ((r.remote.get(rec.id) || 0) < rec.updatedAt) r.queue.add(rec.id);
    }
    r.drain();
  }

  // 보낼 때마다 새로 서명: created_at은 지금 시각과, 본 적 있는 것보다 항상 크게.
  async sign(rec) {
    const content = await encryptJson(this.room.aesKey, rec, rec.id);
    const created_at = Math.max(Math.floor(Date.now() / 1000), (this.lastCreated.get(rec.id) || 0) + 1);
    this.lastCreated.set(rec.id, created_at);
    return NT.finalizeEvent({ kind: KIND_RECORD, created_at, tags: [['d', rec.id]], content }, this.room.sk);
  }

  publish(rec) {
    for (const r of this.relays) if (r.status === 'open' && r.synced) r.enqueue(rec.id);
    this.emitStatus();
  }

  async sendPresence(onlyRelay) {
    if (!this.started) return;
    const nick = this.h.getNick();
    if (!nick) return;
    try {
      const content = await encryptJson(this.room.aesKey, { device: this.deviceId, nick }, 'presence');
      const ev = NT.finalizeEvent({ kind: KIND_PRESENCE, created_at: Math.floor(Date.now() / 1000), tags: [], content }, this.room.sk);
      for (const r of onlyRelay ? [onlyRelay] : this.relays) r.send(['EVENT', ev]);
    } catch {}
  }

  emitPresence() {
    const cutoff = Date.now() - 70000;
    for (const [k, v] of this.presence) if (v.at < cutoff) this.presence.delete(k);
    this.h.onPresence && this.h.onPresence([...this.presence.values()].map((v) => v.nick));
  }
}
