import { createRequire } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import type { DiscoveredServer, DiscoveredTransport, SourceGroup, SourceId } from "./client-types.js";
import type { ConnectionStatusHandle, HostContext, McpClientHostLike, PluginFiber, ToolSchema } from "./host-types.js";
import {
  parseMcpConfig,
  readAllSources,
  readSource,
  sourceDefinitions,
  toDiscovered,
  type RawServer,
  type RawSource,
} from "./discovery.js";
import {
  applyInput,
  coded,
  maskRecord,
  messageOf,
  parseInput,
  readStore,
  SERVER_NAME_PATTERN,
  storePath,
  toMcpConfig,
  writeStore,
  type CodedError,
  type ReconnectPolicy,
  type ServerInput,
  type ServerRecord,
  type Transport,
} from "./store.js";
import { probeInput, probeServer, type ProbeInput, type ProbeResult } from "./probe.js";
import { readConnectionStatus, readProbeOutcome, readToolSchemas } from "./mcp-compat.js";

/**
 * MCP 服务器监管器。
 *
 * 为什么自己持有 fiber：宿主没有查询「某个 MCP 服务器是否在线」的接口，mcp-client 的
 * 连接状态也不对外暴露；我们自己 `ctx.plugin()` 挂载后，fiber 的 resolve/reject 就是
 * 唯一权威的状态信号。
 */

/** `exhausted`：连上过、之后断开且工具已消失，通常是上游重连预算用尽。 */
export type Phase = "disabled" | "connecting" | "ready" | "error" | "exhausted" | "external";

export interface ServerView {
  id: string;
  serverName: string;
  transport: DiscoveredTransport | "external";
  enabled: boolean;
  phase: Phase;
  error?: string;
  /** 非致命提示，例如"重连中（第 2/10 次，12 秒后重试）"。 */
  note?: string;
  toolCount: number;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
  url?: string;
  headers?: Record<string, string>;
  toolCallTimeoutMs?: number;
  reconnect?: ReconnectPolicy;
  maxInstructionBytes?: number;
  createdAt: string;
  updatedAt: string;
  external: boolean;
  /** 条目来源；非 `dsh` 的条目只读，只能导入。 */
  origin: SourceId;
  importable?: boolean;
  placeholders?: string[];
  /** 外部来源里原始的 `type`，用于说明为什么不可导入。 */
  rawType?: string;
}

export interface ToolView {
  name: string;
  rawName: string;
  description: string;
  parameters?: unknown;
}

export interface ManagerState {
  storePath: string;
  servers: ServerView[];
  external: ServerView[];
  /** 按来源分组；面板用它渲染，旧字段保留以兼容既有调用方。 */
  groups: SourceGroup[];
  storeError?: string;
}

export interface Supervisor {
  /** 首次读取配置完成后 resolve；路由层据此避免读到空数组。 */
  ready: Promise<void>;
  state(): Promise<ManagerState>;
  list(): Promise<ServerView[]>;
  tools(id: string): Promise<ToolView[]>;
  create(raw: unknown): Promise<ServerView>;
  update(id: string, raw: unknown): Promise<ServerView>;
  remove(id: string): Promise<void>;
  setEnabled(id: string, enabled: boolean): Promise<ServerView>;
  reconnect(id: string): Promise<ServerView>;
  /** 试连：不落盘、不挂载，只用一条临时连接验证命令/地址并列出工具。 */
  probe(raw: unknown): Promise<ProbeResult>;
  /** 把只读来源里的一条配置复制成本地服务器；密钥由服务端重新读原文取得。 */
  importServer(raw: unknown): Promise<ServerView>;
  /** 粘贴一段 mcpServers 片段，批量建成本地服务器；逐条报告成功与跳过原因。 */
  importJson(raw: unknown): Promise<{ imported: string[]; skipped: Array<{ name: string; reason: string }> }>;
  dispose(): Promise<void>;
}

export interface SupervisorOptions {
  ctx: HostContext;
  /** 是否在启动时自动重连已启用的服务器（面板本身始终可用）。 */
  autostart: boolean;
  log: (message: string) => void;
}

const MCP_CLIENT_PACKAGE = "@deepseek-ai/dsh-mcp-client";
const TOOL_PREFIX = "mcp__";

interface Mounted {
  /** 0.2.x 通过 ctx.plugin() 挂载时拿到的 fiber；走 McpClientHost 时没有。 */
  fiber?: PluginFiber;
  /** 激活完成（或失败）的时机；0.3 的宿主在这里给出状态句柄。 */
  ready: Promise<unknown>;
  dispose: () => Promise<void>;
  /** 上游权威状态句柄；拿不到时退回 `statuses` 的 resolve/reject 推断。 */
  status?: () => unknown;
}

/** 0.3 的 `mount().ready` 解析值就是一个状态句柄。 */
function isStatusHandle(value: unknown): value is ConnectionStatusHandle {
  return value !== null && typeof value === "object" && typeof (value as { current?: unknown }).current === "function";
}

export function createSupervisor(options: SupervisorOptions): Supervisor {
  const { ctx, autostart, log } = options;

  /** `everReady` 区分「首次连接就失败」与「连上过、现在断开且工具已消失」。 */
  const statuses = new Map<string, { phase: Phase; error?: string; everReady?: boolean }>();
  const mounted = new Map<string, Mounted>();
  let records: ServerRecord[] = [];
  let storeError: string | undefined;
  let loadError: string | undefined;
  let modulePromise: Promise<unknown> | undefined;
  /** 0.3 的 McpClientHost：懒创建，一个进程一份。 */
  let hostPromise: Promise<McpClientHostLike | undefined> | undefined;
  let resolveReady: () => void = () => undefined;
  const ready = new Promise<void>((resolve) => {
    resolveReady = resolve;
  });

  /** 所有挂载/卸载串行执行，避免同一台服务器被两个请求同时 mount。 */
  let operations: Promise<unknown> = Promise.resolve();
  function serial<T>(task: () => Promise<T>): Promise<T> {
    const queued = operations.then(task, task);
    operations = queued.catch(() => undefined);
    return queued;
  }

  /** 0.2.x 用 schemas()，0.3 用 getAll()；两代差异收在 mcp-compat 里。 */
  function toolSchemas(): ToolSchema[] {
    return readToolSchemas(ctx.tools);
  }

  /** 从 `mcp__<server>__<tool>` 里拆出服务器名与原始工具名。 */
  function parseToolName(name: string): { server: string; raw: string } | undefined {
    if (!name.startsWith(TOOL_PREFIX)) return undefined;
    const rest = name.slice(TOOL_PREFIX.length);
    const at = rest.indexOf("__");
    if (at <= 0) return undefined;
    return { server: rest.slice(0, at), raw: rest.slice(at + 2) };
  }

  function toolCounts(): Map<string, number> {
    const counts = new Map<string, number>();
    for (const schema of toolSchemas()) {
      const parsed = parseToolName(schema.name);
      if (parsed === undefined) continue;
      counts.set(parsed.server, (counts.get(parsed.server) ?? 0) + 1);
    }
    return counts;
  }

  /**
   * 解析 mcp-client 模块。
   *
   * 必须优先从 profile 目录解析：解析到第二份副本会让 serverName 冲突检测（模块内
   * WeakMap）失效，并且同名工具会在 ctx.tools 里重复注册直接报错。
   */
  async function loadModule(): Promise<unknown> {
    if (modulePromise !== undefined) return modulePromise;
    modulePromise = (async () => {
      const bases: string[] = [];
      // Cordis 的 ctx 是服务代理：未注册时读取可能抛错，所以这里按“可选服务”处理。
      let profileDir: string | undefined;
      try {
        const facts = ctx.profileContext;
        if (facts !== undefined && typeof facts.dir === "string") profileDir = facts.dir;
      } catch {
        profileDir = undefined;
      }
      if (profileDir !== undefined && profileDir !== "") bases.push(join(profileDir, "package.json"));
      // dsh CLI 自身依赖 mcp-client（apps/cli/package.json），从 CLI 入口解析可救回
      // “profile 里没装、但宿主进程能加载” 的部署形态。
      const cliEntry = process.argv[1];
      if (typeof cliEntry === "string" && cliEntry !== "") bases.push(cliEntry);
      bases.push(join(process.cwd(), "package.json"));
      bases.push(import.meta.url);

      const failures: string[] = [];
      for (const base of bases) {
        try {
          const resolver = createRequire(base);
          const resolved = resolver.resolve(MCP_CLIENT_PACKAGE);
          return await import(pathToFileURL(resolved).href);
        } catch (caught) {
          failures.push(`${base}: ${messageOf(caught)}`);
        }
      }
      const error = coded(
        503,
        "error.mount.resolve",
        `无法加载 ${MCP_CLIENT_PACKAGE}，请在宿主 profile 里安装后再试（${failures.join(" | ")}）`,
      );
      loadError = error.message;
      throw error;
    })();
    // 失败后允许重试（例如用户刚装好宿主依赖）。
    modulePromise.catch(() => {
      modulePromise = undefined;
    });
    return modulePromise;
  }

  /**
   * 0.3 的 `McpClientHost`：管理型插件自己创建，实例跑在它下面。
   * 宿主已有 `ctx.mcpClientHost`（别的管理器或 mcp-connector 提供）时直接复用，
   * 免得同一进程注册两份服务。0.2 没有这个类，返回 undefined 走 ctx.plugin()。
   */
  async function ensureHost(module: unknown): Promise<McpClientHostLike | undefined> {
    if (hostPromise !== undefined) return hostPromise;
    hostPromise = (async () => {
      const ctor = (module as { McpClientHost?: unknown } | undefined)?.McpClientHost;
      if (typeof ctor !== "function") return undefined;
      try {
        const existing = ctx.get?.("mcpClientHost");
        if (existing !== null && existing !== undefined) return existing as McpClientHostLike;
      } catch {
        // 服务未注册时读取可能抛错，继续自己创建。
      }
      try {
        const create = ctor as new (context: unknown) => unknown;
        return new create(ctx) as McpClientHostLike;
      } catch (caught) {
        // 无法创建时退回 ctx.plugin()，功能仍在，只是拿不到权威状态。
        log(`[mcp-manager] 无法创建 McpClientHost，回退到 ctx.plugin()：${messageOf(caught)}`);
        return undefined;
      }
    })();
    hostPromise.catch(() => {
      hostPromise = undefined;
    });
    return hostPromise;
  }

  /**
   * 让上游 schema 补齐默认值并做字段级校验：0.3 的 mount() 要求传"已解析"的配置，
   * 直接塞原始对象会缺 `toolLoading` 等默认字段。
   */
  function resolveConfig(
    module: unknown,
    host: McpClientHostLike | undefined,
    input: Record<string, unknown>,
    serverName: string,
  ): Record<string, unknown> {
    const invalid = (caught: unknown) =>
      coded(400, "error.mount.invalid", `服务器配置未通过校验：${messageOf(caught)}`);
    if (host !== undefined && typeof host.validate === "function") {
      try {
        const value = host.validate(input, [serverName]);
        if (value !== null && typeof value === "object") return value as Record<string, unknown>;
      } catch (caught) {
        throw invalid(caught);
      }
    }
    const schema = (module as { Config?: unknown } | undefined)?.Config;
    if (typeof schema === "function") {
      try {
        const value = (schema as (input: unknown) => unknown)(input);
        if (value !== null && typeof value === "object") return value as Record<string, unknown>;
      } catch (caught) {
        throw invalid(caught);
      }
    }
    return input;
  }

  /** 0.3 走 `host.mount()`；0.2 仍用 `ctx.plugin()`，并尽量取到状态句柄。 */
  async function mountInstance(module: unknown, config: Record<string, unknown>): Promise<Mounted> {
    const host = await ensureHost(module);
    if (host !== undefined && typeof host.mount === "function") {
      const instance = host.mount(config);
      return {
        ready: Promise.resolve(instance?.ready as PromiseLike<unknown> | undefined),
        dispose: async () => {
          try {
            await instance?.dispose?.();
          } catch {
            // 卸载失败不阻塞后续操作。
          }
        },
      };
    }
    if (typeof ctx.plugin !== "function") {
      throw coded(500, "error.mount.unsupported", "宿主没有提供 ctx.plugin，无法动态挂载 MCP 客户端");
    }
    const fiber = ctx.plugin(module, config);
    // 0.2.2 起有权威状态句柄；它要等实例注册后才可取，所以激活完成时再补一次。
    const statusOf = (module as { connectionStatusOf?: unknown }).connectionStatusOf;
    let handle: ConnectionStatusHandle | undefined;
    const attachStatus = (target: unknown): void => {
      if (handle !== undefined || typeof statusOf !== "function") return;
      try {
        const found = (statusOf as (fiber: unknown) => unknown)(target);
        if (isStatusHandle(found)) handle = found;
      } catch {
        // 句柄尚未注册时读取失败，保持无状态。
      }
    };
    const entry: Mounted = {
      fiber,
      ready: Promise.resolve(fiber as unknown as PromiseLike<unknown>).then((value) => {
        attachStatus(value);
        return value;
      }),
      dispose: async () => {
        try {
          await fiber.dispose?.();
        } catch {
          // 卸载失败不应阻塞后续操作。
        }
      },
      // 0.2.0 没有句柄，读到 undefined 就退回 ready 的 resolve/reject 推断。
      ...(typeof statusOf === "function" ? { status: () => handle?.current() } : {}),
    };
    attachStatus(fiber);
    return entry;
  }

  /** 模块加载失败在试连路径上不算错误：还有本地握手兜底。 */
  async function tryLoadModule(): Promise<unknown | undefined> {
    try {
      return await loadModule();
    } catch {
      return undefined;
    }
  }

  /** 上游 probe（0.3 用 host.probe，0.2.2 用独立函数）→ 面板的 ProbeResult。 */
  async function runUpstreamProbe(
    module: unknown,
    host: McpClientHostLike | undefined,
    config: Record<string, unknown>,
    input: ProbeInput,
  ): Promise<ProbeResult | undefined> {
    const options = { timeoutMs: input.timeoutMs };
    let outcome: unknown;
    try {
      if (host !== undefined && typeof host.probe === "function") {
        outcome = await host.probe(config, options);
      } else {
        const upstream = (module as { probeServer?: unknown }).probeServer;
        if (typeof upstream !== "function") return undefined;
        outcome = await (upstream as (ctx: unknown, config: unknown, options: unknown) => Promise<unknown>)(
          ctx,
          config,
          options,
        );
      }
    } catch (caught) {
      if (typeof (caught as CodedError)?.statusCode === "number") throw caught;
      throw coded(502, "error.probe.upstream", `试连失败：${messageOf(caught)}`);
    }

    const result = readProbeOutcome(outcome);
    if (result === undefined) return undefined;
    if (!result.ok) {
      throw coded(502, `error.probe.${result.stage ?? "failed"}`, result.message ?? "试连失败");
    }
    const warnings = [...input.warnings];
    if (result.cleanupError !== undefined) warnings.push(`连接未完全清理：${result.cleanupError}`);
    return {
      transport: config.transport === "stdio" ? "stdio" : "streamable-http",
      latencyMs: result.durationMs,
      protocolVersion: null,
      serverName: result.serverInfo.name ?? null,
      serverVersion: result.serverInfo.version ?? null,
      instructionsBytes: null,
      tools: result.toolNames.map((name) => ({ name, description: "" })),
      hasMore: result.truncated,
      warnings,
    };
  }

  async function doMount(record: ServerRecord): Promise<void> {
    // 重连不能抹掉“连上过”的历史，否则无法区分首次失败与重连预算用尽。
    const everReady = statuses.get(record.id)?.everReady === true;
    statuses.set(record.id, { phase: "connecting", ...(everReady ? { everReady: true } : {}) });
    let entry: Mounted;
    try {
      const module = await loadModule();
      const config = resolveConfig(module, await ensureHost(module), toMcpConfig(record), record.serverName);
      entry = await mountInstance(module, config);
    } catch (caught) {
      statuses.set(record.id, { phase: "error", error: messageOf(caught) });
      return;
    }

    mounted.set(record.id, entry);

    void entry.ready.then(
      (value) => {
        if (mounted.get(record.id) !== entry) return;
        // 0.3 的 mount().ready 解析值就是一个状态句柄。
        if (entry.status === undefined && isStatusHandle(value)) entry.status = () => value.current();
        statuses.set(record.id, { phase: "ready", everReady: true });
      },
      (caught: unknown) => {
        if (mounted.get(record.id) !== entry) return;
        mounted.delete(record.id);
        statuses.set(record.id, { phase: "error", error: messageOf(caught) });
        void entry.dispose();
      },
    );
  }

  function mount(record: ServerRecord): Promise<void> {
    return serial(async () => {
      await doUnmount(record.id);
      await doMount(record);
    });
  }

  async function doUnmount(id: string): Promise<void> {
    const entry = mounted.get(id);
    mounted.delete(id);
    statuses.delete(id);
    if (entry !== undefined) await entry.dispose();
  }

  function unmount(id: string): Promise<void> {
    return serial(() => doUnmount(id));
  }

  function find(id: string): ServerRecord {
    const record = records.find((item) => item.id === id);
    if (record === undefined) throw coded(404, "error.server.notFound", `服务器不存在：${id}`);
    return record;
  }

  function viewOf(record: ServerRecord): ServerView {
    const tracked = statuses.get(record.id);
    // 0.2.2+ / 0.3 能给出权威状态；没有句柄时退回 ready 的 resolve/reject 推断。
    let observedValue: unknown;
    try {
      observedValue = mounted.get(record.id)?.status?.();
    } catch {
      observedValue = undefined;
    }
    const observed = readConnectionStatus(observedValue);
    const toolCount = observed?.toolCount ?? toolCounts().get(record.serverName) ?? 0;
    let phase: Phase = !record.enabled ? "disabled" : observed?.phase ?? tracked?.phase ?? "disabled";
    // 连上过、现在报错且工具已被注销：上游重连预算大概率用尽，需要人工重连或重启。
    if (phase === "error" && observed === undefined && tracked?.everReady === true && toolCount === 0) phase = "exhausted";
    const error = observed?.error ?? tracked?.error;
    return {
      ...maskRecord(record),
      phase,
      ...(error === undefined ? {} : { error }),
      ...(observed?.note === undefined ? {} : { note: observed.note }),
      toolCount,
      external: false,
      origin: "dsh",
    };
  }

  function views(): ServerView[] {
    return records.map(viewOf);
  }

  /** 由 profile 里的 Loader row 挂载的服务器：只能看，不能改。 */
  function externalViews(): ServerView[] {
    const known = new Set(records.map((record) => record.serverName));
    const grouped = new Map<string, number>();
    for (const schema of toolSchemas()) {
      const parsed = parseToolName(schema.name);
      if (parsed === undefined || known.has(parsed.server)) continue;
      grouped.set(parsed.server, (grouped.get(parsed.server) ?? 0) + 1);
    }
    return [...grouped.entries()].map(([serverName, count]) => ({
      id: `external:${serverName}`,
      serverName,
      transport: "external" as const,
      enabled: true,
      phase: "external" as const,
      toolCount: count,
      createdAt: "",
      updatedAt: "",
      external: true,
      origin: "dsh" as const,
    }));
  }

  /** 只读来源的条目：统一成 ServerView 形态，但不参与挂载与持久化。 */
  function discoveredView(source: SourceId, server: DiscoveredServer): ServerView {
    return {
      id: `${source}:${server.name}`,
      serverName: server.name,
      transport: server.transport,
      enabled: false,
      phase: "external",
      toolCount: 0,
      ...(server.command === undefined ? {} : { command: server.command }),
      ...(server.args === undefined ? {} : { args: server.args }),
      ...(server.env === undefined ? {} : { env: server.env }),
      ...(server.cwd === undefined ? {} : { cwd: server.cwd }),
      ...(server.url === undefined ? {} : { url: server.url }),
      ...(server.headers === undefined ? {} : { headers: server.headers }),
      createdAt: "",
      updatedAt: "",
      external: true,
      origin: source,
      importable: server.importable,
      placeholders: server.placeholders,
      ...(server.rawType === undefined ? {} : { rawType: server.rawType }),
    };
  }

  // 每个来源自己吞掉读盘错误，这里不再兜底。
  function readSources(): Promise<RawSource[]> {
    return readAllSources();
  }

  /** DSH 自己的记录 + profile 外部挂载；其它来源各自成组，文件不存在的不渲染。 */
  function groupsOf(sources: RawSource[]): SourceGroup[] {
    const dsh: SourceGroup = {
      id: "dsh",
      configPath: storePath(),
      writable: true,
      servers: [...views(), ...externalViews()],
      ...(storeError === undefined ? {} : { error: storeError }),
    };
    const readonly = sources
      .filter((source) => source.existing || source.error !== undefined)
      .map((source): SourceGroup => ({
        id: source.id,
        configPath: source.configPath,
        writable: false,
        servers: Object.values(source.servers).map((server) => discoveredView(source.id, toDiscovered(server))),
        ...(source.error === undefined ? {} : { error: source.error }),
      }));
    return [dsh, ...readonly];
  }

  function assertWritable(): void {
    if (storeError !== undefined) {
      throw coded(409, "error.store.corrupt", `配置文件不可用，已拒绝写入：${storeError}`);
    }
  }

  async function persist(): Promise<void> {
    assertWritable();
    await writeStore({ version: 1, servers: records });
  }

  function assertNameAvailable(serverName: string, ignoreId?: string): void {
    const lower = serverName.toLowerCase();
    if (records.some((record) => record.id !== ignoreId && record.serverName.toLowerCase() === lower)) {
      throw coded(409, "error.server.duplicate", `已有同名服务器：${serverName}`);
    }
    const prefix = `${TOOL_PREFIX}${serverName}__`;
    if (toolSchemas().some((schema) => schema.name.startsWith(prefix))) {
      throw coded(409, "error.server.toolConflict", `工具名前缀 ${prefix} 已被占用，请换一个服务器名称`);
    }
  }

  /** 把只读来源里的一条配置转成落盘记录；用的是服务端读到的原文密钥，不走掩码合并。 */
  function recordFromDiscovered(name: string, entry: RawServer): ServerRecord {
    const input = parseInput({
      serverName: name,
      transport: entry.transport === "stdio" ? "stdio" : "streamable-http",
      enabled: true,
      ...(entry.command === undefined ? {} : { command: entry.command }),
      ...(entry.args === undefined ? {} : { args: entry.args }),
      ...(entry.env === undefined ? {} : { env: entry.env }),
      ...(entry.cwd === undefined ? {} : { cwd: entry.cwd }),
      ...(entry.url === undefined ? {} : { url: entry.url }),
      ...(entry.headers === undefined ? {} : { headers: entry.headers }),
    });
    return applyInput(input);
  }

  async function bootstrap(): Promise<void> {
    try {
      const store = await readStore();
      records = store.servers;
    } catch (caught) {
      storeError = messageOf(caught);
      log(`[mcp-manager] ${storeError}`);
    } finally {
      resolveReady();
    }
    if (storeError !== undefined || !autostart) return;
    for (const record of records.filter((item) => item.enabled)) void mount(record);
  }

  void bootstrap();

  return {
    ready,

    async state() {
      await ready;
      const external = externalViews();
      const sources = await readSources();
      return {
        storePath: storePath(),
        servers: views(),
        external,
        groups: groupsOf(sources),
        ...(storeError === undefined ? {} : { storeError }),
      };
    },

    async list() {
      await ready;
      return views();
    },

    async tools(id) {
      await ready;
      const record = find(id);
      const prefix = `${TOOL_PREFIX}${record.serverName}__`;
      return toolSchemas()
        .filter((schema) => schema.name.startsWith(prefix))
        .map((schema) => ({
          name: schema.name,
          rawName: schema.name.slice(prefix.length),
          description: schema.description ?? "",
          ...(schema.parameters === undefined ? {} : { parameters: schema.parameters }),
        }));
    },

    async create(raw) {
      await ready;
      assertWritable();
      const input: ServerInput = parseInput(raw);
      if (loadError !== undefined) log(`[mcp-manager] ${loadError}`);
      assertNameAvailable(input.serverName);
      const record = applyInput(input);
      records = [...records, record];
      await persist();
      if (record.enabled) await mount(record);
      return viewOf(record);
    },

    async update(id, raw) {
      await ready;
      assertWritable();
      const previous = find(id);
      const input = parseInput(raw);
      if (input.serverName !== previous.serverName) assertNameAvailable(input.serverName, id);
      const next = applyInput(input, previous);
      records = records.map((record) => (record.id === id ? next : record));
      await persist();
      if (previous.enabled) await unmount(id);
      if (next.enabled) await mount(next);
      return viewOf(next);
    },

    async remove(id) {
      await ready;
      assertWritable();
      find(id);
      await unmount(id);
      records = records.filter((record) => record.id !== id);
      await persist();
    },

    async setEnabled(id, enabled) {
      await ready;
      assertWritable();
      const previous = find(id);
      if (previous.enabled === enabled) return viewOf(previous);
      const next: ServerRecord = { ...previous, enabled, updatedAt: new Date().toISOString() };
      records = records.map((record) => (record.id === id ? next : record));
      await persist();
      if (enabled) await mount(next);
      else await unmount(id);
      return viewOf(next);
    },

    async reconnect(id) {
      await ready;
      const record = find(id);
      if (!record.enabled) throw coded(409, "error.server.disabled", "服务器已停用，请先启用");
      await mount(record);
      return viewOf(record);
    },

    async probe(raw) {
      await ready;
      if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
        throw coded(400, "error.probe.body", "请求体必须是对象");
      }
      // 编辑已有服务器时面板只能提交 `***`，真实密钥由这里从盘上的记录补齐。
      const id = (raw as Record<string, unknown>).id;
      const previous = typeof id === "string" ? records.find((record) => record.id === id) : undefined;
      const input = probeInput(raw, previous);

      // 优先用上游 probe：与真实挂载同一条路径，能认 ${credential:…} 模板与 OAuth。
      const module = await tryLoadModule();
      if (module !== undefined) {
        const host = await ensureHost(module);
        const config = resolveConfig(module, host, input.config, String(input.config.serverName));
        const upstream = await runUpstreamProbe(module, host, config, input);
        if (upstream !== undefined) return upstream;
      }
      // 0.2.0 既没有 host 也没有 probeServer：用本插件自己的握手。
      return probeServer(raw, previous);
    },

    async importServer(raw) {
      await ready;
      assertWritable();
      if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
        throw coded(400, "error.import.body", "请求体必须是对象");
      }
      const body = raw as Record<string, unknown>;
      const source = body.source;
      const name = typeof body.name === "string" ? body.name.trim() : "";
      const definition = typeof source === "string" ? sourceDefinitions().find((item) => item.id === source) : undefined;
      if (definition === undefined) {
        throw coded(400, "error.import.source", `不支持的来源：${String(source)}`);
      }
      if (name === "") throw coded(400, "error.import.name", "请指定要导入的服务器名称");
      // 对方的键名会变成 mcp__<name>__<tool> 的前缀，不能带点号等字符。
      if (!SERVER_NAME_PATTERN.test(name)) {
        throw coded(
          400,
          "error.import.namePattern",
          `名称 ${name} 不能直接用作服务器名（只允许字母、数字、- 和 _，最长 32 个字符）`,
        );
      }

      const snapshot = await readSource(definition);
      if (snapshot.error !== undefined) throw coded(409, "error.import.unreadable", snapshot.error);
      const entry = snapshot.servers[name];
      if (entry === undefined) {
        throw coded(404, "error.import.notFound", `${snapshot.configPath} 里没有名为 ${name} 的服务器`);
      }
      if (entry.transport === "unsupported") {
        throw coded(
          400,
          "error.import.unsupported",
          `${name} 使用 ${entry.rawType ?? "未知"} 传输，DSH 只支持 stdio 与 streamable-http`,
        );
      }

      assertNameAvailable(name);
      const record = recordFromDiscovered(name, entry);
      records = [...records, record];
      await persist();
      if (record.enabled) await mount(record);
      return viewOf(record);
    },

    async importJson(raw) {
      await ready;
      assertWritable();
      if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
        throw coded(400, "error.import.body", "请求体必须是对象");
      }
      const body = raw as Record<string, unknown>;
      const text = typeof body.json === "string" ? body.json : "";
      if (text.trim() === "") throw coded(400, "error.import.json.empty", "请粘贴包含 mcpServers 的 JSON");
      const parsed = parseMcpConfig(text);
      if (parsed.error !== undefined) throw coded(400, "error.import.json.invalid", parsed.error);

      // 一条坏条目只跳过它自己，整批仍然落地；重名与工具前缀冲突同理。
      const imported: string[] = [];
      const skipped: Array<{ name: string; reason: string }> = [];
      const created: ServerRecord[] = [];
      const taken = new Set(records.map((record) => record.serverName.toLowerCase()));
      for (const [name, entry] of Object.entries(parsed.servers)) {
        if (entry.transport === "unsupported") {
          skipped.push({ name, reason: `不支持的传输：${entry.rawType ?? "未知"}` });
          continue;
        }
        if (!SERVER_NAME_PATTERN.test(name)) {
          skipped.push({ name, reason: "名称只能包含字母、数字、- 和 _，最长 32 个字符" });
          continue;
        }
        if (taken.has(name.toLowerCase())) {
          skipped.push({ name, reason: "已有同名服务器" });
          continue;
        }
        const prefix = `${TOOL_PREFIX}${name}__`;
        if (toolSchemas().some((schema) => schema.name.startsWith(prefix))) {
          skipped.push({ name, reason: `工具名前缀 ${prefix} 已被占用` });
          continue;
        }
        try {
          created.push(recordFromDiscovered(name, entry));
        } catch (caught) {
          skipped.push({ name, reason: messageOf(caught) });
          continue;
        }
        taken.add(name.toLowerCase());
        imported.push(name);
      }
      if (created.length > 0) {
        records = [...records, ...created];
        await persist();
        for (const record of created) if (record.enabled) await mount(record);
      }
      return { imported, skipped };
    },

    async dispose() {
      await ready;
      const ids = [...mounted.keys()];
      for (const id of ids) await unmount(id);
    },
  };
}
