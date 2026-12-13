// 跨版本兼容层：0.2/0.3 的工具表、连接状态、上游试连结果与试连入参归一化。
import { readConnectionStatus, readProbeOutcome, readToolSchemas } from "../lib/mcp-compat.js";
import { PROBE_SERVER_NAME, probeInput } from "../lib/probe.js";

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

function throwsCode(task, code, message) {
  try {
    task();
  } catch (caught) {
    ok(caught?.code === code, `${message} (code ${caught?.code}, want ${code})`);
    return;
  }
  ok(false, `${message} (did not throw)`);
}

// ── 工具表：0.2 的 schemas() 与 0.3 的 getAll() ──────────────────────────────
const shared = [
  { name: "mcp__alpha__search", description: "search", parameters: { type: "object" } },
  { name: "plain_tool", description: "not an mcp tool" },
];

eq(
  readToolSchemas({
    schemas: () => shared,
    getAll: () => {
      throw new Error("schemas() must win");
    },
  }),
  shared,
  "0.2 hosts are read through schemas()",
);

eq(readToolSchemas({ getAll: () => shared }), shared, "0.3 hosts are read through getAll()");

// 0.3 的 schemas() 已不存在，但有些发行版会保留一个抛错的占位实现。
eq(
  readToolSchemas({
    schemas: () => {
      throw new Error("not implemented");
    },
    getAll: () => shared,
  }),
  shared,
  "a throwing schemas() falls through to getAll()",
);

eq(
  readToolSchemas({
    getAll: () => {
      throw new Error("duplicate tool name");
    },
  }),
  [],
  "a throwing getAll() degrades to an empty tool list",
);

eq(
  readToolSchemas({ getAll: () => [{ name: "ok" }, { description: "no name" }, null, "junk"] }),
  [{ name: "ok" }],
  "entries without a string name are dropped",
);

eq(
  readToolSchemas({ getAll: () => [{ name: "ok", description: 42, parameters: undefined }] }),
  [{ name: "ok" }],
  "non-string descriptions are dropped and missing parameters are omitted",
);

eq(readToolSchemas(undefined), [], "a host without a tools service has no tools");
eq(readToolSchemas({ schemas: () => "nope", getAll: () => "nope" }), [], "non-array results are ignored");

// ── 连接状态：0.3 的 McpConnectionStatus → 面板阶段 ──────────────────────────
const now = 1_700_000_000_000;

eq(
  readConnectionStatus({ state: "connected", toolCount: 4, connectedAt: now }),
  { phase: "ready", toolCount: 4 },
  "connected maps to ready with its tool count",
);
eq(readConnectionStatus({ state: "connected" }), { phase: "ready" }, "connected without a count stays countable by caller");
eq(readConnectionStatus({ state: "connecting" }), { phase: "connecting" }, "connecting maps to connecting");

eq(
  readConnectionStatus(
    { state: "reconnecting", attempt: 2, maxAttempts: 5, nextRetryAtMs: now + 12_400, lastError: "socket closed" },
    now,
  ),
  { phase: "connecting", note: "重连中（第 2/5 次，12 秒后重试）：socket closed" },
  "reconnecting becomes a connecting note with attempt progress and the remaining delay",
);

eq(
  readConnectionStatus({ state: "reconnecting", attempt: 1 }, now),
  { phase: "connecting", note: "重连中（第 1 次）" },
  "reconnecting without optional fields keeps a minimal note",
);

eq(
  readConnectionStatus({ state: "failed", reason: "gave-up", lastError: "ECONNREFUSED" }),
  { phase: "exhausted", error: "ECONNREFUSED" },
  "gave-up maps to exhausted with the upstream reason",
);
eq(
  readConnectionStatus({ state: "failed", reason: "gave-up" }),
  { phase: "exhausted" },
  "gave-up without a message still maps to exhausted",
);
eq(
  readConnectionStatus({ state: "failed", reason: "reconnect-disabled" }),
  { phase: "error", error: "连接已断开，且已关闭自动重连" },
  "reconnect-disabled maps to error",
);
eq(
  readConnectionStatus({ state: "failed", reason: "unclosed-generation" }),
  { phase: "error", error: "上一次连接未完成清理，无法重建连接" },
  "unclosed-generation maps to error",
);
eq(
  readConnectionStatus({ state: "waiting-credentials" }),
  { phase: "error", error: "缺少凭据，等待补齐后重连" },
  "waiting-credentials surfaces as a credential error",
);
eq(
  readConnectionStatus({ state: "waiting-authorization", lastError: "authorize at https://example.com" }),
  { phase: "error", error: "authorize at https://example.com" },
  "waiting-authorization keeps the upstream hint",
);
eq(
  readConnectionStatus({ state: "closed", result: { cleanupError: "stdio still open" } }),
  { phase: "error", error: "连接已关闭：stdio still open" },
  "closed reports the cleanup error",
);
eq(
  readConnectionStatus({ state: "closed" }),
  { phase: "error", error: "连接已关闭" },
  "closed without a cleanup error still explains itself",
);
eq(readConnectionStatus({ state: "something-new" }), undefined, "unknown states fall back to the caller");
eq(readConnectionStatus(null), undefined, "a missing status is not a state");

// ── 上游试连结果 ────────────────────────────────────────────────────────────
eq(
  readProbeOutcome({
    ok: true,
    serverInfo: { name: "fake", version: "1.0.0" },
    toolNames: ["a", 2, "b"],
    truncated: true,
    durationMs: 34,
    closeConfirmed: true,
    cleanupError: "child still running",
  }),
  {
    ok: true,
    serverInfo: { name: "fake", version: "1.0.0" },
    toolNames: ["a", "b"],
    truncated: true,
    durationMs: 34,
    closeConfirmed: true,
    cleanupError: "child still running",
  },
  "a successful upstream probe is normalized",
);

eq(
  readProbeOutcome({ ok: false, stage: "list", message: "tools/list failed" }),
  {
    ok: false,
    stage: "list",
    message: "tools/list failed",
    serverInfo: {},
    toolNames: [],
    truncated: false,
    durationMs: 0,
  },
  "a failed upstream probe keeps its stage and message",
);

eq(readProbeOutcome({ ok: "yes" }), undefined, "a shape without a boolean ok is not an upstream result");
eq(readProbeOutcome(null), undefined, "null is not an upstream result");

// ── 试连入参：面板请求体 → 上游配置 ──────────────────────────────────────────
const stdio = probeInput({
  transport: "stdio",
  command: " node ",
  args: ["-y", "pkg"],
  env: { TOKEN: "plain" },
  cwd: " /tmp ",
  serverName: "ignored",
  timeoutMs: 5000,
});
eq(
  stdio.config,
  {
    serverName: PROBE_SERVER_NAME,
    transport: "stdio",
    command: "node",
    args: ["-y", "pkg"],
    env: { TOKEN: "plain" },
    cwd: "/tmp",
  },
  "stdio probes carry a placeholder server name and the trimmed transport settings",
);
eq(stdio.timeoutMs, 5000, "the requested timeout is forwarded");
eq(stdio.warnings, [], "a fully specified probe has no warning");

const httpProbe = probeInput({
  transport: "streamable-http",
  url: " https://example.com/mcp ",
  headers: { Authorization: "Bearer x" },
});
eq(
  httpProbe.config,
  {
    serverName: PROBE_SERVER_NAME,
    transport: "streamable-http",
    url: "https://example.com/mcp",
    headers: { Authorization: "Bearer x" },
  },
  "http probes normalize the url and keep the headers",
);
eq(httpProbe.timeoutMs, 12000, "probes default to a 12 second budget");
ok(!("cwd" in httpProbe.config), "http probes do not carry a stdio cwd");
ok(PROBE_SERVER_NAME.length <= 32, "the placeholder server name fits the upstream name limit");

// 编辑已有服务器时，面板只能提交掩码；真实值必须由盘上的记录补齐。
const previous = {
  id: "srv-1",
  serverName: "saved",
  enabled: true,
  transport: "stdio",
  command: "npx",
  args: [],
  env: { TOKEN: "secret-value", OTHER: "kept" },
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
};
const masked = probeInput({ id: "srv-1", transport: "stdio", command: "npx", env: { TOKEN: "***", OTHER: "" } }, previous);
eq(masked.config.env, { TOKEN: "secret-value", OTHER: "" }, "masks are resolved from the stored record");
eq(masked.warnings, [], "a resolved mask is not a warning");

const unresolved = probeInput({ transport: "stdio", command: "npx", env: { TOKEN: "***" } });
eq(unresolved.config.env, {}, "an unresolved mask is sent as an empty value");
eq(unresolved.warnings.length, 1, "an unresolved mask is reported as a warning");

throwsCode(() => probeInput({ transport: "stdio", command: "npx", timeoutMs: 10 }), "error.probe.timeout", "an out-of-range timeout is rejected");
throwsCode(() => probeInput("nope"), "error.probe.body", "a non-object body is rejected");
throwsCode(() => probeInput({ transport: "sse", url: "https://example.com/sse" }), "error.probe.transport", "unsupported transports are rejected");

console.log(`\ncompat: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
