/*
 * QR Targhe — app web (PWA) che vive solo su GitHub: pagine su GitHub Pages,
 * archivio nei repository, storico degli accessi nelle issue (vedi README.md).
 * Copyright (C) 2026 Yanez86 — licenza GNU GPL v3 o successive (SPDX-License-Identifier: GPL-3.0-or-later), vedi LICENSE.
 *
 * Archivio: sempre cifrato, nello stesso formato della versione per NAS.
 *  - Ogni QR contiene un segreto casuale di 128 bit (`s`). Da `s` si ricavano
 *    l'identificativo della voce e la chiave AES-GCM che cifra targa, carta e PIN.
 *  - L'elenco completo (con i segreti, per gestione e stampa) è cifrato con una
 *    chiave derivata dalla password amministratore (PBKDF2-SHA256).
 *  - Codici di accesso: la chiave principale è cifrata una volta per ogni codice.
 * Dove sta:
 *  - repository dei dati (privato): db.json, l'archivio completo, e le issue con lo storico;
 *  - repository dell'app (pubblico, GitHub Pages): archivio.json, la sola parte che serve
 *    a chi scansiona (voci, codici di accesso, dati cifrati per lo storico), senza l'elenco.
 * Lettura: il telefono scarica archivio.json, apre la voce del QR con il segreto (e il
 * codice), registra la lettura come commento cifrato con la chiave pubblica della
 * gestione e solo dopo mostra il PIN.
 * Gestione: scrive nei due repository con un token GitHub salvato sul dispositivo.
 */

const APP = 'qr-targhe';
const PUB_FORMAT = 'qr-targhe-pubblico';
/** Versione dell'app: è il ?v= con cui index.html carica questo file (vedi CHANGELOG.md). */
const APP_VERSION = new URL(import.meta.url).searchParams.get('v') || 'sviluppo';
const KDF_ITER = 600000;
const DB_PATH = 'db.json';       // nel repository dei dati (privato)
const PUB_PATH = 'archivio.json'; // nel repository dell'app (pubblico)
const LOG_PREFIX = 'qrt1';        // commenti dello storico: qrt1.<chiave effimera>.<iv>.<testo cifrato>
const LS_GH = 'qrt.gh';
const LS_ADMIN = 'qrt.adminKey';
const LS_DEVICE = 'qrt.device';
const LS_LOG_ISSUE = 'qrt.logIssue';
const LS_FAILS = 'qrt.fails';
// chiavi di altre versioni (1.x su GitHub, 2.x sul NAS), da cancellare
const LS_OLD_KEYS = ['qrt.opKey', 'qrt.accessKey', 'qrt.github', 'qrt.server'];
const LS_PRINT = 'qrt.print';

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
const te = new TextEncoder();
const td = new TextDecoder();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class Cancelled extends Error {
  constructor() { super('Operazione annullata'); this.name = 'Cancelled'; }
}
class UserError extends Error {
  constructor(title, message) { super(message); this.title = title; }
}

/* ============================== utilità ============================== */

const store = {
  get(key) { try { return JSON.parse(localStorage.getItem(key)); } catch { return null; } },
  set(key, value) {
    try { value == null ? localStorage.removeItem(key) : localStorage.setItem(key, JSON.stringify(value)); } catch { /* storage pieno o disattivato */ }
  },
};

function bytesToB64(bytes) {
  const b = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let s = '';
  for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode.apply(null, b.subarray(i, i + 0x8000));
  return btoa(s);
}
function b64ToBytes(b64) {
  const s = atob(b64);
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}
const b64url = (bytes) => bytesToB64(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const b64urlToBytes = (s) => b64ToBytes(s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4));
const rand = (n) => crypto.getRandomValues(new Uint8Array(n));
const concat = (a, b) => { const out = new Uint8Array(a.length + b.length); out.set(a); out.set(b, a.length); return out; };
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

const normPlate = (s) => String(s ?? '').toUpperCase().replace(/[\s\-.·_/]+/g, '');
/** Codice carta: maiuscolo, spazi multipli ridotti; per la ricerca si ignorano spazi e trattini. */
const normCard = (s) => String(s ?? '').toUpperCase().trim().replace(/\s+/g, ' ');
const compact = (s) => String(s ?? '').toUpperCase().replace(/[\s\-.]+/g, '');
/** Solo per la visualizzazione: i numeri lunghi vanno in gruppi di 4 cifre, come sulle carte vere. */
const groupCard = (s) => {
  const c = compact(s);
  return /^\d{8,}$/.test(c) ? c.replace(/(\d{4})(?=\d)/g, '$1 ') : String(s ?? '');
};
const newSecret = () => b64url(rand(16));
const newId = () => b64url(rand(6));
/** Identificativo dell'archivio: distingue un archivio nuovo da una versione più recente dello stesso. */
const newAid = () => b64url(rand(9));
/** Vibrazione breve, solo se l'utente ha già interagito (altrimenti il browser la blocca). */
const buzz = (ms) => { if (navigator.userActivation?.hasBeenActive) navigator.vibrate?.(ms); };
/** Codici di accesso: maiuscole/minuscole indifferenti, spazi e trattini ignorati. */
const normCode = (s) => String(s ?? '').toUpperCase().replace(/[\s\-._]+/g, '');
/*
 * L'archivio pubblico permette di provare i codici senza limiti, sul proprio computer:
 * per questo servono almeno 10 caratteri, e quelli generati ne hanno 12 (32^12 combinazioni).
 */
const CODE_MIN = 10;
const CODE_RE = new RegExp(`^[A-Z0-9]{${CODE_MIN},32}$`);
const randomCode = (len = 12) => {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // senza 0/O e 1/I
  return [...crypto.getRandomValues(new Uint8Array(len))].map((n) => alphabet[n % 32]).join('');
};
/** Solo per la visualizzazione: gruppi di 4, es. K7QM-4XPA-RT9Z (i trattini si possono omettere). */
const groupCode = (c) => { const s = String(c ?? ''); return s.length % 4 ? s : s.replace(/(.{4})(?=.)/g, '$1-'); };
const randomPin = (len = 4) => [...crypto.getRandomValues(new Uint32Array(len))].map((n) => n % 10).join('');

const APP_BASE = location.origin + location.pathname.replace(/[^/]*$/, '');
const IS_LOCAL = /^(localhost|127\.0\.0\.1|\[::1\])$/.test(location.hostname);
const qrUrl = (secret) => `${APP_BASE}#k=${secret}`;

function parseSecret(k) {
  return /^[A-Za-z0-9_-]{22}$/.test(k || '') ? b64urlToBytes(k) : null;
}

function loadScript(src) {
  loadScript.cache ??= {};
  return (loadScript.cache[src] ??= new Promise((resolve, reject) => {
    const el = document.createElement('script');
    el.src = src;
    el.onload = resolve;
    el.onerror = () => { delete loadScript.cache[src]; reject(new Error(`Impossibile caricare ${src}`)); };
    document.head.append(el);
  }));
}

function download(blob, name) {
  const url = URL.createObjectURL(blob);
  const a = Object.assign(document.createElement('a'), { href: url, download: name });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}

async function copyText(text) {
  try { await navigator.clipboard.writeText(text); return true; } catch { /* fallback sotto */ }
  const ta = Object.assign(document.createElement('textarea'), { value: text });
  ta.style.position = 'fixed'; ta.style.opacity = '0';
  document.body.append(ta); ta.select();
  const ok = document.execCommand('copy');
  ta.remove();
  return ok;
}

/* ============================== crittografia ============================== */

async function pbkdf2(password, salt, iterations) {
  const base = await crypto.subtle.importKey('raw', te.encode(password), 'PBKDF2', false, ['deriveBits']);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations }, base, 256));
}

async function hkdf(ikm, info, bits = 256) {
  const base = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt: te.encode(APP), info: te.encode(info) }, base, bits));
}

const aesKey = (raw) => crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt']);

async function seal(rawKey, obj, aad) {
  const iv = rand(12);
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: te.encode(aad) }, await aesKey(rawKey), te.encode(JSON.stringify(obj)));
  return { iv: bytesToB64(iv), ct: bytesToB64(new Uint8Array(ct)) };
}

async function unseal(rawKey, box, aad) {
  const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: b64ToBytes(box.iv), additionalData: te.encode(aad) }, await aesKey(rawKey), b64ToBytes(box.ct));
  return JSON.parse(td.decode(pt));
}

/** Identificativo pubblico della voce: dipende solo dal segreto del QR. */
const lookupId = async (secret) => b64url(await hkdf(secret, 'lookup', 96));
/** Chiave della voce: segreto del QR (+ chiave principale dei codici di accesso, se attivi). */
const entryKey = (secret, accessKey) => hkdf(accessKey ? concat(secret, accessKey) : secret, 'entry');
/** Chiave con cui ogni voce custodisce l'accesso allo storico: basta il QR, così si registrano anche i codici errati. */
const logKeyFor = (secret) => hkdf(secret, 'log');
/** Impronta del codice usato: la gestione la ricollega al codice e alla sua nota (come nella versione per NAS). */
const codeTag = async (codeKey) => b64url(await hkdf(codeKey, 'tag', 72));

async function newPasswordKey(password) {
  const salt = rand(16);
  return { salt: bytesToB64(salt), iter: KDF_ITER, key: await pbkdf2(password, salt, KDF_ITER) };
}

/*
 * Storico accessi: ogni lettura è cifrata con la chiave pubblica della gestione
 * (ECDH P-256 con una chiave effimera, poi AES-GCM). Chi scrive non può rileggere
 * né le proprie letture né quelle degli altri: la chiave privata è nell'elenco amministratore.
 */
const EC = { name: 'ECDH', namedCurve: 'P-256' };

async function newLogKey() {
  const kp = await crypto.subtle.generateKey(EC, true, ['deriveBits']);
  return {
    pub: bytesToB64(new Uint8Array(await crypto.subtle.exportKey('raw', kp.publicKey))),
    priv: await crypto.subtle.exportKey('jwk', kp.privateKey),
    created: new Date().toISOString(),
  };
}

async function encryptLog(pubB64, obj) {
  const pub = await crypto.subtle.importKey('raw', b64ToBytes(pubB64), EC, false, []);
  const eph = await crypto.subtle.generateKey(EC, true, ['deriveBits']);
  const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: pub }, eph.privateKey, 256));
  const epk = new Uint8Array(await crypto.subtle.exportKey('raw', eph.publicKey));
  const box = await seal(await hkdf(concat(shared, epk), 'log-entry'), obj, 'log-entry');
  return `${LOG_PREFIX}.${b64url(epk)}.${b64url(b64ToBytes(box.iv))}.${b64url(b64ToBytes(box.ct))}`;
}

const LOG_BODY_RE = new RegExp(`^${LOG_PREFIX}\\.([\\w-]+)\\.([\\w-]+)\\.([\\w-]+)$`);
async function decryptLog(privKey, text) {
  const m = LOG_BODY_RE.exec(String(text ?? '').trim());
  if (!m) throw new Error('formato');
  const epkBytes = b64urlToBytes(m[1]);
  const epk = await crypto.subtle.importKey('raw', epkBytes, EC, false, []);
  const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: epk }, privKey, 256));
  return unseal(await hkdf(concat(shared, epkBytes), 'log-entry'), { iv: bytesToB64(b64urlToBytes(m[2])), ct: bytesToB64(b64urlToBytes(m[3])) }, 'log-entry');
}

/** Chiavi tenute in memoria per la sessione corrente. */
const session = {
  admin: null, // { salt, iter, key } — chiave dell'elenco amministratore
};

/*
 * Codici di accesso per chi scansiona. Una chiave principale casuale (`master`)
 * entra nella chiave di ogni voce; per ogni codice abilitato il file contiene la
 * chiave principale cifrata con PBKDF2(codice). Revocare un codice sostituisce
 * la chiave principale, così anche i dispositivi che l'avevano usato perdono l'accesso.
 */
function newAccess() {
  return { salt: bytesToB64(rand(16)), iter: KDF_ITER, master: bytesToB64(rand(32)), codes: [] };
}

async function addCodeTo(access, code, note = '') {
  const key = await pbkdf2(code, b64ToBytes(access.salt), access.iter);
  access.codes.push({ id: newId(), code, note, key: bytesToB64(key), created: new Date().toISOString() });
}

/**
 * Archivio completo (db.json, stesso formato della versione per NAS più `aid`, `seq`, `log`
 * e, in ogni voce, `l`: l'accesso allo storico). La copia pubblica è questo file senza `admin`.
 */
async function buildFile({ index, admin: adminKey }, { aid, seq }) {
  // codici attivi: anche con la lista vuota (tutti revocati) le voci restano chiuse e nessuno legge i PIN;
  // solo «Disattiva i codici» (access = null) rende i PIN visibili senza codice
  const access = index.access || null;
  const master = access ? b64ToBytes(access.master) : null;
  // storico: un token GitHub che può solo scrivere le issue del repository dei dati,
  // cifrato con una chiave nuova a ogni salvataggio, a sua volta custodita da ogni voce
  const logOn = !!(index.log && index.logKey);
  const lk = logOn ? rand(32) : null;
  const list = [];
  for (const it of index.items) {
    const secret = b64urlToBytes(it.s);
    const id = await lookupId(secret);
    const box = await seal(await entryKey(secret, master), { plate: it.plate, card: it.card || '', pin: it.pin }, id);
    if (lk) box.l = await seal(await logKeyFor(secret), { k: bytesToB64(lk) }, id);
    list.push([id, box]);
  }
  list.sort((a, b) => (a[0] < b[0] ? -1 : 1));
  let wraps = null;
  if (access) {
    wraps = [];
    for (const c of access.codes) wraps.push(await seal(b64ToBytes(c.key), { k: access.master }, 'access'));
    wraps.sort((a, b) => (a.iv < b.iv ? -1 : 1)); // ordine casuale, non quello dell'elenco
  }
  const box = await seal(adminKey.key, { ...index, migrated: undefined }, 'admin');
  return {
    format: APP,
    v: 2,
    aid,
    seq,
    admin: { salt: adminKey.salt, iter: adminKey.iter, ...box },
    op: access ? { salt: access.salt, iter: access.iter, wraps } : null,
    log: logOn ? { pub: index.logKey.pub, box: await seal(lk, { repo: index.log.repo, token: index.log.token }, 'log') } : null,
    entries: Object.fromEntries(list),
  };
}

function normalizeIndex(idx) {
  const items = Array.isArray(idx?.items) ? idx.items : [];
  const a = idx?.access;
  const log = idx?.log;
  const days = Math.round(Number(idx?.logDays));
  return {
    v: 2,
    access: a?.salt && a?.master ? { ...a, codes: (a.codes || []).filter((c) => c?.code && c?.key) } : null,
    items: items.filter((it) => it && it.s && it.plate).map((it) => ({ ...it, id: it.id || newId() })),
    log: log?.repo && log?.token ? { repo: log.repo, token: log.token, expires: log.expires || '' } : null,
    logKey: idx?.logKey?.pub && idx?.logKey?.priv ? idx.logKey : null,
    logDays: days > 0 ? days : 365,
    legacyOp: idx?.opPassword || null,
  };
}

/** Converte la vecchia password unica nel primo codice di accesso abilitato. */
async function migrateIndex(index) {
  if (index.legacyOp) {
    if (!index.access) {
      index.access = newAccess();
      const code = normCode(index.legacyOp);
      if (code) await addCodeTo(index.access, code, 'ex password per chi scansiona');
    }
    index.migrated = true;
  }
  delete index.legacyOp;
  return index;
}

function validDb(obj) {
  return !!obj && obj.format === APP && [1, 2].includes(obj.v)
    && !!obj.admin && typeof obj.admin.salt === 'string' && typeof obj.admin.ct === 'string'
    && !!obj.entries && typeof obj.entries === 'object';
}

const validPub = (obj) => !!obj && obj.format === PUB_FORMAT && !!obj.entries && typeof obj.entries === 'object';

/* ============================== GitHub ============================== */

/*
 * API di GitHub. Provando l'app sul proprio computer (localhost) si usa il simulatore
 * di sviluppo/simulatore.mjs, che risponde allo stesso indirizzo dell'app.
 */
const GH_API = IS_LOCAL ? `${APP_BASE}__gh` : 'https://api.github.com';

function ghMessage(status, data) {
  const msg = data?.message || '';
  if (status === 0) return 'GitHub non raggiungibile: controlla la connessione.';
  if (status === 401) return 'Token GitHub non valido o scaduto.';
  if ((status === 403 || status === 429) && /rate limit/i.test(msg)) return 'Limite di richieste GitHub raggiunto: riprova tra qualche minuto.';
  if (status === 403) return 'Il token non ha i permessi necessari su questo repository.';
  if (status === 404) return 'Repository o file non trovato. Controlla i nomi e che il token abbia accesso al repository.';
  if (status === 409) return "Conflitto: l'archivio è stato modificato da un altro dispositivo.";
  if (status === 410) return 'Le issue sono disattivate nel repository dei dati: attivale nelle sue impostazioni (Settings → Features → Issues).';
  return `Errore GitHub ${status}${msg ? `: ${msg}` : ''}`;
}

async function ghFetch(path, { method = 'GET', body, token, raw = false } = {}) {
  let res;
  try {
    res = await fetch(`${GH_API}${path}`, {
      method,
      cache: 'no-store',
      headers: {
        Accept: raw ? 'application/vnd.github.raw+json' : 'application/vnd.github+json',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    throw Object.assign(new Error(ghMessage(0)), { status: 0 });
  }
  if (res.status === 204) return null;
  const text = await res.text();
  if (!res.ok) {
    let data = null;
    try { data = JSON.parse(text); } catch { /* risposta non JSON */ }
    throw Object.assign(new Error(ghMessage(res.status, data)), { status: res.status, data });
  }
  if (raw) return text;
  return text ? JSON.parse(text) : null;
}

/** «utente/repository», anche da un indirizzo https://github.com/utente/repository */
function parseRepo(s) {
  const m = String(s ?? '').trim().replace(/^https?:\/\/github\.com\//i, '').replace(/\.git$/i, '').replace(/\/+$/, '')
    .match(/^([A-Za-z0-9](?:[A-Za-z0-9-]{0,38}))\/([A-Za-z0-9._-]{1,100})$/);
  return m ? { owner: m[1], repo: m[2] } : null;
}
const repoName = (r) => `${r.owner}/${r.repo}`;
const repoPath = (r) => {
  const x = typeof r === 'string' ? parseRepo(r) : r;
  return `/repos/${encodeURIComponent(x.owner)}/${encodeURIComponent(x.repo)}`;
};
const sameRepo = (a, b) => !!a && !!b && repoName(a).toLowerCase() === repoName(b).toLowerCase();

/** Repository dell'app ricavato dall'indirizzo di GitHub Pages (utente.github.io/repository/). */
function detectRepo() {
  if (IS_LOCAL) return { owner: 'prova', repo: 'qrha' }; // nomi del simulatore (sviluppo/simulatore.mjs)
  const m = location.hostname.match(/^([a-z0-9-]+)\.github\.io$/i);
  if (!m) return null;
  const seg = location.pathname.split('/').filter(Boolean)[0];
  return { owner: m[1], repo: seg && !/\.html?$/i.test(seg) ? seg : `${m[1]}.github.io` };
}

const utf8ToB64 = (text) => bytesToB64(te.encode(text));
const b64ToUtf8 = (b64) => td.decode(b64ToBytes(b64));

const gh = {
  /** { token, app: {owner, repo}, data: {owner, repo} } — si usa sempre il branch predefinito */
  get cfg() { return store.get(LS_GH); },

  req(path, opts = {}) { return ghFetch(path, { token: this.cfg?.token, ...opts }); },

  async getFile(r, path, token = this.cfg?.token) {
    const p = `${repoPath(r)}/contents/${path.split('/').map(encodeURIComponent).join('/')}`;
    let meta;
    try { meta = await ghFetch(p, { token }); } catch (e) { if (e.status === 404) return null; throw e; }
    if (!meta || Array.isArray(meta) || meta.type !== 'file') throw new Error(`${path} non è un file.`);
    const text = meta.encoding === 'base64' && meta.content
      ? b64ToUtf8(meta.content.replace(/\s/g, ''))
      : await ghFetch(p, { token, raw: true }); // file oltre 1 MB
    return { text, sha: meta.sha };
  },

  /** sha = versione letta; senza sha crea il file, solo se non esiste già. */
  async putFile(r, path, text, sha, message) {
    try {
      await this.req(`${repoPath(r)}/contents/${path.split('/').map(encodeURIComponent).join('/')}`, {
        method: 'PUT',
        body: { message, content: utf8ToB64(text), ...(sha ? { sha } : {}) },
      });
    } catch (e) {
      // sha non più attuale (409), oppure file già creato da un altro dispositivo (422)
      if (e.status === 409 || (e.status === 422 && /sha/i.test(e.data?.message || ''))) {
        throw Object.assign(new Error(ghMessage(409)), { status: 409 });
      }
      throw e;
    }
  },
};

async function getDb() {
  const f = await gh.getFile(gh.cfg.data, DB_PATH);
  if (!f) return null;
  let file;
  try { file = JSON.parse(f.text); } catch { throw new Error(`${DB_PATH} nel repository dei dati non è un JSON valido.`); }
  if (!validDb(file)) throw new Error(`${DB_PATH} nel repository dei dati non è un archivio di QR Targhe.`);
  return { file, sha: f.sha };
}

const putDb = (file, sha, what) => gh.putFile(gh.cfg.data, DB_PATH, JSON.stringify(file, null, 1), sha, `QR Targhe: ${what}`);

/** Copia pubblica: tutto tranne l'elenco amministratore. */
function publicFile(file) {
  return {
    format: PUB_FORMAT,
    v: 1,
    aid: file.aid,
    seq: file.seq,
    saved: new Date().toISOString(),
    repo: repoName(gh.cfg.app),
    op: file.op || null,
    log: file.log || null,
    entries: file.entries,
  };
}

/**
 * Pubblica la copia per chi scansiona nel repository dell'app. Non sovrascrive mai
 * una versione più recente dello stesso archivio scritta nel frattempo da un altro dispositivo.
 */
async function publish(file) {
  for (let attempt = 1; ; attempt++) {
    const cur = await gh.getFile(gh.cfg.app, PUB_PATH);
    if (cur) {
      let c = null;
      try { c = JSON.parse(cur.text); } catch { /* file danneggiato: si riscrive */ }
      if (c?.aid === file.aid && Number(c.seq) >= Number(file.seq)) return false;
    }
    try {
      await gh.putFile(gh.cfg.app, PUB_PATH, JSON.stringify(publicFile(file)), cur?.sha, 'Archivio pubblico aggiornato');
      return true;
    } catch (e) {
      if (e.status === 409 && attempt < 4) { await sleep(600 * attempt); continue; }
      throw e;
    }
  }
}

/* ---------- lettura dell'archivio pubblico ---------- */

/** Copia pubblicata da GitHub Pages: veloce e senza limiti, ma aggiornata con qualche minuto di ritardo. */
async function fetchPagesCopy() {
  try {
    const res = await fetch(`${PUB_PATH}?t=${Date.now()}`, { cache: 'no-store' });
    if (res.status === 404) return { missing: true };
    if (!res.ok) return null;
    const file = await res.json();
    return validPub(file) ? { file } : null;
  } catch {
    return null;
  }
}

/**
 * Copia sempre aggiornata, letta dal repository con l'API di GitHub: senza token
 * (60 richieste l'ora per rete) oppure, sui dispositivi di gestione, con il loro token.
 */
async function fetchRepoCopy(repo) {
  try {
    const token = sameRepo(gh.cfg?.app, repo) ? gh.cfg.token : undefined;
    const text = await ghFetch(`${repoPath(repo)}/contents/${PUB_PATH}`, { raw: true, token });
    const file = JSON.parse(text);
    return validPub(file) ? { file } : null;
  } catch (e) {
    return e.status === 404 ? { missing: true } : null;
  }
}

async function loadArchive() {
  const pages = await fetchPagesCopy();
  const repo = parseRepo(pages?.file?.repo) || detectRepo() || gh.cfg?.app || null;
  const fresh = repo ? await fetchRepoCopy(repo) : null;
  // la più recente delle due: subito i QR nuovi e i codici appena revocati
  const files = [fresh?.file, pages?.file].filter(Boolean).sort((a, b) => String(b.saved || '').localeCompare(String(a.saved || '')));
  if (files.length) return files[0];
  if (!pages && !fresh) throw new UserError('Connessione assente', 'Per vedere il PIN serve la connessione: ogni lettura viene registrata.');
  throw new UserError('Archivio non disponibile', "L'archivio delle targhe non è ancora stato creato.");
}

/* ---------- storico accessi: scrittura ---------- */

const LOG_ISSUE_BODY = [
  'Registro delle letture di QR Targhe per questo mese, scritto dall\'app.',
  'Ogni commento è una lettura cifrata: si legge da Gestione → Accessi.',
  'Non modificare né eliminare questa issue e i suoi commenti: le letture più vecchie le elimina l\'app.',
].join('\n\n');

/** Issue del mese («Accessi AAAA-MM») nel repository dei dati: la trova o la crea. */
async function logIssue(log, refresh = false) {
  const title = `Accessi ${new Date().toISOString().slice(0, 7)}`;
  const cached = store.get(LS_LOG_ISSUE);
  if (!refresh && cached?.repo === log.repo && cached.title === title && cached.n > 0) return cached.n;
  const list = await ghFetch(`${repoPath(log.repo)}/issues?state=all&sort=created&direction=desc&per_page=50`, { token: log.token });
  let issue = (list || []).find((i) => i.title === title && !i.pull_request);
  if (!issue) issue = await ghFetch(`${repoPath(log.repo)}/issues`, { method: 'POST', token: log.token, body: { title, body: LOG_ISSUE_BODY } });
  store.set(LS_LOG_ISSUE, { repo: log.repo, title, n: issue.number });
  return issue.number;
}

async function writeLog(log, entry) {
  const body = await encryptLog(log.pub, { ...entry, t: new Date().toISOString() });
  for (let attempt = 1; ; attempt++) {
    const n = await logIssue(log, attempt > 1);
    try {
      await ghFetch(`${repoPath(log.repo)}/issues/${n}/comments`, { method: 'POST', token: log.token, body: { body } });
      return;
    } catch (e) {
      // issue del mese eliminata o chiusa al commento: si cerca di nuovo
      if (attempt === 1 && [404, 410, 422].includes(e.status)) continue;
      throw e;
    }
  }
}

/** Dati per registrare la lettura: null se lo storico è disattivato. */
async function logContext(file, secret, box, id) {
  if (!file.log) return null;
  try {
    const { k } = await unseal(await logKeyFor(secret), box.l, id);
    const { repo, token } = await unseal(b64ToBytes(k), file.log.box, 'log');
    return { repo, token, pub: file.log.pub };
  } catch {
    throw new UserError('Archivio da aggiornare', "Lo storico accessi è attivo ma questo QR non ha i dati per registrare la lettura: l'amministratore deve aprire Gestione.");
  }
}

/* ---------- tentativi falliti su questo dispositivo ---------- */

/*
 * Senza un server i limiti valgono solo sul dispositivo: frenano i tentativi fatti dall'app.
 * La vera protezione sono i codici lunghi e la derivazione lenta (PBKDF2, 600.000 iterazioni).
 */
const FAIL_MAX = 10;
const FAIL_WINDOW = 15 * 60000;
const recentFails = () => {
  const now = Date.now();
  const list = store.get(LS_FAILS);
  return (Array.isArray(list) ? list : []).filter((t) => typeof t === 'number' && t <= now && now - t < FAIL_WINDOW);
};
const noteFailure = () => store.set(LS_FAILS, [...recentFails(), Date.now()].slice(-FAIL_MAX));
function failWait() {
  const f = recentFails();
  return f.length >= FAIL_MAX ? Math.max(1, Math.ceil((f[0] + FAIL_WINDOW - Date.now()) / 1000)) : 0;
}
const tooManyText = (wait) => `Per sicurezza le letture da questo telefono sono sospese. Riprova tra ${Math.max(1, Math.ceil(wait / 60))} minuti.`;

/* ============================== interfaccia: helper ============================== */

function toast(message, kind = '') {
  const el = $('#toast');
  el.textContent = message;
  el.className = `toast show ${kind}`;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => { el.className = 'toast'; }, kind === 'error' ? 6000 : 2600);
}

let busyDepth = 0;
async function withBusy(message, fn) {
  const el = $('#busy');
  $('[data-msg]', el).textContent = message;
  busyDepth++;
  el.hidden = false;
  try { return await fn(); } finally { if (--busyDepth === 0) el.hidden = true; }
}

function setFormError(form, message) {
  const el = $('[data-error]', form);
  if (!el) return;
  el.textContent = message || '';
  el.hidden = !message;
}

function setFormBusy(form, on) {
  for (const b of $$('button', form)) {
    b.disabled = on;
    if (b.type === 'submit') {
      if (on) { b.dataset.label = b.textContent; b.textContent = 'Attendere…'; } else if (b.dataset.label) { b.textContent = b.dataset.label; }
    }
  }
}

/**
 * Apre un <dialog> con un <form>. `submit(formData, form)` restituisce il valore
 * con cui chiudere; se lancia un errore il messaggio resta nel dialogo.
 */
function runDialog(dlg, { init, submit }) {
  return new Promise((resolve) => {
    const form = $('form', dlg);
    let done = false;
    const finish = (value) => {
      if (done) return;
      done = true;
      form.removeEventListener('submit', onSubmit);
      dlg.removeEventListener('close', onClose);
      if (dlg.open) dlg.close();
      resolve(value);
    };
    const onClose = () => finish(null);
    const onSubmit = async (e) => {
      e.preventDefault();
      setFormError(form, '');
      setFormBusy(form, true);
      try {
        const value = await submit(new FormData(form), form);
        if (value !== undefined) finish(value);
      } catch (err) {
        setFormError(form, err?.message || String(err));
      } finally {
        setFormBusy(form, false);
      }
    };
    if (dlg.open) dlg.close();
    form.reset();
    setFormError(form, '');
    init?.(form, finish);
    form.addEventListener('submit', onSubmit);
    dlg.addEventListener('close', onClose);
    dlg.showModal();
  });
}

function askPassword({ title, message, verify, remember = true, code = false }) {
  const dlg = $('#dlg-pass');
  return runDialog(dlg, {
    init(form) {
      $('[data-title]', dlg).textContent = title;
      $('[data-msg]', dlg).textContent = message;
      $('[data-remember]', dlg).hidden = !remember;
      form.pw.type = code ? 'text' : 'password';
      form.pw.placeholder = code ? 'Codice' : 'Password';
      form.pw.autocomplete = code ? 'off' : 'current-password';
      form.pw.setAttribute('autocapitalize', code ? 'characters' : 'off');
      form.pw.spellcheck = false;
    },
    async submit(fd, form) {
      try {
        return await verify(String(fd.get('pw')), remember && form.remember.checked);
      } catch (e) {
        form.pw.select();
        if (e?.name === 'OperationError') throw new Error('Password errata, riprova.');
        throw e;
      }
    },
  });
}

function askNewPassword({ title, message, min = 8 }) {
  const dlg = $('#dlg-newpass');
  return runDialog(dlg, {
    init(form) {
      $('[data-title]', dlg).textContent = title;
      $('[data-msg]', dlg).textContent = message;
      form.pw1.minLength = min;
    },
    submit(fd) {
      const pw = String(fd.get('pw1'));
      if (pw.length < min) throw new Error(`La password deve avere almeno ${min} caratteri.`);
      if (pw !== fd.get('pw2')) throw new Error('Le due password non coincidono.');
      return pw;
    },
  });
}

function confirmBox({ title, message, ok = 'Conferma', danger = false, cancel = true }) {
  const dlg = $('#dlg-confirm');
  return runDialog(dlg, {
    init() {
      $('[data-title]', dlg).textContent = title;
      $('[data-msg]', dlg).textContent = message;
      const okBtn = $('[data-ok]', dlg);
      okBtn.textContent = ok;
      okBtn.classList.toggle('danger', danger);
      okBtn.classList.toggle('primary', !danger);
      $('[data-cancel]', dlg).hidden = !cancel;
    },
    submit: () => true,
  }).then(Boolean);
}

/* ============================== navigazione ============================== */

const VIEWS = ['home', 'result', 'scan', 'admin'];

function showView(name) {
  for (const v of VIEWS) $(`#view-${v}`).hidden = v !== name;
  for (const a of $$('.nav a')) a.classList.toggle('active', a.dataset.nav === name);
  // «Gestione» compare nel menu solo sui dispositivi collegati con il token di gestione;
  // altrove si apre dall'indirizzo …/#admin
  $('[data-nav="admin"]').hidden = !gh.cfg?.token;
  window.scrollTo(0, 0);
}

/*
 * Segreto del QR in lettura: resta solo in memoria. L'indirizzo della pagina diventa «#lettura»,
 * così il segreto non rimane nella barra degli indirizzi, nei pulsanti avanti/indietro,
 * nelle schede riaperte o sincronizzate e nei link condivisi.
 */
const READ_HASH = 'lettura';
let readingK = null;

/** Apre la lettura di un QR senza mettere il suo segreto nell'indirizzo. */
function openReading(k) {
  readingK = k;
  if (location.hash === `#${READ_HASH}`) route();
  else location.hash = READ_HASH;
}

function route() {
  stopScan();
  ++lookupSeq; // una lettura in corso non deve più riprendersi la schermata
  for (const d of $$('dialog[open]')) d.close();
  const hash = location.hash.slice(1);
  const k = new URLSearchParams(hash).get('k');
  if (k) {
    // QR aperto dalla fotocamera del telefono: il segreto passa in memoria e sparisce dall'indirizzo
    readingK = k;
    history.replaceState(history.state, '', `${location.pathname}${location.search}#${READ_HASH}`);
    return showResult(k);
  }
  if (hash === READ_HASH) {
    if (readingK) return showResult(readingK);
    return showResultError('Scansiona di nuovo il QR', "Per sicurezza il codice del QR non resta nell'indirizzo della pagina: inquadra di nuovo il QR per vedere il PIN.", { retry: false });
  }
  readingK = null;
  if (hash === 'scan') return showScan();
  if (hash === 'admin') return showAdmin();
  showHome();
}

function showHome() {
  showView('home');
}

/* ============================== lettura PIN ============================== */

let lookupSeq = 0;

function setResult(state) {
  for (const el of $$('#view-result [data-state]')) el.hidden = el.dataset.state !== state;
}

function showResultError(title, message, { retry = true } = {}) {
  showView('result');
  $('#res-err-title').textContent = title;
  $('#res-err-msg').textContent = message;
  $('#btn-result-retry').hidden = !retry;
  setResult('error');
}

async function showResult(k) {
  showView('result');
  const seq = lookupSeq;
  setResult('loading');
  try {
    const secret = parseSecret(k);
    if (!secret) throw new UserError('QR non valido', 'Il codice letto non è un QR di questa app.');
    const wait = failWait();
    if (wait) throw new UserError('Troppi tentativi', tooManyText(wait));
    const [file, device, id] = await Promise.all([loadArchive(), deviceInfo(), lookupId(secret)]);
    if (seq !== lookupSeq) return;
    const box = Object.hasOwn(file.entries, id) ? file.entries[id] : null;
    if (!box) {
      noteFailure();
      throw new UserError('QR non riconosciuto', "Questo QR non corrisponde a nessuna targa in archivio.\nSe hai usato «Rigenera QR» o hai eliminato la targa, le etichette precedenti non valgono più. Se la targa è stata aggiunta da pochi minuti, riprova tra poco.");
    }
    const log = await logContext(file, secret, box, id);
    const base = { id, dev: device, ua: navigator.userAgent.slice(0, 200) };

    let master = null;
    let tag = null;
    if (file.op) {
      if (!Array.isArray(file.op.wraps)) throw new UserError('Archivio da aggiornare', "L'amministratore deve aprire Gestione una volta per aggiornare l'archivio.");
      const ok = await askPassword({
        title: 'Codice di accesso',
        message: "Per vedere il PIN inserisci il tuo codice di accesso (te lo fornisce l'amministratore).",
        code: true,
        remember: false,
        async verify(input) {
          const code = normCode(input);
          if (!code) throw new Error('Inserisci il codice.');
          const w = failWait();
          if (w) throw new Error(tooManyText(w));
          const key = await pbkdf2(code, b64ToBytes(file.op.salt), file.op.iter);
          for (const wrap of file.op.wraps) {
            try { return { master: b64ToBytes((await unseal(key, wrap, 'access')).k), key }; } catch { /* non è questo */ }
          }
          noteFailure();
          // anche i codici errati finiscono nello storico, se è attivo (senza bloccare chi ha sbagliato a scrivere)
          if (log) await writeLog(log, { ...base, r: 'codice_errato' }).catch(() => {});
          throw new Error('Codice non valido o revocato.');
        },
      });
      if (ok == null) throw new Cancelled();
      master = ok.master;
      tag = await codeTag(ok.key);
    }

    let data;
    try { data = await unseal(await entryKey(secret, master), box, id); } catch { throw new UserError('Dati non leggibili', 'Non è stato possibile decifrare questa voce.'); }
    if (seq !== lookupSeq) return;
    // prima si registra, poi si mostra: senza registro niente PIN
    if (log) {
      try { await writeLog(log, { ...base, r: 'ok', plate: data.plate, ...(tag ? { tag } : {}) }); } catch (e) { throw logError(e); }
    }
    if (seq !== lookupSeq) return;
    $('#res-plate').textContent = data.plate;
    $('#res-card').textContent = groupCard(data.card);
    $('#res-card').dataset.raw = data.card || '';
    $('#res-card-plate').textContent = data.plate;
    $('#res-card-wrap').hidden = !data.card;
    $('#res-pin').textContent = data.pin;
    setResult('ok');
    buzz(40);
  } catch (e) {
    if (seq !== lookupSeq) return;
    if (e instanceof Cancelled) return showResultError('PIN non mostrato', 'Serve un codice di accesso valido per vedere il PIN.');
    showResultError(e.title || 'Errore', e.message || String(e));
  }
}

/** Errori nella registrazione della lettura, spiegati a chi scansiona. */
function logError(e) {
  const why = 'Per sicurezza il PIN viene mostrato solo dopo aver registrato la lettura.';
  if (e.status === 0) return new UserError('Connessione assente', 'Per vedere il PIN serve la connessione: ogni lettura viene registrata.');
  if (e.status === 401) return new UserError('Registrazione non riuscita', `Il token dello storico accessi non è più valido (forse è scaduto): avvisa l'amministratore.\n${why}`);
  if ((e.status === 403 || e.status === 429) && /rate limit/i.test(e.data?.message || '')) return new UserError('Troppe richieste', `GitHub ha ricevuto troppe richieste: riprova tra qualche minuto.\n${why}`);
  return new UserError('Registrazione non riuscita', `${e.message || e}\n${why} Riprova; se il problema continua avvisa l'amministratore.`);
}

/**
 * Descrizione del telefono registrata con ogni lettura: identificativo casuale
 * salvato sul telefono, modello, sistema e browser. Numero e IMEI non sono
 * accessibili a una pagina web.
 */
let deviceCache = null;
async function deviceInfo() {
  if (deviceCache) return deviceCache;
  let id = store.get(LS_DEVICE);
  if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{8,32}$/.test(id)) { id = b64url(rand(9)); store.set(LS_DEVICE, id); }
  const ua = navigator.userAgent;
  let model = '';
  let os = '';
  let browser = '';
  const uad = navigator.userAgentData;
  if (uad?.getHighEntropyValues) {
    try {
      const h = await uad.getHighEntropyValues(['model', 'platformVersion']);
      model = h.model || '';
      os = [uad.platform, h.platformVersion].filter(Boolean).join(' ');
      browser = (uad.brands || []).map((b) => b.brand).find((b) => !/not.?a.?brand|chromium/i.test(b)) || '';
    } catch { /* non disponibile */ }
  }
  const ios = ua.match(/(iPhone|iPad|iPod).*? OS (\d+)[_.](\d+)/);
  const android = ua.match(/Android ([\d.]+)(?:; ([^;)]+))?/);
  if (!os) {
    if (ios) os = `iOS ${ios[2]}.${ios[3]}`;
    else if (android) os = `Android ${android[1]}`;
    else if (/Windows/.test(ua)) os = 'Windows';
    else if (/Mac OS X/.test(ua)) os = 'macOS';
    else if (/Linux/.test(ua)) os = 'Linux';
  }
  if (!model) {
    if (ios) model = ios[1];
    else if (android?.[2] && android[2].trim() !== 'K') model = android[2].trim();
  }
  if (!browser) {
    browser = /SamsungBrowser/.test(ua) ? 'Samsung Internet'
      : /EdgA?\/|EdgiOS/.test(ua) ? 'Edge'
        : /FxiOS|Firefox/.test(ua) ? 'Firefox'
          : /CriOS|Chrome/.test(ua) ? 'Chrome'
            : /Safari/.test(ua) ? 'Safari' : '';
  }
  if (navigator.standalone || window.matchMedia?.('(display-mode: standalone)').matches) browser = `${browser} (app)`.trim();
  const cut = (s) => String(s || '').slice(0, 80);
  deviceCache = { id, model: cut(model), os: cut(os), browser: cut(browser) };
  return deviceCache;
}

/* ============================== scanner ============================== */

const scan = { stream: null, timer: 0, detector: null };
const scanCanvas = document.createElement('canvas');

function setScanStatus(text, warn = false) {
  const el = $('#scan-status');
  el.textContent = text;
  el.classList.toggle('warn', warn);
}

async function getDetector() {
  try {
    if ('BarcodeDetector' in window && (await window.BarcodeDetector.getSupportedFormats()).includes('qr_code')) {
      return new window.BarcodeDetector({ formats: ['qr_code'] });
    }
  } catch { /* non supportato */ }
  return null;
}

async function showScan() {
  showView('scan');
  setScanStatus('Avvio fotocamera…');
  if (!navigator.mediaDevices?.getUserMedia) {
    setScanStatus('Fotocamera non disponibile qui: usa «Usa una foto».', true);
    return;
  }
  try {
    const stream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 720 } },
      audio: false,
    });
    if (location.hash !== '#scan') { stream.getTracks().forEach((t) => t.stop()); return; }
    stopScan();
    scan.stream = stream;
    const video = $('#scan-video');
    video.srcObject = stream;
    await video.play().catch(() => {});
    scan.detector = await getDetector();
    if (!scan.detector) await loadScript('lib/jsQR.js');
    setScanStatus('Inquadra il QR code');
    scanTick();
  } catch (e) {
    setScanStatus(e?.name === 'NotAllowedError'
      ? "Accesso alla fotocamera negato. Consentilo nelle impostazioni del browser oppure usa «Usa una foto»."
      : 'Impossibile avviare la fotocamera: usa «Usa una foto».', true);
  }
}

function stopScan() {
  clearTimeout(scan.timer);
  if (scan.stream) scan.stream.getTracks().forEach((t) => t.stop());
  scan.stream = null;
  const video = $('#scan-video');
  if (video) video.srcObject = null;
}

async function decodeFrom(source, width, height, { maxDim = 800, inversion = 'dontInvert' } = {}) {
  if (!window.jsQR) await loadScript('lib/jsQR.js');
  const scale = Math.min(1, maxDim / Math.max(width, height));
  const w = Math.max(1, Math.round(width * scale));
  const h = Math.max(1, Math.round(height * scale));
  scanCanvas.width = w;
  scanCanvas.height = h;
  const ctx = scanCanvas.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(source, 0, 0, w, h);
  const img = ctx.getImageData(0, 0, w, h);
  return window.jsQR(img.data, w, h, { inversionAttempts: inversion })?.data || null;
}

async function scanTick() {
  if (!scan.stream) return;
  const video = $('#scan-video');
  let text = null;
  if (video.readyState >= 2 && video.videoWidth) {
    try {
      text = scan.detector
        ? (await scan.detector.detect(video))[0]?.rawValue || null
        : await decodeFrom(video, video.videoWidth, video.videoHeight, { maxDim: 720 });
    } catch { /* fotogramma non leggibile */ }
  }
  if (!scan.stream) return;
  if (text) { onScanned(text); return; }
  scan.timer = setTimeout(scanTick, 120);
}

function loadImage(file) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new UserError('Immagine non leggibile', 'Il file scelto non è un\'immagine valida.'));
    img.src = URL.createObjectURL(file);
  });
}

async function onPhoto(file) {
  if (!file) return;
  stopScan();
  try {
    const text = await withBusy('Lettura del QR…', async () => {
      const img = await loadImage(file);
      try {
        const detector = await getDetector();
        if (detector) {
          const found = (await detector.detect(img).catch(() => []))[0]?.rawValue;
          if (found) return found;
        }
        for (const maxDim of [1600, 1000, 600]) {
          const found = await decodeFrom(img, img.naturalWidth, img.naturalHeight, { maxDim, inversion: 'attemptBoth' });
          if (found) return found;
        }
        return null;
      } finally {
        URL.revokeObjectURL(img.src);
      }
    });
    if (!text) {
      showResultError('QR non trovato', 'Non ho trovato un QR code nella foto. Riprova inquadrandolo da vicino, dritto e ben illuminato.');
      return;
    }
    onScanned(text);
  } catch (e) {
    showResultError(e.title || 'Errore', e.message || String(e));
  }
}

function onScanned(text) {
  stopScan();
  buzz(60);
  let k = null;
  try { k = new URLSearchParams(new URL(text).hash.slice(1)).get('k'); } catch { /* non è un URL */ }
  if (!k) {
    showResultError('QR non riconosciuto', `Questo QR non appartiene a questa app.\nContenuto: ${text.slice(0, 120)}`);
    return;
  }
  openReading(k);
}

/* ============================== QR code ============================== */

async function makeQr(text) {
  if (!window.qrcode) await loadScript('lib/qrcode.js');
  const qr = window.qrcode(0, 'Q');
  qr.addData(text);
  qr.make();
  return qr;
}

async function qrSvg(text, margin = 2) {
  const qr = await makeQr(text);
  const n = qr.getModuleCount();
  let d = '';
  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n;) {
      if (!qr.isDark(r, c)) { c++; continue; }
      let e = c;
      while (e < n && qr.isDark(r, e)) e++;
      d += `M${c + margin} ${r + margin}h${e - c}v1h-${e - c}z`;
      c = e;
    }
  }
  const size = n + margin * 2;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${size} ${size}" shape-rendering="crispEdges" role="img" aria-label="QR code"><rect width="${size}" height="${size}" fill="#fff"/><path fill="#000" d="${d}"/></svg>`;
}

async function qrPngBlob(item) {
  const qr = await makeQr(qrUrl(item.s));
  const n = qr.getModuleCount();
  const margin = 4;
  const cell = 12;
  const qrPx = (n + margin * 2) * cell;
  const textH = Math.round(qrPx * 0.22);
  const canvas = document.createElement('canvas');
  canvas.width = qrPx;
  canvas.height = qrPx + textH;
  const g = canvas.getContext('2d');
  g.fillStyle = '#fff';
  g.fillRect(0, 0, canvas.width, canvas.height);
  g.fillStyle = '#000';
  for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) if (qr.isDark(r, c)) g.fillRect((c + margin) * cell, (r + margin) * cell, cell, cell);
  await document.fonts?.load('800 40px Inter').catch(() => {});
  g.font = `800 ${Math.round(textH * 0.5)}px Inter, Arial, sans-serif`;
  g.textAlign = 'center';
  g.textBaseline = 'middle';
  g.fillText(item.plate, qrPx / 2, qrPx + textH * 0.36, qrPx - 2 * margin * cell);
  return new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
}

/* ============================== gestione ============================== */

const admin = { index: null, selected: new Set(), revealed: new Set() };

function adminPanel(name) {
  for (const p of $$('#view-admin [data-panel]')) p.hidden = p.dataset.panel !== name;
}

function adminMessage(title, text, { retry = 'Riprova' } = {}) {
  $('#admin-msg-title').textContent = title;
  $('#admin-msg-text').textContent = text;
  $('#btn-admin-retry').textContent = retry;
  adminPanel('message');
}

function fillSetup(error = '') {
  const form = $('#form-setup');
  const cfg = gh.cfg || {};
  form.token.value = cfg.token || '';
  const app = cfg.app || detectRepo();
  form.apprepo.value = app ? repoName(app) : '';
  form.datarepo.value = cfg.data ? repoName(cfg.data) : app ? `${app.owner}/${app.repo}-dati` : '';
  $('#btn-setup-cancel').hidden = !cfg.token;
  setFormError(form, error);
  adminPanel('setup');
  // con un dominio personalizzato il repository dell'app si legge dall'archivio pubblicato
  if (!form.apprepo.value) {
    fetchPagesCopy().then((r) => {
      const found = parseRepo(r?.file?.repo);
      if (!found || form.apprepo.value) return;
      form.apprepo.value = repoName(found);
      if (!form.datarepo.value) form.datarepo.value = `${found.owner}/${found.repo}-dati`;
    });
  }
}

/** Apre l'elenco amministratore: chiave in memoria, salvata, oppure password. */
async function openIndex(file) {
  const a = file.admin;
  const attempt = async (key) => {
    const idx = await unseal(key, a, 'admin');
    session.admin = { salt: a.salt, iter: a.iter, key };
    return migrateIndex(normalizeIndex(idx));
  };
  const stored = store.get(LS_ADMIN);
  const candidates = [];
  if (session.admin?.salt === a.salt) candidates.push(session.admin.key);
  if (stored?.salt === a.salt) candidates.push(b64ToBytes(stored.key));
  for (const key of candidates) {
    try { return await attempt(key); } catch { /* chiave non valida */ }
  }
  const idx = await askPassword({
    title: 'Password amministratore',
    message: "Inserisci la password amministratore per aprire l'archivio.",
    async verify(pw, remember) {
      const key = await pbkdf2(pw, b64ToBytes(a.salt), a.iter);
      const result = await attempt(key);
      store.set(LS_ADMIN, remember ? { salt: a.salt, key: bytesToB64(key) } : null);
      return result;
    },
  });
  if (idx == null) throw new Cancelled();
  return idx;
}

/** Ripubblica la copia per chi scansiona; se non riesce lo dice, e riproverà alla prossima apertura. */
async function publishSafe(file) {
  try {
    await publish(file);
    return true;
  } catch (e) {
    toast(`Archivio salvato, ma la copia per chi scansiona non è stata aggiornata (${e.message}). Riapri Gestione per riprovare.`, 'error');
    return false;
  }
}

/**
 * Legge l'archivio più recente dal repository dei dati, applica `fn`, lo riscrive
 * e ripubblica la copia per chi scansiona. In caso di conflitto (modifica da un
 * altro dispositivo) riprova da capo.
 */
async function mutate(label, fn) {
  return withBusy(label, async () => {
    for (let attempt = 1; ; attempt++) {
      const remote = await getDb();
      if (!remote) throw new Error('Archivio non trovato nel repository dei dati: ricarica la pagina.');
      const index = await openIndex(remote.file);
      const ctx = { index, admin: session.admin };
      const result = await fn(ctx);
      const file = await buildFile(ctx, { aid: remote.file.aid || newAid(), seq: (Number(remote.file.seq) || 0) + 1 });
      try {
        await putDb(file, remote.sha, label.replace(/…$/, '').toLowerCase());
      } catch (e) {
        if (e.status === 409 && attempt < 4) { await sleep(700 * attempt); continue; }
        throw e;
      }
      delete ctx.index.migrated;
      admin.index = ctx.index;
      session.admin = ctx.admin;
      if (store.get(LS_ADMIN)) store.set(LS_ADMIN, { salt: ctx.admin.salt, key: bytesToB64(ctx.admin.key) });
      await publishSafe(file);
      return result;
    }
  });
}

function handleActionError(e) {
  if (e instanceof Cancelled) return;
  if (e?.status === 401) { toast(e.message, 'error'); fillSetup(e.message); return; }
  toast(e?.message || String(e), 'error');
}

/** Se l'ultima pubblicazione non è riuscita, la copia per chi scansiona è più vecchia dell'archivio. */
async function ensurePublished(file) {
  try {
    const cur = await gh.getFile(gh.cfg.app, PUB_PATH);
    let c = null;
    try { c = cur && JSON.parse(cur.text); } catch { /* danneggiato: si ripubblica */ }
    if (c && c.aid === file.aid && Number(c.seq) >= Number(file.seq)) return;
    if (await withBusy('Pubblicazione per chi scansiona…', () => publish(file))) toast('Copia per chi scansiona aggiornata');
  } catch (e) {
    toast(`La copia per chi scansiona non è aggiornata: ${e.message}`, 'error');
  }
}

let adminSeq = 0;
async function showAdmin() {
  showView('admin');
  const seq = ++adminSeq;
  if (!window.isSecureContext || !crypto.subtle) {
    adminMessage('Serve una connessione sicura', "La gestione funziona solo aprendo l'app dal suo indirizzo https (GitHub Pages).");
    return;
  }
  if (!gh.cfg?.token || !gh.cfg?.app || !gh.cfg?.data) { fillSetup(); return; }
  if (!admin.index) adminPanel('loading');
  try {
    const remote = await getDb();
    if (seq !== adminSeq) return;
    if (!remote) { admin.index = null; adminPanel('create'); return; }
    admin.index = await openIndex(remote.file);
    if (seq !== adminSeq) return;
    if (admin.index.migrated) {
      await mutate("Aggiornamento dell'archivio…", () => {});
      const first = admin.index.access?.codes?.[0]?.code;
      confirmBox({
        title: 'Codici di accesso attivati',
        message: first
          ? `La password per chi scansiona è diventata il primo codice di accesso abilitato: ${first}\nMaiuscole e minuscole sono indifferenti. Sostituiscilo presto con un codice generato da Impostazioni → Codici di accesso.`
          : 'La vecchia password per chi scansiona non era un codice alfanumerico ed è stata rimossa: aggiungi i codici di accesso da Impostazioni.',
        ok: 'Ho capito',
        cancel: false,
      });
    } else if (admin.index.access && !admin.index.access.codes.length && !remote.file.op) {
      await mutate("Aggiornamento dell'archivio…", () => {});
      confirmBox({
        title: 'Letture bloccate',
        message: 'Tutti i codici di accesso erano stati revocati, ma una versione precedente lasciava comunque leggere i PIN senza codice. Ora le letture sono bloccate finché non aggiungi un codice.\nSe invece vuoi che il PIN sia visibile a chiunque scansioni, usa «Disattiva i codici» in Impostazioni → Codici di accesso.',
        ok: 'Ho capito',
        cancel: false,
      });
    } else if (admin.index.log && Object.values(remote.file.entries).some((b) => !b.l)) {
      // archivio caricato da un'altra installazione: le voci non hanno ancora l'accesso allo storico
      await mutate("Aggiornamento dell'archivio…", () => {});
    } else {
      await ensurePublished(remote.file);
    }
    if (seq !== adminSeq) return;
    adminPanel('main');
    renderList();
  } catch (e) {
    if (seq !== adminSeq) return;
    if (e instanceof Cancelled) { admin.index = null; adminMessage('Archivio bloccato', 'Serve la password amministratore per aprire l\'elenco delle targhe.', { retry: 'Sblocca' }); return; }
    if (e?.status === 401) { fillSetup(e.message); return; }
    adminMessage('Impossibile aprire l\'archivio', e.message || String(e));
  }
}

/** Avvisi in cima all'elenco: token dello storico in scadenza, codici troppo corti. */
function renderAlerts() {
  const el = $('#admin-alert');
  const msgs = [];
  const exp = admin.index?.log?.expires;
  if (exp) {
    const days = Math.floor((Date.parse(`${exp}T23:59:59`) - Date.now()) / 86400000);
    const when = new Date(`${exp}T12:00:00`).toLocaleDateString('it-IT', { day: 'numeric', month: 'long', year: 'numeric' });
    if (days < 0) msgs.push(`Il token dello storico accessi è scaduto il ${when}: finché non ne inserisci uno nuovo (Impostazioni → Storico accessi) nessuno può leggere i PIN.`);
    else if (days <= 30) msgs.push(`Il token dello storico accessi scade il ${when}: creane uno nuovo e inseriscilo in Impostazioni → Storico accessi, altrimenti da quel giorno nessuno potrà leggere i PIN.`);
  }
  const short = (admin.index?.access?.codes || []).filter((c) => c.code.length < CODE_MIN).length;
  if (short) msgs.push(`${short === 1 ? '1 codice di accesso è più corto' : `${short} codici di accesso sono più corti`} di ${CODE_MIN} caratteri: sostituiscili con codici generati (Impostazioni → Codici di accesso).`);
  el.textContent = msgs.join('\n');
  el.hidden = !msgs.length;
}

function sortedItems() {
  return [...admin.index.items].sort((a, b) => a.plate.localeCompare(b.plate, 'it', { numeric: true }));
}

function visibleItems() {
  const raw = $('#search').value.trim();
  const q = raw.toUpperCase();
  const qPlate = normPlate(raw);
  const qCard = compact(raw);
  return sortedItems().filter((it) => !raw
    || (qPlate && it.plate.includes(qPlate))
    || (qCard && compact(it.card).includes(qCard))
    || (it.note || '').toUpperCase().includes(q));
}

function renderList() {
  if (!admin.index) return;
  renderAlerts();
  const ids = new Set(admin.index.items.map((it) => it.id));
  for (const id of admin.selected) if (!ids.has(id)) admin.selected.delete(id);

  const items = visibleItems();
  $('#count').textContent = admin.index.items.length;
  $('#plates').innerHTML = items.map((it) => {
    const sel = admin.selected.has(it.id);
    const shown = admin.revealed.has(it.id);
    return `<li class="plate-row${sel ? ' selected' : ''}" data-id="${esc(it.id)}">
      <input type="checkbox" data-act="select" aria-label="Seleziona ${esc(it.plate)}"${sel ? ' checked' : ''}>
      <div class="info">
        <span class="c-plate"><span class="mini-plate">${esc(it.plate)}</span></span>
        <span class="c-card${it.card ? '' : ' empty'}">${it.card ? `<span class="cc-mini" title="Codice carta"><span class="cc-chip" aria-hidden="true"></span><span class="cc-num">${esc(groupCard(it.card))}</span></span>` : '<span class="muted">—</span>'}</span>
        <span class="c-pin"><span class="m-label">PIN</span> <button type="button" class="pin-toggle" data-act="pin" title="Mostra o nascondi il PIN">${shown ? esc(it.pin) : '••••'}</button></span>
        <span class="c-note note">${esc(it.note || '')}</span>
      </div>
      <div class="actions">
        <button type="button" class="btn small" data-act="qr">QR</button>
        <button type="button" class="btn small ghost" data-act="edit">Modifica</button>
        <button type="button" class="btn small ghost danger" data-act="del">Elimina</button>
      </div>
    </li>`;
  }).join('');

  $('#plates-head').hidden = !items.length;
  const empty = $('#empty');
  if (!admin.index.items.length) {
    empty.textContent = 'Nessuna targa in archivio. Premi «+ Aggiungi» oppure «Importa».';
    empty.hidden = false;
  } else if (!items.length) {
    empty.textContent = 'Nessuna targa corrisponde alla ricerca.';
    empty.hidden = false;
  } else {
    empty.hidden = true;
  }
  updateSelectionUi();
}

function updateSelectionUi() {
  const visible = visibleItems();
  const n = admin.selected.size;
  const all = $('#chk-all');
  const selVisible = visible.filter((it) => admin.selected.has(it.id)).length;
  all.checked = visible.length > 0 && selVisible === visible.length;
  all.indeterminate = selVisible > 0 && selVisible < visible.length;
  $('#btn-print').textContent = n ? `Stampa QR (${n})` : 'Stampa QR';
}

const findItem = (id) => admin.index?.items.find((it) => it.id === id);

function editEntry(item) {
  const dlg = $('#dlg-entry');
  return runDialog(dlg, {
    init(form) {
      $('[data-title]', dlg).textContent = item ? 'Modifica targa' : 'Nuova targa';
      form.plate.value = item?.plate || '';
      form.card.value = item?.card || '';
      form.pin.value = item?.pin || '';
      form.note.value = item?.note || '';
      $('[data-gen]', dlg).onclick = () => { form.pin.value = randomPin(); };
    },
    submit(fd) {
      const plate = normPlate(fd.get('plate'));
      const card = normCard(fd.get('card'));
      const pin = String(fd.get('pin')).trim();
      const note = String(fd.get('note')).trim();
      if (!plate) throw new Error('Inserisci la targa.');
      if (plate.length > 16) throw new Error('La targa è troppo lunga.');
      if (card.length > 40) throw new Error('Il codice carta è troppo lungo.');
      if (!pin) throw new Error('Inserisci il PIN.');
      if (admin.index.items.some((x) => x.plate === plate && x.id !== item?.id)) throw new Error(`La targa ${plate} è già in archivio.`);
      return { plate, card, pin, note };
    },
  });
}

async function actAdd() {
  const v = await editEntry(null);
  if (!v) return;
  try {
    const item = await mutate('Salvataggio…', ({ index }) => {
      if (index.items.some((x) => x.plate === v.plate)) throw new Error(`La targa ${v.plate} è già in archivio.`);
      const now = new Date().toISOString();
      const it = { id: newId(), s: newSecret(), plate: v.plate, card: v.card, pin: v.pin, note: v.note, created: now, updated: now };
      index.items.push(it);
      return it;
    });
    renderList();
    toast(`Targa ${item.plate} aggiunta`);
    showQr(item.id);
  } catch (e) { handleActionError(e); }
}

async function actEdit(id) {
  const item = findItem(id);
  if (!item) return;
  const v = await editEntry(item);
  if (!v) return;
  try {
    await mutate('Salvataggio…', ({ index }) => {
      const it = index.items.find((x) => x.id === id);
      if (!it) throw new Error('Questa targa è stata eliminata da un altro dispositivo.');
      if (index.items.some((x) => x.plate === v.plate && x.id !== id)) throw new Error(`La targa ${v.plate} è già in archivio.`);
      Object.assign(it, v, { updated: new Date().toISOString() });
    });
    renderList();
    toast('Modifiche salvate');
  } catch (e) { handleActionError(e); }
}

async function actDelete(id) {
  const item = findItem(id);
  if (!item) return;
  const ok = await confirmBox({ title: `Eliminare ${item.plate}?`, message: 'Il suo QR smetterà di funzionare.', ok: 'Elimina', danger: true });
  if (!ok) return;
  try {
    await mutate('Eliminazione…', ({ index }) => { index.items = index.items.filter((x) => x.id !== id); });
    admin.selected.delete(id);
    renderList();
    toast(`Targa ${item.plate} eliminata`);
  } catch (e) { handleActionError(e); }
}

async function actRegen(id) {
  const item = findItem(id);
  if (!item) return;
  const ok = await confirmBox({
    title: `Rigenerare il QR di ${item.plate}?`,
    message: "Il QR attuale smetterà di funzionare e dovrai stampare e applicare la nuova etichetta. Utile se un'etichetta è andata persa.",
    ok: 'Rigenera', danger: true,
  });
  if (!ok) return;
  try {
    await mutate('Rigenerazione QR…', ({ index }) => {
      const it = index.items.find((x) => x.id === id);
      if (!it) throw new Error('Questa targa non esiste più.');
      it.s = newSecret();
      it.updated = new Date().toISOString();
    });
    renderList();
    toast('Nuovo QR generato');
    showQr(id);
  } catch (e) { handleActionError(e); }
}

async function showQr(id) {
  const item = findItem(id);
  if (!item) return;
  const dlg = $('#dlg-qr');
  $('[data-plate]', dlg).textContent = item.plate;
  $('[data-qr]', dlg).innerHTML = await qrSvg(qrUrl(item.s));
  $('[data-local]', dlg).hidden = !IS_LOCAL;
  const act = (name) => $(`[data-act="${name}"]`, dlg);
  act('print').onclick = () => { dlg.close(); printFlow([item]); };
  act('png').onclick = async () => download(await qrPngBlob(item), `QR_${item.plate}.png`);
  const shareBtn = act('share');
  shareBtn.hidden = !navigator.canShare?.({ files: [new File([''], 'x.png', { type: 'image/png' })] });
  shareBtn.onclick = async () => {
    const file = new File([await qrPngBlob(item)], `QR_${item.plate}.png`, { type: 'image/png' });
    try { await navigator.share({ files: [file], title: `QR ${item.plate}` }); } catch { /* annullato */ }
  };
  act('test').onclick = () => { dlg.close(); openReading(item.s); };
  act('regen').onclick = () => { dlg.close(); actRegen(id); };
  if (!dlg.open) dlg.showModal();
}

async function printFlow(items) {
  if (!items.length) { toast('Nessuna targa da stampare'); return; }
  const dlg = $('#dlg-print');
  const prefs = store.get(LS_PRINT) || {};
  const opts = await runDialog(dlg, {
    init(form) {
      $('[data-info]', dlg).textContent = items.length === 1 ? `Etichetta per ${items[0].plate}.` : `${items.length} etichette, ordinate per targa.`;
      if (prefs.size) form.size.value = prefs.size;
      if (prefs.caption != null) form.caption.checked = prefs.caption;
    },
    submit: (fd) => ({ size: String(fd.get('size')), caption: fd.get('caption') === 'on' }),
  });
  if (!opts) return;
  store.set(LS_PRINT, opts);
  const area = $('#print-area');
  area.style.setProperty('--qr', `${opts.size}mm`);
  const labels = [];
  for (const it of items) {
    labels.push(`<div class="lbl">${await qrSvg(qrUrl(it.s), 1)}<div class="lbl-plate">${esc(it.plate)}</div>${opts.caption ? '<div class="lbl-cap">Scansiona per il PIN</div>' : ''}</div>`);
  }
  area.innerHTML = labels.join('');
  await sleep(60);
  window.print();
}

/** Divide una riga CSV: «;» o tabulazione se presenti, altrimenti la virgola; rispetta le virgolette. */
function splitRow(line) {
  const delim = line.includes(';') ? ';' : line.includes('\t') ? '\t' : ',';
  const out = [];
  let cur = '';
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quoted) {
      if (ch !== '"') cur += ch;
      else if (line[i + 1] === '"') { cur += '"'; i++; } else quoted = false;
    } else if (ch === '"' && !cur.trim()) { quoted = true; cur = ''; }
    else if (ch === delim) { out.push(cur); cur = ''; }
    else cur += ch;
  }
  out.push(cur);
  return out.map((c) => c.trim().replace(/^="(.*)"$/, '$1')); // ="0042" = testo per Excel
}

/**
 * Righe: TARGA;CARTA;PIN;NOTA, oppure TARGA;PIN con due sole colonne.
 * Con una riga di intestazione (Targa, Codice carta, PIN, Nota) l'ordine è libero.
 */
function parseImport(text) {
  const rows = [];
  const errors = [];
  let map = null;
  let first = true;
  text.split(/\r?\n/).forEach((line, i) => {
    const l = line.trim();
    if (!l) return;
    let parts = splitRow(l);
    if (first) {
      first = false;
      const find = (re) => parts.findIndex((p) => re.test(p.trim()));
      if (find(/^targa$/i) >= 0 && find(/^pin$/i) >= 0) {
        map = { plate: find(/^targa$/i), card: find(/carta/i), pin: find(/^pin$/i), note: find(/^not[ae]$/i) };
        return;
      }
    }
    if (parts.length < 2) {
      const m = l.match(/^(.+?)\s+(\S+)$/);
      parts = m ? [m[1], m[2]] : parts;
    }
    const at = (k) => (map ? (map[k] >= 0 ? parts[map[k]] || '' : '') : '');
    let plate, card, pin, note;
    if (map) [plate, card, pin, note] = [at('plate'), at('card'), at('pin'), at('note')];
    else if (parts.length === 2) [plate, card, pin, note] = [parts[0], '', parts[1], ''];
    else [plate, card, pin, note] = [parts[0], parts[1], parts[2], parts.slice(3).join(' ')];
    plate = normPlate(plate);
    pin = String(pin || '').trim();
    if (!plate || !pin) { errors.push(`Riga ${i + 1}: «${l.slice(0, 40)}»`); return; }
    rows.push({ plate, card: normCard(card), pin, note: String(note || '').trim() });
  });
  return { rows, errors };
}

async function actImport() {
  const dlg = $('#dlg-import');
  const parsed = await runDialog(dlg, {
    submit(fd) {
      const { rows, errors } = parseImport(String(fd.get('rows')));
      if (errors.length) throw new Error(`Righe non valide (servono almeno targa e PIN):\n${errors.slice(0, 5).join('\n')}`);
      if (!rows.length) throw new Error('Nessuna riga da importare.');
      const plates = rows.map((r) => r.plate);
      const dup = plates.find((p, i) => plates.indexOf(p) !== i);
      if (dup) throw new Error(`La targa ${dup} compare più volte.`);
      return { rows, update: fd.get('update') === 'on' };
    },
  });
  if (!parsed) return;
  try {
    const res = await mutate(`Importazione di ${parsed.rows.length} targhe…`, ({ index }) => {
      const out = { added: 0, updated: 0, skipped: 0 };
      const now = new Date().toISOString();
      for (const r of parsed.rows) {
        const it = index.items.find((x) => x.plate === r.plate);
        if (!it) {
          index.items.push({ id: newId(), s: newSecret(), plate: r.plate, card: r.card, pin: r.pin, note: r.note, created: now, updated: now });
          out.added++;
        } else if (parsed.update) {
          it.pin = r.pin;
          if (r.card) it.card = r.card;
          if (r.note) it.note = r.note;
          it.updated = now;
          out.updated++;
        } else {
          out.skipped++;
        }
      }
      return out;
    });
    renderList();
    toast(`Aggiunte ${res.added}, aggiornate ${res.updated}${res.skipped ? `, ignorate ${res.skipped}` : ''}`);
  } catch (e) { handleActionError(e); }
}

function csvCell(v) {
  let s = String(v ?? '');
  if (/^[=+\-@]/.test(s)) s = `'${s}`;
  return /[;"\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/** Numeri lunghi o con zeri iniziali: scritti come testo, altrimenti Excel li altera. */
const xlsText = (v) => (/^\d+$/.test(v) && (v.length > 11 || v.startsWith('0')) ? `="${v}"` : csvCell(v));

function actExport() {
  const head = ['Targa', 'Codice carta', 'PIN', 'Nota', 'Link QR'].join(';');
  const lines = sortedItems().map((it) => [csvCell(it.plate), xlsText(it.card || ''), xlsText(it.pin), csvCell(it.note || ''), csvCell(qrUrl(it.s))].join(';'));
  const csv = '\ufeff' + [head, ...lines].join('\r\n');
  download(new Blob([csv], { type: 'text/csv;charset=utf-8' }), `qr-targhe-${new Date().toISOString().slice(0, 10)}.csv`);
}

/** Copia dell'archivio cifrato (db.json): per un backup o per spostarlo sul NAS. */
async function actDownloadDb() {
  try {
    const remote = await withBusy('Download archivio…', () => getDb());
    if (!remote) throw new Error('Archivio non trovato.');
    download(new Blob([JSON.stringify(remote.file, null, 1)], { type: 'application/json' }), `db-${new Date().toISOString().slice(0, 10)}.json`);
  } catch (e) { handleActionError(e); }
}

const ghUrl = (r, path = '') => `https://github.com/${encodeURIComponent(r.owner)}/${encodeURIComponent(r.repo)}${path}`;

function openSettings() {
  const dlg = $('#dlg-settings');
  const { app, data } = gh.cfg;
  $('[data-repos]', dlg).innerHTML = `App (pubblico): <a href="${esc(ghUrl(app))}" target="_blank" rel="noopener">${esc(repoName(app))}</a><br>`
    + `Dati (privato): <a href="${esc(ghUrl(data))}" target="_blank" rel="noopener">${esc(repoName(data))}</a> · <a href="${esc(ghUrl(data, `/commits/HEAD/${DB_PATH}`))}" target="_blank" rel="noopener">versioni dell'archivio</a>`;
  $('[data-qr-url]', dlg).textContent = `Indirizzo nei QR: ${APP_BASE}${IS_LOCAL ? ' (prova sul computer: non stampare queste etichette)' : ''}`;
  $('[data-codes-status]', dlg).textContent = codesStatus();
  $('[data-log-status]', dlg).textContent = logStatus();
  $('[data-changelog]', dlg).href = IS_LOCAL ? 'CHANGELOG.md' : ghUrl(app, '/blob/HEAD/CHANGELOG.md');
  const act = (name) => $(`[data-act="${name}"]`, dlg);

  const run = (fn) => () => { dlg.close(); fn(); };
  act('reconnect').onclick = run(() => fillSetup());
  act('export').onclick = () => actExport();
  act('download').onclick = () => actDownloadDb();
  act('admin-pw').onclick = run(async () => {
    const pw = await askNewPassword({ title: 'Nuova password amministratore', message: 'Andrà inserita di nuovo sugli altri dispositivi di gestione.', min: 8 });
    if (!pw) return;
    try {
      await mutate('Cambio password…', async (ctx) => { ctx.admin = await newPasswordKey(pw); });
      toast('Password amministratore aggiornata');
    } catch (e) { handleActionError(e); }
  });
  act('codes').onclick = run(() => openCodes());
  act('log').onclick = run(() => openLogSettings());
  act('logout').onclick = run(async () => {
    const ok = await confirmBox({
      title: 'Uscire da questo dispositivo?',
      message: 'Verranno cancellati da questo dispositivo il token di gestione e le password memorizzate. I dati su GitHub non vengono toccati.',
      ok: 'Esci', danger: true,
    });
    if (!ok) return;
    for (const k of [LS_GH, LS_ADMIN]) store.set(k, null);
    session.admin = null;
    admin.index = null;
    admin.selected.clear();
    toast('Dispositivo scollegato');
    location.hash = '';
  });
  dlg.showModal();
}

function codesStatus() {
  const acc = admin.index?.access;
  if (!acc) return 'Codici disattivati: chi scansiona un QR vede subito il PIN.';
  const n = acc.codes?.length || 0;
  if (!n) return 'Nessun codice abilitato: nessuno può leggere i PIN finché non ne aggiungi uno.';
  return `${n === 1 ? '1 codice abilitato' : `${n} codici abilitati`}: chi scansiona deve inserirne uno a ogni lettura.`;
}

function renderCodes() {
  const dlg = $('#dlg-codes');
  const codes = [...(admin.index?.access?.codes || [])].sort((a, b) => a.code.localeCompare(b.code));
  $('[data-status]', dlg).textContent = codesStatus();
  $('[data-act="disable"]', dlg).hidden = !admin.index?.access;
  $('[data-list]', dlg).innerHTML = codes.map((c) => `<li data-id="${esc(c.id)}">
      <code class="code">${esc(groupCode(c.code))}</code>
      <span class="code-note">${esc(c.note || '')}${c.code.length < CODE_MIN ? ' <span class="pill warn">troppo corto</span>' : ''}</span>
      <span class="code-actions">
        <button type="button" class="btn small ghost" data-act="copy">Copia</button>
        <button type="button" class="btn small ghost danger" data-act="revoke">Revoca</button>
      </span>
    </li>`).join('');
}

function parseCodes(text) {
  const rows = [];
  const errors = [];
  text.split(/\r?\n/).forEach((line, i) => {
    const l = line.trim();
    if (!l) return;
    const [rawCode, ...rest] = l.split(/[;\t,]/);
    const code = normCode(rawCode);
    if (!CODE_RE.test(code)) { errors.push(`Riga ${i + 1}: «${l.slice(0, 40)}»`); return; }
    rows.push({ code, note: rest.join(' ').trim() });
  });
  return { rows, errors };
}

async function codesBusy(dlg, label, fn) {
  const body = $('.dlg-body', dlg);
  const status = $('[data-status]', dlg);
  body.inert = true;
  status.textContent = label;
  try { return await fn(); } finally { body.inert = false; renderCodes(); }
}

function openCodes() {
  const dlg = $('#dlg-codes');
  const form = $('form', dlg);
  form.reset();
  setFormError(form, '');
  renderCodes();

  $('[data-gen]', dlg).onclick = () => {
    const ta = form.codes;
    ta.value = (ta.value.trim() ? `${ta.value.trim()}\n` : '') + groupCode(randomCode());
    ta.focus();
  };

  form.onsubmit = async (e) => {
    e.preventDefault();
    setFormError(form, '');
    const { rows, errors } = parseCodes(form.codes.value);
    if (errors.length) return setFormError(form, `Codici non validi (servono da ${CODE_MIN} a 32 lettere o cifre):\n${errors.slice(0, 5).join('\n')}`);
    if (!rows.length) return setFormError(form, 'Scrivi almeno un codice.');
    const list = rows.map((r) => r.code);
    const dup = list.find((c, i) => list.indexOf(c) !== i);
    if (dup) return setFormError(form, `Il codice ${groupCode(dup)} compare più volte.`);
    try {
      const added = await codesBusy(dlg, 'Salvataggio…', () => mutate('Salvataggio…', async ({ index }) => {
        index.access ??= newAccess();
        let n = 0;
        for (const r of rows) {
          if (index.access.codes.some((c) => c.code === r.code)) continue;
          await addCodeTo(index.access, r.code, r.note);
          n++;
        }
        return n;
      }));
      form.reset();
      toast(added === rows.length ? `Codici abilitati: ${added}` : `Abilitati ${added}, già presenti ${rows.length - added}`);
    } catch (err) {
      if (!(err instanceof Cancelled)) setFormError(form, err.message || String(err));
    }
  };

  $('[data-act="disable"]', dlg).onclick = async () => {
    const ok = await confirmBox({
      title: 'Disattivare i codici di accesso?',
      message: 'Chiunque scansioni un QR vedrà subito codice carta e PIN, senza inserire nessun codice. Se lo storico è attivo, le letture continuano a essere registrate.',
      ok: 'Disattiva', danger: true,
    });
    if (!ok) return;
    try {
      await codesBusy(dlg, 'Salvataggio…', () => mutate('Salvataggio…', ({ index }) => { index.access = null; }));
      toast('Codici di accesso disattivati');
    } catch (err) {
      if (!(err instanceof Cancelled)) toast(err.message || String(err), 'error');
    }
  };

  $('[data-list]', dlg).onclick = async (e) => {
    const btn = e.target.closest('[data-act]');
    const row = e.target.closest('[data-id]');
    if (!btn || !row) return;
    const c = admin.index?.access?.codes.find((x) => x.id === row.dataset.id);
    if (!c) return;
    if (btn.dataset.act === 'copy') {
      if (await copyText(groupCode(c.code))) toast('Codice copiato');
      return;
    }
    const ok = await confirmBox({
      title: `Revocare il codice ${groupCode(c.code)}?`,
      message: (admin.index.access.codes.length === 1
        ? "È l'ultimo codice abilitato: dopo la revoca nessuno potrà leggere i PIN finché non ne aggiungi uno nuovo. I QR stampati restano validi."
        : 'Chi lo usa non potrà più vedere i PIN. Gli altri codici continuano a funzionare e i QR stampati restano validi.')
        + "\nSe non ti fidi di chi lo usava, cambia anche i PIN delle carte: le versioni precedenti dell'archivio pubblico restano su GitHub.",
      ok: 'Revoca', danger: true,
    });
    if (!ok) return;
    try {
      await codesBusy(dlg, 'Salvataggio…', () => mutate('Salvataggio…', ({ index }) => {
        if (!index.access) return;
        index.access.codes = index.access.codes.filter((x) => x.code !== c.code);
        index.access.master = bytesToB64(rand(32)); // nuova chiave principale
      }));
      toast(`Codice ${groupCode(c.code)} revocato`);
    } catch (err) {
      if (!(err instanceof Cancelled)) toast(err.message || String(err), 'error');
    }
  };

  if (!dlg.open) dlg.showModal();
}

/* ============================== storico accessi: impostazioni ============================== */

function logStatus() {
  const log = admin.index?.log;
  if (!log) return 'Disattivato: le letture non vengono registrate.';
  const exp = log.expires ? ` Il token scade il ${new Date(`${log.expires}T12:00:00`).toLocaleDateString('it-IT')}.` : '';
  return `Attivo: ogni lettura viene registrata nel repository ${log.repo} e conservata per ${admin.index.logDays} giorni. Senza registrazione il PIN non viene mostrato.${exp}`;
}

/**
 * Il token per lo storico finisce (cifrato) nell'archivio pubblico, alla portata di chi ha
 * una foto di un QR: deve poter solo scrivere le issue del repository dei dati, mai leggere l'archivio.
 */
async function verifyLogToken(repo, token) {
  if (token === gh.cfg.token) throw new Error('Questo è il token di gestione: per lo storico serve un token diverso, con il solo permesso Issues.');
  let readsArchive = false;
  try {
    await ghFetch(`${repoPath(repo)}/contents/${DB_PATH}`, { token });
    readsArchive = true;
  } catch (e) {
    if (e.status === 401) throw new Error('Token non valido o scaduto.');
    if (e.status !== 403 && e.status !== 404) throw e;
  }
  if (readsArchive) throw new Error(`Questo token può leggere l'archivio (${DB_PATH}): per lo storico crea un token con il solo permesso «Issues: Read and write» sul repository dei dati.`);
  try {
    await logIssue({ repo, token }, true);
  } catch (e) {
    if (e.status === 401) throw new Error('Token non valido o scaduto.');
    if (e.status === 403 || e.status === 404) throw new Error(`Il token non può scrivere le issue di ${repo}: dagli accesso a questo repository con il permesso «Issues: Read and write».`);
    throw e;
  }
}

function openLogSettings() {
  const dlg = $('#dlg-logset');
  const repo = repoName(gh.cfg.data);
  runDialog(dlg, {
    init(form, finish) {
      const log = admin.index?.log;
      $('[data-status]', dlg).textContent = logStatus();
      $('[data-repo]', dlg).textContent = repo;
      form.token.required = !log;
      form.token.placeholder = log ? 'Lascia vuoto per tenere quello attuale' : 'github_pat_…';
      form.expires.value = log?.expires || '';
      form.days.value = admin.index?.logDays || 365;
      const off = $('[data-act="disable"]', dlg);
      off.hidden = !log;
      off.onclick = async () => {
        const ok = await confirmBox({
          title: 'Disattivare lo storico accessi?',
          message: 'Le letture non verranno più registrate e il PIN verrà mostrato senza registrazione. Le letture già registrate restano nel repository dei dati.',
          ok: 'Disattiva', danger: true,
        });
        if (!ok) return;
        finish(true);
        try {
          await mutate('Salvataggio…', ({ index }) => { index.log = null; });
          toast('Storico accessi disattivato');
        } catch (e) { handleActionError(e); }
      };
    },
    async submit(fd) {
      const token = String(fd.get('token') || '').trim();
      const expires = String(fd.get('expires') || '').trim();
      const days = Math.round(Number(fd.get('days')));
      const cur = admin.index?.log;
      if (!token && !cur) throw new Error('Inserisci il token per lo storico.');
      if (!(days >= 30 && days <= 3650)) throw new Error('Conserva le letture da 30 a 3650 giorni.');
      if (expires && !/^\d{4}-\d{2}-\d{2}$/.test(expires)) throw new Error('Data di scadenza non valida.');
      if (token) await verifyLogToken(repo, token);
      await mutate('Salvataggio…', async ({ index }) => {
        index.logKey ??= await newLogKey();
        index.log = { repo, token: token || index.log?.token || cur.token, expires };
        index.logDays = days;
      });
      toast(cur ? 'Storico accessi aggiornato' : 'Storico accessi attivato');
      return true;
    },
  }).then(() => renderList());
}

/* ============================== storico accessi: consultazione ============================== */

const logState = { entries: [], codes: new Map(), plates: new Map(), cache: new Map() };
const LOG_RESULTS = {
  ok: ['PIN mostrato', 'ok'],
  codice_errato: ['Codice errato', 'ko'],
  illeggibile: ['Non leggibile', 'warn'],
};

/** Repository dove si trovano le letture: quello dello storico, anche se ora è disattivato. */
const logRepo = () => admin.index?.log?.repo || repoName(gh.cfg.data);

async function showLog() {
  adminPanel('log');
  $('#log-list').innerHTML = '';
  $('#log-head').hidden = true;
  const empty = $('#log-empty');
  empty.textContent = 'Caricamento…';
  empty.hidden = false;
  $('#log-count').textContent = '0';
  if (!admin.index?.logKey) {
    empty.textContent = 'Lo storico accessi non è attivo: attivalo da Impostazioni → Storico accessi.';
    return;
  }
  try {
    const repo = logRepo();
    const days = admin.index.logDays;
    const cutoff = new Date(Date.now() - days * 86400000).toISOString();
    const priv = await crypto.subtle.importKey('jwk', admin.index.logKey.priv, EC, false, ['deriveBits']);
    const comments = [];
    for (let page = 1; page <= 200; page++) {
      empty.textContent = `Caricamento… ${comments.length} letture`;
      const list = await gh.req(`${repoPath(repo)}/issues/comments?sort=created&direction=desc&per_page=100&page=${page}&since=${encodeURIComponent(cutoff)}`);
      for (const c of list || []) if (c.created_at >= cutoff && String(c.body || '').startsWith(`${LOG_PREFIX}.`)) comments.push(c);
      if (!list || list.length < 100) break;
    }
    const entries = [];
    for (const c of comments) {
      let e = logState.cache.get(c.id);
      if (!e) {
        try {
          // solo campi di testo: le voci vengono da telefoni, non dalla gestione
          const d = await decryptLog(priv, c.body);
          const str = (v, n = 200) => (typeof v === 'string' ? v.slice(0, n) : '');
          const dev = d?.dev && typeof d.dev === 'object' ? d.dev : {};
          e = {
            t: c.created_at,
            tc: str(d?.t, 40),
            r: str(d?.r, 40) || 'illeggibile',
            id: str(d?.id, 40),
            plate: str(d?.plate, 20),
            tag: str(d?.tag, 40),
            dev: { id: str(dev.id, 40), model: str(dev.model, 80), os: str(dev.os, 80), browser: str(dev.browser, 80) },
          };
        } catch {
          e = { t: c.created_at, r: 'illeggibile' };
        }
        logState.cache.set(c.id, e);
      }
      entries.push(e);
    }
    entries.sort((a, b) => String(b.t).localeCompare(String(a.t)));
    logState.entries = entries;
    // impronte dei codici e identificativi dei QR, per mostrare nomi leggibili
    logState.codes = new Map();
    for (const c of admin.index?.access?.codes || []) logState.codes.set(await codeTag(b64ToBytes(c.key)), c);
    logState.plates = new Map();
    for (const it of admin.index?.items || []) logState.plates.set(await lookupId(b64urlToBytes(it.s)), it.plate);
    renderLog();
    pruneLog(repo, cutoff, days);
  } catch (e) {
    if (e?.status === 401) { fillSetup(e.message); return; }
    empty.textContent = e.message || String(e);
  }
}

/** Elimina le letture più vecchie del periodo di conservazione, un po' alla volta. */
let pruning = false;
async function pruneLog(repo, cutoff, days) {
  if (pruning) return;
  pruning = true;
  let deleted = 0;
  try {
    const old = [];
    for (let page = 1; page <= 10 && old.length < 100; page++) {
      const list = await gh.req(`${repoPath(repo)}/issues/comments?sort=created&direction=asc&per_page=100&page=${page}`);
      if (!list?.length) break;
      for (const c of list) if (c.created_at < cutoff && String(c.body || '').startsWith(`${LOG_PREFIX}.`)) old.push(c);
      if (list.length < 100 || list[list.length - 1].created_at >= cutoff) break;
    }
    for (const c of old.slice(0, 100)) {
      await gh.req(`${repoPath(repo)}/issues/comments/${c.id}`, { method: 'DELETE' });
      logState.cache.delete(c.id);
      deleted++;
    }
  } catch { /* si riprova alla prossima apertura dello storico */ }
  pruning = false;
  if (deleted) toast(`Storico: eliminate ${deleted} letture più vecchie di ${days} giorni`);
}

function logRow(e) {
  const [label, kind] = LOG_RESULTS[e.r] || [e.r, 'warn'];
  const when = new Date(e.t).toLocaleString('it-IT', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit' });
  if (e.r === 'illeggibile') {
    return { e, label, kind, plate: '', code: '', note: '', phone: 'Commento non scritto dall\'app o modificato', deviceId: '', when };
  }
  const c = e.tag ? logState.codes.get(e.tag) : null;
  const d = e.dev || {};
  return {
    e,
    label,
    kind,
    plate: e.plate || logState.plates.get(e.id) || '',
    code: e.r !== 'ok' ? '' : c ? groupCode(c.code) : e.tag ? 'codice revocato' : 'senza codice',
    note: c?.note || '',
    phone: [d.model, d.os, d.browser].filter(Boolean).join(' · ') || 'sconosciuto',
    deviceId: d.id || '',
    when,
  };
}

function filteredLog() {
  const q = $('#log-search').value.trim().toLowerCase();
  const f = $('#log-filter').value;
  return logState.entries.map(logRow).filter((r) =>
    (!f || (f === 'ok' ? r.e.r === 'ok' : r.e.r !== 'ok'))
    && (!q || [r.when, r.plate, r.label, r.code, r.note, r.phone, r.deviceId].join(' ').toLowerCase().includes(q)));
}

function renderLog() {
  const rows = filteredLog();
  const shown = rows.slice(0, 1000);
  $('#log-count').textContent = logState.entries.length;
  $('#log-list').innerHTML = shown.map((r) => `<li class="log-row ${r.kind}">
      <span class="l-when">${esc(r.when)}</span>
      <span class="l-plate">${r.plate ? `<span class="mini-plate">${esc(r.plate)}</span>` : '<span class="muted nil">—</span>'}</span>
      <span class="l-res"><span class="pill ${r.kind}">${esc(r.label)}</span></span>
      <span class="l-code">${r.code ? `<b>${esc(r.code)}</b>${r.note ? ` <span class="muted">${esc(r.note)}</span>` : ''}` : '<span class="muted nil">—</span>'}</span>
      <span class="l-phone">${esc(r.phone)}<small class="muted">${esc(r.deviceId ? `#${r.deviceId.slice(0, 6)}` : '')}</small></span>
    </li>`).join('');
  $('#log-head').hidden = !rows.length;
  const empty = $('#log-empty');
  if (!logState.entries.length) empty.textContent = `Nessun accesso registrato. Le letture restano in archivio per ${admin.index?.logDays || 365} giorni.`;
  else if (!rows.length) empty.textContent = 'Nessun accesso corrisponde alla ricerca.';
  else empty.textContent = rows.length > shown.length ? `Mostrati i ${shown.length} più recenti su ${rows.length}: usa la ricerca o esporta il CSV.` : '';
  empty.hidden = !empty.textContent;
}

function exportLog() {
  const head = ['Data e ora', 'Esito', 'Targa', 'Codice', 'Nota codice', 'Telefono', 'ID telefono'].join(';');
  const lines = filteredLog().map((r) => [r.when, r.label, r.plate, r.code, r.note, r.phone, r.deviceId].map(csvCell).join(';'));
  const bom = String.fromCharCode(0xfeff);
  download(new Blob([bom + [head, ...lines].join('\r\n')], { type: 'text/csv;charset=utf-8' }), `accessi-${new Date().toISOString().slice(0, 10)}.csv`);
}

/* ============================== avvio ============================== */

function wire() {
  for (const el of $$('[data-version]')) el.textContent = `Versione ${APP_VERSION}`;
  window.addEventListener('hashchange', route);
  document.addEventListener('click', (e) => {
    const closer = e.target.closest('[data-close]');
    if (closer) closer.closest('dialog')?.close();
  });
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) stopScan();
    else if (location.hash === '#scan' && !scan.stream) showScan();
  });

  for (const input of $$('[data-photo]')) {
    input.addEventListener('change', () => { const f = input.files?.[0]; input.value = ''; onPhoto(f); });
  }

  $('#btn-copy-pin').onclick = async () => { if (await copyText($('#res-pin').textContent)) toast('PIN copiato'); };
  $('#btn-copy-card').onclick = async () => { if (await copyText($('#res-card').dataset.raw || $('#res-card').textContent)) toast('Codice carta copiato'); };
  $('#btn-result-retry').onclick = () => route();
  for (const k of LS_OLD_KEYS) store.set(k, null);

  let installEvent = null;
  window.addEventListener('beforeinstallprompt', (e) => { e.preventDefault(); installEvent = e; $('#btn-install').hidden = false; });
  $('#btn-install').onclick = async () => { if (!installEvent) return; installEvent.prompt(); await installEvent.userChoice.catch(() => {}); installEvent = null; $('#btn-install').hidden = true; };

  // collegamento a GitHub con il token di gestione
  $('#form-setup').addEventListener('submit', async (e) => {
    e.preventDefault();
    const form = e.currentTarget;
    const token = form.token.value.trim();
    const app = parseRepo(form.apprepo.value);
    const data = parseRepo(form.datarepo.value);
    setFormError(form, '');
    if (!app) return setFormError(form, 'Repository dell\'app non valido: scrivilo come utente/nome.');
    if (!data) return setFormError(form, 'Repository dei dati non valido: scrivilo come utente/nome.');
    if (sameRepo(app, data)) return setFormError(form, 'Il repository dei dati deve essere diverso da quello dell\'app.');
    setFormBusy(form, true);
    try {
      const info = async (r) => {
        try {
          return await ghFetch(repoPath(r), { token });
        } catch (err) {
          if (err.status === 404) throw new Error(`Repository ${repoName(r)} non trovato, oppure il token non ha accesso a questo repository.`);
          throw err;
        }
      };
      const [ai, di] = await Promise.all([info(app), info(data)]);
      if (!di.private) throw new Error(`Il repository dei dati (${repoName(data)}) deve essere privato: contiene l'elenco completo delle targhe e lo storico degli accessi.`);
      store.set(LS_GH, {
        token,
        app: { owner: ai.owner?.login || app.owner, repo: ai.name || app.repo },
        data: { owner: di.owner?.login || data.owner, repo: di.name || data.repo },
      });
      admin.index = null;
      toast('GitHub collegato');
      showAdmin();
    } catch (err) {
      setFormError(form, err.message);
    } finally {
      setFormBusy(form, false);
    }
  });

  // archivio esistente, ad esempio db.json della versione per NAS o di un'altra installazione
  $('#import-db').addEventListener('change', async (e) => {
    const input = e.currentTarget;
    const file = input.files?.[0];
    input.value = '';
    if (!file) return;
    const form = $('#form-create');
    setFormError(form, '');
    try {
      const obj = JSON.parse(await file.text());
      if (!validDb(obj)) throw new Error('Il file scelto non è un archivio di QR Targhe (db.json).');
      const n = Object.keys(obj.entries).length;
      const ok = await confirmBox({
        title: 'Caricare questo archivio?',
        message: `Contiene ${n} targhe. Dopo il caricamento ti verrà chiesta la sua password amministratore. Password, codici di accesso e QR già stampati restano validi (i QR solo se l'app risponde allo stesso indirizzo stampato sulle etichette).`,
        ok: 'Carica',
      });
      if (!ok) return;
      await withBusy('Caricamento archivio…', async () => {
        if (await getDb()) throw new Error('Nel repository dei dati esiste già un archivio: ricarica la pagina.');
        const loaded = { ...obj, aid: newAid(), seq: 1 };
        await putDb(loaded, null, 'archivio caricato');
        await publishSafe(loaded);
      });
      admin.index = null;
      session.admin = null;
      toast('Archivio caricato');
      showAdmin();
    } catch (err) {
      setFormError(form, err instanceof SyntaxError ? 'Il file non è un JSON valido.' : (err.message || String(err)));
    }
  });

  // creazione archivio
  const createForm = $('#form-create');
  createForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    const form = e.currentTarget;
    const pw = form.pw1.value;
    setFormError(form, '');
    if (pw.length < 8) return setFormError(form, 'La password amministratore deve avere almeno 8 caratteri.');
    if (pw !== form.pw2.value) return setFormError(form, 'Le due password non coincidono.');
    setFormBusy(form, true);
    try {
      await withBusy('Creazione archivio…', async () => {
        if (await getDb()) throw new Error('Nel repository dei dati esiste già un archivio: ricarica la pagina.');
        const adminKey = await newPasswordKey(pw);
        const index = normalizeIndex({ v: 2, items: [] });
        delete index.legacyOp;
        const file = await buildFile({ index, admin: adminKey }, { aid: newAid(), seq: 1 });
        await putDb(file, null, 'creazione archivio');
        session.admin = adminKey;
        store.set(LS_ADMIN, { salt: adminKey.salt, key: bytesToB64(adminKey.key) });
        admin.index = index;
        await publishSafe(file);
      });
      form.reset();
      toast('Archivio creato');
      adminPanel('main');
      renderList();
    } catch (err) {
      setFormError(form, err.message);
    } finally {
      setFormBusy(form, false);
    }
  });

  $('#btn-admin-retry').onclick = () => showAdmin();
  $('#btn-setup-cancel').onclick = () => showAdmin();
  // un clic sulla voce di menu già attiva ricarica la vista
  for (const a of $$('.topbar a')) {
    a.addEventListener('click', () => { if ((a.getAttribute('href') || '#') === (location.hash || '#')) route(); });
  }
  $('#btn-admin-reconnect').onclick = () => fillSetup();

  // elenco
  $('#btn-add').onclick = () => actAdd();
  $('#btn-import').onclick = () => actImport();
  $('#btn-settings').onclick = () => openSettings();
  $('#btn-log').onclick = () => showLog();
  $('#btn-log-back').onclick = () => { adminPanel('main'); renderList(); };
  $('#btn-log-refresh').onclick = () => showLog();
  $('#btn-log-export').onclick = () => exportLog();
  $('#log-search').addEventListener('input', () => renderLog());
  $('#log-filter').addEventListener('change', () => renderLog());
  $('#search').addEventListener('input', () => renderList());
  $('#chk-all').addEventListener('change', (e) => {
    for (const it of visibleItems()) e.target.checked ? admin.selected.add(it.id) : admin.selected.delete(it.id);
    renderList();
  });
  $('#btn-print').onclick = () => {
    const items = admin.selected.size ? sortedItems().filter((it) => admin.selected.has(it.id)) : sortedItems();
    printFlow(items);
  };
  $('#plates').addEventListener('click', (e) => {
    const el = e.target.closest('[data-act]');
    const row = e.target.closest('[data-id]');
    if (!el || !row) return;
    const id = row.dataset.id;
    switch (el.dataset.act) {
      case 'select':
        el.checked ? admin.selected.add(id) : admin.selected.delete(id);
        row.classList.toggle('selected', el.checked);
        updateSelectionUi();
        break;
      case 'pin': {
        const it = findItem(id);
        if (admin.revealed.has(id)) admin.revealed.delete(id); else admin.revealed.add(id);
        el.textContent = admin.revealed.has(id) ? it.pin : '••••';
        break;
      }
      case 'qr': showQr(id); break;
      case 'edit': actEdit(id); break;
      case 'del': actDelete(id); break;
    }
  });
}

wire();
route();

if ('serviceWorker' in navigator && (location.protocol === 'https:' || IS_LOCAL)) {
  navigator.serviceWorker.register('sw.js').catch(() => {});
}
