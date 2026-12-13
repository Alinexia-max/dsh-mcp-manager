// 路由契约：安全栅栏、CRUD、密钥沿用、错误码、只读来源导入。用假 ctx + 假 req/res 跑真实产物。
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

let passed = 0;
let failed = 0;

function ok(condition, message) {
  if (condition) passed += 1;
  else {
    failed += 1;
    console.error("✗ " + message);
  }
}

function eq(actual, expected, message) {
  ok(
    JSON.stringify(actual) === JSON.stringify(expected),
    `${message} (got ${JSON.stringify(actual)}, want ${JSON.stringify(expected)})`,
  );
}

const home = await mkdtemp(join(tmpdir(), "dsh-mcp-manager-routes-"));
process.env.DSH_HOME = home;

// CodeBuddy 侧用环境变量指向临时文件，避免测试依赖开发者本机的 ~/.codebuddy。
const codebuddyFile = join(home, "codebuddy-mcp.json");
process.env.DSMM_CODEBUDDY_MCP = codebuddyFile;

// 其它来源同样隔离：开发者本机若装了 Claude / Cursor / VS Code，配置不能被聚合进断言。
const claudeFile = join(home, "claude-config.json");
process.env.DSMM_CLAUDE_MCP = claudeFile;
process.env.DSMM_CURSOR_MCP = join(home, "cursor-mcp.json");
process.env.DSMM_VSCODE_MCP = join(home, "vscode-mcp.json");
await writeFile(
  codebuddyFile,
  JSON.stringify(
    {
      mcpServers: {
        context7: {
          command: "npx",
          args: ["-y", "@upstash/context7-mcp"],
          env: { API_KEY: "secret-value" },
        },
        legacy: { type: "sse", url: "https://example.com/sse" },
        github: {
          type: "http",
          url: "https://api.githubcopilot.com/mcp/",
          headers: { Authorization: "Bearer ${GITHUB_TOKEN}" },
        },
      },
    },
    null,
    2,
  ),
  "utf8",
);

const plugin = await import(new URL("../lib/index.js", import.meta.url).href);

const routes = [];
const disposers = [];
const ctx = {
  webServer: {
    register(route) {
      routes.push(route);
      return () => undefined;
    },
  },
  effect(effect) {
    const dispose = effect();
    if (typeof dispose === "function") disposers.push(dispose);
  },
  tools: { schemas: () => [] },
  logger: { warn() {} },
};

plugin.apply(ctx, { autostart: false });

eq(plugin.name, "mcp-manager", "plugin name matches the patch row");
eq(plugin.inject, ["webServer", "tools"], "plugin declares its host dependencies");
eq(routes.length, 1, "apply registers exactly one API route");
eq(routes[0].kind, "prefix", "route is a prefix route");
eq(routes[0].path, "/api/dsh-mcp-manager", "route lives under the plugin prefix");
eq(routes[0].auth, "anonymous", "route opts out of the 0.3 peer-auth default and guards itself");
eq(disposers.length, 2, "server lifetime and route lifetime are both owned by ctx.effect");
ok(
  disposers.every((dispose) => typeof dispose === "function"),
  "ctx.effect disposers are callable",
);

const route = routes[0];
const BASE = "http://127.0.0.1:3123";
const HOST_HEADER = "127.0.0.1:3123";

function makeRequest(options) {
  const listeners = {};
  const req = {
    method: options.method ?? "GET",
    url: options.url,
    headers: Object.assign({ host: HOST_HEADER }, options.headers ?? {}),
    on(event, callback) {
      (listeners[event] ??= []).push(callback);
      return req;
    },
    resume() {},
  };
  const body = options.body;
  setTimeout(() => {
    if (body !== undefined) {
      const raw = typeof body === "string" ? body : JSON.stringify(body);
      for (const callback of listeners.data ?? []) callback(Buffer.from(raw));
    }
    for (const callback of listeners.end ?? []) callback();
  }, 0);
  return req;
}

function makeResponse() {
  return {
    statusCode: 0,
    headers: {},
    body: "",
    writableEnded: false,
    destroyed: false,
    once() {},
    writeHead(code, headers) {
      this.statusCode = code;
      this.headers = headers ?? {};
    },
    end(chunk) {
      if (chunk !== undefined) this.body += chunk;
      this.writableEnded = true;
    },
  };
}

async function call(method, path, options = {}) {
  const request = makeRequest({
    method,
    url: BASE + path,
    headers: options.headers,
    body: options.body,
  });
  const response = makeResponse();
  await route.handler(request, response);
  let payload;
  try {
    payload = JSON.parse(response.body);
  } catch {
    payload = undefined;
  }
  return { status: response.statusCode, payload, headers: response.headers };
}

const MUTATION_HEADERS = { "content-type": "application/json", "x-dsh-mcp-manager": "1" };

const state = await call("GET", "/api/dsh-mcp-manager");
eq(state.status, 200, "GET without segments returns the state");
eq(state.payload?.ok, true, "state response is a success envelope");
ok(String(state.payload?.data?.storePath).endsWith("servers.json"), "state exposes the config path");
eq(state.headers["cache-control"], "no-store", "API responses are not cacheable");

// 检查更新：Host 去读 GitHub，这里替掉全局 fetch 验证来源优先级与缓存。
const realFetch = globalThis.fetch;
let updateCalls = 0;
function mockGithub(handler) {
  globalThis.fetch = async (url, init) => {
    updateCalls += 1;
    return handler(String(url), init);
  };
}

mockGithub((url) =>
  url.includes("/releases/latest")
    ? new Response(
        JSON.stringify({
          tag_name: "v1.3.0",
          html_url: "https://github.com/Alinexia-max/dsh-mcp-manager/releases/tag/v1.3.0",
          published_at: "2026-10-01T00:00:00Z",
        }),
        { status: 200 },
      )
    : new Response("not found", { status: 404 }),
);
const updateRelease = await call("GET", "/api/dsh-mcp-manager/update?refresh=1");
eq(updateRelease.status, 200, "update route answers 200");
eq(updateRelease.payload?.data?.latestVersion, "1.3.0", "release tag is normalized to a bare version");
eq(updateRelease.payload?.data?.tagName, "v1.3.0", "tag name is kept verbatim");
eq(updateRelease.payload?.data?.source, "release", "a release wins over the manifest fallback");

// 仓库还没发 release 时回退到 main 分支的 package.json（contents API 的 base64 形态）。
mockGithub((url) =>
  url.includes("/contents/package.json")
    ? new Response(
        JSON.stringify({ content: Buffer.from(JSON.stringify({ version: "1.4.0" }), "utf8").toString("base64") }),
        { status: 200 },
      )
    : new Response("not found", { status: 404 }),
);
const updateManifest = await call("GET", "/api/dsh-mcp-manager/update?refresh=1");
eq(updateManifest.payload?.data?.latestVersion, "1.4.0", "manifest fallback supplies the version");
eq(updateManifest.payload?.data?.source, "package", "fallback source is reported");

// 不带 refresh 时命中缓存，不会再去打 GitHub。
const callsBeforeCache = updateCalls;
const updateCached = await call("GET", "/api/dsh-mcp-manager/update");
eq(updateCached.payload?.data?.latestVersion, "1.4.0", "cached check returns the previous answer");
eq(updateCalls, callsBeforeCache, "cached check skips the network");

// 两个来源都拿不到时返回 none，界面据此提示网络问题。
mockGithub(() => new Response("boom", { status: 500 }));
await call("GET", "/api/dsh-mcp-manager/update?refresh=1");
const updateDown = await call("GET", "/api/dsh-mcp-manager/update?refresh=1");
eq(updateDown.payload?.data?.source, "none", "unreachable sources degrade to none");
eq(updateDown.payload?.data?.latestVersion, null, "unreachable sources carry no version");
globalThis.fetch = realFetch;

// 无 profileContext 时不知道安装形态，只能给通用命令。
eq(updateRelease.payload?.data?.upgrade?.mode, "unknown", "without a profile the upgrade hint stays generic");
ok(
  String(updateRelease.payload?.data?.upgrade?.commands?.[0] ?? "").includes(
    "add https://github.com/Alinexia-max/dsh-mcp-manager",
  ),
  "the generic upgrade command points at the upstream repository",
);

const groups = state.payload?.data?.groups ?? [];
eq(groups.length, 2, "state groups servers by source");
eq(groups[0]?.id, "dsh", "the first group is the DSH store");
eq(groups[0]?.writable, true, "the DSH group is writable");
eq(groups[0]?.configPath, join(home, "mcp-manager", "servers.json"), "the DSH group exposes its config path");
eq(groups[1]?.id, "codebuddy", "the second group is the CodeBuddy source");
eq(groups[1]?.writable, false, "the CodeBuddy group is read-only");
eq(groups[1]?.configPath, codebuddyFile, "the CodeBuddy group exposes its config path");
eq(groups[1]?.servers.length, 3, "every CodeBuddy entry is listed");

const context7 = groups[1]?.servers.find((item) => item.serverName === "context7");
eq(context7?.env, { API_KEY: "***" }, "CodeBuddy secrets never leave the host in clear text");
eq(context7?.origin, "codebuddy", "discovered entries carry their source");
eq(context7?.importable, true, "stdio entries are importable");

const legacy = groups[1]?.servers.find((item) => item.serverName === "legacy");
eq(legacy?.importable, false, "sse entries are listed but not importable");
eq(legacy?.rawType, "sse", "the original type is reported for unsupported transports");

const githubEntry = groups[1]?.servers.find((item) => item.serverName === "github");
eq(githubEntry?.transport, "streamable-http", "http entries map to streamable-http");
ok(
  githubEntry?.placeholders.includes("headers.Authorization"),
  "placeholders are reported so the UI can warn about manual replacement",
);

const rejected = await call("POST", "/api/dsh-mcp-manager/servers", {
  headers: { "content-type": "application/json" },
  body: { serverName: "demo", transport: "stdio", command: "npx" },
});
eq(rejected.status, 403, "mutation without the marker header is forbidden");

const forbiddenHost = await call("GET", "/api/dsh-mcp-manager", {
  headers: { host: "evil.example.com" },
});
eq(forbiddenHost.status, 403, "unknown host is forbidden");

const wrongType = await call("POST", "/api/dsh-mcp-manager/servers", {
  headers: { "content-type": "text/plain", "x-dsh-mcp-manager": "1" },
  body: "{}",
});
eq(wrongType.status, 415, "mutations must be JSON");

const badName = await call("POST", "/api/dsh-mcp-manager/servers", {
  headers: MUTATION_HEADERS,
  body: { serverName: "bad name", transport: "stdio", command: "npx" },
});
eq(badName.status, 400, "invalid server name is rejected");
eq(badName.payload?.code, "error.input.serverName", "invalid name keeps its error code");

const created = await call("POST", "/api/dsh-mcp-manager/servers", {
  headers: MUTATION_HEADERS,
  body: {
    serverName: "demo",
    transport: "stdio",
    command: "npx",
    args: ["-y", "@modelcontextprotocol/server-everything"],
    env: { TOKEN: "abc" },
    enabled: false,
  },
});
eq(created.status, 200, "create succeeds");
const server = created.payload?.data;
eq(server?.serverName, "demo", "created server keeps its name");
eq(server?.transport, "stdio", "created server keeps its transport");
eq(server?.phase, "disabled", "disabled server reports disabled");
eq(server?.env, { TOKEN: "***" }, "create response masks secrets");
ok(typeof server?.id === "string" && server.id.length > 0, "create returns an id");

const duplicate = await call("POST", "/api/dsh-mcp-manager/servers", {
  headers: MUTATION_HEADERS,
  body: { serverName: "demo", transport: "stdio", command: "npx", enabled: false },
});
eq(duplicate.status, 409, "duplicate server name is rejected");
eq(duplicate.payload?.code, "error.server.duplicate", "duplicate keeps its error code");

const listed = await call("GET", "/api/dsh-mcp-manager/servers");
eq(listed.status, 200, "list succeeds");
eq(listed.payload?.data?.length, 1, "list returns the created server");

const updated = await call("POST", `/api/dsh-mcp-manager/servers/${server.id}/update`, {
  headers: MUTATION_HEADERS,
  body: {
    serverName: "demo",
    transport: "stdio",
    command: "node",
    env: { TOKEN: "***", EXTRA: "1" },
    enabled: false,
  },
});
eq(updated.status, 200, "update succeeds");
eq(updated.payload?.data?.command, "node", "update applies the new command");

const persisted = JSON.parse(await readFile(join(home, "mcp-manager", "servers.json"), "utf8"));
eq(persisted.servers[0].env, { TOKEN: "abc", EXTRA: "1" }, "*** keeps the stored secret, new keys are added");

const enabled = await call("POST", `/api/dsh-mcp-manager/servers/${server.id}/enable`, {
  headers: MUTATION_HEADERS,
  body: {},
});
eq(enabled.status, 200, "enable succeeds");
// 测试环境没有 mcp-client，也没有 ctx.plugin：失败必须变成可见的 error 状态，而不是静默成功。
eq(enabled.payload?.data?.phase, "error", "mount failure surfaces as an error phase");
ok(
  String(enabled.payload?.data?.error ?? "").length > 0,
  "mount failure carries a diagnostic message",
);

const tools = await call("GET", `/api/dsh-mcp-manager/servers/${server.id}/tools`);
eq(tools.status, 200, "tools query succeeds");
eq(tools.payload?.data, [], "no tools registered yet");

const unknown = await call("GET", "/api/dsh-mcp-manager/nope");
eq(unknown.status, 404, "unknown action returns 404");

const malformed = await call("POST", "/api/dsh-mcp-manager/servers", {
  headers: MUTATION_HEADERS,
  body: "{ not json",
});
eq(malformed.status, 400, "malformed JSON is rejected");
eq(malformed.payload?.code, "error.proto.invalidJson", "malformed JSON keeps its error code");

const wrongMethod = await call("PUT", "/api/dsh-mcp-manager/servers");
eq(wrongMethod.status, 405, "unsupported methods are rejected");

const removed = await call("POST", `/api/dsh-mcp-manager/servers/${server.id}/delete`, {
  headers: MUTATION_HEADERS,
  body: {},
});
eq(removed.status, 200, "delete succeeds");
eq((await call("GET", "/api/dsh-mcp-manager/servers")).payload?.data, [], "delete removes the entry");

const imported = await call("POST", "/api/dsh-mcp-manager/import", {
  headers: MUTATION_HEADERS,
  body: { source: "codebuddy", name: "context7" },
});
eq(imported.status, 200, "import copies a read-only entry into the local store");
eq(imported.payload?.data?.serverName, "context7", "imported entry keeps the source name");
eq(imported.payload?.data?.origin, "dsh", "imported entry is owned by DSH");
eq(imported.payload?.data?.env, { API_KEY: "***" }, "the response still masks the secret");

const persistedImport = JSON.parse(await readFile(join(home, "mcp-manager", "servers.json"), "utf8"));
eq(
  persistedImport.servers[0]?.env,
  { API_KEY: "secret-value" },
  "import reads the real secret on the host side, not from the browser",
);

const duplicateImport = await call("POST", "/api/dsh-mcp-manager/import", {
  headers: MUTATION_HEADERS,
  body: { source: "codebuddy", name: "context7" },
});
eq(duplicateImport.status, 409, "importing the same name twice is rejected");

const unsupportedImport = await call("POST", "/api/dsh-mcp-manager/import", {
  headers: MUTATION_HEADERS,
  body: { source: "codebuddy", name: "legacy" },
});
eq(unsupportedImport.status, 400, "unsupported transports cannot be imported");

const unknownImport = await call("POST", "/api/dsh-mcp-manager/import", {
  headers: MUTATION_HEADERS,
  body: { source: "unknown", name: "context7" },
});
eq(unknownImport.status, 400, "unknown sources are rejected");

// 额外来源：文件不存在时不出分组，存在时可发现、可导入。
const absentClaude = await call("GET", "/api/dsh-mcp-manager");
eq(
  (absentClaude.payload?.data?.groups ?? []).some((group) => group.id === "claude"),
  false,
  "sources without a config file are not listed",
);

await writeFile(
  claudeFile,
  JSON.stringify({ mcpServers: { claudeDemo: { command: "npx", args: ["-y", "demo"] } } }),
  "utf8",
);
const withClaude = await call("GET", "/api/dsh-mcp-manager");
const claudeGroup = (withClaude.payload?.data?.groups ?? []).find((group) => group.id === "claude");
eq(claudeGroup?.writable, false, "the Claude group is read-only");
eq(claudeGroup?.configPath, claudeFile, "the Claude group exposes its config path");
eq(claudeGroup?.servers?.[0]?.serverName, "claudeDemo", "Claude entries are discovered");

const claudeImport = await call("POST", "/api/dsh-mcp-manager/import", {
  headers: MUTATION_HEADERS,
  body: { source: "claude", name: "claudeDemo" },
});
eq(claudeImport.status, 200, "entries from any read-only source can be imported");

// 粘贴导入：一条新条目、一条重名、一条不支持的传输、一条非法名称。
const pasted = await call("POST", "/api/dsh-mcp-manager/import-json", {
  headers: MUTATION_HEADERS,
  body: {
    json: JSON.stringify({
      mcpServers: {
        pastedDemo: { command: "node", args: ["server.js"], env: { TOKEN: "pasted-secret" } },
        claudeDemo: { command: "node", args: ["dup.js"] },
        pastedSse: { type: "sse", url: "https://example.com/sse" },
        "bad.name": { command: "node" },
      },
    }),
  },
});
eq(pasted.status, 200, "paste import accepts an mcpServers fragment");
eq(pasted.payload?.data?.imported, ["pastedDemo"], "paste import creates the valid entries");
eq(
  (pasted.payload?.data?.skipped ?? []).map((item) => item.name),
  ["claudeDemo", "pastedSse", "bad.name"],
  "paste import reports every skipped entry",
);

const pastedStore = JSON.parse(await readFile(join(home, "mcp-manager", "servers.json"), "utf8"));
const pastedRecord = pastedStore.servers.find((item) => item.serverName === "pastedDemo");
eq(pastedRecord?.env, { TOKEN: "pasted-secret" }, "paste import keeps secrets on the host side");

const badPaste = await call("POST", "/api/dsh-mcp-manager/import-json", {
  headers: MUTATION_HEADERS,
  body: { json: "{ not json" },
});
eq(badPaste.status, 400, "invalid paste JSON is rejected");

// 试连：用一个真的会说 MCP 的小进程验证 stdio 握手，不经过宿主的挂载路径。
const fakeServer = [
  'let buffer = "";',
  'process.stdin.setEncoding("utf8");',
  'process.stdin.on("data", (chunk) => {',
  '  buffer += chunk;',
  '  let index;',
  '  while ((index = buffer.indexOf("\\n")) >= 0) {',
  '    const line = buffer.slice(0, index);',
  '    buffer = buffer.slice(index + 1);',
  '    if (line.trim() === "") continue;',
  '    const message = JSON.parse(line);',
  '    if (message.method === "initialize") {',
  '      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "fake-mcp", version: "9.9.9" }, instructions: "hello" } }) + "\\n");',
  '    } else if (message.method === "tools/list") {',
  '      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { tools: [{ name: "echo", description: "token=" + (process.env.PROBE_TOKEN || "missing") }, { name: "add", description: "sum" }] } }) + "\\n");',
  '    }',
  '  }',
  '});',
].join("\n");

const probeOk = await call("POST", "/api/dsh-mcp-manager/probe", {
  headers: MUTATION_HEADERS,
  body: { transport: "stdio", command: process.execPath, args: ["-e", fakeServer], env: { PROBE_TOKEN: "s3cret" } },
});
eq(probeOk.status, 200, "probe answers 200 for a working stdio server");
eq(probeOk.payload?.data?.serverName, "fake-mcp", "probe reports the server identity");
eq(probeOk.payload?.data?.serverVersion, "9.9.9", "probe reports the server version");
eq(probeOk.payload?.data?.tools?.length, 2, "probe lists the published tools");
eq(probeOk.payload?.data?.tools?.[0]?.description, "token=s3cret", "probe passes env to the child process");
eq(probeOk.payload?.data?.instructionsBytes, 5, "probe measures the instructions payload");
eq(probeOk.payload?.data?.warnings, [], "a clean probe carries no warning");
ok(
  typeof probeOk.payload?.data?.latencyMs === "number" && probeOk.payload.data.latencyMs >= 0,
  "probe reports the handshake latency",
);

// 编辑已有服务器时面板只能提交 ***，Host 必须从盘上补齐真实密钥。
const probeTarget = await call("POST", "/api/dsh-mcp-manager/servers", {
  headers: MUTATION_HEADERS,
  body: {
    serverName: "probeTarget",
    transport: "stdio",
    command: process.execPath,
    env: { PROBE_TOKEN: "stored-secret" },
    enabled: false,
  },
});
const probeReuse = await call("POST", "/api/dsh-mcp-manager/probe", {
  headers: MUTATION_HEADERS,
  body: {
    id: probeTarget.payload?.data?.id,
    transport: "stdio",
    command: process.execPath,
    args: ["-e", fakeServer],
    env: { PROBE_TOKEN: "***" },
  },
});
eq(probeReuse.status, 200, "probe works while editing an existing server");
eq(
  probeReuse.payload?.data?.tools?.[0]?.description,
  "token=stored-secret",
  "masked secrets are filled in from the stored record",
);

// 掩码补不到值时按空值发送，并用告警提醒用户。
const probeMasked = await call("POST", "/api/dsh-mcp-manager/probe", {
  headers: MUTATION_HEADERS,
  body: { transport: "stdio", command: process.execPath, args: ["-e", fakeServer], env: { PROBE_TOKEN: "***" } },
});
eq(probeMasked.status, 200, "probe tolerates an unresolved mask");
ok((probeMasked.payload?.data?.warnings ?? []).length > 0, "an unresolved mask is reported as a warning");
eq(probeMasked.payload?.data?.tools?.[0]?.description, "token=missing", "an unresolved mask is sent as an empty value");

// streamable-http 试连：起一个最小的 MCP over HTTP 服务，顺手验证 SSE 响应与会话头透传。
let sawAuthorization = null;
const httpServer = createServer((req, res) => {
  let raw = "";
  req.on("data", (chunk) => {
    raw += chunk;
  });
  req.on("end", () => {
    if (req.url === "/boom") {
      res.writeHead(500, { "content-type": "text/plain" });
      res.end("upstream exploded");
      return;
    }
    let message = {};
    try {
      message = JSON.parse(raw);
    } catch {
      message = {};
    }
    sawAuthorization = req.headers.authorization ?? null;
    if (message.method === "notifications/initialized") {
      res.writeHead(202);
      res.end();
      return;
    }
    if (message.method === "initialize") {
      res.writeHead(200, { "content-type": "application/json", "mcp-session-id": "sess-1" });
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: message.id,
          result: {
            protocolVersion: "2025-06-18",
            capabilities: { tools: {} },
            serverInfo: { name: "http-fake", version: "1.2.3" },
          },
        }),
      );
      return;
    }
    if (message.method === "tools/list") {
      // 会话头没带回来就拒绝：试连必须把 initialize 下发的 session 传给后续请求。
      if (req.headers["mcp-session-id"] !== "sess-1") {
        res.writeHead(400, { "content-type": "text/plain" });
        res.end("missing session");
        return;
      }
      // 故意回 SSE：验证客户端能从事件流里挑出 id 匹配的那条消息。
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(
        `event: message\ndata: ${JSON.stringify({
          jsonrpc: "2.0",
          id: message.id,
          result: { tools: [{ name: "search", description: "query" }] },
        })}\n\n`,
      );
      return;
    }
    res.writeHead(400, { "content-type": "text/plain" });
    res.end("unsupported");
  });
});
await new Promise((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
const httpPort = httpServer.address().port;

const probeHttpOk = await call("POST", "/api/dsh-mcp-manager/probe", {
  headers: MUTATION_HEADERS,
  body: {
    transport: "streamable-http",
    url: `http://127.0.0.1:${httpPort}/mcp`,
    headers: { authorization: "Bearer probe-token" },
  },
});
eq(probeHttpOk.status, 200, "probe answers 200 for a working http server");
eq(probeHttpOk.payload?.data?.transport, "streamable-http", "http probe reports its transport");
eq(probeHttpOk.payload?.data?.serverName, "http-fake", "http probe reads serverInfo");
eq(probeHttpOk.payload?.data?.protocolVersion, "2025-06-18", "http probe keeps the negotiated protocol version");
eq(probeHttpOk.payload?.data?.tools?.[0]?.name, "search", "http probe parses an SSE tool list");
eq(sawAuthorization, "Bearer probe-token", "http probe forwards the configured headers");

const probeHttpStatus = await call("POST", "/api/dsh-mcp-manager/probe", {
  headers: MUTATION_HEADERS,
  body: { transport: "streamable-http", url: `http://127.0.0.1:${httpPort}/boom` },
});
eq(probeHttpStatus.status, 502, "a non-2xx response fails the probe");
eq(probeHttpStatus.payload?.code, "error.probe.status", "http failures keep their error code");

httpServer.closeAllConnections?.();
await new Promise((resolve) => httpServer.close(resolve));

const probeNoCommand = await call("POST", "/api/dsh-mcp-manager/probe", {
  headers: MUTATION_HEADERS,
  body: { transport: "stdio", command: "   " },
});
eq(probeNoCommand.status, 400, "probe requires a command");
eq(probeNoCommand.payload?.code, "error.probe.command", "a missing command keeps its error code");

const probeSpawnFail = await call("POST", "/api/dsh-mcp-manager/probe", {
  headers: MUTATION_HEADERS,
  body: { transport: "stdio", command: "definitely-not-a-real-command-dsmm" },
});
eq(probeSpawnFail.status, 502, "a command that cannot start fails with 502");
ok(String(probeSpawnFail.payload?.error ?? "").length > 0, "spawn failure carries a readable message");

const probeNoMarker = await call("POST", "/api/dsh-mcp-manager/probe", {
  headers: { "content-type": "application/json" },
  body: { transport: "stdio", command: "node" },
});
eq(probeNoMarker.status, 403, "probe requires the mutation marker header");

// 升级命令：profile 的依赖形态决定命令，面板只负责显示与复制。
const { resolveUpgradeHint } = await import(new URL("../lib/upgrade.js", import.meta.url).href);
const profileDir = join(home, "profile");
await mkdir(join(profileDir, "linked-plugin", ".git"), { recursive: true });
const upgradeOptions = {
  packageName: "@local/dsh-mcp-manager",
  repoUrl: "https://github.com/Alinexia-max/dsh-mcp-manager",
  latestVersion: "1.3.0",
  profile: { name: "desktop", dir: profileDir },
};
await writeFile(
  join(profileDir, "package.json"),
  JSON.stringify({ dependencies: { "@local/dsh-mcp-manager": "link:./linked-plugin" } }),
  "utf8",
);
const linkHint = await resolveUpgradeHint(upgradeOptions);
eq(linkHint.mode, "git", "a link install with .git is upgraded in place");
eq(linkHint.profile, "desktop", "the profile name reaches the hint");
ok(linkHint.commands.includes("git pull"), "the git upgrade path pulls the sources first");
ok(linkHint.commands.includes("npm run build"), "the git upgrade path rebuilds afterwards");

await mkdir(join(profileDir, "plain-plugin"), { recursive: true });
await writeFile(
  join(profileDir, "package.json"),
  JSON.stringify({ dependencies: { "@local/dsh-mcp-manager": "link:./plain-plugin" } }),
  "utf8",
);
const pathHint = await resolveUpgradeHint(upgradeOptions);
eq(pathHint.mode, "path", "a link install without .git cannot be updated automatically");

await writeFile(
  join(profileDir, "package.json"),
  JSON.stringify({ dependencies: { "@local/dsh-mcp-manager": "1.2.0" } }),
  "utf8",
);
const packageHint = await resolveUpgradeHint(upgradeOptions);
eq(packageHint.mode, "package", "a registry install upgrades through the package manager");
eq(
  packageHint.commands,
  ["dsh plugin --profile desktop add @local/dsh-mcp-manager@1.3.0"],
  "a registry install is pinned to the version that was just discovered",
);

for (const dispose of disposers) await dispose();

console.log(`\nroutes: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
