# dsh-mcp-manager

在 DeepSeek Harness（dsh）的「设置 → MCP 服务器」里添加、连接、启停 MCP 服务器，无需手改 profile 的 `cordis.patch.yml`。

- **Host 半边**：`lib/index.js`，注册 `prefix` 路由 `/api/dsh-mcp-manager`，运行时挂载 `@deepseek-ai/dsh-mcp-client`（0.3 走 `McpClientHost`，0.2 走 `ctx.plugin()`）。
- **Client 半边**：`lib/client.js`，通过 `window.__ModuleLoader__.load()` 注册 React 面板到 `settings.section` 槽位。
- 两端只通过 `fetch` 通信，配置存在 `$DSH_HOME/mcp-manager/servers.json`（权限 0600）。

## 版本兼容

对 `@deepseek-ai/*` 只作 peer 依赖、按鸭子类型调用，因此同一份产物可以跑在 dsh 0.2 与 0.3 上：

| 能力 | dsh 0.2 | dsh 0.3 |
| --- | --- | --- |
| 挂载 | `ctx.plugin(mcpClient)` | `McpClientHost.mount()`（优先复用宿主已有的 `ctx.mcpClientHost`） |
| 配置校验 | 模块导出的 `Config` | `McpClientHost.validate()`，再由 `Config` 补默认值 |
| 工具表 | `ctx.tools.schemas()` | `ctx.tools.getAll()` |
| 连接状态 | `connectionStatusOf()`（0.2.2+），否则按 ready 推断 | `mount().ready` 直接给状态句柄 |
| 试连 | 本地独立握手；有 `probeServer` 时用上游实现 | `McpClientHost.probe()`，与真实挂载同一条路径 |

0.3 的状态除 `connected` / `connecting` / `failed` 外还有 `waiting-credentials`、`waiting-authorization`、
`reconnecting` 等取值：重连中会在行内显示「重连中（第 2/10 次，12 秒后重试）：<原因>」，
`gave-up` 直接显示「已停止重连」，不再靠工具表消失去推断。

## 安装

```bash
cd dsh-mcp-manager
npm install
npm run build

# profile 名按实际部署填（桌面版是 desktop，可用 dsh plugin list 查看）
dsh plugin --profile desktop add <本目录的绝对路径>
# 重启 dsh，刷新页面 → 设置 → MCP 服务器
```

`dsh` 不在 PATH 时先装 CLI：`npm i -g @deepseek-ai/dsh`。注意 `add` 要传本目录的绝对路径，
不要 `cd` 进去之后再 `add ./dsh-mcp-manager`（那样会指向不存在的子目录）。

发布到 npm 或 GitHub 直装时，`lib/` 必须一起提交（`.gitignore` 未忽略它）。

## 使用

面板按**来源**分组，每组对应一个配置文件（配置文件不存在的来源不会出现）：

| 来源 | 配置文件 | 可写 |
| --- | --- | --- |
| DSH | `$DSH_HOME/mcp-manager/servers.json` | 是 |
| CodeBuddy | `~/.codebuddy/mcp.json`（`DSMM_CODEBUDDY_MCP` 可覆盖） | 否，只能导入 |
| Claude Desktop | `claude_desktop_config.json`（`DSMM_CLAUDE_MCP` 可覆盖） | 否，只能导入 |
| Cursor | `~/.cursor/mcp.json`（`DSMM_CURSOR_MCP` 可覆盖） | 否，只能导入 |
| VS Code | `Code/User/mcp.json`（`DSMM_VSCODE_MCP` 可覆盖，容器键为 `servers`） | 否，只能导入 |

1. 「添加服务器」，选择传输方式：
   - **stdio**：填命令（如 `npx`）、参数（每行一个）、环境变量（每行 `KEY=VALUE`）、可选工作目录。
   - **streamable-http**：填 `http(s)://` 端点与请求头（每行 `KEY=VALUE`）。
2. 表单底部的「试连」会用当前参数**独立握手一次**：回显耗时、服务器自报的名称/版本、工具数与告警；
   失败时给出进程 `stderr` 或 HTTP 状态。它不写配置、不挂载，所以名字还没填好也能先验证命令能否跑通。
   编辑已有服务器时，`***` 形式的密钥由 Host 从磁盘记录里还原后再发给子进程。
   宿主提供 `McpClientHost.probe()` 时优先用它（能认 `${credential:…}` 模板与 OAuth），否则用插件自带的握手。
3. 保存后插件会立刻挂载它；连接成功即显示「已连接」，其工具以 `mcp__<服务器名>__<工具名>` 出现在对话中。
4. 「查看工具」可确认某个服务器公布了哪些工具，支持按工具名/描述搜索，并可复制 `mcp__<服务器>__<工具>` 全名；
   「重连」会先卸载再重新连接；「停用」立即注销它的工具。
5. 工具条可按来源/状态过滤、按名称或命令搜索；分组默认折叠，点击标题行展开。
   挂载与重连是异步的，面板每 5 秒回拉一次状态，不需要手动刷新。
6. 「粘贴导入」接受 `{"mcpServers": {…}}` 或 `{"servers": {…}}` 片段，一次批量建服务器，
   并逐条报告被跳过的条目（重名、名称不合法、`sse` 等不支持的传输）。
7. 编辑表单底部的「自动重连」可覆盖上游默认策略（首次 500ms、上限 30s、最多 10 次），
   并可设置服务器指令的字节上限；留空即用上游默认值。
8. 只读来源组里的条目点「导入」会复制成本地 DSH 服务器并立刻挂载；密钥由 Host 直接读原文取得，不经过浏览器。
9. 「检查更新」发现新版本时会同时给出**可复制的升级命令**：Host 读当前 profile 的依赖形态
   （`link:` 本地目录 / 版本号 / git 地址）决定是「拉取后重新构建」还是「重装最新版本」，
   面板只负责显示与复制，不执行任何命令。

## 安全约定

- 密钥（`env` / `headers` 的值）**永不回传明文**，接口只返回键名与 `***`。编辑时保留 `***` 表示沿用旧值，删掉整行才会真的删除。
- 所有请求先校验 `Host` / `Origin` / `sec-fetch-site`，只接受 loopback 与宿主 `trustedHosts`。
  dsh 0.3 的路由默认要求已认证 Peer，本路由因此显式声明 `auth: "anonymous"`，鉴权完全由上述校验承担（0.2 会忽略该字段）。
- 写操作要求自定义头 `x-dsh-mcp-manager: 1` 与 `application/json`，逼迫跨站请求走预检，本路由不回 CORS。
- 配置文件损坏时**拒绝写入**（返回 `error.store.corrupt`），不会覆盖原有内容。
- 「试连」以宿主进程身份拉起命令，权限与保存后的挂载完全一致；它只读工具列表，不落盘。
  Windows 上 `.cmd` / `.bat` 会经 `cmd.exe` 启动，并尽力用 `taskkill /T` 回收孙进程。

## 已验证 / 未验证

- 已验证（`npm test`）：`tsc --noEmit` 严格类型检查、双端构建产物形态、存储层与密钥语义、
  路由的 CRUD 与安全栅栏、试连的 stdio/HTTP 握手（含 SSE 响应、会话头透传与掩码还原）、
  按 profile 安装形态推导的升级命令、0.2/0.3 兼容层（`schemas()`/`getAll()`、全部连接状态取值、
  上游试连结果归一化），以及用桩 `McpClientHost` 跑通的 0.3 挂载/状态/试连路径。
- 未验证：真实宿主里的连接与面板渲染。需要在你自己的 dsh 实例上跑一遍（见「安装」）。

## 排障

**面板显示「无法加载 @deepseek-ai/dsh-mcp-client」**
说明宿主的 profile 里没有这个包。插件会依次从 profile 目录、dsh CLI 入口、当前工作目录解析它；
全部失败时按宿主的包管理器补装即可：

```bash
$DSH_HOME/profiles/web$ npm i @deepseek-ai/dsh-mcp-client   # 或 pnpm add
# 然后重启 dsh
```

**状态一直是「连接中」**
`dsh-mcp-client` 的首次连接由 MCP SDK 的 60 秒请求超时约束；stdio 命令写错或被墙时可能等满一分钟。
先确认命令能在终端直接跑通，再用「重连」重试。

## 已知限制

- 由 profile 的 Loader row 挂载的 MCP 服务器显示为「外部挂载」，只能查看工具，不能在此编辑（那属于 profile 配置）。
- 外部客户端（CodeBuddy / Claude Desktop / Cursor / VS Code）侧都是**只读聚合**：不回写对方配置，也无法停用对方进程里的连接。开关只对导入后的本地记录有意义。
- 「已停止重连」在 dsh 0.3 上直接来自上游状态（`failed / gave-up`）；0.2 上仍是推断：连上过、之后报错且该服务器的工具已从工具表消失，说明 `dsh-mcp-client` 的重连预算用尽，此时只能点「重连」或重启 DSH。首次连接就失败的仍显示「连接失败」。
- 只支持 stdio 与 streamable-http；CodeBuddy 里的 `sse` 条目会列出来但不允许导入。
- 导入时 `${VAR}` 占位符会原样保留，面板会在该行标注需要手动替换的字段。
- 「连接是否存活」在 dsh 0.2.2+ / 0.3 上读上游权威状态；0.2.0 没有状态句柄，只能按 ready 与工具是否存在推断。外部挂载的服务器仍然只能按工具推断。
- 动态挂载在 0.3 走 `McpClientHost`，在 0.2 走 Cordis 的 `ctx.plugin()`。宿主将来若再改这两条路径，替换 `src/servers.ts` 里的 `ensureHost` / `mountInstance` 即可；两代差异集中在 `src/mcp-compat.ts`。
- 不支持 MCP 资源订阅与 prompt 模板（`dsh-mcp-client` 本身也不支持）。
