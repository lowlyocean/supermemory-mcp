import Supermemory, { SupermemoryError } from "supermemory";
import type { Config } from "./config.js";
import { log } from "./logger.js";

export function createSupermemoryClient(config: Config): Supermemory {
  return new Supermemory({
    baseUrl: config.SUPERMEMORY_BASE_URL,
    apiKey: config.SUPERMEMORY_API_KEY,
    timeoutInSeconds: 60,
    maxRetries: 1,
  });
}

/** Resolve the namespace for a tool call: explicit arg wins, else the configured default. */
export function resolveNamespace(explicit: string | undefined, config: Config): string {
  const ns = (explicit ?? "").trim();
  return ns.length > 0 ? ns : config.SUPERMEMORY_DEFAULT_NAMESPACE;
}

/** Map any thrown value into a concise human-readable error message. */
export function describeError(err: unknown): string {
  if (err instanceof SupermemoryError) {
    const status = err.statusCode !== undefined ? ` (HTTP ${err.statusCode})` : "";
    const bodyText = extractBodyMessage(err.body);
    const requestId = err.requestId ? ` [request ${err.requestId}]` : "";
    return `Supermemory API error${status}: ${err.message}${bodyText}${requestId}`;
  }
  if (err instanceof Error) return err.message;
  return String(err);
}

function extractBodyMessage(body: unknown): string {
  if (body == null) return "";
  if (typeof body === "string") return ` — ${truncate(body)}`;
  if (typeof body === "object") {
    const obj = body as Record<string, unknown>;
    for (const key of ["message", "error", "detail", "title"]) {
      const v = obj[key];
      if (typeof v === "string" && v.length > 0) return ` — ${truncate(v)}`;
    }
  }
  return "";
}

function truncate(s: string, max = 500): string {
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

/** Log-and-return helper used by tool handlers. */
export function toolError(err: unknown, context: string): { isError: true; content: Array<{ type: "text"; text: string }> } {
  const message = describeError(err);
  log.warn(`${context} failed`, { error: message });
  return { isError: true, content: [{ type: "text" as const, text: message }] };
}

/** Serialize a tool result payload as JSON text content. */
export function ok(data: unknown): { content: Array<{ type: "text"; text: string }> } {
  return {
    content: [{ type: "text" as const, text: typeof data === "string" ? data : JSON.stringify(data, null, 2) }],
  };
}