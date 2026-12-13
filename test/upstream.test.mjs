// 0.3 上游路径：用一个桩模块模拟 McpClientHost，验证挂载、权威状态、上游试连。
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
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

async function throwsCode(task, statusCode, code, message) {
  try {
    await task();
  } catch (caught) {
    ok(
      caught?.statusCode === statusCode && caught?.code === code,
      `${message} (got ${caught?.statusCode}/${caught?.code}, want ${statusCode}/${code})`,
    );
    return;
  }
  ok(false, `${message} (did not throw)`);
}

const home = await mkdtemp(join(tmpdir(), "dsh-mcp-manager-upstream-"));
process.env.DSH_HOME = home;

// 桩模块放在 profile 下：loadModule() 优先从 profile 目录解析 mcp-client。
const profileDir = join(home, "profile");
const packageDir = join(profileDir, "node_modules", "@deepseek-ai", "dsh-mcp-client");
await mkdir(packageDir, { recursive: true });
await writeFile(join(profileDir, "package.json"), JSON.stringify({ name: "stub-profile", private: true }), "utf8");
await writeFile(
  join(packageDir, "package.json"),
  JSON.stringify({ name: "@deepseek-ai/dsh-mcp-client", version: "0.3.0-rc.1", type: "module", main: "index.js" }),
  "utf8",
);
await writeFile(
  join(packageDir, "index.js"),
  `globalThis.__dsmmStubDisposed = globalThis.__dsmmStubDisposed ?? 0;

export const name = "mcp-client-stub";
export const inject = [];
export function apply() {}

/** 0.2 只有这个 schema；0.3 的 host.mount 要求已解析的配置。 */
export function Config(input) {
  return { toolLoading: "lazy", ...input };
}

export class McpClientHost {
  constructor(ctx) {
    this.ctx = ctx;
  }

  validate(input, path) {
    if (typeof input.command !== "string" || input.command === "") throw new Error("command 不能为空");
    if (input.command === "reject-me") throw new Error("stub 拒收这条命令");
    const fromPath = typeof path?.[0] === "string" && path[0] !== "" ? path[0] : input.serverName;
    return { toolLoading: "eager", catalogDescriptionMaxLength: 160, ...input, serverName: fromPath };
  }

  mount(config) {
    const serverName = String(config.serverName);
    const state = serverName === "flaky" ? "reconnecting" : serverName === "gaveup" ? "failed" : "connected";
    const handle = {
      current() {
        if (state === "reconnecting") {
          return { state, attempt: 2, maxAttempts: 5, nextRetryAtMs: Date.now() + 20000, lastError: "stub 断线" };
        }
        if (state === "failed") return { state, reason: "gave-up", lastError: "连接被拒绝" };
        return { state, toolCount: 3, connectedAt: Date.now() };
      },
    };
    return {
      ready: Promise.resolve(handle),
      dispose() {
        globalThis.__dsmmStubDisposed += 1;
      },
    };
  }

  async probe(config, options) {
    globalThis.__dsmmStubLastProbe = config;
    if (config.command === "probe-throw") throw new Error("stub 崩了");
    if (config.command === "probe-fail") {
      return {
        ok: false,
        stage: "connect",
        message: "stub 握手失败",
        serverInfo: {},
        toolNames: [],
        truncated: false,
        durationMs: 7,
      };
    }
    if (config.command === "cleanup-bad") {
      return {
        ok: true,
        serverInfo: { name: "stub-mcp" },
        toolNames: ["alpha"],
        truncated: false,
        durationMs: 9,
        cleanupError: "子进程未退出",
      };
    }
    return {
      ok: true,
      serverInfo: { name: "stub-mcp", version: "2.0.0" },
      toolNames: ["alpha", "beta"],
      truncated: false,
      durationMs: typeof options?.timeoutMs === "number" ? options.timeoutMs : 0,
      closeConfirmed: true,
    };
  }
}
`,
  "utf8",
);

const { createSupervisor } = await import(new URL("../lib/servers.js", import.meta.url).href);
const { PROBE_SERVER_NAME } = await import(new URL("../lib/probe.js", import.meta.url).href);

const warnings = [];
// 0.3 的工具表：只有 getAll()。挂载后由宿主填进来，模拟工具注册发生在 mount 之后。
let hostTools = [];
const ctx = {
  profileContext: { name: "stub", dir: profileDir },
  tools: { getAll: () => hostTools },
  logger: { warn: (message) => warnings.push(message) },
  effect: () => () => undefined,
};

const supervisor = createSupervisor({ ctx, autostart: false, log: (message) => warnings.push(message) });
await supervisor.ready;

const stub = await supervisor.create({ serverName: "stub", transport: "stdio", command: "stub-cmd" });
eq(stub.phase, "ready", "a 0.3 host mount reports ready");
eq(stub.note, undefined, "a healthy connection carries no note");
eq(stub.error, undefined, "a healthy connection carries no error");

hostTools = [
  { name: "mcp__stub__alpha", description: "from ctx.tools" },
  { name: "mcp__other__search", description: "mounted by the profile" },
];
const tools = await supervisor.tools(stub.id);
eq(tools.length, 1, "0.3 tools are read through getAll()");
eq(tools[0], { name: "mcp__stub__alpha", rawName: "alpha", description: "from ctx.tools" }, "getAll() entries keep their description");

const listed = await supervisor.list();
eq(listed[0].toolCount, 3, "the upstream status handle wins over the host tool table");
const state = await supervisor.state();
eq(state.external[0]?.serverName, "other", "getAll() tools back the external server list");
eq(state.external[0]?.toolCount, 1, "the external tool count comes from getAll()");

const flaky = await supervisor.create({ serverName: "flaky", transport: "stdio", command: "stub-cmd" });
eq(flaky.phase, "connecting", "a reconnecting handle keeps the server in connecting");
ok(String(flaky.note).startsWith("重连中（第 2/5 次"), "the reconnecting note explains the attempt budget");
ok(String(flaky.note).endsWith("：stub 断线"), "the reconnecting note carries the upstream reason");

const gaveup = await supervisor.create({ serverName: "gaveup", transport: "stdio", command: "stub-cmd" });
eq(gaveup.phase, "exhausted", "a gave-up handle maps to exhausted");
eq(gaveup.error, "连接被拒绝", "the gave-up reason reaches the panel");

// host.validate 的拒绝要在 mount 之前变成可读错误，而不是让整条请求 500。
const rejected = await supervisor.create({ serverName: "rejected", transport: "stdio", command: "reject-me" });
eq(rejected.phase, "error", "a rejected config leaves the server in error");
ok(String(rejected.error).includes("stub 拒收这条命令"), "the validator message reaches the panel");

// 上游试连：与真实挂载同一条路径（validate → probe）。
const probe = await supervisor.probe({ transport: "stdio", command: "stub-cmd", timeoutMs: 3000 });
eq(probe.transport, "stdio", "upstream probes report their transport");
eq(probe.serverName, "stub-mcp", "upstream probes report serverInfo.name");
eq(probe.serverVersion, "2.0.0", "upstream probes report serverInfo.version");
eq(
  probe.tools,
  [
    { name: "alpha", description: "" },
    { name: "beta", description: "" },
  ],
  "upstream probes list raw tool names without descriptions",
);
eq(probe.latencyMs, 3000, "the requested probe timeout is forwarded upstream");
eq(probe.hasMore, false, "an untruncated upstream probe reports no more tools");
eq(probe.warnings, [], "a clean upstream probe carries no warning");

const lastProbe = globalThis.__dsmmStubLastProbe;
eq(lastProbe?.serverName, PROBE_SERVER_NAME, "upstream probes use the placeholder server name");
eq(lastProbe?.toolLoading, "eager", "upstream probes go through host.validate before reaching the host");
eq(lastProbe?.command, "stub-cmd", "the probe command reaches the host");

await throwsCode(
  () => supervisor.probe({ transport: "stdio", command: "probe-fail" }),
  502,
  "error.probe.connect",
  "a failed upstream probe keeps its stage in the error code",
);
await throwsCode(
  () => supervisor.probe({ transport: "stdio", command: "probe-throw" }),
  502,
  "error.probe.upstream",
  "an upstream probe that throws becomes a 502",
);

const cleanup = await supervisor.probe({ transport: "stdio", command: "cleanup-bad" });
ok(
  cleanup.warnings.some((item) => item.includes("连接未完全清理：子进程未退出")),
  "a cleanup error becomes a warning instead of a failure",
);

await supervisor.dispose();
ok(globalThis.__dsmmStubDisposed >= 3, "disposing the manager disposes every mounted instance");
eq(warnings, [], "the 0.3 path does not log spurious warnings");

// ── 0.2.2：没有 McpClientHost，状态句柄要等实例注册后才能取到 ────────────────
const profile022 = join(home, "profile-022");
const package022 = join(profile022, "node_modules", "@deepseek-ai", "dsh-mcp-client");
await mkdir(package022, { recursive: true });
await writeFile(join(profile022, "package.json"), JSON.stringify({ name: "stub-profile-022", private: true }), "utf8");
await writeFile(
  join(package022, "package.json"),
  JSON.stringify({ name: "@deepseek-ai/dsh-mcp-client", version: "0.2.2-rc.5", type: "module", main: "index.js" }),
  "utf8",
);
await writeFile(
  join(package022, "index.js"),
  `export const name = "mcp-client-022";
export const inject = [];
export function Config(input) {
  return { args: [], env: {}, ...input };
}

let calls = 0;

/** 上游在实例注册前返回 undefined，注册后才给句柄。 */
export function connectionStatusOf() {
  calls += 1;
  if (calls === 1) return undefined;
  return {
    current: () => ({ state: "reconnecting", attempt: 1, maxAttempts: 3, nextRetryAtMs: Date.now() + 5000, lastError: "022 断线" }),
  };
}
`,
  "utf8",
);

let disposed022 = 0;
const ctx022 = {
  profileContext: { name: "stub-022", dir: profile022 },
  tools: { schemas: () => [] },
  logger: { warn: () => undefined },
  effect: () => () => undefined,
  plugin() {
    const fiber = { dispose: () => { disposed022 += 1; }, then: (resolve) => { resolve(undefined); return fiber; } };
    return fiber;
  },
};
const supervisor022 = createSupervisor({ ctx: ctx022, autostart: false, log: () => undefined });
await supervisor022.ready;
const legacy = await supervisor022.create({ serverName: "legacy", transport: "stdio", command: "stub-cmd" });
eq(legacy.phase, "connecting", "0.2.2 status is attached once the instance registers");
ok(String(legacy.note).startsWith("重连中（第 1/3 次"), "the 0.2.2 reconnect note reaches the panel");
await supervisor022.dispose();
ok(disposed022 >= 1, "0.2.x mounts are disposed through the fiber");

console.log(`\nupstream: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
