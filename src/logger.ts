import type { Config } from "./config.js";

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 } as const;
type Level = keyof typeof LEVELS;

let threshold: number = LEVELS.info;

export function setLogLevel(level: Level): void {
  threshold = LEVELS[level];
}

function emit(level: Level, msg: string, extra?: Record<string, unknown>): void {
  if (LEVELS[level] < threshold) return;
  const entry = {
    ts: new Date().toISOString(),
    level,
    msg,
    ...(extra ?? {}),
  };
  const line = JSON.stringify(entry);
  if (level === "error") console.error(line);
  else console.log(line);
}

export const log = {
  debug: (msg: string, extra?: Record<string, unknown>) => emit("debug", msg, extra),
  info: (msg: string, extra?: Record<string, unknown>) => emit("info", msg, extra),
  warn: (msg: string, extra?: Record<string, unknown>) => emit("warn", msg, extra),
  error: (msg: string, extra?: Record<string, unknown>) => emit("error", msg, extra),
};

/** Log the startup posture (auth enabled/disabled, origins policy). */
export function logStartup(config: Config, authEnabled: boolean): void {
  log.info("supermemory-mcp starting", {
    port: config.MCP_PORT,
    baseUrl: config.SUPERMEMORY_BASE_URL,
    defaultNamespace: config.SUPERMEMORY_DEFAULT_NAMESPACE,
    auth: authEnabled ? "bearer-token" : "OPEN",
  });
  if (!authEnabled) {
    log.warn(
      "MCP_AUTH_TOKEN is empty — the server is open to anyone who can reach it. " +
        "Set MCP_AUTH_TOKEN in .env for any non-local deployment."
    );
  }
}