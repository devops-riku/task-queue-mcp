import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { loadSettings, normalizeUrl } from '../src/api.mjs';
import { createServer } from '../src/server.mjs';

const BASE = 'https://tq.example.com/api/v1';
const ID = '11111111-2222-3333-4444-555555555555';
const doc = (over = {}) => ({ link: { url: `${BASE}/my/tasks/${ID}` }, task: { task_number: 'TASK-7', title: 'Fix login', status: 'IN_PROGRESS', ...over } });

/** A fake Task Queue: records each request and answers from `routes` ("METHOD /path" -> [status, body]). */
function fakeApi(routes) {
  const seen = [];
  const fetchImpl = async (url, init) => {
    const route = `${init.method} ${url.replace(BASE, '')}`;
    seen.push({ route, body: init.body ? JSON.parse(init.body) : null, auth: init.headers.Authorization });
    const [status, body] = routes[route] ?? [404, { code: 'NOT_FOUND', message: 'Not found.' }];
    return new Response(status === 204 ? null : JSON.stringify(body), { status });
  };
  return { seen, fetchImpl };
}

async function connect(routes, settings = { url: BASE, key: 'tqk_test', category: 'FEATURE', workspace: null }) {
  const api = fakeApi(routes);
  const server = createServer(settings, { fetchImpl: api.fetchImpl });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'test', version: '1.0.0' });
  await Promise.all([server.connect(a), client.connect(b)]);
  const callTool = (name, args) => client.callTool({ name, arguments: args });
  return { client, callTool, seen: api.seen };
}

test('every tool is listed, with hints for what reads and what deletes', async () => {
  const { client } = await connect({});
  const { tools } = await client.listTools();
  const names = tools.map((t) => t.name).sort();
  assert.deepEqual(names, [
    'add_comment', 'assign_task', 'attach_files', 'complete_task', 'create_task', 'delete_comment', 'delete_task', 'get_task', 'list_my_tasks',
    'list_projects',
    'move_task', 'pause_task', 'resume_task', 'start_task', 'update_task',
  ]);
  const by = Object.fromEntries(tools.map((t) => [t.name, t]));
  assert.equal(by.list_my_tasks.annotations.readOnlyHint, true);
  assert.equal(by.list_projects.annotations.readOnlyHint, true);
  for (const t of [by.create_task, by.move_task]) assert.match(t.inputSchema.properties.folder.description, /list_projects/);
  assert.equal(by.delete_task.annotations.destructiveHint, true);
  assert.equal(by.delete_comment.annotations.destructiveHint, true);
  assert.equal(by.move_task.annotations.destructiveHint, false);
});

test('tasks are named by number, looked up once, then changed by id', async () => {
  const { callTool, seen } = await connect({
    [`GET /my/tasks/by-number/TASK-7`]: [200, doc()],
    [`PATCH /my/tasks/${ID}`]: [200, { ...doc({ status: 'IN_PROGRESS' }), applied: ['column'] }],
  });
  const r = await callTool('move_task', { task: 'TASK-7', column: 'For QA' });
  assert.equal(r.isError, undefined);
  assert.match(r.content[0].text, /^Moved TASK-7 "Fix login"\. It's in progress now\./);
  assert.deepEqual(seen.map((s) => [s.route, s.body]), [
    ['GET /my/tasks/by-number/TASK-7', null],
    [`PATCH /my/tasks/${ID}`, { column: 'For QA' }],
  ]);
  assert.equal(seen[0].auth, 'Bearer tqk_test');
});

test('deleting a comment names its task and the comment', async () => {
  const COMMENT = '99999999-8888-7777-6666-555555555555';
  const { callTool, seen } = await connect({
    [`GET /my/tasks/by-number/TASK-7`]: [200, doc()],
    [`DELETE /my/tasks/${ID}/comments/${COMMENT}`]: [204, null],
  });
  const r = await callTool('delete_comment', { task: 'TASK-7', comment: COMMENT });
  assert.equal(r.isError, undefined);
  assert.match(r.content[0].text, /^Deleted the comment on TASK-7\./);
  assert.deepEqual(seen.map((s) => s.route), ['GET /my/tasks/by-number/TASK-7', `DELETE /my/tasks/${ID}/comments/${COMMENT}`]);

  const refused = await connect({ [`DELETE /my/tasks/${ID}/comments/${COMMENT}`]: [403, { code: 'FORBIDDEN', message: 'Only the person who wrote this comment, or someone who can edit tasks, can delete it.' }] });
  const no = await refused.callTool('delete_comment', { task: ID, comment: COMMENT });
  assert.equal(no.isError, true);
  assert.match(no.content[0].text, /^FORBIDDEN: Only the person who wrote this comment/);
});

test('assigning: an email, me, or none for the pool', async () => {
  const { callTool, seen } = await connect({ [`PATCH /my/tasks/${ID}`]: [200, doc({ assigned_to: 'Bob Dev' })] });
  assert.match((await callTool('assign_task', { task: ID, assignee: 'bob@example.com', reason: 'He knows it' })).content[0].text, /^Assigned TASK-7 "Fix login" to Bob Dev\./);
  assert.match((await callTool('assign_task', { task: ID, assignee: 'none' })).content[0].text, /back in the Task Pool/);
  assert.deepEqual(seen.map((s) => s.body), [{ assignee: 'bob@example.com', reason: 'He knows it' }, { assignee: null }]);
});

test('reporting work: start, pause, resume, note, complete', async () => {
  const { callTool, seen } = await connect({ [`POST /my/tasks/${ID}`]: [200, doc()] });
  await callTool('start_task', { task: ID, estimate_minutes: 30, started_at: '2026-11-13T09:00:00+08:00' });
  await callTool('pause_task', { task: ID });
  await callTool('resume_task', { task: ID });
  await callTool('add_comment', { task: ID, text: 'Halfway' });
  await callTool('complete_task', { task: ID, note: 'Shipped', ended_at: '2026-11-13T10:00:00+08:00' });
  assert.deepEqual(seen.map((s) => s.body), [
    { started_at: '2026-11-13T09:00:00+08:00', estimate_minutes: 30 },
    { paused: true },
    { paused: false },
    { comment: 'Halfway' },
    { ended_at: '2026-11-13T10:00:00+08:00', completion_note: 'Shipped' },
  ]);
});

test('creating a task: the configured category, and started at once when asked', async () => {
  const created = { ...doc({ status: 'QUEUED', queue_entered_at: '2026-11-13T01:00:00Z' }) };
  const { callTool, seen } = await connect({ ['POST /my/tasks']: [201, created], [`POST /my/tasks/${ID}`]: [200, doc()] });
  const r = await callTool('create_task', { title: 'Fix login', estimate_minutes: 45, folder: 'Website / Checkout', start: true });
  assert.match(r.content[0].text, /^Created TASK-7 "Fix login", started\./);
  assert.deepEqual(seen[0].body, { title: 'Fix login', estimate_minutes: 45, folder: 'Website / Checkout', category: 'FEATURE' });
  assert.deepEqual(seen[1].body, { started_at: '2026-11-13T01:00:00Z' });
});

test("Task Queue's refusals come back as tool errors, with their code", async () => {
  const { callTool } = await connect({
    [`PATCH /my/tasks/${ID}`]: [422, { code: 'UNKNOWN_COLUMN', message: 'No column "Nope". Its columns: In Queue, In Progress.' }],
  });
  const r = await callTool('move_task', { task: ID, column: 'Nope' });
  assert.equal(r.isError, true);
  assert.equal(r.content[0].text, 'UNKNOWN_COLUMN: No column "Nope". Its columns: In Queue, In Progress.');
  const none = await callTool('move_task', { task: ID });
  assert.equal(none.isError, true);
  assert.match(none.content[0].text, /^NOTHING_TO_MOVE/);
});

test('attaching files sends them base64-encoded', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tq-mcp-'));
  const file = path.join(dir, 'report.md');
  fs.writeFileSync(file, '# Done');
  const { callTool, seen } = await connect({ [`POST /my/tasks/${ID}`]: [200, doc()] });
  const r = await callTool('attach_files', { task: ID, paths: [file], comment: 'The report' });
  assert.match(r.content[0].text, /^Attached 1 file to TASK-7/);
  assert.deepEqual(seen[0].body, { attachments: [{ filename: 'report.md', data_base64: Buffer.from('# Done').toString('base64') }], comment: 'The report' });
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a reassigned task says to read its comments first', async () => {
  const reassigned = { at: '2026-11-13T09:00:00Z', reason: 'Alice is out', from_user: 'Alice Dev', by: 'Ada Admin', comment_count: 2, note: 'Reassigned to Bob Dev from Alice Dev by Ada Admin. Read its 2 comments before starting.' };
  const { callTool } = await connect({
    [`GET /my/tasks/${ID}`]: [200, { ...doc({ status: 'QUEUED' }), comments: [], reassigned }],
    'GET /my/tasks?status=active': [200, { tasks: [{ id: ID, task_number: 'TASK-7', title: 'Fix login', reassigned }, { id: 'x', task_number: 'TASK-8', title: 'Other', reassigned: null }] }],
  });
  const one = await callTool('get_task', { task: ID });
  assert.match(one.content[0].text, /^TASK-7 "Fix login" is queued\. Reassigned to Bob Dev from Alice Dev/);
  const list = await callTool('list_my_tasks', {});
  assert.match(list.content[0].text, /^2 active tasks\.\nTASK-7 "Fix login" was reassigned to you from Alice Dev: read its 2 comments with get_task/);
  assert.doesNotMatch(list.content[0].text.split('\n\n')[0], /TASK-8/);
});

test('not set up: every call says what to set', async () => {
  const { callTool } = await connect({}, { url: null, key: null });
  const r = await callTool('list_my_tasks', {});
  assert.equal(r.isError, true);
  assert.match(r.content[0].text, /^NOT_SET_UP: .*TASK_QUEUE_URL and TASK_QUEUE_API_KEY/);
});

test('settings: environment first, else the tracker plugin settings', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tq-home-'));
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ url: 'https://saved.example.com/api/v1', key: 'tqk_saved', category: 'BUG' }));
  assert.deepEqual(loadSettings({ TASK_QUEUE_HOME: home }), { url: 'https://saved.example.com/api/v1', key: 'tqk_saved', workspace: null, category: 'BUG', from: 'tracker settings' });
  const env = loadSettings({ TASK_QUEUE_HOME: home, TASK_QUEUE_URL: 'https://tq.example.com', TASK_QUEUE_API_KEY: 'tqk_env' });
  assert.equal(env.url, 'https://tq.example.com/api/v1');
  assert.equal(env.key, 'tqk_env');
  assert.equal(normalizeUrl('https://tq.example.com/api/v1/my/tasks/abc'), 'https://tq.example.com/api/v1');
  fs.rmSync(home, { recursive: true, force: true });
});

test('the stdio server starts and lists its tools', async () => {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [fileURLToPath(new URL('../src/index.mjs', import.meta.url))],
    env: { ...process.env, TASK_QUEUE_URL: BASE, TASK_QUEUE_API_KEY: 'tqk_test' },
    stderr: 'pipe',
  });
  const client = new Client({ name: 'smoke', version: '1.0.0' });
  await client.connect(transport);
  const { tools } = await client.listTools();
  assert.equal(tools.length, 15);
  assert.equal(client.getServerVersion().name, 'task-queue');
  await client.close();
});

test('a task names its board as it is now, so moves use the current column names', async () => {
  const board = { name: 'Design', column: 'Ready for QA', columns: ['Pool', 'Queued', 'Ready for QA', 'In progress', 'Blocked', 'Done'] };
  const { callTool, seen } = await connect({
    [`GET /my/tasks/${ID}`]: [200, { ...doc({ status: 'QUEUED' }), comments: [], board }],
    [`PATCH /my/tasks/${ID}`]: [200, { ...doc({ status: 'QUEUED' }), board }],
  });
  const one = await callTool('get_task', { task: ID });
  assert.match(one.content[0].text, /^TASK-7 "Fix login" is queued\. On the Design board, in Ready for QA; its columns: Pool, Queued, Ready for QA, In progress, Blocked, Done\./);
  const moved = await callTool('move_task', { task: ID, column: 'Ready for QA' });
  assert.match(moved.content[0].text, /^Moved TASK-7 "Fix login"\. It's queued now, in the Ready for QA column\./);
  assert.deepEqual(seen.at(-1).body, { column: 'Ready for QA' });
  // An older Task Queue sends no board: the line is simply left out.
  const { callTool: older } = await connect({ [`GET /my/tasks/${ID}`]: [200, { ...doc({ status: 'QUEUED' }), comments: [] }] });
  assert.equal((await older('get_task', { task: ID })).content[0].text.split('\n')[0], 'TASK-7 "Fix login" is queued.');
});

test('projects are listed with what to send as folder, in the configured workspace', async () => {
  const WS = '22222222-2222-4333-8444-555555555555';
  const OTHER = '33333333-2222-4333-8444-555555555555';
  const projects = [
    { id: 'a', path: 'Business Systems', folder: 'Business Systems', parent: null, board: 'Business Systems', is_default: false },
    { id: 'b', path: 'Business Systems / UNO', folder: 'Business Systems / UNO', parent: 'Business Systems', board: 'Business Systems', is_default: false },
  ];
  const routes = { 'GET /my/projects': [200, { projects }], [`GET /my/projects?workspace_id=${WS}`]: [200, { projects: projects.slice(0, 1) }] };
  const { callTool, seen } = await connect(routes);
  const all = await callTool('list_projects', {});
  assert.match(all.content[0].text, /^2 projects\.\n/);
  assert.match(all.content[0].text, /"folder": "Business Systems \/ UNO"/);
  assert.equal(seen[0].route, 'GET /my/projects');

  const bound = await connect(
    { ...routes, [`GET /my/projects?workspace_id=${OTHER}`]: [404, { code: 'NOT_FOUND', message: 'Workspace not found.' }] },
    { url: BASE, key: 'tqk_test', category: null, workspace: WS },
  );
  assert.match((await bound.callTool('list_projects', {})).content[0].text, /^1 project\.\n/);
  // A workspace that isn't yours keeps Task Queue's own reason, and so does a missing permission.
  assert.equal((await bound.callTool('list_projects', { workspace_id: OTHER })).content[0].text, 'NOT_FOUND: Workspace not found.');
  const refused = await connect({ 'GET /my/projects': [403, { code: 'FORBIDDEN', message: 'Listing projects needs the See projects permission in the workspace.' }] });
  assert.match((await refused.callTool('list_projects', {})).content[0].text, /^FORBIDDEN: .*See projects/);
  // An older Task Queue has no such address.
  const older = await connect({});
  const r = await older.callTool('list_projects', {});
  assert.equal(r.isError, true);
  assert.match(r.content[0].text, /can’t list projects through the API yet/);
});

test('a task says which project it is filed in, by its full path', async () => {
  const project = 'Business Systems / UNO';
  const board = { name: 'UNO', path: project, column: 'Queued', columns: ['Pool', 'Queued', 'For QA', 'Done'] };
  const filed = { ...doc({ status: 'QUEUED' }), comments: [], project, board };
  const { callTool } = await connect({ [`GET /my/tasks/${ID}`]: [200, filed], 'POST /my/tasks': [201, filed], [`PATCH /my/tasks/${ID}`]: [200, filed] });
  assert.match((await callTool('get_task', { task: ID })).content[0].text, /^TASK-7 "Fix login" is queued\. On the Business Systems \/ UNO board, in Queued;/);
  assert.match((await callTool('create_task', { title: 'Fix login', folder: project })).content[0].text, /^Created TASK-7 "Fix login"\. Filed in Business Systems \/ UNO\.\n/);
  assert.match((await callTool('move_task', { task: ID, folder: project })).content[0].text, /^Moved TASK-7 "Fix login"\. It's queued now\. Filed in Business Systems \/ UNO\.\n/);
});
