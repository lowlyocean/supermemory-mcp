// Functional tests: drive the BUILT server (dist/index.js) end-to-end against
// the mock Supermemory API. No real Supermemory instance is ever touched.
//
// Transport: legacy 2025-era streamable HTTP (stateless fallback), which is the
// simplest wire format to drive with plain fetch.

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { once } from "node:events";
import { createMockSupermemory } from "./mock-supermemory.mjs";

const AUTH_TOKEN = "functional-test-token";
let mock: ReturnType<typeof createMockSupermemory>;
let mockPort: number;
let proc: ChildProcessWithoutNullStreams;
let port: number;

async function waitForHealth(url: string, timeoutMs = 10_000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(url);
      if (res.ok) return;
    } catch {
      // not up yet
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`server did not become healthy at ${url}`);
}

/** POST a legacy JSON-RPC request and parse the SSE/JSON response. */
async function rpc(method: string, params: unknown, opts: { token?: string | null; queryToken?: string } = {}): Promise<any> {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    "mcp-protocol-version": "2025-06-18",
  };
  const token = opts.token === undefined ? AUTH_TOKEN : opts.token;
  if (token) headers.authorization = `Bearer ${token}`;
  let url = `http://127.0.0.1:${port}/mcp`;
  if (opts.queryToken !== undefined) {
    url += `?token=${encodeURIComponent(opts.queryToken)}`;
  }
  const res = await fetch(url, {
    method: "POST",
    headers,
    body: JSON.stringify({ jsonrpc: "2.0", id: Date.now(), method, params }),
  });
  const text = await res.text();
  if (!res.ok) return { __httpStatus: res.status, __body: text };
  // SSE framing: take the last data: line that parses as JSON-RPC.
  const dataLines = text
    .split("\n")
    .filter((l) => l.startsWith("data:"))
    .map((l) => l.slice(5).trim());
  for (const line of dataLines.reverse()) {
    try {
      const parsed = JSON.parse(line);
      if (parsed.jsonrpc) return parsed;
    } catch {
      // keep looking
    }
  }
  try {
    return JSON.parse(text);
  } catch {
    return { __raw: text };
  }
}

async function callTool(name: string, args: Record<string, unknown>): Promise<any> {
  const res = await rpc("tools/call", { name, arguments: args });
  if (res.error) return { isError: true, text: JSON.stringify(res.error) };
  const content = res.result?.content ?? [];
  const text = content.map((c: any) => c.text ?? "").join("\n");
  return { isError: res.result?.isError === true, text, raw: res.result };
}

beforeAll(async () => {
  mock = createMockSupermemory();
  mockPort = await mock.listen(0);
  port = 3900 + Math.floor(Math.random() * 1000);

  proc = spawn("node", ["dist/index.js"], {
    env: {
      ...process.env,
      SUPERMEMORY_BASE_URL: `http://127.0.0.1:${mockPort}`,
      SUPERMEMORY_API_KEY: "test-key",
      SUPERMEMORY_DEFAULT_NAMESPACE: "sm_test_default",
      MCP_PORT: String(port),
      MCP_AUTH_TOKEN: AUTH_TOKEN,
      MCP_ALLOWED_ORIGINS: "*",
      LOG_LEVEL: "error",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  proc.stderr.on("data", (d) => process.stderr.write(`[server] ${d}`));
  await waitForHealth(`http://127.0.0.1:${port}/healthz`);
});

afterAll(async () => {
  proc?.kill("SIGTERM");
  await once(proc, "exit").catch(() => {});
  await mock?.close();
});

describe("health & auth", () => {
  it("exposes /healthz unauthenticated", async () => {
    const res = await fetch(`http://127.0.0.1:${port}/healthz`);
    expect(res.status).toBe(200);
    expect((await res.json()).status).toBe("ok");
  });

  it("rejects /mcp without a bearer token", async () => {
    const res = await rpc("tools/list", {}, { token: null });
    expect(res.__httpStatus).toBe(401);
  });

  it("rejects /mcp with a wrong bearer token", async () => {
    const res = await rpc("tools/list", {}, { token: "wrong" });
    expect(res.__httpStatus).toBe(401);
  });

  it("accepts the correct token via ?token= query parameter (no header)", async () => {
    const res = await rpc("tools/list", {}, { token: null, queryToken: AUTH_TOKEN });
    expect(res.__httpStatus).toBeUndefined();
    expect(res.result?.tools?.length).toBe(15);
  });

  it("rejects a wrong token via ?token= query parameter", async () => {
    const res = await rpc("tools/list", {}, { token: null, queryToken: "wrong" });
    expect(res.__httpStatus).toBe(401);
  });

  it("404s unknown paths", async () => {
    const res = await fetch(`http://127.0.0.1:${port}/nope`);
    expect(res.status).toBe(404);
  });
});

describe("tool surface", () => {
  it("lists all 15 tools", async () => {
    const res = await rpc("tools/list", {});
    const names = res.result.tools.map((t: any) => t.name);
    expect(names).toEqual([
      "memory_add",
      "memory_add_batch",
      "memory_upload_file",
      "memory_search",
      "memory_get",
      "memory_update",
      "memory_delete",
      "memory_forget",
      "resources_list",
      "profile_get",
      "profile_buckets_upsert",
      "profile_buckets_delete",
      "namespace_list",
      "namespace_get",
      "namespace_delete",
    ]);
  });
});

describe("memory tools against the mock", () => {
  it("memory_add stores content in the default namespace", async () => {
    mock.reset();
    const out = await callTool("memory_add", { content: "Danie prefers dark mode." });
    expect(out.isError).toBe(false);
    const req = mock.requests.find((r) => r.method === "POST" && r.path === "/ns/sm_test_default/document");
    expect(req).toBeTruthy();
    expect((req!.body as any).content).toBe("Danie prefers dark mode.");
  });

  it("memory_add honors an explicit namespace", async () => {
    mock.reset();
    await callTool("memory_add", { namespace: "custom_ns", content: "x" });
    expect(mock.requests.some((r) => r.path === "/ns/custom_ns/document")).toBe(true);
  });

  it("memory_search hits /search with query", async () => {
    mock.reset();
    const out = await callTool("memory_search", { namespace: "sm_test_default", query: "dark mode" });
    expect(out.isError).toBe(false);
    expect(out.text).toContain("mock chunk");
    const req = mock.requests.find((r) => r.path === "/ns/sm_test_default/search");
    expect((req!.body as any).query).toBe("dark mode");
  });

  it("memory_upload_file sends multipart to /document/file", async () => {
    mock.reset();
    const b64 = Buffer.from("hello file").toString("base64");
    const out = await callTool("memory_upload_file", {
      namespace: "sm_test_default",
      filename: "note.txt",
      content_base64: b64,
      mimeType: "text/plain",
    });
    expect(out.isError).toBe(false);
    expect(mock.requests.some((r) => r.method === "POST" && r.path === "/ns/sm_test_default/document/file")).toBe(true);
  });

  it("memory_update PATCHes the document", async () => {
    mock.reset();
    await callTool("memory_update", { namespace: "sm_test_default", id: "doc-1", content: "updated" });
    const req = mock.requests.find((r) => r.method === "PATCH" && r.path === "/ns/sm_test_default/document/doc-1");
    expect(req).toBeTruthy();
    expect((req!.body as any).content).toBe("updated");
  });

  it("memory_get fetches by id", async () => {
    mock.reset();
    const out = await callTool("memory_get", { namespace: "sm_test_default", id: "doc-9" });
    expect(out.isError).toBe(false);
    expect(mock.requests.some((r) => r.method === "GET" && r.path === "/ns/sm_test_default/document/doc-9")).toBe(true);
  });

  it("resources_list posts to /list/{type}", async () => {
    mock.reset();
    await callTool("resources_list", { namespace: "sm_test_default", type: "documents", limit: 5 });
    expect(mock.requests.some((r) => r.method === "POST" && r.path === "/ns/sm_test_default/list/documents")).toBe(true);
  });

  it("profile_get posts to /profile", async () => {
    mock.reset();
    await callTool("profile_get", { namespace: "sm_test_default" });
    expect(mock.requests.some((r) => r.method === "POST" && r.path === "/ns/sm_test_default/profile")).toBe(true);
  });

  it("profile_buckets_upsert PUTs buckets", async () => {
    mock.reset();
    await callTool("profile_buckets_upsert", { namespace: "sm_test_default", buckets: { mood: "great" } });
    const req = mock.requests.find((r) => r.method === "PUT" && r.path === "/ns/sm_test_default/profile/buckets");
    expect(req).toBeTruthy();
    expect((req!.body as any).buckets).toEqual({ mood: "great" });
  });
});

describe("destructive guards", () => {
  it("memory_delete refuses without confirm=true", async () => {
    mock.reset();
    const out = await callTool("memory_delete", { namespace: "sm_test_default", ids: ["a"] });
    expect(out.isError).toBe(true);
    expect(mock.requests.some((r) => r.method === "DELETE")).toBe(false);
  });

  it("memory_delete executes with confirm=true", async () => {
    mock.reset();
    const out = await callTool("memory_delete", { namespace: "sm_test_default", ids: ["a", "b"], confirm: true });
    expect(out.isError).toBe(false);
    expect(mock.requests.some((r) => r.method === "DELETE" && r.path === "/ns/sm_test_default/document")).toBe(true);
  });

  it("memory_forget requires exactly one of ids|query", async () => {
    const out = await callTool("memory_forget", { namespace: "sm_test_default", confirm: true });
    expect(out.isError).toBe(true);
    expect(out.text).toContain("exactly one");
  });

  it("memory_forget(query, dryRun) hits /memories/semantic", async () => {
    mock.reset();
    const out = await callTool("memory_forget", {
      namespace: "sm_test_default",
      query: "dark mode preference",
      dryRun: true,
      confirm: true,
    });
    expect(out.isError).toBe(false);
    const req = mock.requests.find((r) => r.method === "DELETE" && r.path === "/ns/sm_test_default/memories/semantic");
    expect(req).toBeTruthy();
    expect((req!.body as any).dryRun).toBe(true);
  });

  it("profile_buckets_delete refuses without confirm", async () => {
    mock.reset();
    const out = await callTool("profile_buckets_delete", { namespace: "sm_test_default", buckets: ["mood"] });
    expect(out.isError).toBe(true);
    expect(mock.requests.some((r) => r.method === "DELETE")).toBe(false);
  });

  it("namespace_delete requires an explicit namespace and confirm", async () => {
    mock.reset();
    const out = await callTool("namespace_delete", { confirm: true });
    // zod should reject the missing required `namespace`
    expect(out.isError).toBe(true);
    expect(mock.requests.some((r) => r.method === "DELETE")).toBe(false);
  });

  it("namespace_delete executes with namespace + confirm", async () => {
    mock.reset();
    const out = await callTool("namespace_delete", { namespace: "doomed_ns", confirm: true });
    expect(out.isError).toBe(false);
    expect(mock.requests.some((r) => r.method === "DELETE" && r.path === "/ns/doomed_ns")).toBe(true);
  });
});

describe("error mapping", () => {
  it("maps API 500s to a readable isError result (no crash)", async () => {
    // The SDK retries once on 5xx (maxRetries: 1) → fail both attempts.
    mock.failNext(2);
    const out = await callTool("namespace_list", {});
    expect(out.isError).toBe(true);
    expect(out.text).toMatch(/Supermemory API error/);
    // Server still healthy afterwards.
    const after = await callTool("namespace_list", {});
    expect(after.isError).toBe(false);
  });

  it("surfaces HTTP status and API message in the error text", async () => {
    mock.failNext(2); // initial attempt + one SDK retry
    const out = await callTool("memory_search", { namespace: "sm_test_default", query: "boom" });
    expect(out.isError).toBe(true);
    expect(out.text).toContain("500");
    expect(out.text).toContain("simulated internal error");
  });

  it("rejects invalid tool arguments via schema validation", async () => {
    const out = await callTool("memory_add", {}); // missing content
    expect(out.isError).toBe(true);
  });
});
