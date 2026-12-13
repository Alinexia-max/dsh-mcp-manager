import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { delimiter, extname, join } from "node:path";
import { coded, messageOf, SECRET_MASK } from "./store.js";
const PROTOCOL_VERSION = "2024-11-05";
const DEFAULT_TIMEOUT_MS = 12e3;
const MIN_TIMEOUT_MS = 2e3;
const MAX_TIMEOUT_MS = 3e4;
const MAX_TOOLS = 200;
const STDERR_TAIL = 1500;
function snippet(value) {
  return value.replace(/\s+/g, " ").trim().slice(0, 200);
}
function stringList(value) {
  if (value === void 0 || value === null) return [];
  if (!Array.isArray(value)) throw coded(400, "error.probe.args", "args \u5FC5\u987B\u662F\u5B57\u7B26\u4E32\u6570\u7EC4");
  return value.map((item) => {
    if (typeof item !== "string") throw coded(400, "error.probe.args", "args \u53EA\u80FD\u5305\u542B\u5B57\u7B26\u4E32");
    return item;
  });
}
function mergeSecrets(value, previous, label, warnings) {
  if (value === void 0 || value === null) return {};
  if (typeof value !== "object" || Array.isArray(value)) {
    throw coded(400, `error.probe.${label}`, `${label} \u5FC5\u987B\u662F\u952E\u503C\u5BF9\u8C61`);
  }
  const out = {};
  for (const [key, item] of Object.entries(value)) {
    if (typeof item !== "string") throw coded(400, `error.probe.${label}`, `${label}.${key} \u5FC5\u987B\u662F\u5B57\u7B26\u4E32`);
    if (item === SECRET_MASK) {
      const stored = previous?.[key];
      if (typeof stored === "string") {
        out[key] = stored;
        continue;
      }
      warnings.push(`${label}.${key} \u53EA\u6709\u63A9\u7801\u3001\u6CA1\u6709\u5DF2\u4FDD\u5B58\u7684\u503C\uFF0C\u672C\u6B21\u8BD5\u8FDE\u6309\u7A7A\u503C\u53D1\u9001`);
      continue;
    }
    out[key] = item;
  }
  return out;
}
function readTimeout(value) {
  if (value === void 0 || value === null || value === "") return DEFAULT_TIMEOUT_MS;
  const parsed = typeof value === "number" ? value : Number(value);
  if (!Number.isInteger(parsed) || parsed < MIN_TIMEOUT_MS || parsed > MAX_TIMEOUT_MS) {
    throw coded(400, "error.probe.timeout", `timeoutMs \u5FC5\u987B\u662F ${MIN_TIMEOUT_MS}~${MAX_TIMEOUT_MS} \u7684\u6574\u6570`);
  }
  return parsed;
}
function prepare(raw, previous) {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw coded(400, "error.probe.body", "\u8BF7\u6C42\u4F53\u5FC5\u987B\u662F\u5BF9\u8C61");
  }
  const body = raw;
  const transport = body.transport;
  if (transport !== "stdio" && transport !== "streamable-http") {
    throw coded(400, "error.probe.transport", 'transport \u5FC5\u987B\u662F "stdio" \u6216 "streamable-http"');
  }
  const timeoutMs = readTimeout(body.timeoutMs);
  const warnings = [];
  if (transport === "stdio") {
    const command = typeof body.command === "string" ? body.command.trim() : "";
    if (command === "") throw coded(400, "error.probe.command", "stdio \u4F20\u8F93\u5FC5\u987B\u586B\u5199\u547D\u4EE4");
    const cwd = typeof body.cwd === "string" ? body.cwd.trim() : "";
    return {
      transport,
      command,
      args: stringList(body.args),
      env: mergeSecrets(body.env, previous?.transport === "stdio" ? previous.env : void 0, "env", warnings),
      cwd: cwd === "" ? void 0 : cwd,
      url: "",
      headers: {},
      timeoutMs,
      warnings
    };
  }
  const rawUrl = typeof body.url === "string" ? body.url.trim() : "";
  if (rawUrl === "") throw coded(400, "error.probe.url", "streamable-http \u4F20\u8F93\u5FC5\u987B\u586B\u5199\u5730\u5740");
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw coded(400, "error.probe.url", `\u5730\u5740\u4E0D\u662F\u5408\u6CD5 URL\uFF1A${rawUrl}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw coded(400, "error.probe.url", "\u5730\u5740\u53EA\u652F\u6301 http:// \u6216 https://");
  }
  return {
    transport,
    command: "",
    args: [],
    env: {},
    cwd: void 0,
    url: parsed.href,
    headers: mergeSecrets(
      body.headers,
      previous?.transport === "streamable-http" ? previous.headers : void 0,
      "headers",
      warnings
    ),
    timeoutMs,
    warnings
  };
}
const PROBE_SERVER_NAME = "dsh-mcp-manager-probe";
function probeInput(raw, previous) {
  const prepared = prepare(raw, previous);
  const config = {
    serverName: PROBE_SERVER_NAME,
    transport: prepared.transport
  };
  if (prepared.transport === "stdio") {
    config.command = prepared.command;
    config.args = prepared.args;
    config.env = prepared.env;
    if (prepared.cwd !== void 0) config.cwd = prepared.cwd;
  } else {
    config.url = prepared.url;
    config.headers = prepared.headers;
  }
  return { config, timeoutMs: prepared.timeoutMs, warnings: prepared.warnings };
}
function needsShell(command) {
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
function quoteForCmd(value) {
  if (value === "") return '""';
  if (!/[\s"&|<>^()%!]/.test(value)) return value;
  return `"${value.replace(/"/g, '\\"')}"`;
}
function readResult(value) {
  return value !== null && typeof value === "object" ? value : {};
}
function readInfo(value) {
  const raw = readResult(value);
  return {
    name: typeof raw.name === "string" ? raw.name : null,
    version: typeof raw.version === "string" ? raw.version : null
  };
}
function readTools(value) {
  if (!Array.isArray(value)) return { items: [], hasMore: false };
  const items = [];
  for (const entry of value) {
    if (items.length >= MAX_TOOLS) break;
    if (entry === null || typeof entry !== "object") continue;
    const raw = entry;
    if (typeof raw.name !== "string") continue;
    items.push({ name: raw.name, description: typeof raw.description === "string" ? raw.description : "" });
  }
  return { items, hasMore: value.length > items.length };
}
function rpcErrorMessage(value) {
  const raw = readResult(value);
  const message = typeof raw.message === "string" ? raw.message : "";
  if (message === "") {
    return typeof raw.code === "number" ? `\u670D\u52A1\u5668\u8FD4\u56DE\u9519\u8BEF ${raw.code}` : "\u670D\u52A1\u5668\u8FD4\u56DE\u4E86\u9519\u8BEF";
  }
  return typeof raw.code === "number" ? `${message}\uFF08${raw.code}\uFF09` : message;
}
function terminate(child) {
  try {
    child.stdin.destroy();
  } catch {
  }
  try {
    child.stdout.destroy();
  } catch {
  }
  try {
    child.stderr.destroy();
  } catch {
  }
  if (child.exitCode !== null || child.signalCode !== null) return;
  try {
    child.kill();
  } catch {
  }
  if (process.platform !== "win32" || child.pid === void 0) return;
  try {
    const killer = spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
    killer.on("error", () => void 0);
    killer.unref();
  } catch {
  }
}
function probeStdio(prepared) {
  const command = prepared.command;
  const shell = needsShell(command);
  const line = shell ? [command, ...prepared.args].map(quoteForCmd).join(" ") : command;
  const args = shell ? [] : prepared.args;
  const started = Date.now();
  return new Promise((resolveProbe, rejectProbe) => {
    const pending = /* @__PURE__ */ new Map();
    let settled = false;
    let buffer = "";
    let stderr = "";
    let noise = 0;
    let nextId = 1;
    let child;
    try {
      child = spawn(line, args, {
        ...prepared.cwd === void 0 ? {} : { cwd: prepared.cwd },
        env: { ...process.env, ...prepared.env },
        shell,
        windowsHide: true,
        stdio: ["pipe", "pipe", "pipe"]
      });
    } catch (caught) {
      rejectProbe(coded(502, "error.probe.spawn", `\u65E0\u6CD5\u542F\u52A8 ${command}\uFF1A${messageOf(caught)}`));
      return;
    }
    const tail = () => stderr.trim() === "" ? "" : `\uFF1Bstderr\uFF1A${snippet(stderr)}`;
    function finish(error, value) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      for (const waiter of pending.values()) {
        waiter.reject(coded(502, "error.probe.closed", `${command} \u5DF2\u9000\u51FA\uFF0C\u8BD5\u8FDE\u4E2D\u65AD`));
      }
      pending.clear();
      child.stdout.removeAllListeners();
      child.stderr.removeAllListeners();
      child.removeAllListeners();
      terminate(child);
      if (error === null || error === void 0) resolveProbe(value);
      else rejectProbe(error);
    }
    const timer = setTimeout(() => {
      finish(
        coded(504, "error.probe.timeout", `\u8BD5\u8FDE\u8D85\u65F6\uFF08${prepared.timeoutMs}ms\uFF09\uFF1A${command} \u6CA1\u6709\u5B8C\u6210 MCP \u63E1\u624B${tail()}`)
      );
    }, prepared.timeoutMs);
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      buffer += chunk;
      let index = buffer.indexOf("\n");
      while (index >= 0) {
        const lineText = buffer.slice(0, index).replace(/\r$/, "").trim();
        buffer = buffer.slice(index + 1);
        index = buffer.indexOf("\n");
        if (lineText === "") continue;
        let message;
        try {
          message = JSON.parse(lineText);
        } catch {
          noise += 1;
          continue;
        }
        const record = readResult(message);
        const id = record.id;
        if (typeof id !== "number") continue;
        const waiter = pending.get(id);
        if (waiter === void 0) continue;
        pending.delete(id);
        if (record.error !== void 0) waiter.reject(coded(502, "error.probe.rpc", rpcErrorMessage(record.error)));
        else waiter.resolve(readResult(record.result));
      }
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => {
      stderr = (stderr + chunk).slice(-STDERR_TAIL);
    });
    child.on("error", (caught) => {
      finish(coded(502, "error.probe.spawn", `\u65E0\u6CD5\u542F\u52A8 ${command}\uFF1A${messageOf(caught)}`));
    });
    child.on("exit", (code, signal) => {
      finish(coded(502, "error.probe.exit", `${command} \u5DF2\u9000\u51FA\uFF08${signal ?? `code ${code}`}\uFF09${tail()}`));
    });
    const rpc = (method, params) => {
      const id = nextId++;
      return new Promise((resolveCall, rejectCall) => {
        pending.set(id, { resolve: resolveCall, reject: rejectCall });
        try {
          child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}
`);
        } catch (caught) {
          pending.delete(id);
          rejectCall(coded(502, "error.probe.write", `\u65E0\u6CD5\u5411 ${command} \u5199\u5165\u8BF7\u6C42\uFF1A${messageOf(caught)}${tail()}`));
        }
      });
    };
    void (async () => {
      const init = await rpc("initialize", {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: "dsh-mcp-manager" }
      });
      const info = readInfo(init.serverInfo);
      const instructions = typeof init.instructions === "string" ? init.instructions : null;
      try {
        child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}
`);
      } catch {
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
          ...noise > 0 ? [`\u5DF2\u5FFD\u7565 ${noise} \u884C\u975E JSON \u8F93\u51FA\uFF08\u670D\u52A1\u5668\u628A\u65E5\u5FD7\u5199\u5230\u4E86 stdout\uFF09`] : []
        ]
      });
    })().catch((caught) => finish(caught));
  });
}
function fetchError(caught, url) {
  const name = caught instanceof Error ? caught.name : "";
  if (name === "TimeoutError" || name === "AbortError") {
    return coded(504, "error.probe.timeout", `\u8BD5\u8FDE\u8D85\u65F6\uFF1A${url} \u6CA1\u6709\u5728\u9884\u7B97\u5185\u54CD\u5E94`);
  }
  return coded(502, "error.probe.http", `\u8FDE\u4E0D\u4E0A ${url}\uFF1A${messageOf(caught)}`);
}
function matchMessage(value, id) {
  const messages = Array.isArray(value) ? value : [value];
  for (const item of messages) {
    if (item === null || typeof item !== "object") continue;
    const record = item;
    if (record.id === id) return record;
  }
  return null;
}
function findMessage(text, contentType, id, final) {
  if (!contentType.includes("text/event-stream")) {
    try {
      return matchMessage(JSON.parse(text), id);
    } catch {
      return null;
    }
  }
  const events = text.split(/\r?\n\r?\n/);
  if (!final) events.pop();
  for (const event of events) {
    const data = event.split(/\r?\n/).filter((line) => line.startsWith("data:")).map((line) => line.slice(5).trimStart()).join("\n");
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
async function readRpcMessage(response, id, timeoutMs) {
  const contentType = response.headers.get("content-type") ?? "";
  const stream = response.body;
  if (stream === null) {
    throw coded(502, "error.probe.response", "\u670D\u52A1\u5668\u6CA1\u6709\u8FD4\u56DE\u54CD\u5E94\u4F53");
  }
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  const deadline = Date.now() + timeoutMs;
  let text = "";
  try {
    for (; ; ) {
      if (Date.now() > deadline) {
        throw coded(504, "error.probe.timeout", `\u8BD5\u8FDE\u8D85\u65F6\uFF1A${timeoutMs}ms \u5185\u6CA1\u6709\u62FF\u5230 JSON-RPC \u54CD\u5E94`);
      }
      const chunk = await reader.read();
      if (chunk.done) break;
      text += decoder.decode(chunk.value, { stream: true });
      const matched2 = findMessage(text, contentType, id, false);
      if (matched2 !== null) return matched2;
    }
    text += decoder.decode();
    const matched = findMessage(text, contentType, id, true);
    if (matched !== null) return matched;
    throw coded(502, "error.probe.response", "\u670D\u52A1\u5668\u6CA1\u6709\u8FD4\u56DE\u5408\u6CD5\u7684 JSON-RPC \u54CD\u5E94");
  } finally {
    void reader.cancel().catch(() => void 0);
  }
}
function unwrap(message) {
  if (message.error !== void 0) throw coded(502, "error.probe.rpc", rpcErrorMessage(message.error));
  return readResult(message.result);
}
async function probeHttp(prepared) {
  const started = Date.now();
  const budget = () => Math.max(MIN_TIMEOUT_MS, prepared.timeoutMs - (Date.now() - started));
  let sessionId = null;
  let protocolVersion = null;
  async function post(payload, id) {
    const headers = {
      ...prepared.headers,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...sessionId === null ? {} : { "mcp-session-id": sessionId },
      ...protocolVersion === null ? {} : { "mcp-protocol-version": protocolVersion }
    };
    let response;
    try {
      response = await fetch(prepared.url, {
        method: "POST",
        headers,
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(budget())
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
        `\u670D\u52A1\u5668\u8FD4\u56DE HTTP ${response.status}${detail.trim() === "" ? "" : `\uFF1A${snippet(detail)}`}`
      );
    }
    if (id === null) {
      void response.body?.cancel().catch(() => void 0);
      return {};
    }
    try {
      return unwrap(await readRpcMessage(response, id, budget()));
    } catch (caught) {
      if (typeof caught?.statusCode === "number") throw caught;
      throw fetchError(caught, prepared.url);
    }
  }
  const init = await post(
    {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: "dsh-mcp-manager" } }
    },
    1
  );
  protocolVersion = typeof init.protocolVersion === "string" ? init.protocolVersion : null;
  const info = readInfo(init.serverInfo);
  const instructions = typeof init.instructions === "string" ? init.instructions : null;
  try {
    await post({ jsonrpc: "2.0", method: "notifications/initialized" }, null);
  } catch {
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
    warnings: prepared.warnings
  };
}
async function probeServer(raw, previous) {
  const prepared = prepare(raw, previous);
  return prepared.transport === "stdio" ? await probeStdio(prepared) : await probeHttp(prepared);
}
export {
  PROBE_SERVER_NAME,
  probeInput,
  probeServer
};
