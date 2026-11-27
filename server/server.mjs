#!/usr/bin/env node
// Groundwork self-hosted server. No dependencies (Node 18+).
//   /            the Groundwork app
//   /api/...     sign-in, users (admin), towns & tasks, live updates (Server-Sent Events)
//   /mcp         MCP endpoint (Streamable HTTP, JSON responses) so Claude can work on your tasks
// Data lives in DATA_DIR/groundwork.json (a Docker volume in docker-compose).

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { TOOLS, HANDLERS, applyOp, normStatus, UserError, clone, DEFAULT_SNAPSHOT } from '../shared/groundwork-core.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 8787);
const HOST = process.env.HOST || '0.0.0.0';
const DATA_DIR = process.env.DATA_DIR || path.join(HERE, '..', 'data');
const DATA_FILE = path.join(DATA_DIR, 'groundwork.json');
const APP_FILE = process.env.APP_FILE || path.join(HERE, '..', 'groundwork.html');
const VENDOR_DIR = process.env.VENDOR_DIR || path.join(HERE, '..', 'vendor');
const MCP_TOKEN = process.env.MCP_TOKEN || '';
const COOKIE_SECURE = /^(1|true|yes)$/i.test(process.env.COOKIE_SECURE || '');
const SESSION_DAYS = 14;
const VERSION = '1.0.0';
const log = (...a) => console.log(new Date().toISOString(), ...a);

/* ------------------------------------------------------------------ storage */
function emptyDb(){ return { docs: {}, users: [], sessions: {} }; }
let db = emptyDb();
try { db = { ...emptyDb(), ...JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')) }; } catch {}
let saveTimer = null;
function save(){
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const tmp = DATA_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(db));
    fs.renameSync(tmp, DATA_FILE);
  }, 150);
}
function flush(){ if (saveTimer){ clearTimeout(saveTimer); saveTimer = null; fs.mkdirSync(DATA_DIR, { recursive: true }); fs.writeFileSync(DATA_FILE, JSON.stringify(db)); } }
process.on('SIGTERM', () => { flush(); process.exit(0); });
process.on('SIGINT', () => { flush(); process.exit(0); });

/* ------------------------------------------------------------------ live updates */
const clients = new Set();
function broadcast(msg){ const line = `data: ${JSON.stringify(msg)}\n\n`; for (const c of clients) c.write(line); }
setInterval(() => { for (const c of clients) c.write(': ping\n\n'); }, 25000);
function putDoc(id, data){ if (data === null) delete db.docs[id]; else db.docs[id] = data; save(); broadcast({ type: 'doc', id, data }); }

/* ------------------------------------------------------------------ users & sessions */
const ITER = 150000;
const hashPw = (pw, salt, iter = ITER) => crypto.pbkdf2Sync(String(pw), Buffer.from(salt, 'base64'), iter, 32, 'sha256').toString('base64');
function makeCred(pw){ const salt = crypto.randomBytes(16).toString('base64'); return { salt, iter: ITER, hash: hashPw(pw, salt) }; }
function checkPw(u, pw){ const a = Buffer.from(hashPw(pw, u.salt, u.iter || ITER)), b = Buffer.from(u.hash); return a.length === b.length && crypto.timingSafeEqual(a, b); }
const pub = u => ({ id: u.id, username: u.username, name: u.name, role: u.role, disabled: !!u.disabled, createdAt: u.createdAt, lastLogin: u.lastLogin || null });
const USER_RE = /^[a-z0-9._-]{3,24}$/;
const pwProblem = pw => (typeof pw !== 'string' || pw.length < 8) ? 'Use at least 8 characters.' : (pw.length > 200 ? 'Password is too long.' : null);
const activeAdmins = () => db.users.filter(u => u.role === 'admin' && !u.disabled);
function newSession(res, u){
  const token = crypto.randomBytes(32).toString('base64url');
  db.sessions[token] = { uid: u.id, exp: Date.now() + SESSION_DAYS * 864e5 };
  for (const [k, s] of Object.entries(db.sessions)) if (s.exp < Date.now()) delete db.sessions[k];
  save();
  res.setHeader('Set-Cookie', `gw_session=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_DAYS * 86400}${COOKIE_SECURE ? '; Secure' : ''}`);
}
function sessionUser(req){
  const m = /(?:^|;\s*)gw_session=([A-Za-z0-9_-]+)/.exec(req.headers.cookie || '');
  if (!m) return null;
  const s = db.sessions[m[1]]; if (!s || s.exp < Date.now()) return null;
  const u = db.users.find(x => x.id === s.uid && !x.disabled);
  return u ? { user: u, token: m[1] } : null;
}
const fails = new Map(); // ip -> {n, until}
function tooMany(ip){ const f = fails.get(ip); return f && f.until > Date.now() ? Math.ceil((f.until - Date.now()) / 1000) : 0; }
function failed(ip){ const f = fails.get(ip) || { n: 0, until: 0 }; f.n++; if (f.n >= 5){ f.until = Date.now() + 30000; f.n = 0; } fails.set(ip, f); }

/* ------------------------------------------------------------------ MCP context (direct writes) */
function view(){
  const meta = db.docs.meta || {}, base = DEFAULT_SNAPSHOT();
  return {
    towns: Array.isArray(meta.towns) && meta.towns.length ? clone(meta.towns) : base.towns,
    links: Array.isArray(meta.links) ? clone(meta.links) : base.links,
    people: Array.isArray(meta.people) ? clone(meta.people) : [],
    tickets: Object.entries(db.docs).filter(([id]) => id[0] === 't').map(([id, d]) => ({ ...clone(d), id, status: normStatus(d.status) })),
  };
}
const mcpCtx = {
  view,
  commit(ops){
    const v = view(), before = new Map(v.tickets.map(t => [t.id, JSON.stringify(t)]));
    const at = Date.now();
    for (const op of ops){ op.at = at; applyOp(v, op); }
    const after = new Map(v.tickets.map(t => [t.id, t]));
    for (const [id] of before) if (!after.has(id)) putDoc(id, null);
    for (const [id, t] of after){ if (before.get(id) !== JSON.stringify(t)){ const { id: _, ...doc } = t; putDoc(id, doc); } }
    const meta = db.docs.meta || {};
    const nm = { ...meta, towns: v.towns, links: v.links, people: v.people };
    if (JSON.stringify(nm) !== JSON.stringify(meta)) putDoc('meta', nm);
  },
  note(){ return {}; },
};
const INSTRUCTIONS = "Groundwork is the user's gamified task board: each town (e.g. Personal, Work) is a separate board, every task is a building, and tasks move new → ongoing → done. Tasks can wait on other tasks in the same or a connected town. Use list_towns and list_tasks before changing things and refer to tasks by key (SITE-4). Changes appear in the app immediately.";
function mcpHandle(msg){
  const { id, method, params } = msg || {};
  const ok = result => ({ jsonrpc: '2.0', id, result });
  if (method === 'initialize') return ok({ protocolVersion: params?.protocolVersion || '2025-06-18', capabilities: { tools: { listChanged: false } }, serverInfo: { name: 'groundwork', title: 'Groundwork', version: VERSION }, instructions: INSTRUCTIONS });
  if (method === 'ping') return ok({});
  if (method === 'tools/list') return ok({ tools: TOOLS });
  if (method === 'tools/call'){
    const fn = HANDLERS[params?.name];
    if (!fn) return ok({ content: [{ type: 'text', text: `Unknown tool ${params?.name}` }], isError: true });
    try { const out = fn(mcpCtx, params.arguments || {}); return ok({ content: [{ type: 'text', text: JSON.stringify(out, null, 2) }], structuredContent: out }); }
    catch (e){ return ok({ content: [{ type: 'text', text: e instanceof UserError ? e.message : `Groundwork server error: ${e.message}` }], isError: true }); }
  }
  if (method && method.startsWith('notifications/')) return null;
  if (id === undefined) return null;
  return { jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } };
}

/* ------------------------------------------------------------------ HTTP helpers */
const SKELETON_HEAD = '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">' +
  '<style>:root{color-scheme:light;padding-top:env(safe-area-inset-top,0px);padding-bottom:env(safe-area-inset-bottom,0px)}body{margin:0;font:14px/1.45 system-ui,-apple-system,sans-serif}img{max-width:100%}[hidden]{display:none!important}</style></head><body>';
// Point the app at the bundled copies of three.js and the fonts so it needs no internet.
function localize(html){
  html = html.replace(/https:\/\/cdn\.jsdelivr\.net\/npm\/three@0\.147\.0\/(?:build|examples\/js\/[a-z]+)\/([A-Za-z]+\.(?:min\.)?js)/g, '/vendor/three/$1')
             .replace(/<link rel="preconnect"[^>]*>\s*/g, '')
             .replace(/https:\/\/fonts\.googleapis\.com\/css2\?[^"]+/g, '/vendor/fonts/fonts.css');
  const left = (html.match(/https?:\/\/(?!www\.w3\.org)[^\s"'<>)]+/g) || []);
  if (left.length) log('warning: app still references the internet:', [...new Set(left)].join(', '));
  return html;
}
let appCache = null, appMtime = 0;
function appHtml(){
  const st = fs.statSync(APP_FILE);
  if (!appCache || st.mtimeMs !== appMtime){ appCache = SKELETON_HEAD + localize(fs.readFileSync(APP_FILE, 'utf8')) + '</body></html>'; appMtime = st.mtimeMs; }
  return appCache;
}
const CSP = "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; font-src 'self'; img-src 'self' data: blob:; connect-src 'self'; worker-src 'self' blob:; object-src 'none'; base-uri 'none'; frame-ancestors 'self'";
const TYPES = { '.js': 'text/javascript', '.css': 'text/css', '.woff2': 'font/woff2', '.woff': 'font/woff', '.ttf': 'font/ttf', '.txt': 'text/plain', '.md': 'text/plain' };
function sendVendor(res, rel){
  const file = path.resolve(VENDOR_DIR, '.' + rel);
  if (!file.startsWith(path.resolve(VENDOR_DIR) + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) return err(res, 404, 'Not found');
  res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'public, max-age=86400', 'X-Content-Type-Options': 'nosniff' });
  fs.createReadStream(file).pipe(res);
}
function send(res, status, body, type = 'application/json'){
  res.writeHead(status, { 'Content-Type': type + '; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'same-origin' });
  res.end(typeof body === 'string' ? body : JSON.stringify(body));
}
const err = (res, status, message) => send(res, status, { error: message });
function readJson(req, limit = 2 * 1024 * 1024){
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', c => { size += c.length; if (size > limit){ reject(Object.assign(new Error('Request too large'), { status: 413 })); req.destroy(); } else chunks.push(c); });
    req.on('end', () => { if (!chunks.length) return resolve({}); try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch { reject(Object.assign(new Error('Body must be JSON'), { status: 400 })); } });
    req.on('error', reject);
  });
}
const sameOrigin = req => { const o = req.headers.origin; if (!o) return true; try { return new URL(o).host === req.headers.host; } catch { return false; } };

/* ------------------------------------------------------------------ routes */
async function route(req, res){
  const url = new URL(req.url, 'http://x'), p = url.pathname, m = req.method;
  const ip = (req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();

  if (p === '/' || p === '/index.html'){ if (m !== 'GET') return err(res, 405, 'Use GET'); res.setHeader('Content-Security-Policy', CSP); return send(res, 200, appHtml(), 'text/html'); }
  if (p.startsWith('/vendor/') && m === 'GET') return sendVendor(res, decodeURIComponent(p.slice('/vendor'.length)));
  if (p === '/api/health') return send(res, 200, { app: 'groundwork', version: VERSION, mcp: true });

  if (p === '/mcp'){
    if (MCP_TOKEN){ const a = req.headers.authorization || ''; const given = Buffer.from(a.replace(/^Bearer\s+/i, '')), want = Buffer.from(MCP_TOKEN);
      if (given.length !== want.length || !crypto.timingSafeEqual(given, want)) return err(res, 401, 'Missing or wrong MCP token'); }
    if (m !== 'POST') return err(res, 405, 'This MCP endpoint accepts POST only');
    const body = await readJson(req);
    const replies = (Array.isArray(body) ? body : [body]).map(mcpHandle).filter(Boolean);
    if (!replies.length){ res.writeHead(202); return res.end(); }
    return send(res, 200, Array.isArray(body) ? replies : replies[0]);
  }

  if (!p.startsWith('/api/')) return err(res, 404, 'Not found');
  if (m !== 'GET' && !sameOrigin(req)) return err(res, 403, 'Cross-site request refused');

  if (p === '/api/session' && m === 'GET'){ const s = sessionUser(req); return send(res, 200, { setupNeeded: db.users.length === 0, user: s ? pub(s.user) : null }); }
  if (p === '/api/setup' && m === 'POST'){
    if (db.users.length) return err(res, 409, 'Groundwork is already set up. Sign in instead.');
    const b = await readJson(req); const pr = pwProblem(b.password); if (pr) return err(res, 400, pr);
    const u = { id: 'u' + crypto.randomBytes(6).toString('hex'), username: 'admin', name: String(b.name || 'Admin').trim().slice(0, 40) || 'Admin', role: 'admin', ...makeCred(b.password), disabled: false, createdAt: Date.now(), lastLogin: Date.now() };
    db.users.push(u); newSession(res, u); log('admin account created');
    return send(res, 200, { user: pub(u) });
  }
  if (p === '/api/login' && m === 'POST'){
    const wait = tooMany(ip); if (wait) return err(res, 429, `Too many tries. Wait ${wait} seconds.`);
    const b = await readJson(req); const u = db.users.find(x => x.username === String(b.username || '').trim().toLowerCase());
    const ok = u && !u.disabled && checkPw(u, b.password || '');
    if (!u) hashPw('x', 'AAAAAAAAAAAAAAAAAAAAAA==');
    if (!ok){ failed(ip); return err(res, 401, u && u.disabled ? 'This account is turned off. Ask an admin.' : 'Wrong username or password.'); }
    fails.delete(ip); u.lastLogin = Date.now(); newSession(res, u);
    return send(res, 200, { user: pub(u) });
  }
  if (p === '/api/logout' && m === 'POST'){
    const s = sessionUser(req); if (s){ delete db.sessions[s.token]; save(); }
    res.setHeader('Set-Cookie', `gw_session=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${COOKIE_SECURE ? '; Secure' : ''}`);
    return send(res, 200, { ok: true });
  }

  const s = sessionUser(req);
  if (!s) return err(res, 401, 'Sign in first.');
  const me = s.user;

  if (p === '/api/password' && m === 'POST'){
    const b = await readJson(req);
    if (!checkPw(me, b.current || '')) return err(res, 400, 'Current password is wrong.');
    const pr = pwProblem(b.password); if (pr) return err(res, 400, pr);
    Object.assign(me, makeCred(b.password)); save(); return send(res, 200, { ok: true });
  }
  if (p === '/api/state' && m === 'GET') return send(res, 200, { docs: Object.entries(db.docs).map(([id, data]) => ({ id, data })) });
  if (p === '/api/events' && m === 'GET'){
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    res.write('retry: 3000\n\n'); clients.add(res); req.on('close', () => clients.delete(res)); return;
  }
  const dm = /^\/api\/doc\/(meta|t[a-z0-9]{4,40})$/.exec(p);
  if (dm){
    if (m === 'PUT'){ const b = await readJson(req, 256 * 1024); if (!b || typeof b !== 'object' || Array.isArray(b)) return err(res, 400, 'Document must be an object.'); putDoc(dm[1], b); return send(res, 200, { ok: true }); }
    if (m === 'DELETE'){ putDoc(dm[1], null); return send(res, 200, { ok: true }); }
    return err(res, 405, 'Use PUT or DELETE');
  }

  if (p.startsWith('/api/users')){
    if (me.role !== 'admin') return err(res, 403, 'Only admins can manage users.');
    if (p === '/api/users' && m === 'GET') return send(res, 200, { users: db.users.map(pub) });
    if (p === '/api/users' && m === 'POST'){
      const b = await readJson(req); const username = String(b.username || '').trim().toLowerCase(), name = String(b.name || '').trim().slice(0, 40);
      if (!name) return err(res, 400, 'Give the person a name.');
      if (!USER_RE.test(username)) return err(res, 400, 'Username: 3–24 characters, letters, numbers, dot, dash or underscore.');
      if (db.users.some(u => u.username === username)) return err(res, 409, `The username ${username} is taken.`);
      const pr = pwProblem(b.password); if (pr) return err(res, 400, pr);
      const u = { id: 'u' + crypto.randomBytes(6).toString('hex'), username, name, role: b.role === 'admin' ? 'admin' : 'member', ...makeCred(b.password), disabled: false, createdAt: Date.now(), lastLogin: null };
      db.users.push(u); save(); log(`user ${username} created by ${me.username}`); return send(res, 200, { user: pub(u) });
    }
    const um = /^\/api\/users\/([a-z0-9]+)$/.exec(p); const u = um && db.users.find(x => x.id === um[1]);
    if (!u) return err(res, 404, 'No such user.');
    const lastAdmin = u.role === 'admin' && !u.disabled && activeAdmins().length <= 1;
    if (m === 'PATCH'){
      const b = await readJson(req);
      if ((b.role !== undefined || b.disabled !== undefined) && u.id === me.id) return err(res, 400, 'You cannot change your own role or turn yourself off.');
      if (b.role !== undefined){ const r = b.role === 'admin' ? 'admin' : 'member'; if (r === 'member' && lastAdmin) return err(res, 400, 'Keep at least one admin.'); u.role = r; }
      if (b.disabled !== undefined){ if (b.disabled && lastAdmin) return err(res, 400, 'Keep at least one admin.'); u.disabled = !!b.disabled; if (u.disabled) for (const [k, ss] of Object.entries(db.sessions)) if (ss.uid === u.id) delete db.sessions[k]; }
      if (b.password !== undefined){ const pr = pwProblem(b.password); if (pr) return err(res, 400, pr); Object.assign(u, makeCred(b.password)); }
      save(); return send(res, 200, { user: pub(u) });
    }
    if (m === 'DELETE'){
      if (u.id === me.id) return err(res, 400, 'You cannot delete your own account.');
      if (lastAdmin) return err(res, 400, 'Keep at least one admin.');
      db.users = db.users.filter(x => x.id !== u.id); for (const [k, ss] of Object.entries(db.sessions)) if (ss.uid === u.id) delete db.sessions[k];
      save(); return send(res, 200, { ok: true });
    }
    return err(res, 405, 'Method not allowed');
  }
  return err(res, 404, 'Not found');
}

http.createServer((req, res) => {
  route(req, res).catch(e => { if (!res.headersSent) err(res, e.status || 500, e.status ? e.message : 'Server error'); if (!e.status) log('error', e); });
}).listen(PORT, HOST, () => log(`Groundwork running on http://${HOST}:${PORT}  (MCP at /mcp${MCP_TOKEN ? ', token required' : ''})`));
