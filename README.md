# supermemory-mcp

A remote-reachable **MCP server** (Model Context Protocol) that wraps the
[Supermemory](https://supermemory.ai) API v5, exposing 15 memory tools over
Streamable HTTP. Designed to run as a Docker Compose service next to a
self-hosted Supermemory instance.

- **Runtime:** Node 22+, TypeScript, official `supermemory` SDK v5, MCP SDK v2
- **Transport:** Streamable HTTP at `/mcp` (serves both the 2026-era protocol
  and 2025-era clients statelessly) + unauthenticated `/healthz`
- **Auth:** optional static bearer token (`MCP_AUTH_TOKEN`), constant-time
  comparison, accepted via `Authorization` header **or** a `?token=` query
  parameter (for URL-only clients like Home Assistant); origin allow-list for
  browser clients

## Tools (15)

| Tool | Purpose |
|------|---------|
| `memory_add` | Store content as a memory/document in a namespace |
| `memory_add_batch` | Add many documents in one call |
| `memory_upload_file` | Upload a file (base64) for extraction |
| `memory_search` | Hybrid search over documents, static + dynamic memories |
| `memory_get` | Fetch a document by id |
| `memory_update` | Patch a document (content / metadata / group) |
| `memory_delete` | Delete documents by ids — **requires `confirm: true`** |
| `memory_forget` | Forget memories by `ids` **or** semantic `query` — **requires `confirm: true`** |
| `resources_list` | List documents / chunks / memories with pagination |
| `profile_get` | Get the user profile (static facts + dynamic context) |
| `profile_buckets_upsert` | Upsert profile bucket values |
| `profile_buckets_delete` | Delete profile buckets — **requires `confirm: true`** |
| `namespace_list` | List namespaces |
| `namespace_get` | Get one namespace |
| `namespace_delete` | Delete a namespace — **requires `confirm: true`** |

Every tool accepts an optional `namespace` argument; when omitted, the
configured `SUPERMEMORY_DEFAULT_NAMESPACE` is used. Destructive tools refuse
to run unless the call explicitly passes `confirm: true`.

## Quick start

```bash
cp .env.example .env
# edit .env — at minimum set SUPERMEMORY_API_KEY and MCP_AUTH_TOKEN
docker compose up -d --build
```

The MCP endpoint is then at `http://<host>:3927/mcp` (port from `MCP_PORT`).
Verify with:

```bash
curl -s http://localhost:3927/healthz
# {"status":"ok","service":"supermemory-mcp"}
```

## Environment variables

| Variable | Required | Default | Description |
|----------|----------|---------|-------------|
| `SUPERMEMORY_API_KEY` | **yes** | — | Bearer key for the Supermemory API. Self-hosted keys live in `~/.supermemory/api-key`. |
| `SUPERMEMORY_BASE_URL` | no | `http://127.0.0.1:6767` | Supermemory API base URL (self-hosted or cloud). |
| `MCP_PORT` | no | `3927` | Port the HTTP server listens on. |
| `MCP_AUTH_TOKEN` | no | *(empty)* | Static bearer token protecting `/mcp`. **Strongly recommended.** If empty, the server is open to anyone who can reach it (a loud warning is logged). Accepted via `Authorization: Bearer <token>` or `?token=<token>` in the URL. |
| `MCP_ALLOWED_ORIGINS` | no | `*` | Comma-separated hostnames allowed in the browser `Origin` header (DNS-rebinding protection). `*` disables the check. |
| `SUPERMEMORY_DEFAULT_NAMESPACE` | no | `sm_project_default` | Namespace used when a tool call doesn't specify one. Namespaces are caller-defined and created on first write. |
| `LOG_LEVEL` | no | `info` | `debug` \| `info` \| `warn` \| `error`. |

## Networking note (`network_mode: host`)

The compose file uses **host networking** on purpose: a self-hosted
Supermemory typically binds to `127.0.0.1` only, which is unreachable from a
bridge network (`host.docker.internal` resolves to the bridge IP, not
loopback). With host networking the container reaches `127.0.0.1:6767`
directly and publishes the MCP endpoint on the host's interfaces.

If you run Supermemory on another machine (or bind it to `0.0.0.0`), you can
switch back to a bridge network + port mapping and point
`SUPERMEMORY_BASE_URL` at it.

## Client configuration

Any Streamable-HTTP MCP client works. Examples:

**OpenCode** (`~/.config/opencode/opencode.json`):

```json
{
  "mcp": {
    "supermemory": {
      "type": "remote",
      "url": "http://your-host:3927/mcp",
      "headers": { "Authorization": "Bearer <your MCP_AUTH_TOKEN>" }
    }
  }
}
```

**Claude Code:**

```bash
claude mcp add --transport http supermemory http://your-host:3927/mcp \
  --header "Authorization: Bearer <your MCP_AUTH_TOKEN>"
```

**Home Assistant** (Model Context Protocol Client integration): HA can only
be configured with a URL — no custom headers, and its only auth flow is OAuth
2.1 — so put the token in the URL instead:

```
http://your-host:3927/mcp?token=<your MCP_AUTH_TOKEN>
```

Note that a query-string token can appear in access logs/proxies; prefer the
`Authorization` header when the client supports it.

**Generic curl smoke test** (legacy 2025-protocol handshake, works statelessly):

```bash
curl -X POST http://localhost:3927/mcp \
  -H "authorization: Bearer $MCP_AUTH_TOKEN" \
  -H 'content-type: application/json' \
  -H 'accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}'
```

## Security

- Set `MCP_AUTH_TOKEN` to a long random value (e.g. `openssl rand -hex 32`)
  when exposing the server beyond localhost. Requests without the exact
  bearer token get `401` + `WWW-Authenticate`.
- The `?token=` query-string fallback exists for clients that cannot send
  custom headers (e.g. Home Assistant). Query strings are more visible to
  logs and intermediaries than headers — use it only where needed, and
  rotate the token if you do.
- The container runs as non-root, read-only filesystem (tmpfs `/tmp`),
  `cap_drop: ALL`, `no-new-privileges`.
- The Supermemory API key never leaves the server; clients only ever see the
  MCP tools.
- `/healthz` is unauthenticated by design (for orchestrator healthchecks) and
  discloses nothing beyond `{"status":"ok"}`.

## Development

```bash
npm install
npm run typecheck   # tsc --noEmit
npm run build       # emit dist/
npm test            # vitest functional suite (spawns the built server
                    # against a local mock Supermemory API — never touches
                    # a real instance)
npm run dev         # tsx watch
```

## License

MIT
