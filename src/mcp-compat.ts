import type { ToolSchema } from "./host-types.js";

/**
 * dsh 0.2 / 0.3 的兼容层。
 *
 * 0.3.0-rc.1 改了三处本插件依赖的接口：
 * 1. `ctx.tools.schemas()` 被 `ctx.tools.getAll()` 取代（条目本身仍带 name/description/parameters）；
 * 2. `@deepseek-ai/dsh-mcp-client` 不再导出 `probeServer` / `connectionStatusOf`，
 *    改由 `McpClientHost` 提供 validate / mount / probe，`mount()` 的 ready 直接给状态句柄；
 * 3. 连接状态多了 `waiting-credentials` / `waiting-authorization` / `reconnecting` 等取值。
 *
 * 这里全部按鸭子类型读取：拿不到新接口就退回 0.2 的行为，拿得到就用上游的权威结果。
 */

/** 只保留面板展示需要的三列；两代接口的条目都满足这个形状。 */
function normalizeSchemas(value: readonly unknown[]): ToolSchema[] {
  const out: ToolSchema[] = [];
  for (const entry of value) {
    if (entry === null || typeof entry !== "object") continue;
    const raw = entry as Record<string, unknown>;
    if (typeof raw.name !== "string") continue;
    out.push({
      name: raw.name,
      ...(typeof raw.description === "string" ? { description: raw.description } : {}),
      ...(raw.parameters === undefined ? {} : { parameters: raw.parameters }),
    });
  }
  return out;
}

/**
 * 列出当前工具表。
 *
 * 0.2.x 走 `schemas()`，0.3 走 `getAll()`；两者都可能抛错（同名多定义、正在派发工具），
 * 面板只做展示，读失败就当没有工具，不能让整个请求挂掉。
 */
export function readToolSchemas(tools: unknown): ToolSchema[] {
  if (tools === null || typeof tools !== "object") return [];
  const service = tools as { schemas?: unknown; getAll?: unknown };
  if (typeof service.schemas === "function") {
    try {
      const value = (service.schemas as () => unknown)();
      if (Array.isArray(value)) return normalizeSchemas(value);
    } catch {
      // 0.3 没有 schemas()；其它异常也退回"没有工具"。
    }
  }
  if (typeof service.getAll === "function") {
    try {
      const value = (service.getAll as () => unknown)();
      if (Array.isArray(value)) return normalizeSchemas(value);
    } catch {
      // 同一名字出现多个定义时 getAll() 会抛错。
    }
  }
  return [];
}

/** 面板使用的阶段；与 client-types.ts 的 Phase 保持一致。 */
export type ConnectionPhase = "disabled" | "connecting" | "ready" | "error" | "exhausted" | "external";

export interface StatusPhase {
  phase: ConnectionPhase;
  /** 上游给出的失败原因（诊断文本）。 */
  error?: string;
  /** 非致命提示，例如"重连中（第 2/10 次，12 秒后重试）"。 */
  note?: string;
  /** 当前代已注册的工具数。 */
  toolCount?: number;
}

function cleanupMessage(result: unknown): string {
  if (result !== null && typeof result === "object") {
    const error = (result as { cleanupError?: unknown }).cleanupError;
    if (typeof error === "string" && error !== "") return `连接已关闭：${error}`;
  }
  return "连接已关闭";
}

/**
 * 把上游 `McpConnectionStatus` 翻成面板阶段。
 *
 * @param status 上游状态句柄的 `current()` 结果；不认识时返回 undefined，调用方退回旧推断。
 * @param now 计算"N 秒后重试"的基准时间，测试可注入。
 */
export function readConnectionStatus(status: unknown, now = Date.now()): StatusPhase | undefined {
  if (status === null || typeof status !== "object") return undefined;
  const raw = status as Record<string, unknown>;
  const state = raw.state;
  if (typeof state !== "string") return undefined;
  switch (state) {
    case "connected":
      return {
        phase: "ready",
        ...(typeof raw.toolCount === "number" ? { toolCount: raw.toolCount } : {}),
      };
    case "connecting":
      return { phase: "connecting" };
    case "reconnecting": {
      const attempt = typeof raw.attempt === "number" ? raw.attempt : 0;
      const maxAttempts = typeof raw.maxAttempts === "number" ? raw.maxAttempts : 0;
      const nextRetryAtMs = typeof raw.nextRetryAtMs === "number" ? raw.nextRetryAtMs : 0;
      const seconds = nextRetryAtMs > 0 ? Math.max(0, Math.round((nextRetryAtMs - now) / 1000)) : 0;
      const progress = maxAttempts > 0 ? `第 ${attempt}/${maxAttempts} 次` : `第 ${attempt} 次`;
      const detail = typeof raw.lastError === "string" && raw.lastError !== "" ? `：${raw.lastError}` : "";
      return {
        phase: "connecting",
        note: `重连中（${progress}${seconds > 0 ? `，${seconds} 秒后重试` : ""}）${detail}`,
      };
    }
    case "failed": {
      const lastError = typeof raw.lastError === "string" && raw.lastError !== "" ? raw.lastError : undefined;
      if (raw.reason === "gave-up") {
        return { phase: "exhausted", ...(lastError === undefined ? {} : { error: lastError }) };
      }
      if (raw.reason === "reconnect-disabled") {
        return { phase: "error", error: lastError ?? "连接已断开，且已关闭自动重连" };
      }
      return { phase: "error", error: lastError ?? "上一次连接未完成清理，无法重建连接" };
    }
    case "waiting-credentials":
      return {
        phase: "error",
        error: typeof raw.lastError === "string" && raw.lastError !== "" ? raw.lastError : "缺少凭据，等待补齐后重连",
      };
    case "waiting-authorization":
      return {
        phase: "error",
        error: typeof raw.lastError === "string" && raw.lastError !== "" ? raw.lastError : "需要先完成 OAuth 授权",
      };
    case "closed":
      return { phase: "error", error: cleanupMessage(raw.result) };
    default:
      return undefined;
  }
}

/** 上游 probe 结果（0.2.2 与 0.3 同形）。 */
export interface ProbeOutcome {
  ok: boolean;
  /** 失败阶段：connect（握手）或 list（列工具）。 */
  stage?: string;
  message?: string;
  serverInfo: { name?: string; version?: string };
  /** 工具的**原始**名字；上游不返回描述。 */
  toolNames: string[];
  truncated: boolean;
  durationMs: number;
  closeConfirmed?: boolean;
  cleanupError?: string;
}

/** 形状不认识时返回 undefined，调用方退回本地试连实现。 */
export function readProbeOutcome(value: unknown): ProbeOutcome | undefined {
  if (value === null || typeof value !== "object") return undefined;
  const raw = value as Record<string, unknown>;
  if (typeof raw.ok !== "boolean") return undefined;
  const info = raw.serverInfo !== null && typeof raw.serverInfo === "object" ? (raw.serverInfo as Record<string, unknown>) : {};
  return {
    ok: raw.ok,
    ...(typeof raw.stage === "string" ? { stage: raw.stage } : {}),
    ...(typeof raw.message === "string" ? { message: raw.message } : {}),
    serverInfo: {
      ...(typeof info.name === "string" ? { name: info.name } : {}),
      ...(typeof info.version === "string" ? { version: info.version } : {}),
    },
    toolNames: Array.isArray(raw.toolNames)
      ? raw.toolNames.filter((item): item is string => typeof item === "string")
      : [],
    truncated: raw.truncated === true,
    durationMs: typeof raw.durationMs === "number" ? raw.durationMs : 0,
    ...(typeof raw.closeConfirmed === "boolean" ? { closeConfirmed: raw.closeConfirmed } : {}),
    ...(typeof raw.cleanupError === "string" ? { cleanupError: raw.cleanupError } : {}),
  };
}
