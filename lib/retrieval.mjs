import { existsSync, realpathSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { arrayOf, findTitles } from './weknora.mjs';
import { projectState } from './journal.mjs';

export function projectAt(cwd) {
  const start = realpathSync(cwd);
  for (let path = start; ; path = dirname(path)) {
    if (['.git', '.codex-plugin/plugin.json', 'plugin.json', 'package.json', 'pyproject.toml', 'Cargo.toml'].some((name) => existsSync(join(path, name)))) {
      return { root: path, name: basename(path) };
    }
    if (dirname(path) === path) return { root: start, name: basename(start) || 'workspace' };
  }
}

const privateBase = (base) => base.private === true || /私密|凭证|个人健康|\bprivate\b|\bsecrets\b/i.test(`${base.name} ${base.description || ''}`);

export async function scope(call, state, context, requested, explicitPrivate = false) {
  const all = arrayOf(await call('list_knowledge_bases'), 'knowledge_bases');
  const allowed = all.filter((base) => !privateBase(base) || (explicitPrivate || requested?.length) &&
    (state.prompts.get(context.turn) || []).includes(`允许检索私密库 ${base.id}`));
  if (requested === undefined) return allowed;
  if (!Array.isArray(requested) || !requested.length) throw new Error('指定知识库时请提供非空列表。');
  return [...new Set(requested.map((name) => {
    const match = allowed.filter((base) => base.id === name || base.name === name);
    if (match.length !== 1) throw new Error('目标知识库不可访问、名称不唯一或缺少本回合私密访问授权。');
    return match[0];
  }))];
}

export function recordDiscovered(journal, context, rows, fallback) {
  const docs = rows.flatMap((row) => {
    const id = row.knowledge_id || row.id;
    const baseId = row.knowledge_base_id || fallback;
    return id && baseId ? [{ id, baseId }] : [];
  });
  if (docs.length) journal.add(context, 'discovered', docs);
}

export async function retrieve({ journal, context, state, call }, args) {
  const action = args.action;
  const project = projectAt(context.cwd);
  let task = state.task;
  if (args.taskId && args.taskId !== task?.id) {
    const previous = state.tasks.get(args.taskId);
    if (action !== 'continue' || !previous || previous.project.root !== project.root) throw new Error('指定的任务不在当前会话与项目内。');
    if (context.plan || task?.planOnly && !previous.planOnly && !(state.prompts.get(context.turn) || []).includes('批准实施')) {
      throw new Error('恢复执行任务需要先退出计划模式并由用户批准实施。');
    }
    journal.add(context, 'resume', previous);
    state = journalState(journal, context);
    task = state.task;
  }
  const planOnly = context.plan || (args.planOnly ?? task?.planOnly ?? false);
  const approvals = state.prompts.get(context.turn) || [];
  if (task?.planOnly && !planOnly && !approvals.includes('批准实施')) throw new Error('计划模式切换到执行需要用户明确回复「批准实施」。');
  if (action !== 'begin' && (!task || task.project.root !== project.root)) throw new Error('当前工作区需要先 begin。');
  if (action === 'begin') {
    task = { id: randomUUID(), project, topic: args.topic, planOnly, requested: args.knowledgeBaseIds };
    journal.add(context, 'begin', task);
    state = { ...state, coverage: [], retrieval: 'pending', unread: [] };
  } else if (task.planOnly !== planOnly || args.planOnly !== undefined && action !== 'continue') {
    throw new Error('按当前计划模式继续，批准实施后用 begin(planOnly=false) 开始执行。');
  }
  if (args.offline && (action !== 'continue' || !approvals.includes('同意离线继续') || state.retrieval !== 'failed')) {
    throw new Error('离线继续需要一次真实的检索失败，以及用户本回合明确回复「同意离线继续」。');
  }
  if (args.offline) {
    journal.add(context, 'coverage', { taskId: task.id, status: 'offline', ids: [], reason: state.coverage.at(-1)?.reason });
    journal.add(context, 'ack', { taskId: task.id });
    return { task, retrieval: 'offline', message: '已获离线继续授权。成果须说明知识覆盖限制，本回合不写库。' };
  }
  if (action === 'continue' && args.knowledgeBaseIds === undefined && ['reading', 'hit', 'no_hit', 'offline'].includes(state.retrieval) &&
      !state.coverage.some((item) => item.private && !item.privateIds.every((id) => approvals.includes(`允许检索私密库 ${id}`)))) {
    if (!state.unread.length || state.retrieval === 'offline') journal.add(context, 'ack', { taskId: task.id });
    else journal.add(context, 'reading_turn', { taskId: task.id });
    return { task, retrieval: state.retrieval, reused: true, coverage: state.coverage, unread: state.unread };
  }
  journal.add(context, 'retrieve', { taskId: task.id });
  const topic = args.topic || task.topic;
  try {
    const requested = args.knowledgeBaseIds || task.requested;
    const available = await scope(call, state, context, undefined, true);
    const bases = requested ? await scope(call, state, context, requested) : (available.some((base) => base.name === '代码知识库')
      ? available.filter((base) => base.name === '代码知识库') : available);
    const baseIds = bases.map((base) => base.id);
    if (!baseIds.length) throw new Error('没有可用于当前任务的知识库。');
    const queries = action === 'supplement' ? [{ query: topic, exact: args.exact === true }] : [
      { query: `${project.name} 项目如何处理「${topic}」？`, exact: false },
      { query: `通用知识：${topic}`, exact: false },
    ];
    const results = await Promise.all([
      ...queries.map(async ({ query, exact }) => arrayOf(await call(exact ? 'grep_chunks' : 'search_knowledge', {
        query, ...(exact ? {} : { mode: 'hybrid' }), knowledge_base_ids: baseIds, limit: 3,
      }), 'results')),
      ...(action === 'supplement' ? [] : [Promise.all(baseIds.map(async (id) => (await findTitles(call, id, `${project.name}/项目索引`))
        .filter((doc) => doc.title === `${project.name}/项目索引`).map((doc) => ({ ...doc, knowledge_base_id: id })))).then((rows) => rows.flat())]),
    ]);
    const hits = [...new Map(results.flat().map((row) => {
      const id = row.knowledge_id || row.id;
      return [id, { knowledge_id: id, title: row.knowledge_title || row.title, knowledge_base_id: row.knowledge_base_id }];
    })).values()].filter((hit) => hit.knowledge_id && baseIds.includes(hit.knowledge_base_id));
    recordDiscovered(journal, context, hits);
    const coverage = { taskId: task.id, action, topic, queries, status: 'searched', baseIds,
      private: bases.some(privateBase), privateIds: bases.filter(privateBase).map((base) => base.id), ids: hits.map((hit) => hit.knowledge_id), hits };
    journal.add(context, 'coverage', coverage);
    const next = journalState(journal, context);
    journal.add(context, next.unread.length ? 'reading_turn' : 'ack', { taskId: task.id });
    return { task, availableBases: available.map(({ id, name }) => ({ id, name })), coverage, retrieval: next.retrieval, unread: next.unread };
  } catch (error) {
    journal.add(context, 'coverage', { taskId: task.id, action, topic, status: 'failed', reason: error.message });
    return { task, retrieval: 'failed', reason: error.message, message: '检索失败。询问用户是否「同意离线继续」，或修复连接后重试。' };
  }
}

export const journalState = (journal, context) => projectState(journal.events(context.session));

const plural = new Set(['search_knowledge', 'grep_chunks', 'ask', 'wiki_search']);

export async function proxyRead({ journal, context, state, call }, name, args) {
  if (name === 'list_knowledge_bases') return { knowledge_bases: await scope(call, state, context, undefined, true) };
  if (name === 'read_document') {
    const known = state.documents.get(args.knowledge_id);
    if (!known) throw new Error('先通过 PTC 的 search_knowledge 或 list_documents 在已授权库中确认文档 ID。');
    const task = state.task;
    const required = task && state.readingTurn === context.turn && !args.query && state.retrieval === 'reading' && state.unread.includes(args.knowledge_id);
    try {
      await scope(call, state, context, [known]);
      const doc = await call(name, args);
      if (doc.knowledge_id !== args.knowledge_id || doc.knowledge_base_id !== known) throw new Error('WeKnora 回包中的文档身份不匹配。');
      if (!required) return doc;
      const key = `${task.id}:${args.knowledge_id}`;
      if ((args.offset || 0) === (state.pages.get(key) || 0)) {
        if (!arrayOf(doc, 'chunks').length && typeof doc.document?.content !== 'string') throw new Error('原文没有可用正文。');
        const version = doc.document?.updated_at;
        if (args.offset && state.pageVersions.get(key) !== version) {
          journal.add(context, 'page', { key, next: 0 });
          throw new Error('读取分页时原文发生变化，请继续任务并从第 1 页重新核对。');
        }
        const more = doc.next_offset;
        if (more !== undefined && more !== null && (!Number.isInteger(more) || more <= (args.offset || 0))) throw new Error('原文分页偏移无效。');
        journal.add(context, 'page', { key, next: more ?? -1, version });
        if (!journalState(journal, context).unread.length) journal.add(context, 'ack', { taskId: task.id });
      }
      return doc;
    } catch (error) {
      if (required) journal.add(context, 'coverage', { taskId: task.id, action: 'read_document', status: 'failed', reason: error.message });
      throw error;
    }
  }
  const bases = await scope(call, state, context, plural.has(name) ? args.knowledge_base_ids : [args.knowledge_base_id]);
  if (!bases.length) throw new Error('没有已授权的知识库。');
  const baseIds = bases.map((base) => base.id);
  const askScope = JSON.stringify([...baseIds].sort());
  if (name === 'ask' && args.session_id && state.askSessions.get(args.session_id) !== askScope) {
    throw new Error('只可继续在当前 Codex 会话与相同知识库范围内建立的 WeKnora 问答。');
  }
  const primary = plural.has(name) ? { knowledge_base_ids: baseIds } : { knowledge_base_id: baseIds[0] };
  const result = await call(name, { ...args, ...primary });
  if (name === 'list_documents') recordDiscovered(journal, context, arrayOf(result, 'documents'), bases[0].id);
  if (name === 'ask' && typeof result.session_id === 'string') journal.add(context, 'ask_session', { id: result.session_id, scope: askScope });
  if (name === 'search_knowledge' || name === 'grep_chunks') {
    const results = arrayOf(result, 'results').filter((row) => baseIds.includes(row.knowledge_base_id));
    recordDiscovered(journal, context, results);
    return { ...result, results, count: results.length };
  }
  return result;
}

export function canUseEntry(entry, context) { return entry.project.root === resolve(projectAt(context.cwd).root); }
