import { execFileSync } from 'node:child_process';

const protocol = '2025-06-18';
const readError = (name) => new Error(`WeKnora ${name} 回包格式与预期不符。`);

async function readResponse(response, id) {
  if (!response.headers.get('content-type')?.includes('text/event-stream')) return response.json();
  const decoder = new TextDecoder();
  const reader = response.body.getReader();
  let buffer = '';
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let match;
      while ((match = /\r?\n\r?\n/.exec(buffer))) {
        const data = buffer.slice(0, match.index).split(/\r?\n/)
          .filter((line) => line.startsWith('data:')).map((line) => line.slice(5).trimStart()).join('\n');
        buffer = buffer.slice(match.index + match[0].length);
        if (!data) continue;
        const message = JSON.parse(data);
        if (message.id === id) return message;
      }
    }
  } finally { await reader.cancel().catch(() => {}); }
  throw readError('事件流');
}

function config() {
  if (process.env.PTC_UPSTREAM_URL) {
    const bearer = process.env.PTC_UPSTREAM_BEARER;
    return { url: process.env.PTC_UPSTREAM_URL, headers: bearer ? { authorization: `Bearer ${bearer}` } : {} };
  }
  let transport;
  try {
    transport = JSON.parse(execFileSync(process.env.PTC_CODEX_BINARY || 'codex',
      ['mcp', 'get', process.env.PTC_UPSTREAM_NAME || 'weknora', '--json'], { stdio: ['ignore', 'pipe', 'ignore'], timeout: 6000 })).transport;
  } catch { throw new Error('无法读取现有 Codex WeKnora MCP 配置。检查 codex PATH 或配置 PTC_UPSTREAM_URL。'); }
  if (!transport?.url || transport.http_headers_helper) throw new Error('请为 PTC 配置支持 HTTP 的 WeKnora MCP 地址和凭据。');
  const headers = { ...transport.http_headers };
  for (const [name, env] of Object.entries(transport.env_http_headers || {})) {
    if (process.env[env]) headers[name] = process.env[env];
  }
  const bearer = process.env[transport.bearer_token_env_var];
  if (bearer) headers.authorization = `Bearer ${bearer}`;
  return { url: transport.url, headers };
}

export function connect() {
  const { url, headers } = config();
  let nextId = 0;
  let session;
  let version = protocol;
  let setup;
  const rpc = async (method, params, notification = false) => {
    const id = notification ? undefined : ++nextId;
    const timeout = params.name === 'ask' ? 120_000 : ['search_knowledge', 'grep_chunks', 'wiki_search'].includes(params.name) ? 90_000 : 25_000;
    const response = await fetch(url, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(timeout),
      headers: { ...headers, 'content-type': 'application/json', accept: 'application/json, text/event-stream',
        'mcp-protocol-version': version, ...(session ? { 'mcp-session-id': session } : {}) },
      body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
    }).catch(() => { throw new Error(`WeKnora MCP 连接失败或超时（${params.name ?? method}）。`); });
    if (!response.ok) throw new Error(`WeKnora MCP HTTP ${response.status}（${params.name ?? method}）。`);
    if (method === 'initialize') session = response.headers.get('mcp-session-id');
    if (notification) return;
    const message = await readResponse(response, id);
    if (message.id !== id || message.error || !message.result) throw new Error(`WeKnora MCP 未成功完成 ${params.name ?? method}。`);
    return message.result;
  };
  return async (name, args = {}) => {
    setup ||= (async () => {
      const start = await rpc('initialize', { protocolVersion: protocol, capabilities: {}, clientInfo: { name: 'ptc-weknora', version: '0.1.2' } });
      version = start.protocolVersion || protocol;
      await rpc('notifications/initialized', {}, true);
    })();
    await setup;
    const result = await rpc('tools/call', { name, arguments: args });
    if (result.isError) throw new Error(`WeKnora ${name} 返回工具错误。`);
    if (result.structuredContent) return result.structuredContent;
    const text = result.content?.filter((part) => part.type === 'text').map((part) => part.text).join('\n');
    try { return JSON.parse(text); }
    catch { throw readError(name); }
  };
}

export function arrayOf(value, name) {
  if (!Array.isArray(value?.[name])) throw readError(name);
  return value[name];
}

export async function findTitles(call, baseId, keyword) {
  const documents = [];
  for (let page = 1; page <= 15; page++) {
    const result = await call('list_documents', { knowledge_base_id: baseId, keyword, page, page_size: 100 });
    const rows = arrayOf(result, 'documents');
    documents.push(...rows);
    if (Number.isInteger(result.total) ? documents.length >= result.total : rows.length < 100) return documents;
  }
  throw new Error('标题查重超出分页范围，请使用更精确的标题。');
}

export async function editableDocument(call, id, baseId) {
  const doc = await call('read_document', { knowledge_id: id, limit: 1 });
  if (doc.knowledge_base_id !== baseId || doc.knowledge_id !== id) throw new Error('原文身份或所属库与目标不一致。');
  return doc;
}
