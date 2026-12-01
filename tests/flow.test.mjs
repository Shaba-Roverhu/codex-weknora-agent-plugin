import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import { createInterface } from 'node:readline';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const root = fileURLToPath(new URL('..', import.meta.url));
const vendor = 'mcp__ptc-weknora__';
const candidate = (name) => ({ action: 'prepare', title: `codex-weknora-agent-plugin/实现/${name}`, content: '试验已通过。',
  scope: '测试环境 v1.0', evidence: ['节点测试通过'], sources: ['仓库测试结果'], limitations: '限于模拟库' });

async function makeFixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'ptc-flow-'));
  const documents = new Map();
  const calls = [];
  const control = { fail: false, failAfterAdd: false, hit: false };
  const publicBase = { id: 'code', name: '代码知识库' };
  const privateBase = { id: 'health', name: '个人健康（私密）' };
  const remote = createServer(async (req, res) => {
    let raw = '';
    for await (const part of req) raw += part;
    const { id, method, params } = JSON.parse(raw);
    if (method === 'initialize') return res.end(JSON.stringify({ id, result: { protocolVersion: '2025-06-18' } }));
    if (method === 'notifications/initialized') { res.statusCode = 202; return res.end(); }
    const { name, arguments: args } = params;
    calls.push({ name, args });
    let value;
    const list = [...documents.values()];
    if (name === 'list_knowledge_bases') value = { knowledge_bases: [publicBase, privateBase] };
    if (name === 'ask') value = { session_id: args.session_id || 'ask-session', answer: '范围内的回答' };
    if (name === 'search_knowledge' || name === 'grep_chunks') {
      if (control.fail) { res.statusCode = 503; return res.end(); }
      value = { results: list.filter((doc) => args.knowledge_base_ids.includes(doc.base) &&
        (args.knowledge_ids ? args.knowledge_ids.includes(doc.id) : control.hit)).map((doc) => ({
        knowledge_id: doc.id, knowledge_title: doc.title, knowledge_base_id: doc.base,
      })) };
    }
    if (name === 'list_documents') {
      const documents = list.filter((doc) => doc.base === args.knowledge_base_id && doc.title.includes(args.keyword || ''));
      value = { documents, total: documents.length };
    }
    if (name === 'read_document') {
      const doc = documents.get(args.knowledge_id);
      if (!doc) { res.statusCode = 404; return res.end(); }
      const pieces = doc.pages || [doc.content];
      const offset = args.offset || 0;
      value = { knowledge_id: doc.id, knowledge_base_id: doc.base, knowledge_title: doc.title,
        document: { title: doc.title, source: doc.source || 'manual', file_type: doc.source || 'manual', updated_at: doc.updated || 'rev1',
          ...(doc.chunksOnly ? {} : { content: doc.content }) },
        chunks: pieces.slice(offset, offset + args.limit).map((content, index) => ({ content, start_at: index === 0 ? 0 : -1, end_at: [...content].length })),
        total_chunks: pieces.length, next_offset: offset + args.limit < pieces.length ? offset + args.limit : undefined };
    }
    if (name === 'add_document') {
      const id = `doc${documents.size + 1}`;
      documents.set(id, { id, base: args.knowledge_base_id, title: args.title, content: args.content });
      if (control.failAfterAdd) { res.statusCode = 504; return res.end(); }
      value = { knowledge_id: id };
    }
    if (name === 'update_document') {
      Object.assign(documents.get(args.knowledge_id), { content: args.content, title: args.title, updated: 'rev2' });
      value = { knowledge_id: args.knowledge_id };
    }
    if (name === 'delete_document') { documents.delete(args.knowledge_id); value = { deleted: true }; }
    return res.end(JSON.stringify({ id, result: { structuredContent: value } }));
  });
  await new Promise((resolve) => remote.listen(0, '127.0.0.1', resolve));
  const env = { ...process.env, PTC_STATE_DIR: join(dir, 'state'), PTC_UPSTREAM_URL: `http://127.0.0.1:${remote.address().port}/mcp`, PTC_UPSTREAM_BEARER: '' };
  let proc;
  let next = 0;
  const pending = new Map();
  function start() {
    proc = spawn(process.execPath, ['server.mjs'], { cwd: root, env, stdio: ['pipe', 'pipe', 'ignore'] });
    createInterface({ input: proc.stdout }).on('line', (line) => {
      const { id, result, error } = JSON.parse(line);
      const response = pending.get(id);
      pending.delete(id);
      response?.(result || error);
    });
  }
  start();
  t.after(() => { proc.kill(); remote.closeAllConnections(); remote.close(); rmSync(dir, { recursive: true, force: true }); });
  const mainTrace = join(dir, 'main.jsonl');
  const childTrace = join(dir, 'child.jsonl');
  writeFileSync(mainTrace, `${JSON.stringify({ type: 'session_meta', payload: { id: 'main', source: 'cli' } })}\n`);
  writeFileSync(childTrace, `${JSON.stringify({ type: 'session_meta', payload: { id: 'child', parent_thread_id: 'main' } })}\n`);
  function hook(hook_event_name, input, extra = {}) {
    const result = spawnSync(process.execPath, ['hooks/gate.mjs'], { cwd: root, env, encoding: 'utf8', input: JSON.stringify({
      hook_event_name, session_id: 'main', turn_id: 'turn1', cwd: root, transcript_path: mainTrace, permission_mode: 'default', ...input, ...extra,
    }) });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout ? JSON.parse(result.stdout) : {};
  }
  function rpc(method, params) {
    const id = ++next;
    return new Promise((resolve) => {
      pending.set(id, resolve);
      proc.stdin.write(`${JSON.stringify({ id, method, params })}\n`);
    });
  }
  function pre(tool_name, tool_input = {}, extra) {
    return hook('PreToolUse', { tool_name, tool_input }, extra).hookSpecificOutput || {};
  }
  async function tool(name, args = {}, extra) {
    const policy = pre(vendor + name, args, extra);
    if (!policy.updatedInput) return { denied: policy.permissionDecisionReason };
    const result = await rpc('tools/call', { name, arguments: policy.updatedInput });
    return result.structuredContent || { error: result.content?.[0]?.text };
  }
  const prompt = (prompt = '实现当前任务', extra) => hook('UserPromptSubmit', { prompt }, extra);
  prompt();
  return { rpc, pre, tool, prompt, hook, documents, calls, control, childTrace, restart() { proc.kill(); start(); } };
}

test('门禁要等检索及全部原文分页完成，新消息用 continue，收尾必须结账', async (t) => {
  const f = await makeFixture(t);
  f.control.hit = true;
  f.documents.set('d1', { id: 'd1', title: '公开文档', base: 'code', content: '第一页。第二页。', pages: ['第一页。', '第二页。'] });
  assert.equal(f.pre('Bash', { command: 'rg -n hello server.mjs' }).permissionDecision, undefined);
  assert.equal(f.pre('Bash', { command: 'rg --pre=sh hello server.mjs' }).permissionDecision, 'deny');
  const task = await f.tool('knowledge_task', { action: 'begin', topic: '验收门禁' });
  assert.equal(task.retrieval, 'reading');
  assert.deepEqual(task.unread, ['d1']);
  assert.equal(f.pre('apply_patch').permissionDecision, 'deny');
  assert.equal((await f.tool('read_document', { knowledge_id: 'd1', limit: 1 })).next_offset, 1);
  assert.equal(f.pre('apply_patch').permissionDecision, 'deny');
  await f.tool('read_document', { knowledge_id: 'd1', offset: 1, limit: 1 });
  assert.equal(f.pre('apply_patch').permissionDecision, undefined);
  assert.equal(f.hook('Stop', {}).decision, 'block');
  assert.equal((await f.tool('knowledge_task', { action: 'finish', outcome: 'none', reason: '无新增知识' })).outcome, 'none');
  const extra = { turn_id: 'turn2' };
  f.prompt('继续原任务', extra);
  assert.equal(f.pre('apply_patch', {}, extra).permissionDecision, 'deny');
  assert.equal((await f.tool('knowledge_task', { action: 'continue' }, extra)).reused, true);
  assert.equal(f.pre('apply_patch', {}, extra).permissionDecision, undefined);
});

test('失败、离线批准、私密范围与子智能体门禁', async (t) => {
  const f = await makeFixture(t);
  f.control.fail = true;
  assert.equal((await f.tool('knowledge_task', { action: 'begin', topic: '故障' })).retrieval, 'failed');
  assert.equal(f.pre('apply_patch').permissionDecision, 'deny');
  assert.match((await f.tool('knowledge_task', { action: 'continue', offline: true })).error, /授权|明确/);
  const extra = { turn_id: 'turn2' };
  f.prompt('同意离线继续', extra);
  assert.equal((await f.tool('knowledge_task', { action: 'continue', offline: true }, extra)).retrieval, 'offline');
  assert.equal(f.pre('apply_patch', {}, extra).permissionDecision, undefined);
  assert.match((await f.tool('knowledge_writeback', { action: 'commit', entryId: 'x' }, extra)).error, /检索/);
  assert.equal(f.pre('mcp__weknora__update_document', {}, extra).permissionDecision, 'deny');
  const child = { transcript_path: f.childTrace, turn_id: 'child-turn' };
  assert.equal(f.pre('apply_patch', {}, child).permissionDecision, undefined);
  assert.match((await f.tool('knowledge_writeback', candidate('子智能体'), child)).denied, /子智能体/);
  assert.deepEqual((await f.tool('list_knowledge_bases', {}, child)).knowledge_bases.map((b) => b.id), ['code']);
  assert.match((await f.tool('read_document', { knowledge_id: 'hidden' }, extra)).error, /确认文档 ID/);
});

test('写回超时后进程重启，对账同一条，更新保留历史并拒绝并发覆盖', async (t) => {
  const f = await makeFixture(t);
  await f.tool('knowledge_task', { action: 'begin', topic: '写回' });
  const draft = candidate('可靠恢复');
  const entry = await f.tool('knowledge_writeback', draft);
  assert.equal(entry.status, 'prepared');
  assert.equal(f.calls.filter((c) => c.name === 'add_document').length, 0);
  f.control.failAfterAdd = true;
  const commit = { action: 'commit', entryId: entry.entryId };
  assert.equal((await f.tool('knowledge_writeback', commit)).status, 'attempting');
  f.restart();
  assert.equal((await f.tool('knowledge_status')).pending[0].entryId, entry.entryId);
  const recovered = await f.tool('knowledge_writeback', commit);
  assert.equal(recovered.status, 'verified');
  assert.equal(recovered.searchable, true);
  assert.equal(f.calls.filter((c) => c.name === 'add_document').length, 1);
  const update = await f.tool('knowledge_writeback', { ...draft, content: '更新结论。' });
  assert.equal(update.operation, 'update');
  const updated = await f.tool('knowledge_writeback', { action: 'commit', entryId: update.entryId });
  assert.equal(updated.status, 'verified');
  const remote = f.documents.get(recovered.knowledge_id);
  assert.match(remote.content, /试验已通过/);
  assert.match(remote.content, /更新结论/);
  const conflict = await f.tool('knowledge_writeback', { ...draft, content: '冲突测试。' });
  remote.content += '\n外部修改。';
  remote.updated = 'external';
  assert.match((await f.tool('knowledge_writeback', { action: 'commit', entryId: conflict.entryId })).reason, /变化/);
  assert.equal(f.calls.filter((c) => c.name === 'update_document').length, 1);
  assert.match((await f.tool('knowledge_task', { action: 'finish', outcome: 'complete', reason: '仍有冲突' })).error, /pending/);
  assert.equal((await f.tool('knowledge_task', { action: 'finish', outcome: 'pending', reason: '仍有冲突' })).pending.length, 1);
});

test('问答续接绑定当前会话和已授权知识库范围', async (t) => {
  const f = await makeFixture(t);
  const publicAsk = await f.tool('ask', { question: '查代码库', knowledge_base_ids: ['code'] });
  assert.equal(publicAsk.session_id, 'ask-session');
  assert.equal((await f.tool('ask', { question: '续问', knowledge_base_ids: ['code'], session_id: publicAsk.session_id })).session_id, 'ask-session');
  const extra = { turn_id: 'turn2' };
  f.prompt('允许检索私密库 health', extra);
  assert.match((await f.tool('ask', { question: '跨库续问', knowledge_base_ids: ['health'], session_id: publicAsk.session_id }, extra)).error, /相同知识库/);
});

test('计划模式、删除同意与直连工具去除', async (t) => {
  const f = await makeFixture(t);
  const title = '待删除记录';
  f.documents.set('d7', { id: 'd7', title, base: 'code', content: '原文' });
  const inventory = await f.rpc('tools/list', {});
  assert.equal(inventory.tools.length, 12);
  assert.equal(inventory.tools.some((tool) => tool.name === 'delete_document'), false);
  const plan = await f.tool('knowledge_task', { action: 'begin', topic: '规划', planOnly: true });
  assert.equal(plan.task.planOnly, true);
  assert.equal(f.pre('Bash', { command: 'touch disallowed' }).permissionDecision, 'deny');
  assert.match((await f.tool('knowledge_writeback', candidate('计划'))).denied, /计划/);
  assert.match((await f.tool('knowledge_task', { action: 'begin', topic: '实施', planOnly: false })).error, /批准实施/);
  const execution = { turn_id: 'turn2' };
  f.prompt('批准实施', execution);
  await f.tool('knowledge_task', { action: 'begin', topic: '实施', planOnly: false }, execution);
  const remove = { action: 'delete', confirm: true, knowledgeId: 'd7', knowledgeBaseId: 'code', title, reason: '与经过核验的 d8 内容完全重复' };
  assert.match((await f.tool('knowledge_writeback', remove, execution)).error, /确认删除/);
  const permissions = { turn_id: 'turn3' };
  f.prompt('确认删除 d7', permissions);
  assert.equal((await f.tool('knowledge_writeback', remove, permissions)).status, 'deleted');
  assert.match((await f.tool('knowledge_writeback', remove, permissions)).error, /确认删除/);
  assert.equal(f.calls.filter((c) => c.name === 'delete_document').length, 1);
});
