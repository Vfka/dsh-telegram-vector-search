/**
 * Host half of the Telegram Chat Archive bundle.
 *
 * Stage 1 (skeleton): the plugin declares its configuration schema and mounts
 * without touching the database, the network, or LanceDB. Import, embeddings,
 * HTTP routes, and agent tools arrive in later stages; each of them will be
 * registered inside `apply` through `ctx.effect` so it is disposed with the
 * plugin.
 */
import z from '@deepseek-ai/schemastery'

/** Cordis function-plugin name. */
export const name = 'telegram-chat-archive'

/**
 * Configuration accepted by the bundle row. Defaults match PLAN.md; empty
 * path strings are resolved against the profile data directory by the stage-2
 * storage layer. The embedding API key never belongs here: it is stored as a
 * credential record.
 */
export const Config = z.object({
  dbPath: z.string().default(''),
  lance: z.object({
    enabled: z.boolean().default(true),
    dataDir: z.string().default(''),
    index: z.object({
      numPartitions: z.number().default(256),
      numSubVectors: z.number().default(64),
    }).default({}),
    oversampleFactor: z.number().default(10),
  }).default({}),
  embedding: z.object({
    baseUrl: z.string().default('https://openrouter.ai/api/v1'),
    model: z.string().default('openai/text-embedding-3-small'),
    batchSize: z.number().default(64),
    maxRetries: z.number().default(3),
    timeoutMs: z.number().default(30000),
  }).default({}),
  import: z.object({
    maxFileBytes: z.number().default(1.5 * 1024 * 1024 * 1024),
    batchSize: z.number().default(5000),
  }).default({}),
  chunk: z.object({
    maxChars: z.number().default(600),
    windowChars: z.number().default(500),
    overlapRatio: z.number().default(0.15),
  }).default({}),
  toolDefaults: z.object({
    topK: z.number().default(20),
    before: z.number().default(10),
    after: z.number().default(20),
  }).default({}),
})

/**
 * Mount the Host half. Stage 1 registers no resources yet; later stages add
 * database, job, route, and tool registrations here.
 * @param {import('@deepseek-ai/cordis').Context} ctx Cordis context.
 * @param {object} config validated row configuration (see {@link Config}).
 */
export function apply(ctx, config) {
  // Keep the code path observable to the composition without allocating
  // resources; no listener or connection exists at this stage.
  void ctx
  void config
}
