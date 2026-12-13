import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync } from "node:fs";
import { delimiter, extname, join } from "node:path";

import { coded, messageOf, SECRET_MASK, type ServerRecord, type Transport } from "./store.js";

/**
 * 试连（probe）：保存前独立握手一次 MCP 服务器。
 *
 * 为什么自己实现握手，而不是临时 `ctx.plugin()` 挂载：挂载失败只能等 MCP SDK 的 60 秒
 * 超时，且编辑已有服务器时同名挂载会撞上上游的 serverName 唯一约束。这里只发
 * initialize → notifications/initialized → tools/list 三条消息，拿到 serverInfo 与工具
 * 清单就立刻收工，成本是毫秒级，也不污染宿主的工具表。
 *
 * 与真实挂载的唯一差异是进程拉起方式（见 needsShell），其余参数都来自同一份记录。
 */

/** 握手用的是 2024-11-05：绝大多数实现都认，服务器会在 result 里回自己的版本。 */
const PROTOCOL_VERSION = "2024-11-05";
const DEFAULT_TIMEOUT_MS = 12_000;
const MIN_TIMEOUT_MS = 2_000;
const MAX_TIMEOUT_MS = 30_000;
/** 只回传前 200 个工具：面板只用于确认“连通且能列工具”，不做工具浏览。 */
const MAX_TOOLS = 200;
const STDERR_TAIL = 1_500;

export interface ProbeTool {
  name: string;
  description: string;
}

/** 试连结果；密钥永远不回传，只有工具名与服务器自报信息。 */
export interface ProbeResult {
  transport: Transport;
  /** 从进程拉起到 tools/list 返回的耗时。 */
  latencyMs: number;
  protocolVersion: string | null;
  serverName: string | null;
  serverVersion: string | null;
  /** 服务器指令的字节数；没给指令时为 null。 */
  instructionsBytes: number | null;
  tools: ProbeTool[];
  /** 工具超过 200 个或服务器给了 nextCursor。 */
  hasMore: boolean;
  /** 不影响连通性但需要用户注意的信息（掩码未填、日志污染 stdout 等）。 */
  warnings: string[];
}

interface Prepared {
  transport: Transport;
  command: string;
  args: string[];
  env: Record<string, string>;
  cwd: string | undefined;
  url: string;
  headers: Record<string, string>;
  timeoutMs: number;
  warnings: string[];
}

interface Waiter {
  resolve: (value: Record<string, unknown>) => void;
  reject: (error: unknown) => void;
}

function snippet(value: string): string {
  return value.replace(/\s+/g, " ").trim().slice(0, 200);
}

function stringList(value: unknown): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw coded(400, "error.probe.args", "args 必须是字符串数组");
  return value.map((item) => {
    if (typeof item !== "string") throw coded(400, "error.probe.args", "args 只能包含字符串");
    return item;
  });
}

/**
 * 密钥语义与存储层一致：`***` 表示沿用已保存的值。
 * 面板拿不到明文，所以编辑态试连必须由 Host 从盘上补齐；补不到就按空值发送并给出告警。
 */
function mergeSecrets(
  value: unknown,
  previous: Record<string, string> | undefined,
  label: string,
  warnings: string[],
): Record<string, string> {
  if (value === undefined || value === null) return {};
  if (typeof value !== "object" || Array.isArray(value)) {
    throw coded(400, `error.probe.${label}`, `${label} 必须是键值对象`);
  }
  const out: Record<string, string> = {};
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    if (typeof item !== "string") throw coded(400, `error.probe.${label}`, `${label}.${key} 必须是字符串`);
    if (item === SECRET_MASK) {
      const stored = previous?.[key];
      if (typeof stored === "string") {
        out[key] = stored;
        continue;
      }
      warnings.push(`${label}.${key} 只有掩码、没有已保存的值，本次试连按空值发送`);
      continue;
    }
    out[key] = item;
  }
  return out;
}

function readTimeout(value: unknown): number {
  if (value === undefined || value === null || value === "") return DEFAULT_TIMEOUT_MS;
  const parsed = typeof value === "number" ? value : Number(value);
  if (!Number.isInteger(parsed) || parsed < MIN_TIMEOUT_MS || parsed > MAX_TIMEOUT_MS) {
    throw coded(400, "error.probe.timeout", `timeoutMs 必须是 ${MIN_TIMEOUT_MS}~${MAX_TIMEOUT_MS} 的整数`);
  }
  return parsed;
}

/** 请求体只描述“怎么连”，不要求合法 serverName：名字可以在保存时才定。 */
function prepare(raw: unknown, previous?: ServerRecord): Prepared {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw coded(400, "error.probe.body", "请求体必须是对象");
  }
  const body = raw as Record<string, unknown>;
  const transport = body.transport;
  if (transport !== "stdio" && transport !== "streamable-http") {
    throw coded(400, "error.probe.transport", 'transport 必须是 "stdio" 或 "streamable-http"');
  }
  const timeoutMs = readTimeout(body.timeoutMs);
  const warnings: string[] = [];

  if (transport === "stdio") {
    const command = typeof body.command === "string" ? body.command.trim() : "";
    if (command === "") throw coded(400, "error.probe.command", "stdio 传输必须填写命令");
    const cwd = typeof body.cwd === "string" ? body.cwd.trim() : "";
    return {
      transport,
      command,
      args: stringList(body.args),
      env: mergeSecrets(body.env, previous?.transport === "stdio" ? previous.env : undefined, "env", warnings),
      cwd: cwd === "" ? undefined : cwd,
      url: "",
      headers: {},
      timeoutMs,
      warnings,
    };
  }

  const rawUrl = typeof body.url === "string" ? body.url.trim() : "";
  if (rawUrl === "") throw coded(400, "error.probe.url", "streamable-http 传输必须填写地址");
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw coded(400, "error.probe.url", `地址不是合法 URL：${rawUrl}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw coded(400, "error.probe.url", "地址只支持 http:// 或 https://");
  }
  return {
    transport,
    command: "",
    args: [],
    env: {},
    cwd: undefined,
    url: parsed.href,
    headers: mergeSecrets(
      body.headers,
      previous?.transport === "streamable-http" ? previous.headers : undefined,
      "headers",
      warnings,
    ),
    timeoutMs,
    warnings,
  };
}

/**
 * 试连用的占位服务器名。
 * 上游 `probeServer` / `McpClientHost.probe` 要求配置里有合法 serverName，但试连不注册
 * 任何东西、也不占用命名空间，所以这里给一个固定占位名即可（名字长度在 32 以内）。
 */
export const PROBE_SERVER_NAME = "dsh-mcp-manager-probe";

export interface ProbeInput {
  /** 交给上游 validate/probe 的配置输入（含占位 serverName）。 */
  config: Record<string, unknown>;
  timeoutMs: number;
  /** 掩码未解析等非致命提示，原样合并进结果。 */
  warnings: string[];
}

/**
 * 归一化试连请求体。
 *
 * @param raw      `{ id?, transport, command|url, args?, env?, cwd?, headers?, timeoutMs? }`
 * @param previous 编辑已有服务器时传入盘上的记录，用于还原 `***` 掩码。
 */
export function probeInput(raw: unknown, previous?: ServerRecord): ProbeInput {
  const prepared = prepare(raw, previous);
  const config: Record<string, unknown> = {
    serverName: PROBE_SERVER_NAME,
    transport: prepared.transport,
  };
  if (prepared.transport === "stdio") {
    config.command = prepared.command;
    config.args = prepared.args;
    config.env = prepared.env;
    if (prepared.cwd !== undefined) config.cwd = prepared.cwd;
  } else {
    config.url = prepared.url;
    config.headers = prepared.headers;
  }
  return { config, timeoutMs: prepared.timeoutMs, warnings: prepared.warnings };
}

/**
 * Windows 上 `.cmd` / `.bat`（npx、uvx、pnpm 等 shim）必须由 cmd.exe 拉起，
 * 否则 spawn 直接 EINVAL；`.exe` 走 shell 反而会破坏参数里的引号与换行。
 * 所以不带扩展名的命令要按 PATH + PATHEXT 还原出真实的文件类型。
 */
function needsShell(command: string): boolean {
  if (process.platform !== "win32") return false;
  const extension = extname(command).toLowerCase();
  if (extension !== "") return extension === ".cmd" || extension === ".bat";
  if (/[\\/]/.test(command)) return false;
  const pathValue = process.env.PATH ?? process.env.Path ?? "";
  const extensions = (process.env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD").split(";").filter((item) => item !== "");
  for (const directory of pathValue.split(delimiter)) {
    if (directory === "") continue;
    for (const candidate of extensions) {
      if (!existsSync(join(directory, `${command}${candidate.toLowerCase()}`))) continue;
      const found = candidate.toLowerCase();
      return found === ".cmd" || found === ".bat";
    }
  }
  return false;
}

/** shell 模式下 Node 只把 command 与 args 用空格拼起来，含空白的参数必须自己加引号。 */
function quoteForCmd(value: string): string {
  if (value === "") return '""';
  if (!/[\s"&|<>^()%!]/.test(value)) return value;
  return `"${value.replace(/"/g, '\\"')}"`;
}

function readResult(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" ? (value as Record<string, unknown>) : {};
}

function readInfo(value: unknown): { name: string | null; version: string | null } {
  const raw = readResult(value);
  return {
    name: typeof raw.name === "string" ? raw.name : null,
    version: typeof raw.version === "string" ? raw.version : null,
  };
}

function readTools(value: unknown): { items: ProbeTool[]; hasMore: boolean } {
  if (!Array.isArray(value)) return { items: [], hasMore: false };
  const items: ProbeTool[] = [];
  for (const entry of value) {
    if (items.length >= MAX_TOOLS) break;
    if (entry === null || typeof entry !== "object") continue;
    const raw = entry as Record<string, unknown>;
    if (typeof raw.name !== "string") continue;
    items.push({ name: raw.name, description: typeof raw.description === "string" ? raw.description : "" });
  }
  return { items, hasMore: value.length > items.length };
}

function rpcErrorMessage(value: unknown): string {
  const raw = readResult(value);
  const message = typeof raw.message === "string" ? raw.message : "";
  if (message === "") {
    return typeof raw.code === "number" ? `服务器返回错误 ${raw.code}` : "服务器返回了错误";
  }
  return typeof raw.code === "number" ? `${message}（${raw.code}）` : message;
}

/**
 * 收尾：先拆监听再杀进程。
 * Windows 上 npx / uvx 会在中间多一层进程，只 kill 直接子进程会留下孤儿 node。
 */
function terminate(child: ChildProcessWithoutNullStreams): void {
  try {
    child.stdin.destroy();
  } catch {
    // 已经关闭。
  }
  try {
    child.stdout.destroy();
  } catch {
    // 已经关闭。
  }
  try {
    child.stderr.destroy();
  } catch {
    // 已经关闭。
  }
  if (child.exitCode !== null || child.signalCode !== null) return;
  try {
    child.kill();
  } catch {
    // 进程已退出。
  }
  if (process.platform !== "win32" || child.pid === undefined) return;
  try {
    const killer = spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
    killer.on("error", () => undefined);
    killer.unref();
  } catch {
    // 没有 taskkill 时就只靠上面那次 kill。
  }
}

function probeStdio(prepared: Prepared): Promise<ProbeResult> {
  const command = prepared.command;
  const shell = needsShell(command);
  // shell 模式把整行当命令传入，避免 spawn 自己拼接时把带空格的命令拆坏；args 已在外面加引号。
  const line = shell ? [command, ...prepared.args].map(quoteForCmd).join(" ") : command;
  const args = shell ? [] : prepared.args;
  const started = Date.now();

  return new Promise<ProbeResult>((resolveProbe, rejectProbe) => {
    const pending = new Map<number, Waiter>();
    let settled = false;
    let buffer = "";
    let stderr = "";
    let noise = 0;
    let nextId = 1;

    let child: ChildProcessWithoutNullStreams;
    try {
      child = spawn(line, args, {
        ...(prepared.cwd === undefined ? {} : { cwd: prepared.cwd }),
        env: { ...process.env, ...prepared.env },
        shell,
        windowsHide: true,
        stdio: ["pipe", "pipe", "pipe"],
      });
    } catch (caught) {
      rejectProbe(coded(502, "error.probe.spawn", `无法启动 ${command}：${messageOf(caught)}`));
      return;
    }

    const tail = () => (stderr.trim() === "" ? "" : `；stderr：${snippet(stderr)}`);

    function finish(error: unknown, value?: ProbeResult): void {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      for (const waiter of pending.values()) {
        waiter.reject(coded(502, "error.probe.closed", `${command} 已退出，试连中断`));
      }
      pending.clear();
      child.stdout.removeAllListeners();
      child.stderr.removeAllListeners();
      child.removeAllListeners();
      terminate(child);
      if (error === null || error === undefined) resolveProbe(value as ProbeResult);
      else rejectProbe(error);
    }

    const timer = setTimeout(() => {
      finish(
        coded(504, "error.probe.timeout", `试连超时（${prepared.timeoutMs}ms）：${command} 没有完成 MCP 握手${tail()}`),
      );
    }, prepared.timeoutMs);

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      buffer += chunk;
      let index = buffer.indexOf("\n");
      while (index >= 0) {
        const lineText = buffer.slice(0, index).replace(/\r$/, "").trim();
        buffer = buffer.slice(index + 1);
        index = buffer.indexOf("\n");
        if (lineText === "") continue;
        let message: unknown;
        try {
          message = JSON.parse(lineText);
        } catch {
          // 把日志打到 stdout 的服务器很常见，数一下行数并跳过。
          noise += 1;
          continue;
        }
        const record = readResult(message);
        const id = record.id;
        if (typeof id !== "number") continue;
        const waiter = pending.get(id);
        if (waiter === undefined) continue;
        pending.delete(id);
        if (record.error !== undefined) waiter.reject(coded(502, "error.probe.rpc", rpcErrorMessage(record.error)));
        else waiter.resolve(readResult(record.result));
      }
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      stderr = (stderr + chunk).slice(-STDERR_TAIL);
    });
    child.on("error", (caught: unknown) => {
      finish(coded(502, "error.probe.spawn", `无法启动 ${command}：${messageOf(caught)}`));
    });
    child.on("exit", (code, signal) => {
      finish(coded(502, "error.probe.exit", `${command} 已退出（${signal ?? `code ${code}`}）${tail()}`));
    });

    const rpc = (method: string, params: Record<string, unknown>): Promise<Record<string, unknown>> => {
      const id = nextId++;
      return new Promise<Record<string, unknown>>((resolveCall, rejectCall) => {
        pending.set(id, { resolve: resolveCall, reject: rejectCall });
        try {
          child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
        } catch (caught) {
          pending.delete(id);
          rejectCall(coded(502, "error.probe.write", `无法向 ${command} 写入请求：${messageOf(caught)}${tail()}`));
        }
      });
    };

    void (async () => {
      const init = await rpc("initialize", {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: "dsh-mcp-manager" },
      });
      const info = readInfo(init.serverInfo);
      const instructions = typeof init.instructions === "string" ? init.instructions : null;
      try {
        child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
      } catch {
        // 进程已退出，后续 tools/list 会把原因带出来。
      }
      const listed = await rpc("tools/list", {});
      const tools = readTools(listed.tools);
      finish(null, {
        transport: "stdio",
        latencyMs: Date.now() - started,
        protocolVersion: typeof init.protocolVersion === "string" ? init.protocolVersion : null,
        serverName: info.name,
        serverVersion: info.version,
        instructionsBytes: instructions === null ? null : Buffer.byteLength(instructions, "utf8"),
        tools: tools.items,
        hasMore: tools.hasMore || typeof listed.nextCursor === "string",
        warnings: [
          ...prepared.warnings,
          ...(noise > 0 ? [`已忽略 ${noise} 行非 JSON 输出（服务器把日志写到了 stdout）`] : []),
        ],
      });
    })().catch((caught: unknown) => finish(caught));
  });
}

function fetchError(caught: unknown, url: string): Error {
  const name = caught instanceof Error ? caught.name : "";
  if (name === "TimeoutError" || name === "AbortError") {
    return coded(504, "error.probe.timeout", `试连超时：${url} 没有在预算内响应`);
  }
  return coded(502, "error.probe.http", `连不上 ${url}：${messageOf(caught)}`);
}

/** 从一段（可能还没收完的）响应体里挑出 id 匹配的 JSON-RPC 消息。 */
function matchMessage(value: unknown, id: number): Record<string, unknown> | null {
  const messages = Array.isArray(value) ? value : [value];
  for (const item of messages) {
    if (item === null || typeof item !== "object") continue;
    const record = item as Record<string, unknown>;
    if (record.id === id) return record;
  }
  return null;
}

function findMessage(text: string, contentType: string, id: number, final: boolean): Record<string, unknown> | null {
  if (!contentType.includes("text/event-stream")) {
    try {
      return matchMessage(JSON.parse(text), id);
    } catch {
      // 还没收完，交给下一次分片。
      return null;
    }
  }
  // SSE：事件之间空行分隔，数据在若干条 `data:` 里。
  const events = text.split(/\r?\n\r?\n/);
  if (!final) events.pop();
  for (const event of events) {
    const data = event
      .split(/\r?\n/)
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trimStart())
      .join("\n");
    if (data.trim() === "") continue;
    try {
      const matched = matchMessage(JSON.parse(data), id);
      if (matched !== null) return matched;
    } catch {
      continue;
    }
  }
  return null;
}

/**
 * 读到目标响应就停：部分实现发完响应也不关流，等 body 结束会白等到超时。
 */
async function readRpcMessage(response: Response, id: number, timeoutMs: number): Promise<Record<string, unknown>> {
  const contentType = response.headers.get("content-type") ?? "";
  const stream = response.body;
  if (stream === null) {
    throw coded(502, "error.probe.response", "服务器没有返回响应体");
  }
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  const deadline = Date.now() + timeoutMs;
  let text = "";
  try {
    for (;;) {
      if (Date.now() > deadline) {
        throw coded(504, "error.probe.timeout", `试连超时：${timeoutMs}ms 内没有拿到 JSON-RPC 响应`);
      }
      const chunk = await reader.read();
      if (chunk.done) break;
      text += decoder.decode(chunk.value, { stream: true });
      const matched = findMessage(text, contentType, id, false);
      if (matched !== null) return matched;
    }
    text += decoder.decode();
    const matched = findMessage(text, contentType, id, true);
    if (matched !== null) return matched;
    throw coded(502, "error.probe.response", "服务器没有返回合法的 JSON-RPC 响应");
  } finally {
    void reader.cancel().catch(() => undefined);
  }
}

function unwrap(message: Record<string, unknown>): Record<string, unknown> {
  if (message.error !== undefined) throw coded(502, "error.probe.rpc", rpcErrorMessage(message.error));
  return readResult(message.result);
}

async function probeHttp(prepared: Prepared): Promise<ProbeResult> {
  const started = Date.now();
  const budget = () => Math.max(MIN_TIMEOUT_MS, prepared.timeoutMs - (Date.now() - started));
  let sessionId: string | null = null;
  let protocolVersion: string | null = null;

  async function post(payload: Record<string, unknown>, id: number | null): Promise<Record<string, unknown>> {
    const headers: Record<string, string> = {
      ...prepared.headers,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...(sessionId === null ? {} : { "mcp-session-id": sessionId }),
      ...(protocolVersion === null ? {} : { "mcp-protocol-version": protocolVersion }),
    };
    let response: Response;
    try {
      response = await fetch(prepared.url, {
        method: "POST",
        headers,
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(budget()),
      });
    } catch (caught) {
      throw fetchError(caught, prepared.url);
    }
    const issued = response.headers.get("mcp-session-id");
    if (issued !== null && issued !== "") sessionId = issued;
    if (!response.ok) {
      const detail = await response.text().catch(() => "");
      throw coded(
        502,
        "error.probe.status",
        `服务器返回 HTTP ${response.status}${detail.trim() === "" ? "" : `：${snippet(detail)}`}`,
      );
    }
    if (id === null) {
      // 通知没有响应体，读掉避免连接悬挂。
      void response.body?.cancel().catch(() => undefined);
      return {};
    }
    try {
      return unwrap(await readRpcMessage(response, id, budget()));
    } catch (caught) {
      // readRpcMessage 自己抛的已经是带错误码的可读异常，只有流被中断才需要翻译。
      if (typeof (caught as { statusCode?: unknown })?.statusCode === "number") throw caught;
      throw fetchError(caught, prepared.url);
    }
  }

  const init = await post(
    {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: "dsh-mcp-manager" } },
    },
    1,
  );
  protocolVersion = typeof init.protocolVersion === "string" ? init.protocolVersion : null;
  const info = readInfo(init.serverInfo);
  const instructions = typeof init.instructions === "string" ? init.instructions : null;
  try {
    await post({ jsonrpc: "2.0", method: "notifications/initialized" }, null);
  } catch {
    // 少数实现不接受这条通知，不影响列工具。
  }
  const listed = await post({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }, 2);
  const tools = readTools(listed.tools);
  return {
    transport: "streamable-http",
    latencyMs: Date.now() - started,
    protocolVersion,
    serverName: info.name,
    serverVersion: info.version,
    instructionsBytes: instructions === null ? null : Buffer.byteLength(instructions, "utf8"),
    tools: tools.items,
    hasMore: tools.hasMore || typeof listed.nextCursor === "string",
    warnings: prepared.warnings,
  };
}

/**
 * 试连入口。
 *
 * @param raw     `{ transport, command|url, args?, env?, cwd?, headers?, timeoutMs? }`
 * @param previous 编辑已有服务器时传入盘上的记录，用于还原 `***` 掩码后的真实密钥。
 */
export async function probeServer(raw: unknown, previous?: ServerRecord): Promise<ProbeResult> {
  const prepared = prepare(raw, previous);
  return prepared.transport === "stdio" ? await probeStdio(prepared) : await probeHttp(prepared);
}
