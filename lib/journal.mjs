import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export const hash = (value) => createHash('sha256').update(value).digest('hex');

export function openJournal() {
  const directory = process.env.PTC_STATE_DIR || join(process.env.CODEX_HOME || join(homedir(), '.codex'), 'ptc-weknora');
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const previous = process.umask(0o077);
  let db;
  try {
    db = new DatabaseSync(join(directory, 'journal.sqlite'));
    db.exec(`PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;
      CREATE TABLE IF NOT EXISTS events (
        seq INTEGER PRIMARY KEY, session TEXT NOT NULL, turn TEXT NOT NULL,
        kind TEXT NOT NULL, body TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS event_session ON events(session, seq);
      CREATE TABLE IF NOT EXISTS permits (
        token TEXT PRIMARY KEY, tool TEXT NOT NULL, args TEXT NOT NULL,
        context TEXT NOT NULL, expires INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS leases (key TEXT PRIMARY KEY, owner TEXT NOT NULL, expires INTEGER NOT NULL);`);
  } finally {
    process.umask(previous);
  }
  return {
    add(context, kind, body) {
      db.prepare('INSERT INTO events(session, turn, kind, body) VALUES (?, ?, ?, ?)')
        .run(context.session, context.turn, kind, JSON.stringify(body));
    },
    events(session) {
      return db.prepare('SELECT turn, kind, body FROM events WHERE session=? ORDER BY seq').all(session)
        .map((row) => ({ ...row, body: JSON.parse(row.body) }));
    },
    verified(baseId, id) {
      const row = db.prepare(`SELECT body FROM events WHERE kind='entry' AND json_extract(body, '$.status')='verified'
        AND json_extract(body, '$.baseId')=? AND json_extract(body, '$.knowledgeId')=? ORDER BY seq DESC LIMIT 1`).get(baseId, id);
      return row ? JSON.parse(row.body) : null;
    },
    issue(context, tool, args) {
      const token = randomUUID();
      db.prepare('DELETE FROM permits WHERE expires < ?').run(Date.now());
      db.prepare('INSERT INTO permits VALUES (?, ?, ?, ?, ?)')
        .run(token, tool, fingerprint(args), JSON.stringify(context), Date.now() + 300_000);
      return token;
    },
    claim(token, tool, args) {
      const permit = db.prepare('DELETE FROM permits WHERE token=? AND tool=? AND args=? AND expires>=? RETURNING context')
        .get(token, tool, fingerprint(args), Date.now());
      if (!permit) throw new Error('没有有效的 Codex 门禁凭证。请启用并信任插件 Hooks，再重新调用。');
      return JSON.parse(permit.context);
    },
    async lock(key, operation) {
      const owner = randomUUID();
      const now = Date.now();
      const acquired = db.prepare(`INSERT INTO leases VALUES (?, ?, ?)
        ON CONFLICT(key) DO UPDATE SET owner=excluded.owner, expires=excluded.expires WHERE leases.expires < ?
        RETURNING owner`).get(key, owner, now + 300_000, now);
      if (!acquired) throw new Error('同一范围已有操作执行中，等返回后再查 knowledge_status。');
      try { return await operation(); }
      finally { db.prepare('DELETE FROM leases WHERE key=? AND owner=?').run(key, owner); }
    },
    close() { db.close(); },
  };
}

function fingerprint(value) {
  return hash(JSON.stringify(value, (_, item) => item && !Array.isArray(item) && typeof item === 'object'
    ? Object.fromEntries(Object.keys(item).sort().map((key) => [key, item[key]])) : item));
}

export function projectState(events) {
  const entries = new Map();
  const tasks = new Map();
  const searches = [];
  const pages = new Map();
  const pageVersions = new Map();
  const documents = new Map();
  const askSessions = new Map();
  const prompts = new Map();
  const approvalsUsed = new Set();
  let task;
  let readyTurn;
  let readingTurn;
  let finish;
  let child = false;
  let root;
  let latestPromptTurn;
  for (const { turn, kind, body } of events) {
    if (kind === 'prompt') {
      prompts.set(turn, body.approvals);
      latestPromptTurn = turn;
      root ||= body.transcript;
    }
    if (kind === 'child') child = true;
    if (kind === 'begin' || kind === 'resume') {
      task = body;
      tasks.set(task.id, task);
      finish = undefined;
      readyTurn = undefined;
      readingTurn = undefined;
    }
    if (kind === 'retrieve' && body.taskId === task?.id) { readyTurn = undefined; finish = undefined; readingTurn = undefined; }
    if (kind === 'coverage') searches.push(body);
    if (kind === 'reading_turn' && body.taskId === task?.id) readingTurn = turn;
    if (kind === 'page') {
      pages.set(body.key, body.next);
      pageVersions.set(body.key, body.version);
    }
    if (kind === 'discovered') for (const { id, baseId } of body) documents.set(id, baseId);
    if (kind === 'ask_session') askSessions.set(body.id, body.scope);
    if (kind === 'ack' && body.taskId === task?.id) { readyTurn = turn; finish = undefined; }
    if (kind === 'entry') entries.set(body.id, body);
    if (kind === 'finish' && body.taskId === task?.id) { finish = body; readyTurn = undefined; }
    if (kind === 'approval_used') approvalsUsed.add(`${turn}:${body.key}`);
  }
  const coverage = searches.filter((search) => search.taskId === task?.id);
  const required = [...new Set(coverage.flatMap((search) => search.ids || []))];
  const unread = required.filter((id) => pages.get(`${task.id}:${id}`) !== -1);
  const result = coverage.at(-1);
  return { task, tasks, coverage, unread, pages, pageVersions, documents, askSessions, entries, readyTurn, readingTurn, finish, prompts, approvalsUsed, root, child, latestPromptTurn,
    retrieval: result?.status === 'searched' ? (unread.length ? 'reading' : required.length ? 'hit' : 'no_hit') : result?.status || 'pending' };
}
