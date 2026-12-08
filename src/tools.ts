import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { Supermemory } from "supermemory";
import type { Config } from "./config.js";
import { describeError, ok, resolveNamespace, toolError } from "./supermemory.js";
import { log } from "./logger.js";

// ---------------------------------------------------------------------------
// Shared schema fragments
// ---------------------------------------------------------------------------

const namespaceArg = z
  .string()
  .min(1)
  .optional()
  .describe(
    "Supermemory namespace to operate on. Optional — defaults to the server's configured namespace."
  );

const metadataSchema = z
  .record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.array(z.string())]))
  .optional()
  .describe("Arbitrary metadata attached to the document and derived memories.");

const groupSchema = z
  .record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.array(z.string())]))
  .optional()
  .describe("Metadata values that isolate related context within the namespace.");

const supportingContextSchema = z
  .string()
  .max(1500)
  .optional()
  .describe("Context used to guide memory extraction within this namespace (max 1500 chars).");

const dateSchema = z
  .string()
  .optional()
  .describe("When the source content is from, ISO 8601 format, e.g. 2026-01-31.");

const taskTypeSchema = z
  .enum(["memory", "superrag"])
  .optional()
  .describe(
    'Processing pipeline. "memory" builds durable learned context; "superrag" optimizes the document for retrieval without generating memories.'
  );

const dreamingSchema = z
  .enum(["dynamic", "instant"])
  .optional()
  .describe(
    'Processing mode. "dynamic" (default) groups related documents; "instant" processes each document independently right away (read-after-write) and bills one extra operation per document.'
  );

/**
 * Supermemory filter expression: a leaf predicate or an and/or tree.
 * Kept permissive server-side; the API validates strictly and returns errors.
 */
const filterExpressionSchema: z.ZodType<unknown> = z.lazy(() =>
  z.union([
    z.object({
      field: z.string().describe("Metadata key to evaluate (matched literally)."),
      operator: z
        .enum([
          "eq",
          "neq",
          "gt",
          "gte",
          "lt",
          "lte",
          "contains",
          "notContains",
          "arrayContains",
          "arrayNotContains",
        ])
        .describe(
          'Comparison operator: equality/numeric ordering ("eq","neq","gt","gte","lt","lte") or substring/array membership ("contains","notContains","arrayContains","arrayNotContains").'
        ),
      value: z
        .union([z.string(), z.number(), z.boolean()])
        .describe("Value to compare the field against (same type as the stored metadata value)."),
      caseSensitive: z.boolean().optional().describe("For string comparisons: match case exactly (default: case-insensitive)."),
    }),
    z.object({
      operator: z
        .enum(["and", "or"])
        .describe('Logical combinator: "and" requires all operands to match, "or" requires at least one.'),
      operands: z.array(filterExpressionSchema).describe("Child filter expressions to combine."),
    }),
  ])
);

const confirmSchema = z
  .literal(true)
  .describe("MUST be true to execute this destructive operation. Pass it explicitly only after the user approves the deletion.");

// ---------------------------------------------------------------------------
// Tool registration
// ---------------------------------------------------------------------------

export function registerTools(
  server: McpServer,
  client: Supermemory,
  config: Config
): void {
  // -- memory_add -----------------------------------------------------------
  server.registerTool(
    "memory_add",
    {
      title: "Add memory",
      description:
        "Store a piece of information in Supermemory. Content may be plaintext or a URL to supported rich content. Memories are learned context; documents are indexed for retrieval.",
      inputSchema: z.object({
        namespace: namespaceArg,
        content: z.string().min(1).describe("The content to process (plaintext or URL)."),
        id: z.string().optional().describe("Optional caller-defined document ID."),
        metadata: metadataSchema,
        group: groupSchema,
        supportingContext: supportingContextSchema,
        date: dateSchema,
        taskType: taskTypeSchema,
        dreaming: dreamingSchema,
      }),
      annotations: {
        title: "Add memory",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async (args) => {
      const namespace = resolveNamespace(args.namespace, config);
      try {
        const res = await client.add(namespace, {
          content: args.content,
          ...(args.id !== undefined && { id: args.id }),
          ...(args.metadata !== undefined && { metadata: args.metadata }),
          ...(args.group !== undefined && { group: args.group }),
          ...(args.supportingContext !== undefined && { supportingContext: args.supportingContext }),
          ...(args.date !== undefined && { date: args.date }),
          ...(args.taskType !== undefined && { taskType: args.taskType }),
          ...(args.dreaming !== undefined && { dreaming: args.dreaming }),
        });
        log.debug("memory_add ok", { namespace });
        return ok(res);
      } catch (err) {
        return toolError(err, `memory_add(namespace=${namespace})`);
      }
    }
  );

  // -- memory_add_batch -----------------------------------------------------
  server.registerTool(
    "memory_add_batch",
    {
      title: "Add memories in batch",
      description:
        "Store up to 600 documents in a single batch request. Each item may be plaintext or a URL.",
      inputSchema: z.object({
        namespace: namespaceArg,
        documents: z
          .array(
            z.object({
              content: z.string().min(1).describe("The content to process (plaintext or URL)."),
              id: z.string().optional().describe("Optional caller-defined document ID."),
              metadata: metadataSchema,
              group: groupSchema,
              supportingContext: supportingContextSchema,
              date: dateSchema,
            })
          )
          .min(1)
          .max(600)
          .describe("1–600 documents to add."),
      }),
      annotations: {
        title: "Add memories in batch",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async (args) => {
      const namespace = resolveNamespace(args.namespace, config);
      try {
        const res = await client.documents.batchAdd(namespace, {
          documents: args.documents.map((d) => ({
            content: d.content,
            ...(d.id !== undefined && { id: d.id }),
            ...(d.metadata !== undefined && { metadata: d.metadata }),
            ...(d.group !== undefined && { group: d.group }),
            ...(d.supportingContext !== undefined && { supportingContext: d.supportingContext }),
            ...(d.date !== undefined && { date: d.date }),
          })),
        });
        log.debug("memory_add_batch ok", { namespace, count: args.documents.length });
        return ok(res);
      } catch (err) {
        return toolError(err, `memory_add_batch(namespace=${namespace})`);
      }
    }
  );

  // -- memory_upload_file ---------------------------------------------------
  server.registerTool(
    "memory_upload_file",
    {
      title: "Upload file",
      description:
        "Upload a file (PDF, text, markdown, etc.) as base64-encoded content and store it in Supermemory for processing and retrieval.",
      inputSchema: z.object({
        namespace: namespaceArg,
        filename: z.string().min(1).describe("File name including extension, e.g. 'report.pdf'."),
        content_base64: z.string().min(1).describe("Base64-encoded file contents."),
        mimeType: z.string().optional().describe("Explicit MIME type, e.g. 'application/pdf'."),
        metadata: metadataSchema,
        group: groupSchema,
        supportingContext: supportingContextSchema,
        date: dateSchema,
        taskType: taskTypeSchema,
        dreaming: dreamingSchema,
      }),
      annotations: {
        title: "Upload file",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async (args) => {
      const namespace = resolveNamespace(args.namespace, config);
      try {
        const bytes = Buffer.from(args.content_base64, "base64");
        if (bytes.length === 0) {
          return {
            isError: true,
            content: [{ type: "text" as const, text: "content_base64 decoded to an empty buffer." }],
          };
        }
        const res = await client.documents.uploadFile(namespace, {
          file: {
            data: new Uint8Array(bytes),
            filename: args.filename,
            ...(args.mimeType !== undefined && { contentType: args.mimeType }),
          },
          ...(args.metadata !== undefined && { metadata: JSON.stringify(args.metadata) }),
          ...(args.group !== undefined && { group: JSON.stringify(args.group) }),
          ...(args.supportingContext !== undefined && { supportingContext: args.supportingContext }),
          ...(args.date !== undefined && { date: args.date }),
          ...(args.taskType !== undefined && { taskType: args.taskType }),
          ...(args.dreaming !== undefined && { dreaming: args.dreaming }),
        });
        log.debug("memory_upload_file ok", { namespace, filename: args.filename, bytes: bytes.length });
        return ok(res);
      } catch (err) {
        return toolError(err, `memory_upload_file(namespace=${namespace})`);
      }
    }
  );

  // -- memory_search --------------------------------------------------------
  server.registerTool(
    "memory_search",
    {
      title: "Search memory",
      description:
        "Semantic search over a namespace. Returns relevant memories and/or document chunks ranked by relevance. Use 'hybrid' (default) for mixed recall, 'memories' for learned context only, 'chunks' for source passages only.",
      inputSchema: z.object({
        namespace: namespaceArg,
        query: z.string().min(1).describe("Natural-language question, topic, or phrase."),
        searchMode: z
          .enum(["hybrid", "memories", "chunks"])
          .optional()
          .describe('Search surface (default: "hybrid").'),
        limit: z.number().int().min(1).max(100).optional().describe("Maximum number of results."),
        threshold: z.number().min(0).max(1).optional().describe("Minimum relevance score 0–1; raise for precision."),
        filter: filterExpressionSchema.optional().describe("Optional metadata filter applied before ranking."),
      }),
      annotations: {
        title: "Search memory",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (args) => {
      const namespace = resolveNamespace(args.namespace, config);
      try {
        const res = await client.search(namespace, {
          query: args.query,
          ...(args.searchMode !== undefined && { searchMode: args.searchMode }),
          ...(args.limit !== undefined && { limit: args.limit }),
          ...(args.threshold !== undefined && { threshold: args.threshold }),
          ...(args.filter !== undefined && { filter: args.filter as never }),
        });
        return ok(res);
      } catch (err) {
        return toolError(err, `memory_search(namespace=${namespace})`);
      }
    }
  );

  // -- memory_get -----------------------------------------------------------
  server.registerTool(
    "memory_get",
    {
      title: "Get memory/document by ID",
      description: "Fetch a single document or memory by its ID, including optional related context.",
      inputSchema: z.object({
        namespace: namespaceArg,
        id: z.string().min(1).describe("Document or memory ID."),
        include: z
          .array(z.enum(["memories", "chunks", "related", "similarity", "metadata"]))
          .optional()
          .describe("Optional extras to include alongside the item."),
      }),
      annotations: {
        title: "Get memory/document",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (args) => {
      const namespace = resolveNamespace(args.namespace, config);
      try {
        const res = await client.documents.get(namespace, args.id, {
          ...(args.include !== undefined && { include: args.include as never }),
        });
        return ok(res);
      } catch (err) {
        return toolError(err, `memory_get(namespace=${namespace}, id=${args.id})`);
      }
    }
  );

  // -- memory_update --------------------------------------------------------
  server.registerTool(
    "memory_update",
    {
      title: "Update memory/document",
      description:
        "Update an existing document by ID: replace its content and/or metadata. At least one mutable field must be provided.",
      inputSchema: z.object({
        namespace: namespaceArg,
        id: z.string().min(1).describe("Document ID to update."),
        content: z.string().optional().describe("New content (plaintext or URL)."),
        metadata: metadataSchema,
        group: groupSchema,
        supportingContext: supportingContextSchema,
        date: dateSchema,
        taskType: taskTypeSchema,
        dreaming: dreamingSchema,
      }),
      annotations: {
        title: "Update memory/document",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async (args) => {
      const namespace = resolveNamespace(args.namespace, config);
      try {
        const res = await client.documents.update(namespace, args.id, {
          ...(args.content !== undefined && { content: args.content }),
          ...(args.metadata !== undefined && { metadata: args.metadata }),
          ...(args.group !== undefined && { group: args.group }),
          ...(args.supportingContext !== undefined && { supportingContext: args.supportingContext }),
          ...(args.date !== undefined && { date: args.date }),
          ...(args.taskType !== undefined && { taskType: args.taskType }),
          ...(args.dreaming !== undefined && { dreaming: args.dreaming }),
        });
        return ok(res);
      } catch (err) {
        return toolError(err, `memory_update(namespace=${namespace}, id=${args.id})`);
      }
    }
  );

  // -- memory_delete (destructive) ------------------------------------------
  server.registerTool(
    "memory_delete",
    {
      title: "Delete memories/documents",
      description:
        "PERMANENTLY delete documents or memories by ID. Destructive and irreversible — only call with confirm=true after the user has explicitly approved the deletion.",
      inputSchema: z.object({
        namespace: namespaceArg,
        ids: z.array(z.string().min(1)).min(1).describe("IDs of the documents/memories to delete."),
        confirm: confirmSchema,
      }),
      annotations: {
        title: "Delete memories/documents",
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (args) => {
      const namespace = resolveNamespace(args.namespace, config);
      try {
        const res = await client.documents.delete(namespace, { ids: args.ids });
        log.warn("memory_delete executed", { namespace, count: args.ids.length });
        return ok(res);
      } catch (err) {
        return toolError(err, `memory_delete(namespace=${namespace})`);
      }
    }
  );

  // -- memory_forget (destructive) ------------------------------------------
  server.registerTool(
    "memory_forget",
    {
      title: "Forget learned memories",
      description:
        "Remove learned memories (not source documents). Provide either `ids` (exact memory IDs) or `query` (forget memories matching a natural-language query — use dryRun=true first to preview). Destructive — only call with confirm=true after explicit user approval.",
      inputSchema: z.object({
        namespace: namespaceArg,
        ids: z.array(z.string().min(1)).optional().describe("Exact memory IDs to forget."),
        query: z.string().min(1).optional().describe("Forget memories matching this query."),
        dryRun: z
          .boolean()
          .optional()
          .describe("With `query`: preview which memories would be forgotten without deleting them (default false)."),
        confirm: confirmSchema,
      }),
      annotations: {
        title: "Forget learned memories",
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (args) => {
      const namespace = resolveNamespace(args.namespace, config);
      const hasIds = args.ids !== undefined && args.ids.length > 0;
      const hasQuery = args.query !== undefined && args.query.length > 0;
      if (hasIds === hasQuery) {
        return {
          isError: true,
          content: [
            {
              type: "text" as const,
              text: "Provide exactly one of `ids` or `query`.",
            },
          ],
        };
      }
      try {
        if (hasIds) {
          const res = await client.memories.forget(namespace, { ids: args.ids! });
          log.warn("memory_forget(ids) executed", { namespace, count: args.ids!.length });
          return ok(res);
        }
        const res = await client.memories.forgetMatching(namespace, {
          query: args.query!,
          dryRun: args.dryRun ?? false,
        });
        log.warn("memory_forget(query) executed", { namespace, dryRun: args.dryRun ?? false });
        return ok(res);
      } catch (err) {
        return toolError(err, `memory_forget(namespace=${namespace})`);
      }
    }
  );

  // -- resources_list -------------------------------------------------------
  server.registerTool(
    "resources_list",
    {
      title: "List resources",
      description:
        "List documents, chunks, or memories in a namespace with pagination, sorting, and metadata filters.",
      inputSchema: z.object({
        namespace: namespaceArg,
        type: z
          .enum(["documents", "chunks", "memories"])
          .describe("Which resource collection to list."),
        limit: z.number().int().min(1).max(100).optional().describe("Page size."),
        page: z.number().int().min(1).optional().describe("One-based page number."),
        cursor: z
          .string()
          .optional()
          .describe("Opaque cursor from a previous response's pagination.nextCursor."),
        sort: z
          .enum(["createdAt", "updatedAt", "position"])
          .optional()
          .describe('Sort field. "position" only applies to chunks.'),
        order: z.enum(["asc", "desc"]).optional().describe('Sort direction (default: "desc").'),
        filter: filterExpressionSchema.optional().describe("Metadata filter applied before pagination."),
      }),
      annotations: {
        title: "List resources",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (args) => {
      const namespace = resolveNamespace(args.namespace, config);
      try {
        const res = await client.list(
          namespace,
          args.type as "documents",
          {
            ...(args.limit !== undefined && { limit: args.limit }),
            ...(args.page !== undefined && { page: args.page }),
            ...(args.cursor !== undefined && { cursor: args.cursor }),
            ...(args.sort !== undefined && { sort: args.sort }),
            ...(args.order !== undefined && { order: args.order }),
            ...(args.filter !== undefined && { filter: args.filter as never }),
          }
        );
        return ok(res);
      } catch (err) {
        return toolError(err, `resources_list(namespace=${namespace}, type=${args.type})`);
      }
    }
  );

  // -- profile_get ----------------------------------------------------------
  server.registerTool(
    "profile_get",
    {
      title: "Get user profile",
      description:
        "Fetch the learned profile for a namespace: static facts, dynamic context, and bucket values, synthesized from stored memories.",
      inputSchema: z.object({
        namespace: namespaceArg,
        buckets: z.array(z.string()).optional().describe("Restrict to these bucket keys (omit for all)."),
        filter: filterExpressionSchema.optional().describe("Limit which memories contribute to the profile."),
      }),
      annotations: {
        title: "Get user profile",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (args) => {
      const namespace = resolveNamespace(args.namespace, config);
      try {
        const res = await client.profile(namespace, {
          ...(args.buckets !== undefined && { buckets: args.buckets }),
          ...(args.filter !== undefined && { filter: args.filter as never }),
        });
        return ok(res);
      } catch (err) {
        return toolError(err, `profile_get(namespace=${namespace})`);
      }
    }
  );

  // -- profile_buckets_upsert -----------------------------------------------
  server.registerTool(
    "profile_buckets_upsert",
    {
      title: "Set profile buckets",
      description:
        "Set (create or overwrite) custom bucket values on a namespace's profile. Bucket keys are caller-defined string labels; values are strings.",
      inputSchema: z.object({
        namespace: namespaceArg,
        buckets: z
          .record(z.string(), z.string())
          .refine((b) => Object.keys(b).length > 0, { message: "buckets must contain at least one entry" })
          .describe("Bucket key → string value pairs to set."),
      }),
      annotations: {
        title: "Set profile buckets",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (args) => {
      const namespace = resolveNamespace(args.namespace, config);
      try {
        const res = await client.profiles.setBuckets(namespace, { buckets: args.buckets });
        return ok(res);
      } catch (err) {
        return toolError(err, `profile_buckets_upsert(namespace=${namespace})`);
      }
    }
  );

  // -- profile_buckets_delete (destructive) ---------------------------------
  server.registerTool(
    "profile_buckets_delete",
    {
      title: "Delete profile buckets",
      description:
        "PERMANENTLY remove custom bucket values from a namespace's profile. Destructive — only call with confirm=true after explicit user approval.",
      inputSchema: z.object({
        namespace: namespaceArg,
        buckets: z.array(z.string().min(1)).min(1).describe("Bucket keys to delete."),
        confirm: confirmSchema,
      }),
      annotations: {
        title: "Delete profile buckets",
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (args) => {
      const namespace = resolveNamespace(args.namespace, config);
      try {
        const res = await client.profiles.deleteBuckets(namespace, { buckets: args.buckets });
        log.warn("profile_buckets_delete executed", { namespace, buckets: args.buckets });
        return ok(res);
      } catch (err) {
        return toolError(err, `profile_buckets_delete(namespace=${namespace})`);
      }
    }
  );

  // -- namespace_list -------------------------------------------------------
  server.registerTool(
    "namespace_list",
    {
      title: "List namespaces",
      description: "List all Supermemory namespaces with pagination and optional search.",
      inputSchema: z.object({
        limit: z.number().int().min(1).max(100).optional().describe("Page size."),
        page: z.number().int().min(1).optional().describe("One-based page number."),
        q: z.string().optional().describe("Optional search term."),
      }),
      annotations: {
        title: "List namespaces",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (args) => {
      try {
        const res = await client.namespaces.list({
          ...(args.limit !== undefined && { limit: args.limit }),
          ...(args.page !== undefined && { page: args.page }),
          ...(args.q !== undefined && { q: args.q }),
        });
        return ok(res);
      } catch (err) {
        return toolError(err, "namespace_list");
      }
    }
  );

  // -- namespace_get --------------------------------------------------------
  server.registerTool(
    "namespace_get",
    {
      title: "Get namespace",
      description: "Fetch a namespace's details: identifier, supporting context, and lifecycle timestamps.",
      inputSchema: z.object({
        namespace: namespaceArg.describe("Namespace to inspect. Optional — defaults to the configured namespace."),
      }),
      annotations: {
        title: "Get namespace",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (args) => {
      const namespace = resolveNamespace(args.namespace, config);
      try {
        const res = await client.namespaces.get(namespace);
        return ok(res);
      } catch (err) {
        return toolError(err, `namespace_get(namespace=${namespace})`);
      }
    }
  );

  // -- namespace_delete (destructive) ---------------------------------------
  server.registerTool(
    "namespace_delete",
    {
      title: "Delete namespace",
      description:
        "PERMANENTLY delete a namespace and all of its memories, documents, and profile data. Optionally move data to another namespace first via `moveTo`. Extremely destructive — only call with confirm=true after explicit user approval, naming the namespace being deleted.",
      inputSchema: z.object({
        namespace: z.string().min(1).describe("Namespace to delete (required — never falls back to the default)."),
        moveTo: z
          .string()
          .optional()
          .describe("Optional target namespace to move remaining data to before deletion."),
        confirm: confirmSchema,
      }),
      annotations: {
        title: "Delete namespace",
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (args) => {
      try {
        const res = await client.namespaces.delete(args.namespace, {
          ...(args.moveTo !== undefined && { moveTo: args.moveTo }),
        });
        log.warn("namespace_delete executed", { namespace: args.namespace, moveTo: args.moveTo });
        return ok(res);
      } catch (err) {
        return toolError(err, `namespace_delete(namespace=${args.namespace})`);
      }
    }
  );

  log.info("tools registered", { count: 15 });
}

// Re-export for tests
export { describeError };