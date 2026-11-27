#!/usr/bin/env node
// Bridges an MCP client that only speaks stdio (e.g. the Claude desktop app config) to the
// Groundwork server's HTTP MCP endpoint. Usage:
//   node stdio-bridge.mjs [url]          (default http://127.0.0.1:8787/mcp, token from MCP_TOKEN)
// In Docker:  docker exec -i groundwork node server/stdio-bridge.mjs
const URL_ = process.argv[2] || process.env.MCP_URL || `http://127.0.0.1:${process.env.PORT || 8787}/mcp`;
const TOKEN = process.env.MCP_TOKEN || '';
let buf = '', pending = 0, ended = false;
const out = obj => process.stdout.write(JSON.stringify(obj) + '\n');
async function forward(line){
  let msg; try { msg = JSON.parse(line); } catch { return out({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }); }
  pending++;
  try {
    const r = await fetch(URL_, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...(TOKEN ? { Authorization: `Bearer ${TOKEN}` } : {}) }, body: line });
    if (r.status === 202) return;
    const text = await r.text();
    if (!r.ok){ if (msg.id !== undefined) out({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: `Groundwork server answered ${r.status}: ${text.slice(0, 200)}` } }); return; }
    process.stdout.write(text.trim() + '\n');
  } catch (e){
    if (msg.id !== undefined) out({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: `Cannot reach the Groundwork server at ${URL_}. Is the container running? (${e.message})` } });
  } finally { pending--; if (ended && !pending) process.exit(0); }
}
process.stdin.setEncoding('utf8');
process.stdin.on('data', c => { buf += c; let i; while ((i = buf.indexOf('\n')) >= 0){ const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1); if (line) forward(line); } });
process.stdin.on('end', () => { ended = true; if (!pending) process.exit(0); });
