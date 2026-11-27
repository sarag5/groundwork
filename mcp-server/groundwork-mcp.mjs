#!/usr/bin/env node
// Groundwork MCP server — lets an AI assistant read and change your Groundwork towns and tasks.
// Speaks MCP over stdio (newline-delimited JSON-RPC 2.0). No dependencies: needs only Node 18+.
//
// How data flows:
//   * The Groundwork page (opened in the Claude desktop app) pushes a snapshot of your towns,
//     people and tasks here with `app_push`, and pulls queued changes with `app_pull`.
//   * AI tools (list_tasks, create_task, move_task, …) read that snapshot and queue changes.
//     What the AI sees = last snapshot + queued changes, so it is always up to date with itself.
//   * Queued changes reach your real board (and your phone) the next time Groundwork is open
//     in the Claude desktop app. `sync_status` tells you how many are still waiting.

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { TOOLS as CORE_TOOLS, HANDLERS as CORE_HANDLERS, applyOp, normStatus, UserError, clone, DEFAULT_SNAPSHOT } from '../shared/groundwork-core.mjs';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = process.env.GROUNDWORK_DATA_DIR || path.join(HERE, '..', 'data');
const STATE_FILE = path.join(DATA_DIR, 'groundwork-state.json');
const VERSION = '1.0.0';

/* ------------------------------------------------------------------ storage */
function emptyStore(){
  return { snapshot: null, snapshotAt: null, ops: [], lastPullAt: null };
}
function load(){
  try { const s = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')); return { ...emptyStore(), ...s, ops: Array.isArray(s.ops) ? s.ops : [] }; }
  catch { return emptyStore(); }
}
function save(store){
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const tmp = STATE_FILE + '.' + process.pid + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(store, null, 2));
  fs.renameSync(tmp, STATE_FILE);
}

/* ------------------------------------------------------------------ claude.ai sync mode */
const opId = () => 'op_' + Date.now().toString(36) + crypto.randomBytes(4).toString('hex');
function currentView(store){
  const view = clone(store.snapshot || DEFAULT_SNAPSHOT());
  view.tickets = (view.tickets || []).map(t => ({ ...t, status: normStatus(t.status) }));
  view.towns = view.towns && view.towns.length ? view.towns : DEFAULT_SNAPSHOT().towns;
  view.links = view.links || []; view.people = view.people || [];
  for (const op of store.ops) applyOp(view, op);
  return view;
}

function queue(store, ops){ const at = Date.now(); for (const o of ops){ o.id = opId(); o.at = at; store.ops.push(o); } save(store); }
function syncNote(store){
  if (!store.ops.length) return {};
  return { note: `${store.ops.length} change(s) will appear in the Groundwork app next time it is open in the Claude desktop app.` };
}
const S = (props, required = []) => ({ type: 'object', properties: props, required, additionalProperties: false });
const TOOLS = [...CORE_TOOLS,
  { name: 'sync_status', description: 'Check when the Groundwork app last synced and how many AI changes are still waiting to reach it.',
    inputSchema: S({}), annotations: { readOnlyHint: true, title: 'Sync status' } },
  { name: 'app_pull', description: 'Used by the Groundwork app to fetch changes queued by the AI. Assistants should not call this.',
    inputSchema: S({}), annotations: { readOnlyHint: true, title: 'App: fetch queued changes' } },
  { name: 'app_push', description: 'Used by the Groundwork app to send its current towns and tasks, and confirm which queued changes it applied. Assistants should not call this.',
    inputSchema: S({ state: { type: 'object', description: 'Full app state' }, applied: { type: 'array', items: { type: 'string' } } }, ['state']),
    annotations: { title: 'App: send state' } },
];
const ctxFor = store => ({ view: () => currentView(store), commit: ops => queue(store, ops), note: () => syncNote(store) });
const HANDLERS = {};
for (const [k, fn] of Object.entries(CORE_HANDLERS)) HANDLERS[k] = (store, a) => fn(ctxFor(store), a);
Object.assign(HANDLERS, {
  sync_status(store){
    return {
      app_has_synced: !!store.snapshotAt,
      last_app_sync: store.snapshotAt ? new Date(store.snapshotAt).toISOString() : null,
      changes_waiting_for_app: store.ops.length,
      how_to_sync: 'Open the Groundwork page in the Claude desktop app. It syncs automatically every few seconds while open.',
    };
  },
  app_pull(store){
    store.lastPullAt = Date.now(); save(store);
    return { ops: store.ops };
  },
  app_push(store, a){
    const st = a.state || {};
    if (!Array.isArray(st.tickets) || !Array.isArray(st.towns)) throw new UserError('state must include towns and tickets arrays.');
    const applied = new Set(a.applied || []);
    store.ops = store.ops.filter(o => !applied.has(o.id));
    store.snapshot = { towns: st.towns, links: st.links || [], people: st.people || [], tickets: st.tickets };
    store.snapshotAt = Date.now();
    save(store);
    return { ok: true, waiting: store.ops.length };
  },
});

/* ------------------------------------------------------------------ JSON-RPC over stdio */
const send = msg => process.stdout.write(JSON.stringify(msg) + '\n');
const reply = (id, result) => send({ jsonrpc: '2.0', id, result });
const fail = (id, code, message) => send({ jsonrpc: '2.0', id, error: { code, message } });
const INSTRUCTIONS = 'Groundwork is the user\'s gamified task board: each town (e.g. Personal, Work) is a separate board, every task is a building, and tasks move new → ongoing → done. Tasks can wait on other tasks in the same or a connected town. Use list_towns and list_tasks to look before changing things; refer to tasks by key (SITE-4). Changes are queued and reach the app the next time it is open in the Claude desktop app; mention that when it matters.';

function handle(msg){
  const { id, method, params } = msg;
  if (method === 'initialize') return reply(id, { protocolVersion: params?.protocolVersion || '2025-06-18', capabilities: { tools: { listChanged: false } }, serverInfo: { name: 'groundwork', title: 'Groundwork', version: VERSION }, instructions: INSTRUCTIONS });
  if (method === 'ping') return reply(id, {});
  if (method === 'tools/list') return reply(id, { tools: TOOLS });
  if (method === 'tools/call'){
    const name = params?.name, fn = HANDLERS[name];
    if (!fn) return reply(id, { content: [{ type: 'text', text: `Unknown tool ${name}` }], isError: true });
    try {
      const out = fn(load(), params.arguments || {});
      return reply(id, { content: [{ type: 'text', text: JSON.stringify(out, null, 2) }], structuredContent: out });
    } catch (e){
      const text = e instanceof UserError ? e.message : `Groundwork server error: ${e && e.message}`;
      return reply(id, { content: [{ type: 'text', text }], isError: true });
    }
  }
  if (method && method.startsWith('notifications/')) return; // no reply to notifications
  if (id !== undefined) return fail(id, -32601, `Method not found: ${method}`);
}

let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => {
  buf += chunk; let i;
  while ((i = buf.indexOf('\n')) >= 0){
    const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
    if (!line) continue;
    let msg; try { msg = JSON.parse(line); } catch { send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }); continue; }
    try { handle(msg); } catch (e){ if (msg.id !== undefined) fail(msg.id, -32603, String(e && e.message)); }
  }
});
process.stdin.on('end', () => process.exit(0));
process.on('uncaughtException', e => { process.stderr.write(`groundwork-mcp: ${e && e.stack}\n`); });
