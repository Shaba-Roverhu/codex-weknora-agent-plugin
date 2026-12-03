import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { appendFileSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import { createInterface } from 'node:readline';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';

const root = fileURLToPath(new URL('..', import.meta.url));
const vendor = 'mcp__ptc-weknora__';
const candidate = (name) => ({ action: 'prepare', title: `codex-weknora-agent-plugin/实现/${name}`, content: '试验已通过。',
  scope: '测试环境 v1.0', evidence: ['节点测试通过'], sources: ['仓库测试结果'], limitations: '限于模拟库' });

async function makeFixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'ptc-flow-'));
  const documents = new Map();
  const calls = [];
  const control = { fail: false, failAfterAdd: false, hit: false, extraBases: [], failIndex: new Set(), failCatalog: false, hiddenBases: new Set() };
  const publicBase = { id: 'code', name: '代码知识库' };
  const privateBase = { id: 'health', name: '个人健康（私密）', private: true };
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
    if (name === 'list_knowledge_bases') {
      if (control.failCatalog) { res.statusCode = 503; return res.end(); }
      value = { knowledge_bases: [publicBase, ...control.extraBases, privateBase].filter((base) => !control.hiddenBases.has(base.id)) };
    }
    if (name === 'ask') value = { session_id: args.session_id || 'ask-session', answer: '范围内的回答' };
    if (name === 'search_knowledge' || name === 'grep_chunks') {
      if (control.fail) { res.statusCode = 503; return res.end(); }
      value = { results: list.filter((doc) => args.knowledge_base_ids.includes(doc.base) &&
        (args.knowledge_ids ? args.knowledge_ids.includes(doc.id) : control.hit)).map((doc) => ({
        knowledge_id: doc.id, knowledge_title: doc.title, knowledge_base_id: doc.base,
      })) };
    }
    if (name === 'list_documents') {
      if (control.failIndex.has(args.knowledge_base_id) && args.keyword?.endsWith('/项目索引')) {
        res.statusCode = 503;
        return res.end();
      }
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
  const rotatedTrace = join(dir, 'main-rotated.jsonl');
  writeFileSync(mainTrace, `${JSON.stringify({ type: 'session_meta', payload: { id: 'main', source: 'cli' } })}\n`);
  writeFileSync(rotatedTrace, `${JSON.stringify({ type: 'session_meta', payload: { id: 'main', source: 'vscode' } })}\n`);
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
  function trace(event, file = mainTrace) {
    appendFileSync(file, `${JSON.stringify(event)}\n`);
  }
  prompt();
  return { rpc, pre, tool, prompt, hook, trace, documents, calls, control, childTrace, rotatedTrace,
    journalPath: join(dir, 'state', 'journal.sqlite'), restart() { proc.kill(); start(); } };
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
  assert.equal(f.pre('spawn_agent').permissionDecision, 'deny');
  assert.equal((await f.tool('read_document', { knowledge_id: 'd1', limit: 1 })).next_offset, 1);
  assert.equal(f.pre('apply_patch').permissionDecision, 'deny');
  await f.tool('read_document', { knowledge_id: 'd1', offset: 1, limit: 1 });
  assert.equal(f.pre('apply_patch').permissionDecision, undefined);
  assert.equal(f.pre('spawn_agent').permissionDecision, undefined);
  assert.equal(f.hook('Stop', {}).decision, 'block');
  assert.equal((await f.tool('knowledge_task', { action: 'finish', outcome: 'none', reason: '无新增知识' })).outcome, 'none');
  const extra = { turn_id: 'turn2' };
  f.prompt('继续原任务', extra);
  assert.equal(f.pre('apply_patch', {}, extra).permissionDecision, 'deny');
  assert.equal((await f.tool('knowledge_task', { action: 'continue' }, extra)).reused, true);
  assert.equal(f.pre('apply_patch', {}, extra).permissionDecision, undefined);
});

test('失败、离线批准、文档发现与子智能体门禁', async (t) => {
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
  assert.deepEqual((await f.tool('list_knowledge_bases', {}, child)).knowledge_bases.map((b) => b.id), ['code', 'health']);
  assert.match((await f.tool('read_document', { knowledge_id: 'hidden' }, extra)).error, /确认文档 ID/);
});

test('默认全库搜索包含服务端标记的私密库，显式范围仍可收窄', async (t) => {
  const f = await makeFixture(t);
  f.control.extraBases.push({ id: 'engineering', name: '工控工程' });
  f.control.hit = true;
  f.documents.set('plant', { id: 'plant', title: '工程资料', base: 'engineering', content: '工程原文。' });
  f.documents.set('secret', { id: 'secret', title: '私密资料', base: 'health', content: '私密原文。' });
  const initial = await f.tool('knowledge_task', { action: 'begin', topic: '工程问题' });
  assert.deepEqual(initial.coverage.baseIds, ['code', 'engineering', 'health']);
  assert.deepEqual(initial.coverage.indexBaseIds, initial.coverage.baseIds);
  assert.deepEqual(initial.unread, ['plant', 'secret']);
  const list = await f.tool('list_knowledge_bases');
  assert.deepEqual(list.knowledge_bases.map((base) => base.id), ['code', 'engineering', 'health']);
  assert.equal((await f.tool('read_document', { knowledge_id: 'secret', limit: 10 })).knowledge_id, 'secret');
  const narrowed = await f.tool('knowledge_task', { action: 'continue', knowledgeBaseIds: ['health'] });
  assert.deepEqual(narrowed.coverage.baseIds, ['health']);
  assert.deepEqual(narrowed.unread, []);
  const missing = await f.tool('knowledge_task', { action: 'continue', knowledgeBaseIds: ['not-in-server-catalog'] });
  assert.equal(missing.retrieval, 'scope_required');
  const blockedWrite = await f.tool('knowledge_writeback', { ...candidate('写回保护'), knowledgeBaseId: 'health' });
  assert.match(blockedWrite.reason, /允许写回知识库 health/);
});

test('旧默认检索在续接时按服务端目录补齐覆盖', async (t) => {
  const f = await makeFixture(t);
  const initial = await f.tool('knowledge_task', { action: 'begin', topic: '续接旧任务' });
  const db = new DatabaseSync(f.journalPath);
  try {
    const legacy = { ...initial.coverage, scope: undefined, baseIds: ['code'] };
    db.prepare("UPDATE events SET body=? WHERE kind='coverage'").run(JSON.stringify(legacy));
  } finally { db.close(); }
  const next = { turn_id: 'turn2' };
  f.prompt('继续', next);
  const recovered = await f.tool('knowledge_task', { action: 'continue' }, next);
  assert.deepEqual(recovered.coverage.baseIds, ['code', 'health']);
  assert.equal(recovered.retrieval, 'no_hit');
  assert.equal(f.calls.filter((call) => call.name === 'search_knowledge').length, 4);
});

test('续接时限定的库可跨重启继承，单次指定补查范围不改任务范围', async (t) => {
  const f = await makeFixture(t);
  f.control.extraBases.push({ id: 'engineering', name: '工控工程' });
  await f.tool('knowledge_task', { action: 'begin', topic: '工程任务' });
  const narrowed = await f.tool('knowledge_task', { action: 'continue', knowledgeBaseIds: ['engineering'] });
  assert.deepEqual(narrowed.coverage.baseIds, ['engineering']);
  f.restart();
  const resumed = { turn_id: 'turn2' };
  f.prompt('继续补查', resumed);
  const inherited = await f.tool('knowledge_task', { action: 'supplement', topic: '补查配置' }, resumed);
  assert.deepEqual(inherited.coverage.baseIds, ['engineering']);
  const temporary = await f.tool('knowledge_task', { action: 'supplement', topic: '代码样例', knowledgeBaseIds: ['code'] }, resumed);
  assert.deepEqual(temporary.coverage.baseIds, ['code']);
  const next = await f.tool('knowledge_task', { action: 'supplement', topic: '补查测试' }, resumed);
  assert.deepEqual(next.coverage.baseIds, ['engineering']);
});

test('无效的续接限库保留已生效的范围和证据', async (t) => {
  const f = await makeFixture(t);
  const initial = await f.tool('knowledge_task', { action: 'begin', topic: '已核验任务', knowledgeBaseIds: ['code'] });
  assert.deepEqual(initial.coverage.baseIds, ['code']);
  const rejected = await f.tool('knowledge_task', { action: 'continue', knowledgeBaseIds: ['missing'] });
  assert.equal(rejected.retrieval, 'scope_required');
  const rejectedStart = await f.tool('knowledge_task', { action: 'begin', topic: '无效的新任务', knowledgeBaseIds: ['missing'] });
  assert.equal(rejectedStart.retrieval, 'scope_required');
  const status = await f.tool('knowledge_status');
  assert.equal(status.task.id, initial.task.id);
  assert.deepEqual(status.task.requested, ['code']);
  assert.equal(status.ready, true);
  assert.deepEqual(status.coverage.map((item) => item.baseIds), [['code']]);
  assert.deepEqual((await f.tool('knowledge_task', { action: 'supplement', topic: '继续核对' })).coverage.baseIds, ['code']);
  const other = await f.tool('knowledge_task', { action: 'begin', topic: '另一项任务', knowledgeBaseIds: ['health'] });
  const rejectedResume = await f.tool('knowledge_task', { action: 'continue', taskId: initial.task.id, knowledgeBaseIds: ['missing'] });
  assert.equal(rejectedResume.retrieval, 'scope_required');
  assert.equal((await f.tool('knowledge_status')).task.id, other.task.id);
});

test('限库已校验但检索失败时，重启后仍按该限库重试', async (t) => {
  const f = await makeFixture(t);
  const engineering = { id: 'engineering', name: '工控工程' };
  f.control.extraBases.push(engineering);
  await f.tool('knowledge_task', { action: 'begin', topic: '默认全库任务' });
  f.control.fail = true;
  const failed = await f.tool('knowledge_task', { action: 'continue', knowledgeBaseIds: ['工控工程'] });
  assert.equal(failed.retrieval, 'failed');
  assert.deepEqual((await f.tool('knowledge_status')).task.requested, ['engineering']);
  engineering.name = '新的工控库名';
  f.restart();
  f.control.fail = false;
  const retry = { turn_id: 'turn2' };
  f.prompt('重试上次检索', retry);
  const result = await f.tool('knowledge_task', { action: 'continue' }, retry);
  assert.deepEqual(result.coverage.baseIds, ['engineering']);
  assert.deepEqual(f.calls.filter(({ name }) => name === 'search_knowledge').slice(-2).map(({ args }) => args.knowledge_base_ids), [['engineering'], ['engineering']]);
});

test('列库失败暂存未核验限库，恢复后的补查仍先校验该范围', async (t) => {
  const f = await makeFixture(t);
  await f.tool('knowledge_task', { action: 'begin', topic: '既有任务', knowledgeBaseIds: ['code'] });
  f.control.failCatalog = true;
  const failed = await f.tool('knowledge_task', { action: 'continue', knowledgeBaseIds: ['health'] });
  assert.equal(failed.retrieval, 'failed');
  assert.deepEqual((await f.tool('knowledge_status')).task.requested, ['code']);
  f.control.failCatalog = false;
  const invalid = await f.tool('knowledge_task', { action: 'supplement', topic: '无效的单次补查', knowledgeBaseIds: ['missing'] });
  assert.equal(invalid.retrieval, 'scope_required');
  const recovered = await f.tool('knowledge_task', { action: 'supplement', topic: '验证已恢复' });
  assert.deepEqual(recovered.coverage.baseIds, ['health']);
  assert.deepEqual((await f.tool('knowledge_status')).task.requested, ['health']);
});

test('单次补查成功后，普通续接仍优先校验待处理的限库请求', async (t) => {
  const f = await makeFixture(t);
  await f.tool('knowledge_task', { action: 'begin', topic: '现有任务', knowledgeBaseIds: ['code'] });
  f.control.failCatalog = true;
  assert.equal((await f.tool('knowledge_task', { action: 'continue', knowledgeBaseIds: ['health'] })).retrieval, 'failed');
  f.control.failCatalog = false;
  await f.tool('knowledge_task', { action: 'supplement', topic: '单次旧库补查', knowledgeBaseIds: ['code'] });
  const resumed = await f.tool('knowledge_task', { action: 'continue' });
  assert.deepEqual(resumed.coverage.baseIds, ['health']);
  assert.deepEqual(resumed.task.requested, ['health']);
  assert.deepEqual(f.calls.filter(({ name }) => name === 'search_knowledge').slice(-2).map(({ args }) => args.knowledge_base_ids), [['health'], ['health']]);
});

test('旧版显式限库记录即使后续检索失败也会保留', async (t) => {
  const f = await makeFixture(t);
  const initial = await f.tool('knowledge_task', { action: 'begin', topic: '旧版限库任务' });
  const db = new DatabaseSync(f.journalPath);
  try {
    const insert = db.prepare("INSERT INTO events(session,turn,kind,body) VALUES ('main','turn1',?,?)");
    insert.run('task_scope', JSON.stringify({ ...initial.task, requested: ['health'], scopeStored: true }));
    insert.run('coverage', JSON.stringify({ taskId: initial.task.id, action: 'continue', status: 'failed', replace: true }));
  } finally { db.close(); }
  assert.deepEqual((await f.tool('knowledge_status')).task.requested, ['health']);
  const resumed = await f.tool('knowledge_task', { action: 'continue' });
  assert.deepEqual(resumed.coverage.baseIds, ['health']);
});

test('旧版可以从覆盖日志恢复明确指定的限库', async (t) => {
  const f = await makeFixture(t);
  const initial = await f.tool('knowledge_task', { action: 'begin', topic: '旧版任务' });
  const db = new DatabaseSync(f.journalPath);
  try {
    db.prepare("INSERT INTO events(session,turn,kind,body) VALUES ('main','turn1','coverage',?)")
      .run(JSON.stringify({ taskId: initial.task.id, action: 'continue', status: 'failed', replace: true, requested: ['health'] }));
  } finally { db.close(); }
  f.restart();
  assert.deepEqual((await f.tool('knowledge_status')).task.requested, ['health']);
  assert.deepEqual((await f.tool('knowledge_task', { action: 'continue' })).coverage.baseIds, ['health']);
});

test('旧版成功的续接明确记录了限库时仍沿用该范围', async (t) => {
  const f = await makeFixture(t);
  await f.tool('knowledge_task', { action: 'begin', topic: '从旧版继续' });
  const scoped = await f.tool('knowledge_task', { action: 'continue', knowledgeBaseIds: ['health'] });
  const db = new DatabaseSync(f.journalPath);
  try {
    db.prepare("DELETE FROM events WHERE kind='task_scope'").run();
    assert.deepEqual(scoped.coverage.requested, ['health']);
  } finally { db.close(); }
  const migrated = await f.tool('knowledge_task', { action: 'supplement', topic: '补查历史项目' });
  assert.deepEqual(migrated.coverage.baseIds, ['health']);
  assert.deepEqual((await f.tool('knowledge_status')).task.requested, ['health']);
});

test('旧版全库覆盖不固化为限库清单，新入库可被下次补查发现', async (t) => {
  const f = await makeFixture(t);
  const full = await f.tool('knowledge_task', { action: 'begin', topic: '旧版全库任务' });
  const db = new DatabaseSync(f.journalPath);
  try {
    const legacyCoverage = { ...full.coverage, action: 'continue', requested: undefined };
    db.prepare("UPDATE events SET body=? WHERE kind='coverage'").run(JSON.stringify(legacyCoverage));
    db.prepare("INSERT INTO events(session,turn,kind,body) VALUES ('main','turn1','task_scope',?)")
      .run(JSON.stringify({ ...full.task, requested: full.coverage.baseIds, scopeStored: true }));
  } finally { db.close(); }
  f.control.extraBases.push({ id: 'newly-visible', name: '新知识库' });
  const topic = await f.tool('knowledge_task', { action: 'supplement', topic: '查新资料' });
  assert.deepEqual(topic.coverage.baseIds, ['code', 'newly-visible', 'health']);
  assert.equal((await f.tool('knowledge_status')).task.requested, undefined);
});

test('单库项目索引不可用时仍能核对其他索引和语义命中', async (t) => {
  const f = await makeFixture(t);
  f.control.hit = true;
  f.control.failIndex.add('health');
  f.documents.set('index', { id: 'index', title: 'codex-weknora-agent-plugin/项目索引', base: 'code', content: '项目索引正文。' });
  f.documents.set('match', { id: 'match', title: '相关知识', base: 'health', content: '可检索的正文。' });
  const result = await f.tool('knowledge_task', { action: 'begin', topic: '查知识' });
  assert.equal(result.retrieval, 'reading');
  assert.deepEqual(new Set(result.unread), new Set(['index', 'match']));
  assert.deepEqual(result.coverage.indexFailures.map((base) => base.id), ['health']);
  assert.match(result.coverage.indexFailures[0].reason, /503/);
  await f.tool('read_document', { knowledge_id: 'index', limit: 10 });
  await f.tool('read_document', { knowledge_id: 'match', limit: 10 });
  assert.equal(f.pre('apply_patch').permissionDecision, undefined);
});

test('续接只重试失败的项目索引，恢复后读新增原文再放行', async (t) => {
  const f = await makeFixture(t);
  f.control.failIndex.add('health');
  const indexed = () => f.calls.filter((call) => call.name === 'list_documents').map((call) => call.args.knowledge_base_id);
  const initial = await f.tool('knowledge_task', { action: 'begin', topic: '项目索引恢复' });
  assert.equal(initial.retrieval, 'no_hit');
  assert.deepEqual(initial.coverage.indexFailures.map((base) => base.id), ['health']);
  const pending = { turn_id: 'turn2' };
  f.prompt('继续检查索引', pending);
  const failedAgain = await f.tool('knowledge_task', { action: 'continue' }, pending);
  assert.deepEqual(failedAgain.indexFailures.map((base) => base.id), ['health']);
  assert.deepEqual(indexed(), ['code', 'health', 'health']);

  f.control.failIndex.clear();
  f.documents.set('restored', { id: 'restored', title: 'codex-weknora-agent-plugin/项目索引', base: 'health', content: '恢复后的索引原文。' });
  f.restart();
  const resumed = { turn_id: 'turn3' };
  f.prompt('继续，索引已恢复', resumed);
  const recovered = await f.tool('knowledge_task', { action: 'continue' }, resumed);
  assert.equal(recovered.retrieval, 'reading');
  assert.deepEqual(recovered.unread, ['restored']);
  assert.deepEqual(recovered.indexFailures, []);
  assert.deepEqual(indexed(), ['code', 'health', 'health', 'health']);
  assert.equal(f.calls.filter((call) => call.name === 'search_knowledge').length, 2);
  assert.equal(f.pre('apply_patch', {}, resumed).permissionDecision, 'deny');
  await f.tool('read_document', { knowledge_id: 'restored', limit: 10 }, resumed);
  assert.equal(f.pre('apply_patch', {}, resumed).permissionDecision, undefined);
  assert.deepEqual((await f.tool('knowledge_status', {}, resumed)).indexFailures, []);
});

test('续接前检查目录并移除已经退出的失败索引', async (t) => {
  const f = await makeFixture(t);
  f.control.failIndex.add('health');
  await f.tool('knowledge_task', { action: 'begin', topic: '目录变动' });
  const before = f.calls.filter((call) => call.name === 'list_documents').length;
  f.control.failCatalog = true;
  const deferred = await f.tool('knowledge_task', { action: 'continue' });
  assert.deepEqual(deferred.indexFailures.map((base) => base.id), ['health']);
  assert.match(deferred.indexRetryError, /503/);
  assert.equal(f.calls.filter((call) => call.name === 'list_documents').length, before);
  f.control.failCatalog = false;
  f.control.hiddenBases.add('health');
  const retry = await f.tool('knowledge_task', { action: 'continue' });
  assert.deepEqual(retry.indexFailures, []);
  assert.deepEqual(retry.coverage.at(-1).indexRemoved.map((base) => base.id), ['health']);
  await f.tool('knowledge_task', { action: 'continue' });
  assert.equal(f.calls.filter((call) => call.name === 'list_documents').length, before);
});

test('无待重试索引的续接也清理撤权库的未读命中', async (t) => {
  const f = await makeFixture(t);
  f.control.hit = true;
  f.documents.set('still-accessible', { id: 'still-accessible', title: '可访问原文', base: 'code', content: '可读正文。' });
  f.documents.set('revoked', { id: 'revoked', title: '即将撤权的原文', base: 'health', content: '模拟撤权正文。' });
  const initial = await f.tool('knowledge_task', { action: 'begin', topic: '检索已命中两个库' });
  assert.deepEqual(initial.unread, ['still-accessible', 'revoked']);
  await f.tool('read_document', { knowledge_id: 'still-accessible', limit: 10 });
  f.control.hiddenBases.add('health');
  const next = { turn_id: 'turn2' };
  f.prompt('续接后目录撤权', next);
  const resumed = await f.tool('knowledge_task', { action: 'continue' }, next);
  assert.deepEqual(resumed.unread, []);
  assert.deepEqual(resumed.inaccessibleDocuments, ['revoked']);
  assert.equal(f.pre('apply_patch', {}, next).permissionDecision, undefined);
  assert.equal(f.calls.some(({ name, args }) => name === 'read_document' && args.knowledge_id === 'revoked'), false);

  f.control.hiddenBases.clear();
  const restored = { turn_id: 'turn3' };
  f.prompt('续接后访问恢复', restored);
  const recovery = await f.tool('knowledge_task', { action: 'continue' }, restored);
  assert.deepEqual(recovery.unread, ['revoked']);
  assert.deepEqual(recovery.inaccessibleDocuments, []);
  assert.equal(f.pre('apply_patch', {}, restored).permissionDecision, 'deny');
  await f.tool('read_document', { knowledge_id: 'revoked', limit: 10 }, restored);
  assert.equal(f.pre('apply_patch', {}, restored).permissionDecision, undefined);
});

test('唯一限库撤权后如实报告范围不可用并保留限库', async (t) => {
  const f = await makeFixture(t);
  f.control.hit = true;
  f.documents.set('revoked', { id: 'revoked', title: '限库原文', base: 'health', content: '模拟正文。' });
  const initial = await f.tool('knowledge_task', { action: 'begin', topic: '唯一限库', knowledgeBaseIds: ['health'] });
  assert.deepEqual(initial.unread, ['revoked']);
  f.control.hiddenBases.add('health');
  const resumed = await f.tool('knowledge_task', { action: 'continue' });
  assert.equal(resumed.retrieval, 'scope_required');
  assert.deepEqual(resumed.task.requested, ['health']);
  assert.equal((await f.tool('knowledge_status')).retrieval, 'scope_required');
  assert.equal(f.pre('apply_patch').permissionDecision, 'deny');
  assert.equal(f.calls.filter(({ name }) => name === 'search_knowledge').length, 2);

  f.control.hiddenBases.clear();
  const recovered = await f.tool('knowledge_task', { action: 'continue' });
  assert.deepEqual(recovered.unread, ['revoked']);
  assert.deepEqual(recovered.task.requested, ['health']);
});

test('列库故障保留已生效任务，新的任务仅在有效校验后切换', async (t) => {
  const f = await makeFixture(t);
  const current = await f.tool('knowledge_task', { action: 'begin', topic: '现有任务', knowledgeBaseIds: ['code'] });
  f.control.failCatalog = true;
  const stopped = await f.tool('knowledge_task', { action: 'begin', topic: '新任务', knowledgeBaseIds: ['health'] });
  assert.equal(stopped.retrieval, 'failed');
  const retained = await f.tool('knowledge_status');
  assert.equal(retained.task.id, current.task.id);
  assert.deepEqual(retained.task.requested, ['code']);
  assert.equal(retained.ready, true);
  assert.equal(retained.pendingActivation.task.topic, '新任务');
  f.control.failCatalog = false;
  const recovered = await f.tool('knowledge_task', { action: 'begin', topic: '新任务', knowledgeBaseIds: ['health'] });
  assert.notEqual(recovered.task.id, current.task.id);
  assert.deepEqual(recovered.coverage.baseIds, ['health']);
});

test('普通续接优先重试待校验任务，明确选择原任务时保留待办', async (t) => {
  const f = await makeFixture(t);
  const current = await f.tool('knowledge_task', { action: 'begin', topic: '当前任务', knowledgeBaseIds: ['code'] });
  f.control.failCatalog = true;
  const failed = await f.tool('knowledge_task', { action: 'begin', topic: '待校验新任务', knowledgeBaseIds: ['health'] });
  const candidateId = failed.pendingActivation.task.id;

  const again = await f.tool('knowledge_task', { action: 'continue' });
  assert.equal(again.retrieval, 'failed');
  assert.equal(again.pendingActivation.task.id, candidateId);
  assert.equal((await f.tool('knowledge_status')).task.id, current.task.id);
  await f.tool('knowledge_task', { action: 'continue', taskId: current.task.id });
  assert.equal((await f.tool('knowledge_status')).pendingActivation.task.id, candidateId);

  f.control.failCatalog = false;
  const recovered = await f.tool('knowledge_task', { action: 'continue' });
  assert.equal(recovered.task.id, candidateId);
  assert.deepEqual(recovered.coverage.baseIds, ['health']);
  assert.equal((await f.tool('knowledge_status')).pendingActivation, undefined);
});

test('未校验的新任务只有明确同意离线后才能作为离线任务启动', async (t) => {
  const f = await makeFixture(t);
  f.control.failCatalog = true;
  const failure = await f.tool('knowledge_task', { action: 'begin', topic: '无法列库时发起的任务', knowledgeBaseIds: ['health'] });
  assert.equal(failure.task, null);
  assert.equal((await f.tool('knowledge_status')).task, null);
  assert.match((await f.tool('knowledge_task', { action: 'continue', offline: true })).error, /明确回复/);
  const approved = { turn_id: 'turn2' };
  f.prompt('同意离线继续', approved);
  const offline = await f.tool('knowledge_task', { action: 'continue', offline: true }, approved);
  assert.equal(offline.retrieval, 'offline');
  assert.equal(offline.task.id, failure.pendingActivation.task.id);
});

test('同一会话续接时可以更换或缺失 rollout 路径，子智能体启动不会污染父回合', async (t) => {
  const f = await makeFixture(t);
  await f.tool('knowledge_task', { action: 'begin', topic: '续接已有任务' });
  const rotated = { turn_id: 'turn2', transcript_path: f.rotatedTrace };
  assert.match((await f.tool('knowledge_task', { action: 'continue' }, rotated)).denied, /用户回合/);
  assert.equal(f.pre('mcp__codex_app__read_thread', {}, rotated).permissionDecision, undefined);
  f.prompt('继续任务', rotated);
  f.hook('SubagentStart', { agent_id: 'child', agent_type: 'worker' }, rotated);
  assert.equal((await f.tool('knowledge_task', { action: 'continue' }, rotated)).reused, true);
  assert.equal(f.pre('apply_patch', {}, rotated).permissionDecision, undefined);
  assert.match((await f.tool('knowledge_writeback', candidate('不可冒充主智能体'), {
    ...rotated, transcript_path: f.childTrace,
  })).denied, /子智能体/);
  const absent = { turn_id: 'turn3', transcript_path: null };
  f.prompt('继续任务', absent);
  assert.equal((await f.tool('knowledge_task', { action: 'continue' }, absent)).reused, true);
  assert.equal(f.pre('apply_patch', {}, absent).permissionDecision, undefined);
  assert.match((await f.tool('knowledge_task', { action: 'continue' }, rotated)).denied, /用户回合/);
});

test('Goal 自动回合可以续接原任务，检索和本回合授权门禁仍生效', async (t) => {
  const f = await makeFixture(t);
  f.prompt('允许写回知识库 health\n确认删除 protected-doc');
  const initial = await f.tool('knowledge_task', { action: 'begin', topic: 'Goal 项目任务', knowledgeBaseIds: ['code'] });
  await f.tool('knowledge_task', { action: 'finish', outcome: 'none', reason: '交付尚未全部完成' });
  const auto = { turn_id: 'auto', transcript_path: f.rotatedTrace };
  f.trace({ type: 'event_msg', payload: { type: 'task_started', turn_id: auto.turn_id,
    turn_attribution: { turn_trigger: 'goal', turn_id: auto.turn_id, initiating_agent_path: null } } }, f.rotatedTrace);
  f.hook('PreModelRequest', {}, auto);
  assert.equal(f.pre('apply_patch', {}, auto).permissionDecision, 'deny');
  assert.match((await f.tool('knowledge_task', { action: 'begin', topic: '另开任务' }, auto)).error, /当前任务/);
  assert.match((await f.tool('knowledge_task', { action: 'continue', knowledgeBaseIds: ['health'] }, auto)).error, /检索范围/);
  const resumed = await f.tool('knowledge_task', { action: 'continue' }, auto);
  assert.equal(resumed.task.id, initial.task.id);
  assert.deepEqual(resumed.task.requested, ['code']);
  assert.equal(f.pre('update_goal', {}, auto).permissionDecision, undefined);
  const deletion = await f.tool('knowledge_writeback', { action: 'delete', knowledgeBaseId: 'health', knowledgeId: 'protected-doc',
    title: '受保护测试文档', reason: '用户指定测试删除', confirm: true }, auto);
  assert.match(deletion.error, /本回合.*确认删除/);
  assert.equal(f.hook('Stop', {}, auto).decision, 'block');
  assert.equal((await f.tool('knowledge_task', { action: 'finish', outcome: 'none', reason: '验收完成' }, auto)).outcome, 'none');
  f.prompt('人工补充要求', { turn_id: 'manual' });
  f.hook('PreModelRequest', {}, auto);
  assert.match((await f.tool('knowledge_task', { action: 'continue' }, auto)).denied, /登记/);
});

test('只有宿主记录的当前顶层 Goal 回合能自动登记', async (t) => {
  const f = await makeFixture(t);
  await f.tool('knowledge_task', { action: 'begin', topic: '既有任务' });
  const auto = { turn_id: 'auto' };
  const event = { type: 'task_started', turn_id: auto.turn_id,
    turn_attribution: { turn_trigger: 'goal', turn_id: auto.turn_id, initiating_agent_path: null } };
  f.trace({ type: 'response_item', payload: { type: 'message', role: 'user', content: [event] } });
  f.hook('PreModelRequest', {}, auto);
  assert.match((await f.tool('knowledge_task', { action: 'continue' }, auto)).denied, /登记/);
  f.trace({ type: 'event_msg', payload: { ...event, turn_attribution: { ...event.turn_attribution, initiating_agent_path: '/worker' } } });
  f.hook('PreModelRequest', {}, auto);
  assert.match((await f.tool('knowledge_task', { action: 'continue' }, auto)).denied, /登记/);
  f.trace({ type: 'event_msg', payload: event });
  const other = { ...auto, cwd: tmpdir() };
  f.hook('PreModelRequest', {}, other);
  assert.match((await f.tool('knowledge_task', { action: 'continue' }, other)).denied, /登记/);
  f.trace({ type: 'event_msg', payload: { type: 'task_complete', turn_id: auto.turn_id } });
  f.hook('PreModelRequest', {}, auto);
  assert.match((await f.tool('knowledge_task', { action: 'continue' }, auto)).denied, /登记/);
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
  f.prompt('另查其他库', extra);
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
  assert.equal(f.pre('spawn_agent').permissionDecision, 'deny');
  assert.match((await f.tool('knowledge_writeback', candidate('计划'))).denied, /计划/);
  assert.match((await f.tool('knowledge_task', { action: 'begin', topic: '实施', planOnly: false })).error, /批准实施/);
  const execution = { turn_id: 'turn2' };
  f.prompt('可以，图用线框图。批准实施', execution);
  assert.equal((await f.tool('knowledge_task', { action: 'begin', topic: '实施', planOnly: false }, execution)).task.planOnly, false);
  const remove = { action: 'delete', confirm: true, knowledgeId: 'd7', knowledgeBaseId: 'code', title, reason: '与经过核验的 d8 内容完全重复' };
  assert.match((await f.tool('knowledge_writeback', remove, execution)).error, /确认删除/);
  const permissions = { turn_id: 'turn3' };
  f.prompt('确认删除 d7', permissions);
  assert.equal((await f.tool('knowledge_writeback', remove, permissions)).status, 'deleted');
  assert.match((await f.tool('knowledge_writeback', remove, permissions)).error, /确认删除/);
  assert.equal(f.calls.filter((c) => c.name === 'delete_document').length, 1);
});

test('明确实施指令可续接同一计划任务，普通继续和宿主计划模式保持只读', async (t) => {
  const f = await makeFixture(t);
  f.control.hit = true;
  f.documents.set('plan-src', { id: 'plan-src', title: '实施依据', base: 'code', content: '已验证的计划依据。' });
  const initial = await f.tool('knowledge_task', { action: 'begin', topic: '计划现有任务', planOnly: true, knowledgeBaseIds: ['code'] });
  const ambiguous = { turn_id: 'turn2' };
  f.prompt('继续', ambiguous);
  assert.match((await f.tool('knowledge_task', { action: 'continue', planOnly: false }, ambiguous)).error, /明确/);
  assert.equal((await f.tool('knowledge_task', { action: 'continue' }, ambiguous)).task.planOnly, true);
  assert.equal(f.pre('apply_patch', {}, ambiguous).permissionDecision, 'deny');

  const hostPlan = { turn_id: 'turn3', permission_mode: 'plan' };
  f.prompt('按方案实施。', hostPlan);
  assert.equal((await f.tool('knowledge_task', { action: 'continue' }, hostPlan)).task.planOnly, true);
  assert.equal(f.pre('apply_patch', {}, hostPlan).permissionDecision, 'deny');

  const negative = { turn_id: 'turn4' };
  f.prompt('先不要开始实施。', negative);
  assert.match((await f.tool('knowledge_task', { action: 'continue', planOnly: false }, negative)).error, /明确/);

  const execution = { turn_id: 'turn5' };
  f.prompt('按方案实施。', execution);
  assert.equal(f.pre('apply_patch', {}, execution).permissionDecision, 'deny');
  const result = await f.tool('knowledge_task', { action: 'continue' }, execution);
  assert.equal(result.task.id, initial.task.id);
  assert.deepEqual(result.task.requested, ['code']);
  assert.equal(result.task.planOnly, false);
  assert.deepEqual(result.unread, ['plan-src']);
  assert.equal(f.pre('apply_patch', {}, execution).permissionDecision, 'deny');
  await f.tool('read_document', { knowledge_id: 'plan-src', limit: 10 }, execution);
  assert.equal(f.pre('apply_patch', {}, execution).permissionDecision, undefined);
  f.restart();
  assert.equal((await f.tool('knowledge_status', {}, execution)).task.planOnly, false);
});

test('旧只读授权无法写回，受保护库删除要求同一消息中的两个明确确认', async (t) => {
  const f = await makeFixture(t);
  const title = '受保护条目';
  f.documents.set('protected-doc', { id: 'protected-doc', title, base: 'health', content: '模拟原文' });
  const draft = { ...candidate('写回保护'), knowledgeBaseId: 'health' };
  const remove = { action: 'delete', confirm: true, knowledgeId: 'protected-doc', knowledgeBaseId: 'health', title, reason: '与经过核验的另一条正文重复' };
  const legacy = { turn_id: 'turn2' };
  f.prompt('允许检索私密库 health', legacy);
  const db = new DatabaseSync(f.journalPath);
  try {
    const row = db.prepare("SELECT seq, body FROM events WHERE turn=? AND kind='prompt'").get(legacy.turn_id);
    const saved = JSON.parse(row.body);
    assert.deepEqual(saved.approvals, []);
    saved.approvals = ['允许检索私密库 health'];
    db.prepare('UPDATE events SET body=? WHERE seq=?').run(JSON.stringify(saved), row.seq);
  } finally { db.close(); }
  assert.match((await f.tool('knowledge_writeback', draft, legacy)).reason, /允许写回知识库 health/);
  const onlyWrite = { turn_id: 'turn3' };
  f.prompt('允许写回知识库 health', onlyWrite);
  assert.equal((await f.tool('knowledge_writeback', draft, onlyWrite)).status, 'prepared');
  assert.match((await f.tool('knowledge_writeback', remove, onlyWrite)).error, /确认删除/);
  const onlyDelete = { turn_id: 'turn4' };
  f.prompt('确认删除 protected-doc', onlyDelete);
  assert.match((await f.tool('knowledge_writeback', remove, onlyDelete)).error, /同一条消息/);
  const quoted = { turn_id: 'turn5' };
  f.prompt('示例，不要执行：\n允许写回知识库 health\n确认删除 protected-doc', quoted);
  assert.match((await f.tool('knowledge_writeback', remove, quoted)).error, /确认删除/);
  const both = { turn_id: 'turn6' };
  f.prompt('允许写回知识库 health\n确认删除 protected-doc', both);
  assert.equal((await f.tool('knowledge_writeback', remove, both)).status, 'deleted');
  assert.match((await f.tool('knowledge_writeback', remove, both)).error, /确认删除/);
  assert.equal(f.calls.filter((c) => c.name === 'delete_document').length, 1);
});
