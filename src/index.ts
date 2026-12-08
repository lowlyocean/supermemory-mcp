import { createServer } from "node:http";
import { timingSafeEqual } from "node:crypto";
import { validateOriginHeader } from "@modelcontextprotocol/server";
import { toNodeHandler } from "@modelcontextprotocol/node";
import { loadConfig, parseAllowedOrigins } from "./config.js";
import { log, logStartup, setLogLevel } from "./logger.js";
import { createSupermemoryClient } from "./supermemory.js";
import { createMcpHttpHandler } from "./server.js";

const MAX_BODY_BYTES = 50 * 1024 * 1024; // 50 MB — large file uploads via base64

function main(): void {
  let config;
  try {
    config = loadConfig();
  } catch (err) {
    console.error(`[supermemory-mcp] ${(err as Error).message}`);
    process.exit(1);
  }

  setLogLevel(config.LOG_LEVEL);
  const authEnabled = config.MCP_AUTH_TOKEN.trim().length > 0;
  const allowedOrigins = parseAllowedOrigins(config.MCP_ALLOWED_ORIGINS);

  const client = createSupermemoryClient(config);
  const mcpHandler = createMcpHttpHandler(client, config);
  const serveMcp = toNodeHandler(mcpHandler, {
    maxRequestBodySize: MAX_BODY_BYTES,
    onerror: (err) => log.error("MCP handler error", { error: err.message }),
  });

  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");

    // -- health endpoint: always unauthenticated so container healthchecks work
    if (url.pathname === "/healthz") {
      if (req.method !== "GET" && req.method !== "HEAD") {
        res.writeHead(405, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "method not allowed" }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ status: "ok", service: "supermemory-mcp" }));
      return;
    }

    // -- everything else is the MCP endpoint
    if (url.pathname !== "/mcp" && url.pathname !== "/" && url.pathname !== "") {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "not found", hint: "POST /mcp" }));
      return;
    }

    // Origin validation (DNS-rebinding / CSRF protection for browser clients).
    if (allowedOrigins !== null) {
      const result = validateOriginHeader(req.headers.origin, allowedOrigins);
      if (!result.ok) {
        log.warn("rejected request: invalid Origin header", { origin: req.headers.origin });
        res.writeHead(403, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "forbidden", error_description: result.message }));
        return;
      }
    }

    // Static bearer auth. Accepted via either:
    //   1. Authorization: Bearer <token>   (standard)
    //   2. ?token=<token> query parameter  (for clients that configure by URL
    //      only and cannot send custom headers, e.g. Home Assistant's MCP Client)
    if (authEnabled) {
      const authHeader = req.headers.authorization;
      const raw = typeof authHeader === "string" ? authHeader : undefined;
      const headerToken = raw?.startsWith("Bearer ") ? raw.slice(7).trim() : undefined;
      const queryToken = url.searchParams.get("token") ?? undefined;
      const candidate = headerToken ?? queryToken;
      if (!candidate || !constantTimeEquals(candidate, config.MCP_AUTH_TOKEN)) {
        res.writeHead(401, {
          "content-type": "application/json",
          "www-authenticate": 'Bearer realm="supermemory-mcp"',
        });
        res.end(JSON.stringify({ error: "unauthorized", error_description: "Missing or invalid bearer token." }));
        return;
      }
      // Tokens in query strings are visible to proxies and access logs; note it.
      if (!headerToken && queryToken) {
        log.debug("authenticated via query-string token (prefer the Authorization header)");
      }
    }

    void serveMcp(req, res);
  });

  server.on("error", (err) => {
    log.error("HTTP server error", { error: err.message });
  });

  server.listen(config.MCP_PORT, () => {
    logStartup(config, authEnabled);
    log.info(`listening on http://0.0.0.0:${config.MCP_PORT} (MCP endpoint: /mcp, health: /healthz)`);
  });

  const shutdown = async (signal: string) => {
    log.info(`received ${signal}, shutting down`);
    try {
      await mcpHandler.close();
    } catch (err) {
      log.warn("handler close failed", { error: (err as Error).message });
    }
    server.close(() => process.exit(0));
    // Hard exit if connections linger.
    setTimeout(() => process.exit(0), 10_000).unref();
  };
  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
}

function constantTimeEquals(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

main();