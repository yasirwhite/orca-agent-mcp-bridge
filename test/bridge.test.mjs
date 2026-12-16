import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { resolve } from 'node:path';
import { once } from 'node:events';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createOrca } from '../orca.mjs';
import { makeHttpServer, makeServer } from '../server.mjs';

const a = '43846122-6503-4fb9-8a3b-b2bf63ecfe42';
const b = '9e321243-20d0-4dd9-b415-f69d9dffc110';
const requestId = 'dea30671-beb0-4b4b-a10e-ef7590d0fe02';
const target = `orca_session_id:${a}`;
const CLI = resolve('fixture', 'orca');
const PROFILE = resolve('fixture', 'orca-profile');
const LIST = [
  { orcaSessionId: a, title: 'A chat', agent: 'codex', state: 'working', repo: 'Project A', workspace: 'Main A', kind: 'chat', lastAssistantMessage: 'Private preview A', worktreeId: 'Private path A' },
  { orcaSessionId: b, title: 'B terminal', agent: 'claude', state: 'waiting', repo: 'Project B', workspace: 'Main B', kind: 'terminal', lastAssistantMessage: 'Private preview B', worktreeId: 'Private path B' },
];

function success(result) { return { stdout: JSON.stringify({ ok: true, result }), stderr: '' }; }
function failure(code) {
  return Object.assign(Error('Do not expose raw subprocess errors'), {
    code: 1,
    stdout: JSON.stringify({ ok: false, error: { code, message: 'Untrusted raw error' } }),
  });
}
function accepted(mode) {
  return success({ status: 'accepted', receipt: { orcaSessionId: a, requestId,
    delivery: mode, chat: { fingerprint: 'Private receipt fingerprint' } } });
}
async function setup(orca) {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const server = makeServer(orca);
  const client = new Client({ name: 'fixture-client', version: '1' });
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return { client, close: async () => { await client.close(); await server.close(); } };
}

test('publishes typed tools and removes transcript previews and paths from list', async (context) => {
  const orca = createOrca({ cli: CLI, profile: PROFILE, execute: async (_bin, args) => {
    assert.deepEqual(args, ['agent', 'list', '--environment', 'local', '--json']);
    return success({ agents: LIST, truncated: false });
  } });
  const { client, close } = await setup(orca);
  context.after(close);
  const listing = await client.listTools();
  assert.deepEqual(listing.tools.map(({ name }) => name).sort(), ['orca_agent_mail', 'orca_agent_read', 'orca_agent_send', 'orca_agents_list', 'orca_status']);
  const list = await client.callTool({ name: 'orca_agents_list', arguments: {} });
  const normalized = list.structuredContent;
  assert.equal(normalized.agents[0].sessionId, target);
  assert.equal(normalized.agents[1].acceptsMessages, false);
  assert.deepEqual(normalized.projects, [{ name: 'Project A', count: 1 }, { name: 'Project B', count: 1 }]);
  const text = JSON.stringify(list);
  assert(!text.includes('Private'));
  const filtered = await client.callTool({ name: 'orca_agents_list', arguments: { project: 'project A', provider: 'CODEX', state: 'WORKING' } });
  assert.equal(filtered.structuredContent.total, 2);
  assert.equal(filtered.structuredContent.matched, 1);
});

test('sends agent mail under the Duet identity without exposing the message receipt body', async (context) => {
  const orca = createOrca({ cli: CLI, profile: PROFILE, execute: async (_bin, args) => {
    assert.deepEqual(args, ['orchestration', 'send', '--from', 'Duet', '--to', target, '--subject', 'Question', '--body', 'Hello', '--type', 'question', '--environment', 'local', '--json']);
    return success({ messageId: 'mail-id', body: 'private receipt body' });
  } });
  const { client, close } = await setup(orca);
  context.after(close);
  const result = await client.callTool({ name: 'orca_agent_mail', arguments: { sessionId: target, subject: 'Question', text: 'Hello' } });
  assert.equal(result.structuredContent.messageId, 'mail-id');
  assert.equal(result.structuredContent.sender, 'Duet');
  assert(!JSON.stringify(result).includes('private receipt body'));
});

test('reads bounded messages without exposing tools or other fields', async (context) => {
  const orca = createOrca({ cli: CLI, profile: PROFILE, execute: async (_bin, args) => {
    assert.deepEqual(args, ['agent', 'read', `--id=${target}`, '--limit=10', '--environment', 'local', '--json']);
    return success({ state: 'working', entries: [
      { kind: 'message', role: 'assistant', text: 'hello', secret: 'omit' },
      { kind: 'tool', text: 'omit' },
    ] });
  } });
  const { client, close } = await setup(orca);
  context.after(close);
  const result = await client.callTool({ name: 'orca_agent_read', arguments: { sessionId: target } });
  assert.deepEqual(result.structuredContent.entries, [{ role: 'assistant', text: 'hello', shortened: false }]);
  assert.equal(result.structuredContent.state, 'working');
  assert(!JSON.stringify(result).includes('omit'));
  assert.equal((await client.callTool({ name: 'orca_agent_read', arguments: { sessionId: target, limit: 21 } })).isError, true);
});

test('legacy queue and explicit steer both request direct delivery without interpreting message text as flags', async (context) => {
  const calls = [];
  const orca = createOrca({ cli: CLI, profile: PROFILE, execute: async (bin, args, options) => {
    calls.push(args);
    assert.equal(bin, CLI);
    assert.equal(options.env.ORCA_USER_DATA_PATH, PROFILE);
    assert.equal(options.env.ORCA_CHAT_MCP_TOKEN, undefined);
    return accepted(args.includes('--now') ? 'admitted_submitted' : 'admitted_queued');
  } });
  const { client, close } = await setup(orca);
  context.after(close);
  const text = '--now\n"literal & $()" --retry-request=x';
  const call = (args) => client.callTool({ name: 'orca_agent_send', arguments: { sessionId: target, text, ...args } });
  const queued = await call({ mode: 'queue' });
  const steered = await call({ mode: 'steer', retryRequestId: requestId });
  const common = ['agent', 'send', `--id=${target}`, `--text=${text}`];
  const local = ['--environment', 'local', '--json'];
  assert.deepEqual(calls, [
    [...common, '--now', ...local],
    [...common, '--now', `--retry-request=${requestId}`, ...local],
  ]);
  assert.equal(queued.structuredContent.mode, 'steer');
  assert.equal(queued.structuredContent.delivery, 'admitted_submitted');
  const defaultSend = await call({});
  assert.equal(defaultSend.structuredContent.mode, 'steer');
  assert(calls.at(-1).includes('--now'));
  assert.equal(steered.structuredContent.mode, 'steer');
  assert.equal(steered.structuredContent.requestId, requestId);
  assert(!JSON.stringify(steered).includes('fingerprint'));
});

test('rejects non-Orca targets, injected fields, blank text and /compact before CLI execution', async (context) => {
  const calls = [];
  const { client, close } = await setup({ send: async (...args) => { calls.push(args); return {}; } });
  context.after(close);
  for (const arguments_ of [
    { sessionId: a, text: 'valid body' },
    { sessionId: 'term_fixture', text: 'valid body' },
    { sessionId: target, text: 'valid body', cli: 'powershell' },
    { sessionId: target, text: ' ' },
    { sessionId: target, text: '/compact' },
  ]) {
    const result = await client.callTool({ name: 'orca_agent_send', arguments: arguments_ });
    assert.equal(result.isError, true);
  }
  assert.equal(calls.length, 0);
});

test('unknown target and unknown delivery preserve safe refusal codes', async (context) => {
  let calls = 0;
  const orca = createOrca({ cli: CLI, profile: PROFILE, execute: async () => {
    calls += 1;
    if (calls === 1) throw failure('agent_unknown');
    throw Object.assign(Error('private subprocess error'), {
      stdout: JSON.stringify({ ok: false, error: { code: 'operation_unknown', data: { orchestrationRequestId: requestId } } }),
    });
  } });
  const { client, close } = await setup(orca);
  context.after(close);
  const input = { name: 'orca_agent_send', arguments: { sessionId: target, text: 'fixture' } };
  const refused = await client.callTool(input);
  const unknown = await client.callTool(input);
  assert.equal(refused.isError, true);
  assert.equal(JSON.parse(refused.content[0].text).code, 'agent_unknown');
  assert.equal(JSON.parse(unknown.content[0].text).code, 'delivery_unknown');
  assert.equal(JSON.parse(unknown.content[0].text).requestId, requestId);
  assert.equal(calls, 2);
  assert(!JSON.stringify(refused).includes('Untrusted raw error'));
});

test('overlapping sends to one chat cannot overtake each other', async () => {
  let finish;
  const orca = createOrca({ cli: CLI, profile: PROFILE, execute: () => new Promise((resolve) => { finish = resolve; }) });
  const send = { sessionId: target, text: 'fixture', mode: 'queue' };
  const first = orca.send(send);
  await assert.rejects(orca.send(send), { code: 'send_in_progress' });
  finish(accepted('admitted_queued'));
  assert.equal((await first).accepted, true);
});

test('loopback HTTP refuses unauthenticated and non-local-origin requests and exposes MCP with a bearer', async (context) => {
  const token = randomBytes(32).toString('hex');
  const server = makeHttpServer({ token, orca: { status: async () => ({ reachable: true, host: 'fixture' }) } });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  assert.equal(server.address().address, '127.0.0.1');
  context.after(() => new Promise((resolve) => server.close(resolve)));
  const url = new URL(`http://127.0.0.1:${server.address().port}/mcp`);
  const denied = await fetch(url, { method: 'POST' });
  assert.equal(denied.status, 401);
  await denied.body.cancel();
  const authorization = `Bearer ${token}`;
  const foreign = await fetch(url, { method: 'POST', headers: { authorization, origin: 'https://remote.invalid' } });
  assert.equal(foreign.status, 403);
  await foreign.body.cancel();
  const client = new Client({ name: 'http-fixture', version: '1' });
  await client.connect(new StreamableHTTPClientTransport(url, { requestInit: { headers: { authorization } } }));
  try {
    assert.equal((await client.listTools()).tools.length, 5);
    const result = await client.callTool({ name: 'orca_status', arguments: {} });
    assert.equal(result.structuredContent.reachable, true);
  } finally {
    await client.close();
  }
});
