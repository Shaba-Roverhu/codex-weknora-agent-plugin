import { randomUUID } from 'node:crypto';
import { hash } from './journal.mjs';
import { scope, projectAt, canUseEntry, recordDiscovered } from './retrieval.mjs';
import { arrayOf, editableDocument, findTitles } from './weknora.mjs';

const normalized = (text) => text.replace(/\s+/gu, '');
const credential = /-----BEGIN [\w ]*PRIVATE KEY-----|\b(?:sk-(?:proj-)?[\w-]{20,}|gh[pousr]_[\w]{20,}|AKIA[A-Z0-9]{16})\b|\b(?:api[_ -]?key|authorization|password|secret|token)\s*[:=]\s*["']?(?:Bearer\s+)?[\w+/.=-]{12,}/i;
const rawBody = (doc) => doc.document?.content ?? doc.document?.metadata?.content;
const isManual = (doc) => doc.document?.source === 'manual' && ['manual', 'markdown', 'md', 'text'].includes(doc.document?.file_type);
const titleOf = (doc) => doc.knowledge_title ?? doc.document?.title;

async function writeBase(call, state, context, requested, deleting) {
  const [base] = await scope(call, [requested]);
  const protectedBase = base.private === true || /私密|凭证|个人健康|\bprivate\b|\bsecrets\b/i.test(`${base.name} ${base.description || ''}`);
  const approvals = state.prompts.get(context.turn) || [];
  const grant = `允许写回知识库 ${base.id}`;
  if (protectedBase && !approvals.includes(grant)) {
    throw new Error(deleting ? `删除受保护库中的条目需要用户在同一条消息中分别写一行「${grant}」和「确认删除 ${deleting}」。`
      : `写回知识库「${base.name}」需要本回合的明确授权。请用户回复「${grant}」。`);
  }
  return base;
}

async function readBack(call, id, base, expectedTitle, expected) {
  let doc = await call('read_document', { knowledge_id: id, limit: 20 });
  const metadata = doc.document;
  if (doc.knowledge_id !== id || doc.knowledge_base_id !== base || titleOf(doc) !== expectedTitle) {
    throw new Error('写回读回时条目身份、标题或归属库不一致。');
  }
  const raw = rawBody(doc);
  if (typeof raw === 'string') return { verified: raw === expected, metadata };
  const chunks = [];
  let offset = 0;
  for (let page = 0; page < 15; page++) {
    if (doc.knowledge_id !== id || doc.knowledge_base_id !== base || doc.document?.updated_at !== metadata?.updated_at) break;
    chunks.push(...arrayOf(doc, 'chunks'));
    if (doc.next_offset == null) {
      if (!chunks.length || chunks.length !== doc.total_chunks) break;
      let text = '';
      let end = 0;
      let previous;
      for (const chunk of chunks) {
        if (typeof chunk.content !== 'string' || !Number.isInteger(chunk.start_at) || !Number.isInteger(chunk.end_at)) return { verified: false, metadata };
        const characters = Array.from(chunk.content);
        const overlap = end - chunk.start_at;
        if (overlap < 0 || chunk.end_at - chunk.start_at !== characters.length || overlap >= characters.length ||
            (overlap && previous?.slice(-overlap).join('') !== characters.slice(0, overlap).join(''))) return { verified: false, metadata };
        text += characters.slice(overlap).join('');
        previous = characters;
        end = chunk.end_at;
      }
      return { verified: normalized(text) === normalized(expected), metadata };
    }
    if (!Number.isInteger(doc.next_offset) || doc.next_offset <= offset) break;
    offset = doc.next_offset;
    doc = await call('read_document', { knowledge_id: id, offset, limit: 20 });
  }
  return { verified: false, metadata };
}

function publicEntry(entry) {
  const { id, title, status, baseName, knowledgeId, operation, searchable, reason, candidates } = entry;
  return { entryId: id, title, status, knowledgeBase: baseName, knowledge_id: knowledgeId, operation, searchable, reason, candidates };
}

async function prepare({ journal, context, state, call }, args) {
  const project = projectAt(context.cwd);
  const title = args.title.trim();
  const segments = title.split('/');
  const type = args.kind || 'project';
  const validTitle = segments.every((item) => item.trim()) && ({
    project: segments.length === 3 && segments[0] === project.name,
    index: title === `${project.name}/项目索引`,
    general: segments.length === 3 && segments[0] === '通用开发',
    professional: segments.length === 2,
  })[type];
  if (!validTitle) throw new Error(`条目标题须符合 ${type} 分类的路径规则。当前项目名为 ${project.name}。`);
  const candidate = [`## 结论\n\n${args.content.trim()}`, `## 适用范围\n\n${args.scope.trim()}`,
    `## 证据与操作\n\n${args.evidence.map((line) => `- ${line}`).join('\n')}`, `## 来源\n\n${args.sources.map((line) => `- ${line}`).join('\n')}`,
    `## 局限\n\n${args.limitations.trim()}`].join('\n\n');
  if (credential.test(`${title}\n${candidate}`)) throw new Error('候选包含疑似凭据，移除凭据后再准备写回。');
  const requested = args.knowledgeBaseId || '代码知识库';
  const requestHash = hash(JSON.stringify([title, candidate, requested, args.existingId, args.correctionOf]));
  const prior = [...state.entries.values()].find((entry) => entry.requestHash === requestHash && entry.taskId === state.task?.id);
  if (prior && !['unprepared', 'blocked'].includes(prior.status)) return publicEntry(prior);
  const draft = { id: prior?.id || randomUUID(), project, taskId: state.task?.id, requestHash, title, baseName: requested,
    status: 'unprepared', request: args };
  let base;
  let titles;
  let matches;
  try {
    base = await writeBase(call, state, context, requested);
    [titles, matches] = await Promise.all([
      findTitles(call, base.id, title),
      call('search_knowledge', { query: `${title} ${args.content.trim().slice(0, 300)}`, knowledge_base_ids: [base.id], mode: 'hybrid', limit: 5 }),
    ]);
  } catch (error) {
    Object.assign(draft, { reason: `查重未完成，重新 prepare 后再提交。${error.message}` });
    journal.add(context, 'entry', draft);
    return publicEntry(draft);
  }
  const baseId = base.id;
  const exact = titles.filter((row) => row.title === title);
  const related = arrayOf(matches, 'results').filter((row) => row.knowledge_base_id === baseId);
  if (exact.length > 1) throw new Error('目标库已有多篇同名条目，请核对冲突后再提交。');
  const targetId = args.existingId || exact[0]?.id;
  if (args.existingId && exact[0] && exact[0].id !== args.existingId) throw new Error('同名条目与指定更新条目冲突。');
  const candidates = [...new Map(related.map((row) => [row.knowledge_id, { knowledge_id: row.knowledge_id, title: row.knowledge_title }])).values()];
  recordDiscovered(journal, context, [...titles, ...related], baseId);
  const found = new Set([...titles.map((row) => row.id), ...related.map((row) => row.knowledge_id),
    ...[...state.documents].filter(([, kb]) => kb === baseId).map(([id]) => id)]);
  const correctionId = args.correctionOf;
  if (correctionId && (targetId === correctionId || !found.has(correctionId))) throw new Error('修正条目需要独立标题，并先在目标库核对原条目 ID。');
  const qualification = correctionId ? `\n\n修正条目 knowledge_id：${correctionId}。` : '';
  const signature = hash(`${baseId}\n${title}\n${candidate}${qualification}`);
  const existing = [...state.entries.values()].find((entry) => entry.signature === signature && entry.taskId === state.task?.id);
  if (existing && existing.status !== 'blocked') return publicEntry(existing);
  const entry = { id: existing?.id || draft.id, project, taskId: state.task?.id, requestHash, baseId, baseName: base.name, title,
    targetId, signature, status: 'prepared', candidates, operation: targetId ? 'update' : 'add' };
  const block = (reason) => {
    const blocked = { ...entry, status: 'blocked', reason, request: args };
    journal.add(context, 'entry', blocked);
    return publicEntry(blocked);
  };
  let prefix = `# ${title}`;
  let baseline;
  if (targetId) {
    if (!found.has(targetId)) throw new Error('指定条目未在目标库查重结果或已读资料中找到。');
    const doc = await editableDocument(call, targetId, baseId);
    if (!isManual(doc)) throw new Error('原条目是导入文档。请使用独立标题和 correctionOf 创建修正条目。');
    let raw = rawBody(doc);
    let verifiedLocally = false;
    if (typeof raw !== 'string') {
      const previous = journal.verified(baseId, targetId);
      if (!previous || !doc.document?.updated_at || previous.sourceUpdatedAt !== doc.document.updated_at) {
        return block('原条目没有可验证的完整 Markdown。待取得原文后重新 prepare。');
      }
      if (!(await readBack(call, targetId, baseId, titleOf(doc), previous.body)).verified) throw new Error('上次写回正文与当前原文不一致，请核对冲突。');
      raw = previous.body;
      verifiedLocally = true;
    }
    if (credential.test(raw)) throw new Error('原条目含疑似凭据，无法自动重写。');
    baseline = { hash: hash(raw), updatedAt: doc.document?.updated_at, title: titleOf(doc), body: verifiedLocally ? raw : undefined };
    prefix = raw;
  }
  const marker = `<!-- ptc-weknora:${signature} -->`;
  const body = prefix.includes(marker) ? prefix : `${prefix}\n\n${candidate}${qualification}\n\n${marker}`;
  Object.assign(entry, { body, baseline });
  journal.add(context, 'entry', entry);
  return publicEntry(entry);
}

async function commit(runtime, args) {
  const { journal, context, state, call } = runtime;
  const entry = state.entries.get(args.entryId);
  if (!entry || !canUseEntry(entry, context)) throw new Error('待办不在当前会话和项目范围内。');
  if (entry.taskId && entry.taskId !== state.task?.id) throw new Error('请先用 continue 恢复生成待办的知识任务。');
  if (['unprepared', 'blocked', 'deleted'].includes(entry.status)) return publicEntry(entry);
  await writeBase(call, state, context, entry.baseId);
  const put = (fields) => {
    Object.assign(entry, fields);
    journal.add(context, 'entry', entry);
  };
  return journal.lock(`write:${entry.baseId}`, async () => {
    if (!entry.taskId) put({ taskId: state.task.id });
    try {
      const matches = (await findTitles(call, entry.baseId, entry.title)).filter((row) => row.title === entry.title);
      if (entry.operation === 'delete') {
        if (!matches.some((row) => row.id === entry.knowledgeId)) put({ status: 'deleted', reason: undefined });
        return publicEntry(entry);
      }
      if (matches.length > 1) throw new Error('查得多个同名条目，保持待办并人工核对。');
      const listed = matches[0]?.id;
      let id = entry.knowledgeId || entry.targetId || listed;
      if (listed && id !== listed) throw new Error('待办与同名条目的身份冲突。');
      if (id) {
        const found = await editableDocument(call, id, entry.baseId);
        const value = titleOf(found) === entry.title ? await readBack(call, id, entry.baseId, entry.title, entry.body) : { verified: false };
        if (value.verified) {
          put({ knowledgeId: id, status: 'verified', sourceUpdatedAt: value.metadata?.updated_at, reason: undefined,
            operation: entry.status === 'prepared' ? 'unchanged' : entry.operation });
        } else if (entry.status !== 'prepared' || !entry.targetId) {
          throw new Error('已尝试提交或有新同名条目，正文暂未确认，保留待办以便继续读回对账。');
        } else {
          const { baseline } = entry;
          const raw = rawBody(found);
          const matchesBaseline = typeof raw === 'string' ? hash(raw) === baseline.hash : baseline.body &&
            (await readBack(call, id, entry.baseId, baseline.title, baseline.body)).verified;
          if (!isManual(found) || found.document?.updated_at !== baseline.updatedAt || !matchesBaseline) throw new Error('原文在准备后发生变化，未覆盖。');
        }
      } else if (entry.status !== 'prepared') {
        throw new Error('上次写入结果未确定且当前未找到条目，保留待办以避免重复提交。');
      }
      if (entry.status === 'prepared') {
        put({ status: 'attempting', knowledgeId: id, reason: '远端结果待确认' });
        const response = await (id ? call('update_document', { knowledge_id: id, title: entry.title, content: entry.body, publish: true })
          : call('add_document', { knowledge_base_id: entry.baseId, title: entry.title, content: entry.body, publish: true }));
        id ||= response.knowledge_id || response.id || response.document?.id;
        put({ status: 'submitted', knowledgeId: id });
        if (!id) throw new Error('已提交但返回未提供条目 ID，后续按标题对账。');
        const verified = await readBack(call, id, entry.baseId, entry.title, entry.body);
        if (!verified.verified) throw new Error('已提交，正文读回尚未核对通过，待索引处理后再对账。');
        put({ status: 'verified', sourceUpdatedAt: verified.metadata?.updated_at, reason: undefined });
      }
      if (!entry.searchable) {
        const indexed = await call('search_knowledge', { query: entry.title, knowledge_base_ids: [entry.baseId], knowledge_ids: [id], limit: 3 });
        if (arrayOf(indexed, 'results').some((row) => row.knowledge_id === id && row.knowledge_base_id === entry.baseId)) put({ searchable: true });
      }
    } catch (error) {
      put({ reason: error.message });
    }
    return { ...publicEntry(entry), message: entry.searchable ? '已读回并确认可检索。'
      : ['submitted', 'verified'].includes(entry.status) ? '已提交，尚未确认可检索。' : '写回待处理。' };
  });
}

async function remove({ journal, context, state, call }, args) {
  const key = `确认删除 ${args.knowledgeId}`;
  if (args.confirm !== true || !(state.prompts.get(context.turn) || []).includes(key) || state.approvalsUsed.has(`${context.turn}:${key}`)) {
    throw new Error('请先向用户列出标题、ID 和可核对理由，得到用户本回合回复「确认删除 <ID>」后传 confirm=true。');
  }
  const base = await writeBase(call, state, context, args.knowledgeBaseId, args.knowledgeId);
  const match = (await findTitles(call, base.id, args.title)).find((row) => row.id === args.knowledgeId && row.title === args.title);
  if (!match) throw new Error('未在已授权目标库核对到指定标题与 ID。');
  return journal.lock(`write:${base.id}`, async () => {
    const entry = { id: randomUUID(), taskId: state.task?.id, title: args.title, baseName: base.name, baseId: base.id,
      knowledgeId: args.knowledgeId, project: projectAt(context.cwd), operation: 'delete', status: 'delete_attempting', reason: args.reason };
    journal.add(context, 'approval_used', { key });
    journal.add(context, 'entry', entry);
    try {
      await call('delete_document', { knowledge_id: args.knowledgeId });
      if ((await findTitles(call, base.id, args.title)).some((row) => row.id === args.knowledgeId)) throw new Error('删除回包成功，仍可查到条目。');
      entry.status = 'deleted';
    } catch (error) { entry.reason = `${args.reason}。删除结果待核对。${error.message}`; }
    journal.add(context, 'entry', entry);
    return publicEntry(entry);
  });
}

export function writeback(runtime, args) {
  const { context, state } = runtime;
  if (context.role !== 'main' || context.plan || state.task?.planOnly) throw new Error('知识写回只允许执行模式下的主智能体调用。');
  if (args.action === 'prepare') return prepare(runtime, args);
  if (args.action === 'delete') return remove(runtime, args);
  if (state.readyTurn !== context.turn || !['hit', 'no_hit'].includes(state.retrieval)) throw new Error('提交前须完成本回合检索及原文核对。');
  return commit(runtime, args);
}

export { publicEntry };
