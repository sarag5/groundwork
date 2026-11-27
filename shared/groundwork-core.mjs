// Groundwork core: task model, rules and MCP tools shared by the stdio server (claude.ai app sync)
// and the self-hosted Docker server. Handlers get a ctx with:
//   ctx.view()       -> {towns, links, people, tickets}  (current state, tickets carry id)
//   ctx.commit(ops)  -> applies/queues changes ({type:'create'|'update'|'move'|'delete'|'add_person'|'add_town'|'connect'|'disconnect', ...})
//   ctx.note()       -> extra fields to add to replies
import crypto from 'node:crypto';

const DEFAULT_SNAPSHOT = () => ({
  towns: [{ id: 'personal', name: 'Personal' }, { id: 'work', name: 'Work' }],
  links: [['personal', 'work']], people: [], tickets: [],
});
/* ------------------------------------------------------------------ model helpers */
const STATUS_IN = { new: 'new', ongoing: 'doing', doing: 'doing', 'in progress': 'doing', done: 'done', complete: 'done', completed: 'done' };
const STATUS_OUT = { new: 'new', doing: 'ongoing', done: 'done' };
const PRIORITIES = ['low', 'medium', 'high', 'critical'];
const SIZES = [1, 2, 3, 5, 8];
const TYPES = ['task', 'bug', 'story', 'chore'];
const newId = () => 't' + Date.now().toString(36) + crypto.randomBytes(3).toString('hex');
const opId = () => 'op_' + Date.now().toString(36) + crypto.randomBytes(4).toString('hex');
const normStatus = s => s === 'done' ? 'done' : (s === 'doing' || s === 'review') ? 'doing' : 'new';
const clone = x => JSON.parse(JSON.stringify(x));

function townOf(view, t){ return view.towns.some(x => x.id === t.town) ? t.town : view.towns[0]?.id; }
function connected(view, a, b){ return a === b || view.links.some(([x, y]) => (x === a && y === b) || (x === b && y === a)); }
function blockersOf(view, t){ return (t.deps || []).map(id => view.tickets.find(x => x.id === id)).filter(d => d && d.status !== 'done'); }
function dependsOn(view, a, bId, seen = new Set()){
  if (a.id === bId) return true; if (seen.has(a.id)) return false; seen.add(a.id);
  return (a.deps || []).map(id => view.tickets.find(x => x.id === id)).filter(Boolean).some(d => dependsOn(view, d, bId, seen));
}
function nextKey(view){ let m = 0; for (const t of view.tickets){ const n = parseInt(String(t.key || '').split('-')[1], 10); if (n > m) m = n; } return 'SITE-' + (m + 1); }

// Apply one queued op to a view. Mirrors what the page does when it receives the op.
function applyOp(view, op){
  const find = id => view.tickets.find(t => t.id === id);
  const now = op.at || Date.now();
  switch (op.type){
    case 'create': if (!find(op.task.id)) view.tickets.push(clone(op.task)); break;
    case 'update': { const t = find(op.tid); if (t) Object.assign(t, clone(op.fields), { updatedAt: now }); break; }
    case 'move': { const t = find(op.tid); if (t && t.status !== op.status){
      t.log = [...(t.log || []), { kind: 'move', text: `Moved to ${STATUS_OUT[op.status]} by AI assistant`, at: now }];
      t.status = op.status; t.doneAt = op.status === 'done' ? now : null; t.updatedAt = now; } break; }
    case 'delete': view.tickets = view.tickets.filter(t => t.id !== op.tid); for (const t of view.tickets) if ((t.deps || []).includes(op.tid)) t.deps = t.deps.filter(d => d !== op.tid); break;
    case 'add_person': if (!view.people.some(p => p.name.toLowerCase() === op.name.toLowerCase())) view.people.push({ id: op.personId, name: op.name }); break;
    case 'add_town': if (!view.towns.some(x => x.id === op.townId)){ view.towns.push({ id: op.townId, name: op.name }); if (op.connectTo) view.links.push([op.connectTo, op.townId]); } break;
    case 'connect': if (!connected(view, op.a, op.b)) view.links.push([op.a, op.b]); break;
    case 'disconnect': view.links = view.links.filter(([x, y]) => !((x === op.a && y === op.b) || (x === op.b && y === op.a))); break;
  }
}

/* ------------------------------------------------------------------ lookups (friendly names) */
class UserError extends Error {}
function findTown(view, ref, fallback = true){
  if (ref == null || ref === ''){ if (fallback) return view.towns[0]; throw new UserError('Say which town.'); }
  const r = String(ref).trim().toLowerCase();
  const t = view.towns.find(x => x.id.toLowerCase() === r || x.name.toLowerCase() === r) || view.towns.find(x => x.name.toLowerCase().startsWith(r));
  if (!t) throw new UserError(`No town called "${ref}". Towns: ${view.towns.map(x => x.name).join(', ')}.`);
  return t;
}
function findTask(view, ref){
  if (!ref) throw new UserError('Say which task (its key like SITE-4, or its title).');
  const r = String(ref).trim().toLowerCase();
  let t = view.tickets.find(x => x.id.toLowerCase() === r || String(x.key || '').toLowerCase() === r)
       || view.tickets.find(x => (x.title || '').toLowerCase() === r);
  if (t) return t;
  const partial = view.tickets.filter(x => (x.title || '').toLowerCase().includes(r));
  if (partial.length === 1) return partial[0];
  if (partial.length > 1) throw new UserError(`"${ref}" matches ${partial.length} tasks: ${partial.slice(0, 6).map(x => `${x.key} "${x.title}"`).join(', ')}. Use the key.`);
  throw new UserError(`No task matches "${ref}".`);
}
function parseStatus(s){ const v = STATUS_IN[String(s || '').trim().toLowerCase()]; if (!v) throw new UserError('Status must be new, ongoing or done.'); return v; }
function parseDue(d){
  if (d == null || d === '') return '';
  const s = String(d).trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  const dt = new Date(s); if (isNaN(dt)) throw new UserError('Due date must look like 2026-12-31.');
  return dt.toISOString().slice(0, 10);
}
function parseSize(n){ if (n == null) return undefined; const v = Number(n); if (!SIZES.includes(v)) throw new UserError('Size must be 1, 2, 3, 5 or 8.'); return v; }
function parsePriority(p){ if (p == null) return undefined; const v = String(p).toLowerCase(); if (!PRIORITIES.includes(v)) throw new UserError('Priority must be low, medium, high or critical.'); return v; }
function parseType(p){ if (p == null) return undefined; const v = String(p).toLowerCase(); if (!TYPES.includes(v)) throw new UserError('Type must be task, bug, story or chore.'); return v; }
function personName(view, name, ops){
  if (name == null) return undefined; const n = String(name).trim(); if (!n) return '';
  const p = view.people.find(x => x.name.toLowerCase() === n.toLowerCase());
  if (p) return p.name;
  ops.push({ type: 'add_person', name: n.slice(0, 30), personId: newId() });
  return n.slice(0, 30);
}
const today = () => new Date().toISOString().slice(0, 10);
function describe(view, t){
  const bl = blockersOf(view, t);
  return {
    id: t.id, key: t.key, title: t.title, town: view.towns.find(x => x.id === townOf(view, t))?.name,
    status: STATUS_OUT[t.status], priority: t.priority, size: t.points, type: t.type,
    due: t.due || null, overdue: !!(t.due && t.status !== 'done' && t.due < today()), assignee: t.assignee || null,
    waits_on: (t.deps || []).map(id => view.tickets.find(x => x.id === id)).filter(Boolean).map(d => `${d.key} ${d.title} (${STATUS_OUT[d.status]})`),
    blocked: bl.length > 0,
    checklist: (t.checklist || []).map(c => `${c.done ? '[x]' : '[ ]'} ${c.t}`),
    notes: t.desc || undefined,
  };
}

/* ------------------------------------------------------------------ tools */
const S = (props, required = []) => ({ type: 'object', properties: props, required, additionalProperties: false });
const str = (d) => ({ type: 'string', description: d });
const TOOLS = [
  { name: 'list_towns', description: 'List your Groundwork towns (e.g. Personal, Work) with task counts, which towns are connected, and the people you can assign tasks to.',
    inputSchema: S({}), annotations: { readOnlyHint: true, title: 'List towns' } },
  { name: 'list_tasks', description: 'List tasks. Filter by town, status (new / ongoing / done), assignee or a search word. Shows which tasks are blocked by others.',
    inputSchema: S({ town: str('Town name, e.g. "Work". Leave out for all towns.'), status: { type: 'string', enum: ['new', 'ongoing', 'done'] }, assignee: str('Person name'), search: str('Word to look for in titles and notes') }),
    annotations: { readOnlyHint: true, title: 'List tasks' } },
  { name: 'get_task', description: 'Show one task in full: status, size, due date, assignee, checklist, notes, what it waits on and what waits on it.',
    inputSchema: S({ task: str('Task key like SITE-4, or its title') }, ['task']), annotations: { readOnlyHint: true, title: 'Get task' } },
  { name: 'create_task', description: 'Add a task to a town. It starts as a foundation on a new lot (status new) unless you say otherwise.',
    inputSchema: S({ title: str('What needs doing'), town: str('Town name (defaults to the first town)'), status: { type: 'string', enum: ['new', 'ongoing', 'done'] },
      priority: { type: 'string', enum: PRIORITIES }, size: { type: 'integer', enum: SIZES, description: 'Story points; bigger tasks build taller buildings' },
      type: { type: 'string', enum: TYPES, description: 'task = office, story = house/apartments, bug = workshop, chore = warehouse' },
      due: str('Due date, YYYY-MM-DD'), assignee: str('Person name (added to People if new)'), notes: str('Longer description'),
      checklist: { type: 'array', items: { type: 'string' }, description: 'Checklist items' },
      waits_on: { type: 'array', items: { type: 'string' }, description: 'Tasks this one waits on (keys or titles); must be in the same or a connected town' } }, ['title']),
    annotations: { title: 'Create task' } },
  { name: 'update_task', description: 'Change a task\'s title, priority, size, type, due date, assignee, notes or checklist.',
    inputSchema: S({ task: str('Task key or title'), title: str('New title'), priority: { type: 'string', enum: PRIORITIES }, size: { type: 'integer', enum: SIZES },
      type: { type: 'string', enum: TYPES }, due: str('YYYY-MM-DD, or empty to clear'), assignee: str('Person name, or empty to unassign'), notes: str('Replaces the notes'),
      add_checklist: { type: 'array', items: { type: 'string' }, description: 'Checklist items to add' },
      tick: { type: 'array', items: { type: 'string' }, description: 'Checklist items to mark done (exact or partial text)' } }, ['task']),
    annotations: { title: 'Update task' } },
  { name: 'move_task', description: 'Move a task to new, ongoing or done. Refuses if the task still waits on unfinished tasks.',
    inputSchema: S({ task: str('Task key or title'), status: { type: 'string', enum: ['new', 'ongoing', 'done'] } }, ['task', 'status']),
    annotations: { title: 'Move task' } },
  { name: 'delete_task', description: 'Delete a task (its building is demolished). Other tasks stop waiting on it.',
    inputSchema: S({ task: str('Task key or title') }, ['task']), annotations: { destructiveHint: true, title: 'Delete task' } },
  { name: 'add_dependency', description: 'Make a task wait on another task. Both must be in the same town or in connected towns.',
    inputSchema: S({ task: str('The task that has to wait'), waits_on: str('The task it waits on') }, ['task', 'waits_on']), annotations: { title: 'Add dependency' } },
  { name: 'remove_dependency', description: 'Stop a task waiting on another task.',
    inputSchema: S({ task: str('The waiting task'), waits_on: str('The task it no longer waits on') }, ['task', 'waits_on']), annotations: { title: 'Remove dependency' } },
  { name: 'add_person', description: 'Add a person who can be assigned tasks.',
    inputSchema: S({ name: str('Person name') }, ['name']), annotations: { title: 'Add person' } },
  { name: 'add_town', description: 'Found a new town (a separate board), optionally connected to an existing town.',
    inputSchema: S({ name: str('Town name'), connect_to: str('Existing town to connect it to') }, ['name']), annotations: { title: 'Add town' } },
  { name: 'connect_towns', description: 'Connect or disconnect two towns. Connected towns share a highway and their tasks can wait on each other.',
    inputSchema: S({ town_a: str('First town'), town_b: str('Second town'), connected: { type: 'boolean', description: 'true to connect, false to disconnect' } }, ['town_a', 'town_b', 'connected']),
    annotations: { title: 'Connect towns' } },
];


const HANDLERS = {
  list_towns(ctx){
    const v = ctx.view();
    return {
      towns: v.towns.map(tw => { const ts = v.tickets.filter(t => townOf(v, t) === tw.id);
        return { name: tw.name, id: tw.id, new: ts.filter(t => t.status === 'new').length, ongoing: ts.filter(t => t.status === 'doing').length, done: ts.filter(t => t.status === 'done').length,
          connected_to: v.towns.filter(x => x.id !== tw.id && connected(v, tw.id, x.id)).map(x => x.name) }; }),
      people: v.people.map(p => ({ name: p.name, open_tasks: v.tickets.filter(t => t.assignee === p.name && t.status !== 'done').length })),
      ...ctx.note(),
    };
  },
  list_tasks(ctx, a){
    const v = ctx.view();
    let list = v.tickets;
    if (a.town){ const tw = findTown(v, a.town); list = list.filter(t => townOf(v, t) === tw.id); }
    if (a.status) list = list.filter(t => t.status === parseStatus(a.status));
    if (a.assignee) list = list.filter(t => (t.assignee || '').toLowerCase() === String(a.assignee).toLowerCase());
    if (a.search){ const q = String(a.search).toLowerCase(); list = list.filter(t => `${t.title} ${t.desc || ''} ${(t.labels || []).join(' ')}`.toLowerCase().includes(q)); }
    const order = { doing: 0, new: 1, done: 2 };
    list = [...list].sort((x, y) => order[x.status] - order[y.status] || PRIORITIES.indexOf(y.priority) - PRIORITIES.indexOf(x.priority));
    return { count: list.length, tasks: list.map(t => { const d = describe(v, t); delete d.checklist; delete d.notes; return d; }), ...ctx.note() };
  },
  get_task(ctx, a){
    const v = ctx.view(), t = findTask(v, a.task);
    return { ...describe(v, t), waited_on_by: v.tickets.filter(x => (x.deps || []).includes(t.id)).map(x => `${x.key} ${x.title} (${STATUS_OUT[x.status]})`) };
  },
  create_task(ctx, a){
    const v = ctx.view(), ops = [];
    const title = String(a.title || '').trim().slice(0, 160); if (!title) throw new UserError('The task needs a title.');
    const tw = findTown(v, a.town), status = a.status ? parseStatus(a.status) : 'new';
    const deps = (a.waits_on || []).map(r => { const d = findTask(v, r); if (!connected(v, tw.id, townOf(v, d))) throw new UserError(`"${d.title}" is in ${v.towns.find(x => x.id === townOf(v, d)).name}, which is not connected to ${tw.name}.`); return d; });
    if (status !== 'new' && deps.some(d => d.status !== 'done')) throw new UserError(`It can't start yet: it waits on ${deps.filter(d => d.status !== 'done').map(d => `"${d.title}"`).join(', ')}. Create it as new instead.`);
    const assignee = personName(v, a.assignee, ops) || '';
    const now = Date.now();
    const task = { id: newId(), key: nextKey(v), title, desc: a.notes ? String(a.notes) : '', type: parseType(a.type) || 'task', priority: parsePriority(a.priority) || 'medium',
      points: parseSize(a.size) || 3, status, due: parseDue(a.due), assignee, labels: [], checklist: (a.checklist || []).map(x => ({ t: String(x).slice(0, 120), done: false })),
      log: [{ kind: 'move', text: 'Created by AI assistant', at: now }], createdAt: now, updatedAt: now, doneAt: status === 'done' ? now : null, town: tw.id, deps: deps.map(d => d.id) };
    ops.push({ type: 'create', task });
    ctx.commit(ops);
    return { created: describe(ctx.view(), task), ...ctx.note() };
  },
  update_task(ctx, a){
    const v = ctx.view(), t = findTask(v, a.task), ops = [], f = {};
    if (a.title != null){ const s = String(a.title).trim(); if (!s) throw new UserError('Title cannot be empty.'); f.title = s.slice(0, 160); }
    if (a.priority != null) f.priority = parsePriority(a.priority);
    if (a.size != null) f.points = parseSize(a.size);
    if (a.type != null) f.type = parseType(a.type);
    if (a.due !== undefined) f.due = parseDue(a.due);
    if (a.assignee !== undefined) f.assignee = personName(v, a.assignee, ops) || '';
    if (a.notes !== undefined) f.desc = String(a.notes || '');
    if (a.add_checklist || a.tick){
      const cl = clone(t.checklist || []);
      for (const x of a.add_checklist || []) cl.push({ t: String(x).slice(0, 120), done: false });
      for (const x of a.tick || []){ const q = String(x).toLowerCase(); const item = cl.find(c => c.t.toLowerCase() === q) || cl.find(c => c.t.toLowerCase().includes(q)); if (!item) throw new UserError(`No checklist item matches "${x}".`); item.done = true; }
      f.checklist = cl;
    }
    if (!Object.keys(f).length && !ops.length) throw new UserError('Nothing to change.');
    ops.push({ type: 'update', tid: t.id, fields: f });
    ctx.commit(ops);
    return { updated: describe(ctx.view(), findTask(ctx.view(), t.id)), ...ctx.note() };
  },
  move_task(ctx, a){
    const v = ctx.view(), t = findTask(v, a.task), status = parseStatus(a.status);
    if (t.status === status) return { unchanged: `${t.key} "${t.title}" is already ${STATUS_OUT[status]}.` };
    const bl = blockersOf(v, t);
    if (status !== 'new' && bl.length) throw new UserError(`"${t.title}" waits on ${bl.map(d => `${d.key} "${d.title}"`).join(', ')}. Finish ${bl.length > 1 ? 'those' : 'that'} first.`);
    ctx.commit([{ type: 'move', tid: t.id, status }]);
    const after = ctx.view();
    const unblocked = status === 'done' ? after.tickets.filter(x => (x.deps || []).includes(t.id) && x.status !== 'done' && !blockersOf(after, x).length).map(x => `${x.key} ${x.title}`) : [];
    return { moved: describe(after, findTask(after, t.id)), now_ready_to_start: unblocked, ...ctx.note() };
  },
  delete_task(ctx, a){
    const v = ctx.view(), t = findTask(v, a.task);
    ctx.commit([{ type: 'delete', tid: t.id }]);
    return { deleted: `${t.key} "${t.title}"`, ...ctx.note() };
  },
  add_dependency(ctx, a){
    const v = ctx.view(), t = findTask(v, a.task), d = findTask(v, a.waits_on);
    if (t.id === d.id) throw new UserError('A task cannot wait on itself.');
    if (!connected(v, townOf(v, t), townOf(v, d))) throw new UserError('Those tasks are in towns that are not connected. Connect the towns first.');
    if ((t.deps || []).includes(d.id)) return { unchanged: `${t.key} already waits on ${d.key}.` };
    if (dependsOn(v, d, t.id)) throw new UserError(`That would make a loop: "${d.title}" already waits on "${t.title}".`);
    ctx.commit([{ type: 'update', tid: t.id, fields: { deps: [...(t.deps || []), d.id] } }]);
    return { task: describe(ctx.view(), findTask(ctx.view(), t.id)), ...ctx.note() };
  },
  remove_dependency(ctx, a){
    const v = ctx.view(), t = findTask(v, a.task), d = findTask(v, a.waits_on);
    if (!(t.deps || []).includes(d.id)) return { unchanged: `${t.key} does not wait on ${d.key}.` };
    ctx.commit([{ type: 'update', tid: t.id, fields: { deps: t.deps.filter(x => x !== d.id) } }]);
    return { task: describe(ctx.view(), findTask(ctx.view(), t.id)), ...ctx.note() };
  },
  add_person(ctx, a){
    const v = ctx.view(), n = String(a.name || '').trim().slice(0, 30); if (!n) throw new UserError('Give a name.');
    if (v.people.some(p => p.name.toLowerCase() === n.toLowerCase())) return { unchanged: `${n} is already on the list.` };
    ctx.commit([{ type: 'add_person', name: n, personId: newId() }]);
    return { added: n, ...ctx.note() };
  },
  add_town(ctx, a){
    const v = ctx.view(), n = String(a.name || '').trim().slice(0, 30); if (!n) throw new UserError('Give the town a name.');
    if (v.towns.some(x => x.name.toLowerCase() === n.toLowerCase())) throw new UserError(`There is already a town called ${n}.`);
    const conn = a.connect_to ? findTown(v, a.connect_to, false).id : null;
    ctx.commit([{ type: 'add_town', townId: 'town' + Date.now().toString(36), name: n, connectTo: conn }]);
    return { founded: n, connected_to: conn ? v.towns.find(x => x.id === conn).name : null, ...ctx.note() };
  },
  connect_towns(ctx, a){
    const v = ctx.view(), x = findTown(v, a.town_a, false), y = findTown(v, a.town_b, false);
    if (x.id === y.id) throw new UserError('Pick two different towns.');
    if (a.connected){ if (connected(v, x.id, y.id)) return { unchanged: `${x.name} and ${y.name} are already connected.` }; ctx.commit([{ type: 'connect', a: x.id, b: y.id }]); }
    else {
      if (!connected(v, x.id, y.id)) return { unchanged: `${x.name} and ${y.name} are not connected.` };
      const used = v.tickets.some(t => (t.deps || []).some(id => { const d = v.tickets.find(q => q.id === id); if (!d) return false; const p = [townOf(v, t), townOf(v, d)]; return p.includes(x.id) && p.includes(y.id) && p[0] !== p[1]; }));
      if (used) throw new UserError(`Some tasks in ${x.name} and ${y.name} wait on each other. Remove those dependencies first.`);
      ctx.commit([{ type: 'disconnect', a: x.id, b: y.id }]);
    }
    return { [a.connected ? 'connected' : 'disconnected']: `${x.name} ↔ ${y.name}`, ...ctx.note() };
  },
};


export { TOOLS, HANDLERS, applyOp, normStatus, UserError, clone, newId, STATUS_OUT, DEFAULT_SNAPSHOT };
