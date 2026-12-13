function normalizeSchemas(value) {
  const out = [];
  for (const entry of value) {
    if (entry === null || typeof entry !== "object") continue;
    const raw = entry;
    if (typeof raw.name !== "string") continue;
    out.push({
      name: raw.name,
      ...typeof raw.description === "string" ? { description: raw.description } : {},
      ...raw.parameters === void 0 ? {} : { parameters: raw.parameters }
    });
  }
  return out;
}
function readToolSchemas(tools) {
  if (tools === null || typeof tools !== "object") return [];
  const service = tools;
  if (typeof service.schemas === "function") {
    try {
      const value = service.schemas();
      if (Array.isArray(value)) return normalizeSchemas(value);
    } catch {
    }
  }
  if (typeof service.getAll === "function") {
    try {
      const value = service.getAll();
      if (Array.isArray(value)) return normalizeSchemas(value);
    } catch {
    }
  }
  return [];
}
function cleanupMessage(result) {
  if (result !== null && typeof result === "object") {
    const error = result.cleanupError;
    if (typeof error === "string" && error !== "") return `\u8FDE\u63A5\u5DF2\u5173\u95ED\uFF1A${error}`;
  }
  return "\u8FDE\u63A5\u5DF2\u5173\u95ED";
}
function readConnectionStatus(status, now = Date.now()) {
  if (status === null || typeof status !== "object") return void 0;
  const raw = status;
  const state = raw.state;
  if (typeof state !== "string") return void 0;
  switch (state) {
    case "connected":
      return {
        phase: "ready",
        ...typeof raw.toolCount === "number" ? { toolCount: raw.toolCount } : {}
      };
    case "connecting":
      return { phase: "connecting" };
    case "reconnecting": {
      const attempt = typeof raw.attempt === "number" ? raw.attempt : 0;
      const maxAttempts = typeof raw.maxAttempts === "number" ? raw.maxAttempts : 0;
      const nextRetryAtMs = typeof raw.nextRetryAtMs === "number" ? raw.nextRetryAtMs : 0;
      const seconds = nextRetryAtMs > 0 ? Math.max(0, Math.round((nextRetryAtMs - now) / 1e3)) : 0;
      const progress = maxAttempts > 0 ? `\u7B2C ${attempt}/${maxAttempts} \u6B21` : `\u7B2C ${attempt} \u6B21`;
      const detail = typeof raw.lastError === "string" && raw.lastError !== "" ? `\uFF1A${raw.lastError}` : "";
      return {
        phase: "connecting",
        note: `\u91CD\u8FDE\u4E2D\uFF08${progress}${seconds > 0 ? `\uFF0C${seconds} \u79D2\u540E\u91CD\u8BD5` : ""}\uFF09${detail}`
      };
    }
    case "failed": {
      const lastError = typeof raw.lastError === "string" && raw.lastError !== "" ? raw.lastError : void 0;
      if (raw.reason === "gave-up") {
        return { phase: "exhausted", ...lastError === void 0 ? {} : { error: lastError } };
      }
      if (raw.reason === "reconnect-disabled") {
        return { phase: "error", error: lastError ?? "\u8FDE\u63A5\u5DF2\u65AD\u5F00\uFF0C\u4E14\u5DF2\u5173\u95ED\u81EA\u52A8\u91CD\u8FDE" };
      }
      return { phase: "error", error: lastError ?? "\u4E0A\u4E00\u6B21\u8FDE\u63A5\u672A\u5B8C\u6210\u6E05\u7406\uFF0C\u65E0\u6CD5\u91CD\u5EFA\u8FDE\u63A5" };
    }
    case "waiting-credentials":
      return {
        phase: "error",
        error: typeof raw.lastError === "string" && raw.lastError !== "" ? raw.lastError : "\u7F3A\u5C11\u51ED\u636E\uFF0C\u7B49\u5F85\u8865\u9F50\u540E\u91CD\u8FDE"
      };
    case "waiting-authorization":
      return {
        phase: "error",
        error: typeof raw.lastError === "string" && raw.lastError !== "" ? raw.lastError : "\u9700\u8981\u5148\u5B8C\u6210 OAuth \u6388\u6743"
      };
    case "closed":
      return { phase: "error", error: cleanupMessage(raw.result) };
    default:
      return void 0;
  }
}
function readProbeOutcome(value) {
  if (value === null || typeof value !== "object") return void 0;
  const raw = value;
  if (typeof raw.ok !== "boolean") return void 0;
  const info = raw.serverInfo !== null && typeof raw.serverInfo === "object" ? raw.serverInfo : {};
  return {
    ok: raw.ok,
    ...typeof raw.stage === "string" ? { stage: raw.stage } : {},
    ...typeof raw.message === "string" ? { message: raw.message } : {},
    serverInfo: {
      ...typeof info.name === "string" ? { name: info.name } : {},
      ...typeof info.version === "string" ? { version: info.version } : {}
    },
    toolNames: Array.isArray(raw.toolNames) ? raw.toolNames.filter((item) => typeof item === "string") : [],
    truncated: raw.truncated === true,
    durationMs: typeof raw.durationMs === "number" ? raw.durationMs : 0,
    ...typeof raw.closeConfirmed === "boolean" ? { closeConfirmed: raw.closeConfirmed } : {},
    ...typeof raw.cleanupError === "string" ? { cleanupError: raw.cleanupError } : {}
  };
}
export {
  readConnectionStatus,
  readProbeOutcome,
  readToolSchemas
};
