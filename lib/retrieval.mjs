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

class ScopeError extends Error {}

const listBases = async (call) => arrayOf(await call('list_knowledge_bases'), 'knowledge_bases');
const baseRef = ({ id, name }) => ({ id, name });
const recordCatalog = (journal, context, taskId, bases) => journal.add(context, 'catalog', { taskId, bases: bases.map(baseRef) });
function selectBases(all, requested) {
  if (requested === undefined) return all;
  return [...new Set(requested.map((name) => {
    const matches = all.filter((base) => base.id === name || base.name === name);
    if (matches.length !== 1) throw new ScopeError(`知识库「${name}」不在当前连接范围内或名称不唯一。请调用 list_knowledge_bases 核对 ID。`);
    return matches[0];
  }))];
}

export async function scope(call, requested) {
  return selectBases(await listBases(call), requested);
}

export function recordDiscovered(journal, context, rows, fallback) {
  const docs = rows.flatMap((row) => {
    const id = row.knowledge_id || row.id;
    const baseId = row.knowledge_base_id || fallback;
    return id && baseId ? [{ id, baseId }] : [];
  });
  if (docs.length) journal.add(context, 'discovered', docs);
}

async function lookupProjectIndexes(call, projectName, bases) {
  const title = `${projectName}/项目索引`;
  const attempts = await Promise.allSettled(bases.map(async ({ id }) => (await findTitles(call, id, title))
    .filter((document) => document.title === title).map((document) => ({ ...document, knowledge_base_id: id }))));
  return {
    indexBaseIds: bases.map((base) => base.id),
    indexFailures: attempts.flatMap((attempt, index) => attempt.status === 'rejected'
      ? [{ ...baseRef(bases[index]), reason: String(attempt.reason?.message ?? attempt.reason) }] : []),
    rows: attempts.flatMap((attempt) => attempt.status === 'fulfilled' ? attempt.value : []),
  };
}

function publishCoverage(journal, context, coverage, rows) {
  const allowed = new Set([...coverage.baseIds, ...coverage.indexBaseIds]);
  const known = rows.filter((row) => (row.knowledge_id || row.id) && allowed.has(row.knowledge_base_id));
  const hits = [...new Map(known.map((row) => {
    const id = row.knowledge_id || row.id;
    return [id, { knowledge_id: id, title: row.knowledge_title || row.title, knowledge_base_id: row.knowledge_base_id }];
  })).values()];
  const entry = { ...coverage, status: 'searched', ids: hits.map((hit) => hit.knowledge_id), hits };
  recordDiscovered(journal, context, hits);
  journal.add(context, 'coverage', entry);
  return entry;
}

export async function retrieve({ journal, context, state, call }, args) {
  const action = args.action;
  const project = projectAt(context.cwd);
  const approvals = state.prompts.get(context.turn) || [];
  const implementationApproved = approvals.includes('批准实施');
  const pending = action === 'continue' && (!args.taskId || args.taskId === state.pendingActivation?.task.id)
    ? state.pendingActivation : undefined;
  const pendingOffline = args.offline ? pending : undefined;
  if (pending && state.task?.planOnly && !pending.task.planOnly && !implementationApproved) {
    throw new Error('恢复执行任务需要先退出计划模式并由用户批准实施。');
  }
  let task = pending?.task ?? state.task;
  let activation = pending?.activation;
  if (args.taskId && args.taskId !== task?.id) {
    const previous = state.tasks.get(args.taskId);
    if (action !== 'continue' || !previous || previous.project.root !== project.root) throw new Error('指定的任务不在当前会话与项目内。');
    if (context.plan || task?.planOnly && !previous.planOnly && !implementationApproved) {
      throw new Error('恢复执行任务需要先退出计划模式并由用户批准实施。');
    }
    task = previous;
    if (args.knowledgeBaseIds && !args.offline) activation = 'resume';
    else {
      journal.add(context, 'resume', previous);
      state = journalState(journal, context);
    }
  }
  const starting = action === 'begin';
  const approvedContinuation = action === 'continue' && !activation && task?.planOnly && implementationApproved;
  const planOnly = context.plan || (args.planOnly ?? (approvedContinuation ? false : task?.planOnly ?? false));
  const enterExecution = approvedContinuation && !planOnly;
  if (task?.planOnly && !planOnly && !implementationApproved) throw new Error('计划转为实施需要用户明确授权，例如「按方案实施」或「批准实施」。');
  if (!starting && (!task || task.project.root !== project.root)) throw new Error('当前工作区需要先 begin。');
  if (starting) {
    task = { id: randomUUID(), project, topic: args.topic, planOnly, requested: args.knowledgeBaseIds };
    activation = 'begin';
  } else if ((!enterExecution && task.planOnly !== planOnly) || (args.planOnly !== undefined && action !== 'continue')) {
    throw new Error('按当前任务的模式继续。退出 Codex 计划模式并取得明确实施授权后，可用 continue 续接当前任务。');
  }
  if (args.offline && (action !== 'continue' || !approvals.includes('同意离线继续') || (!pendingOffline && state.retrieval !== 'failed'))) {
    throw new Error('离线继续需要一次真实的检索失败，以及用户本回合明确回复「同意离线继续」。');
  }
  if (enterExecution) {
    journal.add(context, 'task_mode', { taskId: task.id, planOnly });
    state = journalState(journal, context);
    task = state.task;
  }
  if (args.offline) {
    if (pendingOffline) journal.add(context, pendingOffline.activation, task);
    journal.add(context, 'coverage', { taskId: task.id, status: 'offline', ids: [], reason: pendingOffline?.reason ?? state.coverage.at(-1)?.reason });
    journal.add(context, 'ack', { taskId: task.id });
    return { task, retrieval: 'offline', message: '已获离线继续授权。成果须说明知识覆盖限制，本回合不写库。' };
  }
  const lastFullSearch = state.coverage.findLast((item) => (item.action === 'begin' || item.action === 'continue') && item.status === 'searched');
  const reuseScope = task.requested || lastFullSearch?.scope === 'server' || state.retrieval === 'offline';
  if (action === 'continue' && !activation && !state.retryScope && args.knowledgeBaseIds === undefined && reuseScope && ['reading', 'hit', 'no_hit', 'offline', 'scope_required'].includes(state.retrieval)) {
    let indexRetryError;
    let catalogError;
    const offline = state.retrieval === 'offline';
    if (!offline && (state.indexFailures.length || state.unread.length || !state.scopeAvailable || state.inaccessibleDocuments.length)) {
      journal.add(context, 'retrieve', { taskId: task.id });
      try {
        const catalog = await listBases(call);
        recordCatalog(journal, context, task.id, catalog);
        if (state.indexFailures.length) {
          const knownBases = new Map(catalog.map((base) => [base.id, base]));
          const retry = state.indexFailures.flatMap(({ id }) => knownBases.has(id) ? [knownBases.get(id)] : []);
          const indexRemoved = state.indexFailures.filter(({ id }) => !knownBases.has(id)).map(baseRef);
          const { indexBaseIds, indexFailures, rows } = await lookupProjectIndexes(call, project.name, retry);
          publishCoverage(journal, context, { taskId: task.id, action: 'index_retry', topic: task.topic,
            baseIds: [], indexBaseIds, indexFailures, indexRemoved }, rows);
        }
        state = journalState(journal, context);
      } catch (error) {
        catalogError = error.message;
        if (state.indexFailures.length) indexRetryError = catalogError;
        journal.add(context, indexRetryError ? 'index_retry_deferred' : 'catalog_check_failed', { taskId: task.id, reason: catalogError });
      }
    }
    const progress = { task, reused: true, coverage: state.coverage, unread: state.unread,
      inaccessibleDocuments: state.inaccessibleDocuments, indexFailures: state.indexFailures, indexRetryError, catalogError };
    if (!offline && !state.scopeAvailable) return { ...progress, retrieval: 'scope_required',
      reason: '当前任务的检索范围已不可访问。请核对目录或重新指定知识库后再继续。' };
    journal.add(context, !state.unread.length || offline ? 'ack' : 'reading_turn', { taskId: task.id });
    return { ...progress, retrieval: state.retrieval };
  }
  const topic = args.topic || task.topic;
  const replace = action !== 'supplement';
  const pendingScope = !activation && args.knowledgeBaseIds === undefined ? state.retryScope : undefined;
  const attempt = args.knowledgeBaseIds ?? pendingScope ?? pending?.requested;
  const requested = attempt ?? task.requested;
  let availableBases;
  let activated = false;
  try {
    const all = await listBases(call);
    availableBases = all.map(baseRef);
    const bases = selectBases(all, requested);
    const baseIds = bases.map((base) => base.id);
    if (!baseIds.length) throw new ScopeError('当前连接没有返回可检索的知识库。请核对 WeKnora 服务端权限。');
    if (activation === 'begin' && requested) task = { ...task, requested: baseIds };
    if (activation) {
      journal.add(context, activation, task);
      activated = true;
    }
    if (attempt && (action === 'continue' || pendingScope)) {
      task = { ...task, requested: baseIds };
      journal.add(context, 'coverage', { taskId: task.id, action, topic, status: 'pending', replace: true,
        scopeValidated: true, requested: baseIds });
    }
    journal.add(context, 'retrieve', { taskId: task.id });
    recordCatalog(journal, context, task.id, all);
    const queries = action === 'supplement' ? [{ query: topic, exact: args.exact === true }] : [
      { query: `${project.name} 项目如何处理「${topic}」？`, exact: false },
      { query: `通用知识：${topic}`, exact: false },
    ];
    const [searchResults, indexes] = await Promise.all([
      Promise.all(queries.map(async ({ query, exact }) => arrayOf(await call(exact ? 'grep_chunks' : 'search_knowledge', {
        query, ...(exact ? {} : { mode: 'hybrid' }), knowledge_base_ids: baseIds, limit: 3,
      }), 'results'))),
      lookupProjectIndexes(call, project.name, action === 'supplement' ? [] : bases),
    ]);
    const { rows, indexBaseIds, indexFailures } = indexes;
    const coverage = publishCoverage(journal, context, { taskId: task.id, action, topic, queries, baseIds, indexBaseIds, indexFailures, replace,
      scope: 'server', requested: requested ? baseIds : null }, [...searchResults.flat(), ...rows]);
    const next = journalState(journal, context);
    journal.add(context, next.unread.length ? 'reading_turn' : 'ack', { taskId: task.id });
    return { task: next.task, availableBases, coverage, retrieval: next.retrieval,
      unread: next.unread, inaccessibleDocuments: next.inaccessibleDocuments, indexFailures: next.indexFailures };
  } catch (error) {
    if (error instanceof ScopeError) {
      journal.add(context, 'scope_rejected', { taskId: state.task?.id, action, topic, requested, retrying: Boolean(pendingScope), reason: error.message });
      return { task: state.task ?? null, retrieval: 'scope_required', availableBases, reason: error.message,
        message: '请核对知识库范围和服务端权限后重试。' };
    }
    if (activation && !activated) {
      const pendingActivation = { activation, task, requested, reason: error.message };
      journal.add(context, 'activation_failed', pendingActivation);
      return { task: state.task ?? null, pendingActivation, retrieval: 'failed', availableBases, reason: error.message,
        message: '无法核对新任务的知识库目录。请修复连接后重试，或由用户明确确认「同意离线继续」。' };
    }
    journal.add(context, 'coverage', { taskId: task.id, action, topic, status: 'failed', replace, reason: error.message,
      retryRequested: !availableBases && action === 'continue' ? attempt : undefined });
    return { task, retrieval: 'failed', availableBases, reason: error.message,
      message: '检索失败。询问用户是否「同意离线继续」，或修复连接后重试。' };
  }
}

export const journalState = (journal, context) => projectState(journal.events(context.session));

const plural = new Set(['search_knowledge', 'grep_chunks', 'ask', 'wiki_search']);

export async function proxyRead({ journal, context, state, call }, name, args) {
  if (name === 'list_knowledge_bases') return { knowledge_bases: await listBases(call) };
  if (name === 'read_document') {
    const known = state.documents.get(args.knowledge_id);
    if (!known) throw new Error('先通过 PTC 的 search_knowledge 或 list_documents 在已授权库中确认文档 ID。');
    const task = state.task;
    const required = task && state.readingTurn === context.turn && !args.query && state.retrieval === 'reading' && state.unread.includes(args.knowledge_id);
    try {
      const bases = await listBases(call);
      if (required) recordCatalog(journal, context, task.id, bases);
      selectBases(bases, [known]);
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
      if (required && !(error instanceof ScopeError)) journal.add(context, 'coverage', { taskId: task.id, action: 'read_document', status: 'failed', reason: error.message });
      throw error;
    }
  }
  const bases = await scope(call, plural.has(name) ? args.knowledge_base_ids : [args.knowledge_base_id]);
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
