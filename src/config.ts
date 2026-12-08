import { z } from "zod";

/** Environment schema — fail fast with a readable message if anything is missing. */
const EnvSchema = z.object({
  SUPERMEMORY_BASE_URL: z
    .string()
    .url("SUPERMEMORY_BASE_URL must be a valid URL, e.g. http://host.docker.internal:6767")
    .default("http://host.docker.internal:6767"),
  SUPERMEMORY_API_KEY: z
    .string()
    .min(1, "SUPERMEMORY_API_KEY is required — copy .env.example to .env and fill it in"),
  MCP_PORT: z.coerce.number().int().min(1).max(65535).default(3927),
  MCP_AUTH_TOKEN: z.string().default(""),
  MCP_ALLOWED_ORIGINS: z.string().default("*"),
  SUPERMEMORY_DEFAULT_NAMESPACE: z
    .string()
    .min(1)
    .default("sm_project_default"),
  LOG_LEVEL: z.enum(["debug", "info", "warn", "error"]).default("info"),
  NODE_ENV: z.string().optional(),
});

export type Config = z.infer<typeof EnvSchema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = EnvSchema.safeParse(env);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((i) => `  - ${i.path.join(".") || "(root)"}: ${i.message}`)
      .join("\n");
    throw new Error(`Invalid environment configuration:\n${issues}`);
  }
  return parsed.data;
}

/** Parse MCP_ALLOWED_ORIGINS into a hostname allowlist ("*" => disabled). */
export function parseAllowedOrigins(raw: string): string[] | null {
  const trimmed = raw.trim();
  if (trimmed === "*" || trimmed === "") return null; // validation disabled
  return trimmed
    .split(",")
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean);
}