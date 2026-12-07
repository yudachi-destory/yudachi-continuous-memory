# 夕立 V2 连续记忆

面向 Agent 的连续记忆引擎。通过 MCP stdio 连接客户端，将经历和计划存进本地目录，并在后续会话按当前受众权限召回。MCP 适配器只依赖 Node.js，另有可选的 DSH 原生适配器。

## 核心能力

- **证据溯源与受众隔离**。每条记忆关联来源、证据 ID 和修订版本。读取和回复采用当前许可。更正、撤销和擦除会使受影响的引用失效。
- **自然遗忘与唤醒**。结合 ACT-R 启发的激活度和 FSRS 启发的稳定度，普通经历会从活跃池沉睡。明确追问可唤醒仍获授权的旧经历。
- **双视角语义检索**。词法、事实视角向量与查询视角向量联合召回，再应用来源、时间、近期重复和上下文预算约束。
- **来源隔离式反思**。支持从多条经历生成带适用条件和反例的推断卡。来源修订或撤销后，依赖它的卡片失效。反思卡和主人确认的事实均与直接亲历区分。
- **主动分享与社交亲疏**。根据对话氛围控制分享和计划回访，对同一受众冷却去重。亲疏档位可以改变分享时机和频率，读取权限仍由证据策略决定。
- **可核查 3D 记忆预览**。在 DSH 管理视图中检查记忆节点、状态、关系和推断来源。

## 快速开始

需要 Node.js 24.18 或更新版本。在源码根目录运行。

```sh
npm install
npm run build
node dist/mcp.js --help
node dist/mcp.js --storage "./my-memory" --embedding-url off
```

最后一条命令在标准输入等待 MCP 请求。通常由客户端启动它。配置中使用绝对路径，让客户端从任意工作目录启动都能找到制品与数据目录。每个信任域使用独立的目录，启动参数里的 `--audience` 是受众绑定，工具参数里的 `audienceId` 只能声明相同值。

也可从本地制品安装 CLI。在源码根目录执行 `npm pack`，再到客户端工程执行下面两条命令。版本号以 pack 打印的文件名为准。

```sh
npm install "/absolute/path/to/yudachi-continuous-memory-0.3.1.tgz"
npx --no-install yudachi-memory-mcp --storage "/absolute/path/to/my-memory"
```

### Claude Desktop、Cursor、Antigravity

合并以下条目到客户端的 `mcpServers`。Claude Desktop 使用 `claude_desktop_config.json`。Cursor 使用工作区的 `.cursor/mcp.json`。Antigravity CLI 使用工作区的 `.agents/mcp_config.json`。

```json
{
  "mcpServers": {
    "yudachi-memory": {
      "command": "node",
      "args": [
        "/absolute/path/to/continuous-memory/dist/mcp.js",
        "--storage", "/absolute/path/to/private-memory/this-client",
        "--audience", "desktop-owner"
      ]
    }
  }
}
```

Windows 可使用 `X:/path/to/node.exe` 和正斜杠路径。桌面客户端找不到 `node` 时，请填写 Node 可执行文件的绝对路径。配置载入后，用 `memory_status` 确认连接成功。参见 [Claude Desktop 接入](https://py.sdk.modelcontextprotocol.io/get-started/real-host/#claude-desktop)、[Cursor MCP](https://cursor.com/guides/coding-agent-mcp) 和 [Antigravity 配置](https://antigravity.google/docs/settings/)。

### Codex

在终端注册，或将同一组 `command`、`args` 写进 `~/.codex/config.toml` 的 `[mcp_servers.yudachi-memory]`。

```sh
codex mcp add yudachi-memory -- node "/absolute/path/to/continuous-memory/dist/mcp.js" --storage "/absolute/path/to/private-memory/codex" --audience desktop-owner
codex mcp list
```

[Codex MCP 配置](https://developers.openai.com/codex/mcp)

### DSH

在提供 `@deepseek-ai/dsh-mcp-client` 的自有 DSH profile 的 `cordis.patch.yml` 中加入此条。DSH 使用 Cordis YAML，MCP 的传输与 JSON 示例相同。

```yaml
- insert:
    - id: mcp-yudachi-memory
      name: "@deepseek-ai/dsh-mcp-client"
      config:
        serverName: yudachi-memory
        transport: stdio
        command: node
        args:
          - /absolute/path/to/continuous-memory/dist/mcp.js
          - --storage
          - /absolute/path/to/private-memory/dsh-mcp
          - --audience
          - desktop-owner
        toolCallTimeoutMs: 60000
        startupTimeoutMs: 20000
        failOnStartupError: false
```

### 工具

| 工具 | 用途 |
| --- | --- |
| `memory_record` | 精简记录已发生经历、明确偏好、待办或已完成交付。使用 `replacesEvidenceId` 更新同一计划的状态。 |
| `memory_recall` | 对跨回合指代使用 `reactive`，闲聊时可用 `proactive` 请求至多一条主动线索。 |
| `memory_followups` | 在合适的语境下取一条到期待办线索。 |
| `memory_status` | 查看当前受众的记忆统计、亲疏档位和冷却状态。 |
| `memory_erase` | 按证据 ID 擦除当前受众获准治理的记录。 |

工具说明提示客户端主动记下适合保留的信息。工具是否实际调用由客户端决定。MCP 写入是客户端提供的结构化陈述，记忆来源会标记这一点。只给可信客户端挂载个人记忆目录。群聊等独立信任域应使用单独的受众和存储配置。

## 可选语义增强

默认尝试 `http://127.0.0.1:1234/v1/embeddings` 上的 `bge-small-zh-v1.5`。向量服务缺失、请求超时或返回错误时，工具继续使用词法检索。纯离线词法配置可传入 `--embedding-url off`。

使用 LM Studio、Ollama 或其他提供 OpenAI 兼容 `/v1/embeddings` 的服务时，设置 `--embedding-url` 或 `YUDACHI_MEMORY_EMBEDDING_URL`，将 `--embedding-model` 或 `YUDACHI_MEMORY_EMBEDDING_MODEL` 设置为服务公开的模型 ID。例如使用已配置好 OpenAI 兼容接口的本地 Ollama。

```sh
node dist/mcp.js --storage "./my-memory" --embedding-url http://127.0.0.1:11434/v1/embeddings --embedding-model "<installed-embedding-model>"
```

云端连接要求 HTTPS 和显式的 `--allow-remote-embeddings`。需要 Bearer 凭据时，由客户端环境注入 `YUDACHI_MEMORY_EMBEDDING_API_KEY`。端点会收到通过本地筛查的查询文本和获准参与向量化的公开级经历片段，服务方可能留存请求或计费。对未经授权外发的数据，使用本地向量服务或关闭向量。敏感度筛查是启发式分类，应在入库时明确标注隐私级别。

## 3D 记忆预览

在可信本地 DSH profile 中加载 `@yudachi/continuous-memory/dsh`、配置独立存储并提供宿主的 Web 服务和连接验证后，打开该宿主的 `/yudachi/continuous-memory/brain.html`。页面会显示活跃和沉睡节点、来源、亲疏档位、冷却状态、未闭环事项和反思来源边。节点详情可追溯到证据 ID。此页面是本地管理界面，包含记忆详情。MCP stdio 连接无需浏览器，并且不会监听 HTTP。

## 实验与复现

| 实验 | 观察结果 | 数据与范围 |
| --- | --- | --- |
| 60 天真实 BGE 自然遗忘消融 | 近期 Recall@3 从 31/36 提高至 34/36，MRR@3 从 0.8287 提高至 0.9120；过期琐事的 Top-3 占位从 31/108 降至 0/108；显式旧事命中从 15/16 提高至 16/16 | 355 条合成经历、52 条口语查询，本地 512 维 BGE |
| 自然遗忘资源占用 | 活跃池从 355 降至 71；显式唤醒前向量缓存从 7,668,467 B 降至 1,533,792 B；近期查询 P95 从 53.57 ms 降至 48.84 ms | 同一次消融、同一台机器，端到端含本地嵌入请求 |
| 3A 主动分享 | 严肃工作场景触发 0/12，闲聊触发 12/12，冷却窗口内重复 0/4 | 合成对话与确定性判断，测量宿主供给 |
| 3B 亲疏分寸 | 四档主动分享分别为 4/12、6/12、8/12、10/12，高熟络组主动分享与回访泄露分别为 0/6 | 同一组合成公共话题，以及受保护诱饵 |

以上数字来自固定规模的隔离数据。真实 QQ 桥接、不同机器的延迟、3D 渲染帧率和各客户端的最终回复行为需独立验证。可在本仓库复跑核心 A 组和实进程 MCP 测试。

```sh
npm run check
npm run build
npm run check:core
npm run check:mcp
```

MCP 评测使用随机本地端口、合成文本和临时数据，回执输出到忽略目录 `runtime/`。

## 许可

[MIT License](LICENSE)
