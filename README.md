# PTC 知识增强模式

Codex 本地插件。通过现有 WeKnora MCP 执行检索和写回。工具和 Hook 将本地会话事件写入 SQLite，任务状态和门禁由这些事件派生。插件使用本机 Codex 可加载 Hook 的 `.codex-plugin/plugin.json` 格式。可直接浏览 [工作流 Skill](skills/ptc-knowledge/SKILL.md)。

## 本机启用

需要支持插件和 Hooks 的 Codex，以及可执行 `node:sqlite` 的 Node.js 22.13 或更新版本。`node` 与 `codex` 应在 Codex 进程的 `PATH` 上。默认复用 `codex mcp get weknora --json` 中的 Streamable HTTP 配置。也可为进程配置 `PTC_UPSTREAM_URL` 与可选的 `PTC_UPSTREAM_BEARER`，或用 `PTC_UPSTREAM_NAME` 指定已有服务器名称。凭据由现有配置或进程环境提供。

从本项目目录运行下列命令，在 Codex 中用 `/hooks` 审核并信任插件的 Hook。开启新会话后可先调用 `knowledge_status` 检查。安装会影响启用了此插件的本地会话。

```sh
codex plugin marketplace add "$PWD"
codex plugin add ptc-weknora@weknora-local
```

默认日志为 `$CODEX_HOME/ptc-weknora/journal.sqlite`，未配置 `CODEX_HOME` 时使用 `~/.codex`。可通过 `PTC_STATE_DIR` 指定存放目录。日志包含项目路径、查重和候选正文，应该存放在受控的本地磁盘。

默认检索以 WeKnora 当前连接返回的目录为准，`list_knowledge_bases` 显示完整可访问范围。`begin` 或 `continue` 指定的 `knowledgeBaseIds` 经目录验证后作为任务范围，后续重试与补查沿用。`supplement` 可单独指定本次范围。目录故障时，普通 `continue` 会先重试待校验的新任务或限库请求。显式指定旧任务的 `taskId` 可继续旧任务，并保留待校验的新任务。

单库项目索引失败时，语义搜索和其他索引结果仍可用。`knowledge_status.indexFailures` 显示待重试的索引。下次 `continue` 核对当前目录后重试仍可访问的库，并按 `unread` 列出仍需核验的原文。撤权后的命中保留在覆盖记录中，其 ID 列于 `inaccessibleDocuments`，恢复访问后续接会重新核对待读状态。整个任务范围不可访问时，`continue` 返回 `scope_required`。

继续已有聊天时，门禁使用 Codex 记录的会话标识和当前回合。Codex 更换会话日志文件后，同一任务可以继续复用检索记录。宿主记录为顶层 Goal 自动续跑的回合可在同一项目内 `continue` 当前任务，核对检索和原文后继续执行。本回合需要用户确认的权限由用户消息提供。

## 验证与边界

运行 `node --test` 验证工作流和门禁。测试使用隔离日志和模拟远端，适合复现写回中断、冲突和删除确认。

- 实质动作门禁适用于 Codex `PreToolUse` 覆盖的工具。宿主可能不拦截部分托管工具。启用完整主机访问时，Hook 也不构成操作系统安全边界。需要独立的权限边界时，应同时配置网络与 WeKnora 服务权限。
- 已有文本条目只有在可取得完整原文，或可凭此插件此前已验证的原文和当前文档版本对账时才更新。导入条目走独立修正条目。标题搜索和版本复核可以检测常见冲突，WeKnora 缺少原子条件更新时仍存在外部并发窗口。
- `commit` 在发送副作用前持久化尝试记录。结果不明时只核对旧请求，即使服务器稍后才使条目可见。实际可检索性以范围内搜索命中为准。取消或进程崩溃后可以恢复待办。
- 网页端不能运行本地 Node 进程与 Codex Hook。本包用于 Codex 本地运行，安装与信任 Hook 后生效。

宿主能力详见 [OpenAI 插件打包](https://developers.openai.com/plugins/build/plugins) 和 [Codex Hooks](https://learn.chatgpt.com/docs/hooks)。
