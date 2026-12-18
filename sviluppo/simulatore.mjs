/*
 * QR Targhe — simulatore di GitHub per provare l'app sul proprio computer, senza account.
 * Copyright (C) 2026 Yanez86 — licenza GNU GPL v3 o successive (SPDX-License-Identifier: GPL-3.0-or-later), vedi LICENSE.
 *
 * Fa le veci di GitHub Pages (i file dell'app e archivio.json) e della piccola parte
 * dell'API di GitHub che l'app usa (file dei repository, issue e commenti), con due
 * repository finti: prova/qrha (pubblico) e prova/qrha-dati (privato).
 * Aperta da localhost, l'app usa da sola questo simulatore al posto di api.github.com.
 *
 *   node sviluppo/simulatore.mjs [--porta 8765] [--dati file.json] [--ritardo-pages 60] [--limite-api 60]
 *
 *   --dati           conserva i dati in questo file (altrimenti si perdono alla chiusura)
 *   --ritardo-pages  secondi prima che archivio.json aggiornato arrivi «su Pages» (come il vero ritardo)
 *   --limite-api     richieste senza token concesse in tutto (simula il limite di GitHub)
 *
 * Solo per prove: nessun controllo di sicurezza reale, nessun dato va messo qui.
 */
import http from 'node:http';
import path from 'node:path';
import { promises as fsp, createReadStream } from 'node:fs';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const args = process.argv.slice(2);
const opt = (name, def) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : def; };
const PORT = Number(opt('porta', 8765));
const DATA_FILE = opt('dati', '');
const PAGES_DELAY = Number(opt('ritardo-pages', 0)) * 1000;
let apiBudget = opt('limite-api', '') === '' ? Infinity : Number(opt('limite-api'));
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const APP_REPO = 'prova/qrha';
const DATA_REPO = 'prova/qrha-dati';
/** token finti: quello di gestione può tutto, quello dello storico solo le issue del repository dei dati */
const TOKENS = {
  'prova-gestione': { [APP_REPO]: ['contents', 'issues'], [DATA_REPO]: ['contents', 'issues'] },
  'prova-storico': { [DATA_REPO]: ['issues'] },
};

let state = {
  repos: {
    [APP_REPO]: { private: false, files: {}, issues: [], pages: [] },
    [DATA_REPO]: { private: true, files: {}, issues: [], pages: [] },
  },
  nextComment: 1,
};
if (DATA_FILE) {
  try { state = JSON.parse(await fsp.readFile(DATA_FILE, 'utf8')); } catch (e) { if (e.code !== 'ENOENT') throw e; }
}
let saving = Promise.resolve();
const persist = () => {
  if (!DATA_FILE) return;
  saving = saving.then(() => fsp.writeFile(DATA_FILE, JSON.stringify(state))).catch(console.error);
};

const now = () => new Date().toISOString().replace(/\.\d+Z$/, 'Z');
const sha = (text) => createHash('sha1').update(`${text}\0${Math.random()}`).digest('hex');

function send(res, status, obj, headers = {}) {
  const body = obj === undefined ? '' : typeof obj === 'string' ? obj : JSON.stringify(obj);
  res.writeHead(status, { 'Content-Type': typeof obj === 'string' ? 'text/plain; charset=utf-8' : 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers });
  res.end(body);
}

async function readJson(req) {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const text = Buffer.concat(chunks).toString('utf8');
  return text ? JSON.parse(text) : {};
}

/** Permessi del token sul repository: null = nessun accesso. */
function perms(token, repo) {
  if (!token) return state.repos[repo]?.private ? null : ['read'];
  const t = TOKENS[token];
  if (!t) return 'invalid';
  return t[repo] || (state.repos[repo]?.private ? null : ['read']);
}

async function api(req, res, url) {
  const auth = /^Bearer (.+)$/.exec(req.headers.authorization || '')?.[1] || '';
  if (auth && (!TOKENS[auth] || state.revoked?.includes(auth))) return send(res, 401, { message: 'Bad credentials' });
  if (!auth) {
    if (apiBudget <= 0) return send(res, 403, { message: 'API rate limit exceeded for 127.0.0.1. (simulatore)' });
    apiBudget--;
  }
  const p = url.pathname.slice('/__gh'.length);

  // solo per le prove: invecchia lo storico di N giorni
  if (req.method === 'POST' && p === '/_prova/invecchia') {
    const { giorni = 0 } = await readJson(req);
    for (const r of Object.values(state.repos)) {
      for (const i of r.issues) for (const c of i.comments) c.created_at = c.updated_at = new Date(Date.parse(c.created_at) - giorni * 86400000).toISOString().replace(/\.\d+Z$/, 'Z');
    }
    persist();
    return send(res, 200, { ok: true });
  }

  // solo per le prove: un token scade (revoca) o torna valido
  if (req.method === 'POST' && p === '/_prova/token') {
    const { token, valido } = await readJson(req);
    state.revoked = (state.revoked || []).filter((t) => t !== token);
    if (!valido) state.revoked.push(token);
    persist();
    return send(res, 200, { ok: true });
  }

  const m = /^\/repos\/([^/]+)\/([^/]+)(\/.*)?$/.exec(p);
  if (!m) return send(res, 404, { message: 'Not Found' });
  const repo = `${decodeURIComponent(m[1])}/${decodeURIComponent(m[2])}`;
  const rest = m[3] || '';
  const r = state.repos[repo];
  const pm = perms(auth, repo);
  if (!r || !pm) return send(res, 404, { message: 'Not Found' });
  const can = (what, write = false) => (write ? pm.includes(what) : pm.includes(what) || pm.includes('read'));
  const forbidden = () => send(res, 403, { message: 'Resource not accessible by personal access token' });

  if (rest === '' && req.method === 'GET') {
    const [owner, name] = repo.split('/');
    return send(res, 200, { name, full_name: repo, owner: { login: owner }, private: r.private, default_branch: 'main', has_issues: true });
  }

  const cm = /^\/contents\/(.+)$/.exec(rest);
  if (cm) {
    const file = decodeURIComponent(cm[1]);
    if (pm.length && !pm.includes('contents') && !pm.includes('read')) return forbidden();
    if (req.method === 'GET') {
      const f = r.files[file];
      if (!f) return send(res, 404, { message: 'Not Found' });
      if (/raw/.test(req.headers.accept || '')) return send(res, 200, f.text, { 'Content-Type': 'application/vnd.github.raw' });
      return send(res, 200, { type: 'file', name: path.basename(file), path: file, sha: f.sha, size: Buffer.byteLength(f.text), encoding: 'base64', content: Buffer.from(f.text).toString('base64').replace(/(.{60})/g, '$1\n') });
    }
    if (req.method === 'PUT') {
      if (!can('contents', true)) return forbidden();
      const body = await readJson(req);
      const f = r.files[file];
      if (f && !body.sha) return send(res, 422, { message: 'Invalid request.\n\n"sha" wasn\'t supplied.' });
      if (f && body.sha !== f.sha) return send(res, 409, { message: `${file} does not match ${body.sha}` });
      if (!f && body.sha) return send(res, 409, { message: `${file} does not match ${body.sha}` });
      const text = Buffer.from(String(body.content || ''), 'base64').toString('utf8');
      const nf = { sha: sha(text), text, message: body.message || '', at: now() };
      r.files[file] = nf;
      if (file === 'archivio.json') r.pages.push({ at: Date.now(), text });
      persist();
      return send(res, f ? 200 : 201, { content: { sha: nf.sha, path: file }, commit: { sha: sha('commit') } });
    }
    return send(res, 405, { message: 'Method Not Allowed' });
  }

  // issue e commenti
  if (rest.startsWith('/issues')) {
    if (!can('issues', req.method !== 'GET')) return forbidden();
  }
  if (rest === '/issues' && req.method === 'GET') {
    const dir = url.searchParams.get('direction') === 'asc' ? 1 : -1;
    const per = Math.min(100, Number(url.searchParams.get('per_page')) || 30);
    const list = [...r.issues].sort((a, b) => (a.number - b.number) * dir).slice(0, per);
    return send(res, 200, list.map(({ comments, ...i }) => ({ ...i, comments: comments.length })));
  }
  if (rest === '/issues' && req.method === 'POST') {
    const body = await readJson(req);
    const issue = { number: r.issues.length + 1, title: String(body.title || ''), body: String(body.body || ''), state: 'open', created_at: now(), comments: [] };
    r.issues.push(issue);
    persist();
    const { comments, ...out } = issue;
    return send(res, 201, { ...out, comments: 0 });
  }
  const ic = /^\/issues\/(\d+)\/comments$/.exec(rest);
  if (ic && req.method === 'POST') {
    const issue = r.issues.find((i) => i.number === Number(ic[1]));
    if (!issue) return send(res, 404, { message: 'Not Found' });
    const body = await readJson(req);
    const t = now();
    const c = { id: state.nextComment++, body: String(body.body || ''), created_at: t, updated_at: t, issue: issue.number };
    issue.comments.push(c);
    persist();
    return send(res, 201, c);
  }
  if (rest === '/issues/comments' && req.method === 'GET') {
    const dir = url.searchParams.get('direction') === 'asc' ? 1 : -1;
    const per = Math.min(100, Number(url.searchParams.get('per_page')) || 30);
    const page = Math.max(1, Number(url.searchParams.get('page')) || 1);
    const since = url.searchParams.get('since');
    let all = r.issues.flatMap((i) => i.comments);
    if (since) all = all.filter((c) => c.updated_at >= since);
    all.sort((a, b) => (a.created_at < b.created_at ? -1 : a.created_at > b.created_at ? 1 : a.id - b.id) * dir);
    return send(res, 200, all.slice((page - 1) * per, page * per));
  }
  const dc = /^\/issues\/comments\/(\d+)$/.exec(rest);
  if (dc && req.method === 'DELETE') {
    for (const i of r.issues) {
      const at = i.comments.findIndex((c) => c.id === Number(dc[1]));
      if (at >= 0) { i.comments.splice(at, 1); persist(); return send(res, 204); }
    }
    return send(res, 404, { message: 'Not Found' });
  }
  return send(res, 404, { message: 'Not Found' });
}

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.webmanifest': 'application/manifest+json', '.md': 'text/plain; charset=utf-8', '.json': 'application/json',
  '.png': 'image/png', '.svg': 'image/svg+xml', '.woff2': 'font/woff2', '.txt': 'text/plain; charset=utf-8',
};

/** Come GitHub Pages: i file del repository, e archivio.json con il ritardo scelto. */
async function pages(req, res, url) {
  let rel;
  try { rel = decodeURIComponent(url.pathname).replace(/^\/+/, ''); } catch { rel = '\0'; }
  if (rel === '' || rel.endsWith('/')) rel += 'index.html';
  if (rel === 'archivio.json') {
    const ready = state.repos[APP_REPO].pages.filter((v) => v.at <= Date.now() - PAGES_DELAY).pop();
    if (!ready) return send(res, 404, 'Non trovato');
    return send(res, 200, ready.text, { 'Content-Type': 'application/json' });
  }
  const file = path.join(ROOT, rel);
  if (/\.\.|\0/.test(rel) || !file.startsWith(ROOT + path.sep) || rel.startsWith('.git')) return send(res, 404, 'Non trovato');
  const st = await fsp.stat(file).catch(() => null);
  if (!st?.isFile()) return send(res, 404, 'Non trovato');
  res.writeHead(200, { 'Content-Type': MIME[path.extname(rel)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
  createReadStream(file).pipe(res);
}

http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname.startsWith('/__gh/')) await api(req, res, url);
    else await pages(req, res, url);
  } catch (e) {
    console.error(e);
    if (!res.headersSent) send(res, 500, { message: String(e.message || e) });
  }
}).listen(PORT, () => {
  console.log(`Simulatore di GitHub per QR Targhe: http://localhost:${PORT}/`);
  console.log(`  Gestione: http://localhost:${PORT}/#admin`);
  console.log(`  Repository dell'app: ${APP_REPO} · repository dei dati: ${DATA_REPO}`);
  console.log('  Token di gestione: prova-gestione · token per lo storico: prova-storico');
  if (PAGES_DELAY) console.log(`  archivio.json arriva «su Pages» dopo ${PAGES_DELAY / 1000} secondi`);
  if (Number.isFinite(apiBudget)) console.log(`  richieste all'API senza token concesse: ${apiBudget}`);
});
