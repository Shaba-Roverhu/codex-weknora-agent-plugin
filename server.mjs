import { createInterface } from 'node:readline';
import { connect } from './lib/weknora.mjs';
import { openJournal } from './lib/journal.mjs';
import { journalState, retrieve, proxyRead, canUseEntry } from './lib/retrieval.mjs';
import { publicEntry, writeback } from './lib/writeback.mjs';

const string = { type: 'string', minLength: 1 };
const strings = { type: 'array', minItems: 1, maxItems: 100, items: string };
const bool = { type: 'boolean' };
const integer = (maximum, minimum = 1) => ({ type: 'integer', minimum, maximum });
const pick = (...values) => ({ type: 'string', enum: values });
const tools = new Map();

function tool(name, description, properties, required = [], readOnlyHint = true) {
  tools.set(name, { name, description, inputSchema: { type: 'object', properties, required, additionalProperties: false },
    annotations: { readOnlyHint, destructiveHint: !readOnlyHint, openWorldHint: true } });
}

tool('knowledge_task', 'PTC 流程。begin 默认检索全部可访问库。用户只要规划或只读审阅时才指定 planOnly；用户要求的报告、改动或验证属于执行。continue 恢复任务并重试失败索引；已有明确实施授权且退出宿主计划模式时，可续接同一计划进入执行。begin 或 continue 可限定知识库。supplement 默认沿用任务范围，exact=true 用 grep。按 unread 读原文。finish 传 outcome 和 reason。', {
  action: pick('begin', 'continue', 'supplement', 'finish'), topic: string, taskId: string, planOnly: bool,
  knowledgeBaseIds: strings, exact: bool, offline: bool, outcome: pick('complete', 'none', 'pending'), reason: string,
}, ['action']);
tool('knowledge_status', '查看当前任务、待校验的新任务、检索覆盖、待重试索引、待读和当前不可访问的原文、写回状态。', {});
tool('knowledge_writeback', '主智能体写回。prepare 传标题、候选正文、范围、证据、来源和局限，查重并生成 entryId。commit 传 entryId 提交或读回对账。delete 须用户确认指定 ID，再传目标库、ID、标题、理由与 confirm=true。', {
  action: pick('prepare', 'commit', 'delete'), kind: pick('project', 'index', 'general', 'professional'), title: string,
  content: string, scope: string, evidence: strings, sources: strings, limitations: string, knowledgeBaseId: string,
  existingId: string, correctionOf: string, entryId: string, knowledgeId: string, reason: string, confirm: bool,
}, ['action'], false);
tool('list_knowledge_bases', '列出当前 WeKnora 连接可访问的全部知识库。', {});
tool('list_documents', '按知识库、可选标题子串分页查找文档，返回可供 read_document 使用的 ID。', {
  knowledge_base_id: string, keyword: string, page: integer(1_000_000), page_size: integer(100),
}, ['knowledge_base_id']);
tool('search_knowledge', '按自然语言问题查找 WeKnora 线索，再用 read_document 核实。默认检索连接可访问的全部知识库。', {
  query: string, knowledge_base_ids: strings, knowledge_ids: strings, limit: integer(30), mode: pick('hybrid', 'semantic', 'keyword'),
}, ['query']);
tool('grep_chunks', '按精确型号、标识符、错误码或 POSIX 正则查 WeKnora。', { query: string, knowledge_base_ids: strings, limit: integer(30) }, ['query']);
tool('read_document', '按已在本会话授权范围内发现的 knowledge_id 读原文。next_offset 有值时继续翻页。流程要求读全文时省略 query。', {
  knowledge_id: string, offset: integer(1_000_000, 0), limit: integer(100), query: string,
}, ['knowledge_id']);
tool('ask', 'WeKnora 带引用综述，作为线索。用 read_document 核实原文。', { question: string, knowledge_base_ids: strings, session_id: string }, ['question']);
tool('wiki_index', '浏览指定知识库的 Wiki 索引。', { knowledge_base_id: string, limit: integer(200) }, ['knowledge_base_id']);
tool('wiki_search', '搜索已授权 WeKnora Wiki。', { query: string, knowledge_base_ids: strings, limit: integer(50), regex: bool }, ['query']);
tool('wiki_read_page', '读取指定已授权知识库的 Wiki 页面。', { slug: string, knowledge_base_id: string }, ['slug', 'knowledge_base_id']);

const mandatory = {
  begin: ['topic'], supplement: ['topic'], finish: ['outcome', 'reason'],
  prepare: ['title', 'content', 'scope', 'evidence', 'sources', 'limitations'], commit: ['entryId'],
  delete: ['knowledgeId', 'knowledgeBaseId', 'title', 'reason', 'confirm'],
};

function validate(args, schema) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error('参数必须是 JSON 对象。');
  const fieldValid = (value, spec) => {
    if (!spec || spec.enum && !spec.enum.includes(value)) return false;
    if (spec.type === 'boolean') return typeof value === 'boolean';
    if (spec.type === 'string') return typeof value === 'string' && value.trim() && value.length <= 60_000;
    if (spec.type === 'integer') return Number.isInteger(value) && value >= spec.minimum && value <= spec.maximum;
    if (spec.type === 'array') return Array.isArray(value) && value.length >= spec.minItems && value.length <= spec.maxItems && value.every((item) => fieldValid(item, spec.items));
    return false;
  };
  for (const [key, value] of Object.entries(args)) {
    if (!Object.hasOwn(schema.properties, key) || !fieldValid(value, schema.properties[key])) throw new Error(`参数 ${key} 不符合工具定义。`);
  }
  for (const key of [...schema.required, ...(mandatory[args.action] || [])]) {
    if (!Object.hasOwn(args, key)) throw new Error(`此操作需要参数 ${key}。`);
  }
}

function status(state, context) {
  const entries = [...state.entries.values()];
  const pending = entries.filter((entry) => !['verified', 'deleted'].includes(entry.status));
  return { task: state.task || null, ready: state.readyTurn === context.turn, retrieval: state.retrieval, coverage: state.coverage,
    unread: state.unread, inaccessibleDocuments: state.inaccessibleDocuments, indexFailures: state.indexFailures, pendingActivation: state.pendingActivation,
    finish: state.finish || null, pending: pending.map((entry) => ({ ...publicEntry(entry), taskId: entry.taskId })),
    committed: entries.filter((entry) => ['verified', 'deleted'].includes(entry.status)).map(publicEntry) };
}

function finish({ journal, context, state }, args) {
  const task = state.task;
  if (!task) throw new Error('先 begin 再结账。');
  const entries = [...state.entries.values()].filter((entry) => entry.taskId === task.id || !entry.taskId && canUseEntry(entry, context));
  const pending = entries.filter((entry) => !['verified', 'deleted'].includes(entry.status));
  const committed = entries.filter((entry) => ['verified', 'deleted'].includes(entry.status));
  if (args.outcome !== 'pending' && (pending.length || state.readyTurn !== context.turn)) throw new Error('检索或写回存在未完成项，请结账为 pending。');
  const changes = committed.some((entry) => entry.operation !== 'unchanged');
  if (args.outcome === 'complete' && !changes) throw new Error('无已核对的写入。没有可复用结论时结账为 none。');
  if (args.outcome === 'none' && changes) throw new Error('已写回条目，请结账为 complete。');
  const result = { taskId: task.id, turn: context.turn, outcome: args.outcome, reason: args.reason, retrieval: state.retrieval,
    pending: pending.map(publicEntry), committed: committed.map(publicEntry) };
  journal.add(context, 'finish', result);
  return result;
}

async function invoke(journal, name, input) {
  const definition = tools.get(name);
  if (!definition) throw new Error('未知工具。');
  const { _ptcPermit, ...args } = input || {};
  validate(args, definition.inputSchema);
  if (typeof _ptcPermit !== 'string') throw new Error('未收到门禁凭证。请在受信任的 Codex 插件会话中使用。');
  const context = journal.claim(_ptcPermit, name, args);
  return journal.lock(`session:${context.session}`, () => {
    const state = journalState(journal, context);
    if (context.role === 'main' && state.latestMainTurn !== context.turn) throw new Error('该工具凭证不属于当前主智能体回合。');
    if (name === 'knowledge_status') return status(state, context);
    let client;
    const call = (name, args) => (client ||= connect())(name, args);
    const runtime = { journal, context, state, call };
    if (name === 'knowledge_task') {
      if (context.role !== 'main') throw new Error('任务流程由主智能体负责。');
      if (state.goalTurns.has(context.turn) && !state.prompts.has(context.turn)) {
        if (args.action === 'begin' || args.taskId && args.taskId !== state.task?.id) throw new Error('Goal 自动回合只能续接当前任务。');
        if (args.knowledgeBaseIds !== undefined) throw new Error('Goal 自动回合沿用已选检索范围。');
        if (args.action === 'continue') return retrieve(runtime, { ...args, taskId: state.task.id });
      }
      return args.action === 'finish' ? finish(runtime, args) : retrieve(runtime, args);
    }
    return name === 'knowledge_writeback' ? writeback(runtime, args) : proxyRead(runtime, name, args);
  });
}

const write = (payload) => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...payload })}\n`);
const versions = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
let journal;
for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
  let message;
  try { message = JSON.parse(line); }
  catch { write({ id: null, error: { code: -32700, message: 'Invalid JSON' } }); continue; }
  if (!message || !Object.hasOwn(message, 'id')) continue;
  const { id, method, params } = message;
  if (method === 'initialize') {
    write({ id, result: { protocolVersion: versions.includes(params?.protocolVersion) ? params.protocolVersion : versions[0],
      capabilities: { tools: {} }, serverInfo: { name: 'ptc-weknora', version: '0.1.3' } } });
  } else if (method === 'tools/list') {
    write({ id, result: { tools: [...tools.values()] } });
  } else if (method === 'tools/call') {
    try {
      const result = await invoke(journal ||= openJournal(), params?.name, params?.arguments);
      write({ id, result: { content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result } });
    } catch (error) {
      write({ id, result: { isError: true, content: [{ type: 'text', text: error.message }] } });
    }
  } else if (method === 'ping') write({ id, result: {} });
  else write({ id, error: { code: -32601, message: 'Method not found' } });
}
journal?.close();
