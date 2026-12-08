// Mock Supermemory API for functional testing — implements the exact endpoint
// surface the supermemory SDK v5 hits, with in-memory state and request
// recording so tests can assert what the MCP server actually sent.
//
// NEVER point production code at this; it exists only for the test suite.

import { createServer } from "node:http";

export function createMockSupermemory({ apiKey = "test-key" } = {}) {
  /** @type {Array<{method: string, path: string, auth: string|null, body: unknown}>} */
  const requests = [];
  const state = {
    namespaces: new Map(), // name -> { supportingContext?, createdAt, updatedAt }
    documents: new Map(), // `${ns}/${id}` -> doc
    memories: new Map(), // `${ns}/${id}` -> memory
    buckets: new Map(), // ns -> { key: value }
  };

  let nextId = 1;
  const genId = (prefix) => `${prefix}_${nextId++}`;

  function readBody(req) {
    return new Promise((resolve, reject) => {
      const chunks = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => resolve(Buffer.concat(chunks)));
      req.on("error", reject);
    });
  }

  function sendJson(res, status, payload) {
    const body = JSON.stringify(payload);
    res.writeHead(status, { "content-type": "application/json" });
    res.end(body);
  }

  /** When > 0, the next N requests fail with 500 (for error-mapping tests). */
  let failNext = 0;

  const server = createServer(async (req, res) => {
    if (failNext > 0) {
      failNext--;
      await readBody(req);
      sendJson(res, 500, { error: "mock failure", message: "simulated internal error" });
      return;
    }
    const url = new URL(req.url, "http://mock");
    const path = url.pathname;
    const method = req.method;
    const auth = req.headers.authorization ?? null;
    let body = null;
    // DELETE may carry a JSON body (e.g. forgetMatching sends {query, dryRun}).
    if (method !== "GET" && method !== "HEAD") {
      const raw = await readBody(req);
      const ctype = req.headers["content-type"] ?? "";
      if (ctype.includes("application/json")) {
        try {
          body = JSON.parse(raw.toString("utf8"));
        } catch {
          body = raw.toString("utf8");
        }
      } else {
        body = `<${raw.length} bytes ${ctype}>`; // multipart etc.
      }
    }
    requests.push({ method, path, auth, body });

    // Auth check on everything except health-ish probes.
    if (auth !== `Bearer ${apiKey}`) {
      sendJson(res, 401, { error: "Unauthorized", message: "Missing or invalid API key" });
      return;
    }

    // -- namespaces -----------------------------------------------------------
    if (path === "/ns" && method === "GET") {
      const items = [...state.namespaces.entries()].map(([identifier, v]) => ({
        identifier,
        createdAt: v.createdAt,
        updatedAt: v.updatedAt,
      }));
      sendJson(res, 200, { namespaces: items, pagination: { nextCursor: null, totalPages: 1, currentPage: 1 } });
      return;
    }

    let m;
    if ((m = path.match(/^\/ns\/([^/]+)$/))) {
      const ns = decodeURIComponent(m[1]);
      if (method === "GET") {
        const v = state.namespaces.get(ns) ?? { supportingContext: null };
        sendJson(res, 200, { identifier: ns, ...v });
        return;
      }
      if (method === "DELETE") {
        state.namespaces.delete(ns);
        sendJson(res, 200, { success: true, namespace: ns });
        return;
      }
      if (method === "PATCH") {
        const cur = state.namespaces.get(ns) ?? {};
        state.namespaces.set(ns, { ...cur, ...(body ?? {}), updatedAt: new Date().toISOString() });
        sendJson(res, 200, { identifier: ns, ...state.namespaces.get(ns) });
        return;
      }
    }

    // -- documents --------------------------------------------------------------
    if ((m = path.match(/^\/ns\/([^/]+)\/document$/)) && method === "POST") {
      const ns = decodeURIComponent(m[1]);
      const b = body ?? {};
      state.namespaces.set(ns, state.namespaces.get(ns) ?? { createdAt: new Date().toISOString() });
      const id = b.id ?? genId("doc");
      const doc = { id, containerTag: ns, content: b.content, metadata: b.metadata ?? null, createdAt: new Date().toISOString() };
      state.documents.set(`${ns}/${id}`, doc);
      sendJson(res, 201, { requestId: genId("req"), searchResults: [{ id, containerTag: ns, memory: null, chunks: [] }] });
      return;
    }

    if ((m = path.match(/^\/ns\/([^/]+)\/document\/batch$/)) && method === "POST") {
      const ns = decodeURIComponent(m[1]);
      const docs = (body?.documents ?? []).map((d) => {
        const id = d.id ?? genId("doc");
        const doc = { id, containerTag: ns, content: d.content };
        state.documents.set(`${ns}/${id}`, doc);
        return { id };
      });
      sendJson(res, 200, { requestId: genId("req"), documents: docs });
      return;
    }

    if ((m = path.match(/^\/ns\/([^/]+)\/document\/file$/)) && method === "POST") {
      const ns = decodeURIComponent(m[1]);
      const id = genId("file");
      state.documents.set(`${ns}/${id}`, { id, containerTag: ns, kind: "file" });
      sendJson(res, 201, { requestId: genId("req"), id });
      return;
    }

    if ((m = path.match(/^\/ns\/([^/]+)\/document\/([^/]+)$/))) {
      const ns = decodeURIComponent(m[1]);
      const id = decodeURIComponent(m[2]);
      if (method === "GET") {
        const doc = state.documents.get(`${ns}/${id}`) ?? { id, containerTag: ns };
        sendJson(res, 200, doc);
        return;
      }
      if (method === "PATCH") {
        const cur = state.documents.get(`${ns}/${id}`) ?? { id, containerTag: ns };
        state.documents.set(`${ns}/${id}`, { ...cur, ...(typeof body === "object" ? body : {}) });
        sendJson(res, 200, state.documents.get(`${ns}/${id}`));
        return;
      }
      if (method === "DELETE") {
        state.documents.delete(`${ns}/${id}`);
        sendJson(res, 200, { success: true });
        return;
      }
    }

    if ((m = path.match(/^\/ns\/([^/]+)\/document$/)) && method === "DELETE") {
      const ns = decodeURIComponent(m[1]);
      sendJson(res, 200, { success: true, namespace: ns, ids: body?.ids ?? [] });
      return;
    }

    // -- search / profile / list -------------------------------------------------
    if ((m = path.match(/^\/ns\/([^/]+)\/search$/)) && method === "POST") {
      const ns = decodeURIComponent(m[1]);
      sendJson(res, 200, {
        requestId: genId("req"),
        query: body?.query ?? "",
        searchResults: [
          { id: "doc_mock_1", containerTag: ns, memory: null, chunks: [{ id: genId("chunk"), content: `mock chunk for "${body?.query}"` }] },
        ],
        staticMemories: [],
        dynamicMemories: [],
      });
      return;
    }

    if ((m = path.match(/^\/ns\/([^/]+)\/profile$/)) && method === "POST") {
      const ns = decodeURIComponent(m[1]);
      sendJson(res, 200, {
        static: { facts: ["mock fact"] },
        dynamic: { context: ["mock dynamic context"] },
        buckets: Object.fromEntries(state.buckets.get(ns) ?? []),
      });
      return;
    }

    if ((m = path.match(/^\/ns\/([^/]+)\/list\/([^/]+)$/)) && method === "POST") {
      const ns = decodeURIComponent(m[1]);
      const type = decodeURIComponent(m[2]);
      const items =
        type === "documents"
          ? [...state.documents.entries()].filter(([k]) => k.startsWith(`${ns}/`)).map(([, v]) => v)
          : type === "memories"
            ? [...state.memories.entries()].filter(([k]) => k.startsWith(`${ns}/`)).map(([, v]) => v)
            : [];
      sendJson(res, 200, {
        documents: type === "documents" ? items : undefined,
        memories: type === "memories" ? items : undefined,
        chunks: type === "chunks" ? items : undefined,
        pagination: { nextCursor: null, totalPages: 1, currentPage: 1 },
      });
      return;
    }

    // -- memories ------------------------------------------------------------------
    if ((m = path.match(/^\/ns\/([^/]+)\/memories\/([^/]+)$/)) && method === "GET") {
      const ns = decodeURIComponent(m[1]);
      const id = decodeURIComponent(m[2]);
      sendJson(res, 200, state.memories.get(`${ns}/${id}`) ?? { id, memory: "mock memory" });
      return;
    }

    if ((m = path.match(/^\/ns\/([^/]+)\/memories$/)) && method === "DELETE") {
      const ns = decodeURIComponent(m[1]);
      sendJson(res, 200, { success: true, namespace: ns, ids: body?.ids ?? [] });
      return;
    }

    if ((m = path.match(/^\/ns\/([^/]+)\/memories\/semantic$/)) && method === "DELETE") {
      const ns = decodeURIComponent(m[1]);
      sendJson(res, 200, {
        success: true,
        dryRun: body?.dryRun ?? false,
        matchedMemories: [{ id: "mem_mock_1", memory: `matches "${body?.query}"` }],
      });
      return;
    }

    // -- profile buckets -----------------------------------------------------------
    if ((m = path.match(/^\/ns\/([^/]+)\/profile\/buckets$/))) {
      const ns = decodeURIComponent(m[1]);
      if (method === "GET") {
        sendJson(res, 200, { buckets: Object.fromEntries(state.buckets.get(ns) ?? []) });
        return;
      }
      if (method === "PUT") {
        const cur = new Map(state.buckets.get(ns) ?? []);
        for (const [k, v] of Object.entries(body?.buckets ?? {})) cur.set(k, v);
        state.buckets.set(ns, cur);
        sendJson(res, 200, { success: true, buckets: Object.fromEntries(cur) });
        return;
      }
      if (method === "DELETE") {
        const cur = new Map(state.buckets.get(ns) ?? []);
        for (const k of body?.buckets ?? []) cur.delete(k);
        state.buckets.set(ns, cur);
        sendJson(res, 200, { success: true, buckets: Object.fromEntries(cur) });
        return;
      }
    }

    sendJson(res, 404, { error: "Not found", message: `No route matches ${method} ${path}` });
  });

  return {
    server,
    requests,
    state,
    listen: (port = 0) =>
      new Promise((resolve) => {
        server.listen(port, "127.0.0.1", () => resolve(server.address().port));
      }),
    close: () => new Promise((resolve) => server.close(resolve)),
    failNext: (n = 1) => {
      failNext = n;
    },
    reset: () => {
      requests.length = 0;
    },
  };
}
