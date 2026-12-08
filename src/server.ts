import { McpServer, createMcpHandler } from "@modelcontextprotocol/server";
import type { McpHttpHandler } from "@modelcontextprotocol/server";
import type { Supermemory } from "supermemory";
import type { Config } from "./config.js";
import { registerTools } from "./tools.js";
import { log } from "./logger.js";

const SERVER_NAME = "supermemory-mcp";
const SERVER_VERSION = "0.1.0";

/**
 * Build the MCP HTTP handler.
 *
 * `createMcpHandler` calls the factory once per serving unit; we return a
 * fresh, fully configured McpServer each time (tool registration is cheap
 * and keeps per-request state isolated). Legacy 2025-era protocol traffic is
 * served statelessly; modern 2026-07-28 traffic is served per-request.
 */
export function createMcpHttpHandler(client: Supermemory, config: Config): McpHttpHandler {
  const factory = () => {
    const server = new McpServer(
      { name: SERVER_NAME, version: SERVER_VERSION },
      {
        capabilities: {
          tools: {},
          // No resources/prompts/logging in v1.
        },
      }
    );
    registerTools(server, client, config);
    return server;
  };

  const handler = createMcpHandler(factory, {
    // Serve 2025-era clients through the stateless streamable-HTTP fallback
    // so older MCP clients keep working alongside modern ones.
    legacy: "stateless",
  });

  log.debug("MCP handler created", { name: SERVER_NAME, version: SERVER_VERSION });
  return handler;
}