/**
 * Host half of the Telegram Vector Search bundle.
 *
 * Stage 1 (skeleton): the plugin declares its configuration schema and mounts
 * without touching the database, the network, or LanceDB. Import, embeddings,
 * HTTP routes, and agent tools arrive in later stages; each of them will be
 * registered inside `apply` through `ctx.effect` so it is disposed with the
 * plugin.
 */
import z from '@deepseek-ai/schemastery'
import { DEFAULT_EMBEDDING_CONCURRENCY, DEFAULT_QUERY_INSTRUCTION } from './lib/embed.js'
import { createRoutes } from './lib/routes.js'
import { TelegramArchiveService } from './lib/service.js'
import { createArchiveTools } from './lib/tools.js'

/** Cordis function-plugin name. */
export const name = 'telegram-chat-archive'
export const inject = ['connection', 'credentials', 'tools']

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
      minRows: z.number().default(100000),
      distanceType: z.string().default('cosine'),
      numPartitions: z.number().default(0),
      numSubVectors: z.number().default(0),
    }).default({}),
    oversampleFactor: z.number().default(10),
    refineFactor: z.number().default(5),
  }).default({}),
  embedding: z.object({
    baseUrl: z.string().default('https://openrouter.ai/api/v1').volatile(),
    model: z.string().default('qwen/qwen3-embedding-8b').volatile(),
    dimensions: z.number().default(1024).volatile(),
    queryInstruction: z.string().default(DEFAULT_QUERY_INSTRUCTION).volatile(),
    batchSize: z.number().default(64).volatile(),
    maxTokensPerRequest: z.number().default(300000).volatile(),
    concurrency: z.number().default(DEFAULT_EMBEDDING_CONCURRENCY).volatile(),
    messageBatchSize: z.number().default(500),
    pricePerMillionTokens: z.number().default(0.01).volatile(),
    maxRetries: z.number().default(3).volatile(),
    timeoutMs: z.number().default(30000).volatile(),
  }).default({}),
  import: z.object({
    maxFileBytes: z.number().default(1.5 * 1024 * 1024 * 1024),
    batchSize: z.number().default(5000),
  }).default({}),
  chunk: z.object({
    maxChars: z.number().default(600),
    windowChars: z.number().default(500),
    overlapRatio: z.number().default(0.15),
    context: z.string().default('none'),
  }).default({}),
  search: z.object({
    mode: z.string().default('hybrid'),
    rrfK: z.number().default(60),
    semanticWeight: z.number().default(1.0),
    keywordWeight: z.number().default(0.8),
    exactWeight: z.number().default(1.0),
  }).default({}),
  toolDefaults: z.object({
    topK: z.number().default(10),
    before: z.number().default(3),
    after: z.number().default(5),
    contextBefore: z.number().default(10),
    contextAfter: z.number().default(20),
  }).default({}),
})

/**
 * Mount the Host half. Stage 1 registers no resources yet; later stages add
 * database, job, route, and tool registrations here.
 * @param {import('@deepseek-ai/cordis').Context} ctx Cordis context.
 * @param {object} config validated row configuration (see {@link Config}).
 */
export function apply(ctx, config) {
  const service = new TelegramArchiveService({ ctx, config })
  for (const route of createRoutes(service)) {
    ctx.effect(
      () => ctx.connection.fetch.register(route),
      `telegram-chat-archive: ${route.path}`,
    )
  }
  for (const tool of createArchiveTools(service)) {
    ctx.tools.register(tool)
  }
  ctx.effect(
    () => () => service.dispose(),
    'telegram-chat-archive: dispose',
  )
}
