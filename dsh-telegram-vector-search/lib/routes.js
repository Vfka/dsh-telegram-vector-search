/**
 * Authenticated DSH Fetch routes for the Telegram Vector Search.
 *
 * Connection.fetch supports exact paths and GET/HEAD/POST only, so ids and
 * mnemonics travel in JSON bodies or query parameters. Every handler returns
 * the stable envelope `{ok:true,...}` or `{ok:false,error:{code,message}}`.
 */
import { AppError, jsonResponse, publicError } from './errors.js'
import { cleanupUpload, receiveUpload } from './upload.js'

const PREFIX = '/api/tg-archive'

async function readJsonBody(request) {
  let text
  try {
    text = await request.text()
  } catch (error) {
    throw new AppError('invalid_body', `cannot read request body: ${error.message}`, 400)
  }
  if (text.trim() === '') return {}
  try {
    return JSON.parse(text)
  } catch (error) {
    throw new AppError('invalid_json', `request body is not valid JSON: ${error.message}`, 400)
  }
}

function requireMnemonic(body) {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    throw new AppError('invalid_request', 'request body must be a JSON object', 400)
  }
  if (typeof body.mnemonic !== 'string' || body.mnemonic.trim() === '') {
    throw new AppError('invalid_request', 'mnemonic is required', 400)
  }
  return body.mnemonic.trim()
}

/**
 * Build the route list for a service. The returned objects match
 * ConnectionFetchRoute and can be registered directly in `index.js`.
 * @param {import('./service.js').TelegramArchiveService} service
 */
export function createRoutes(service) {
  const handlers = {
    async peek(request) {
      const received = await receiveUpload(request, service.getUploadOptions())
      try {
        const sources = await service.peekFile(received.path)
        return jsonResponse({ ok: true, sources, bytes: received.bytes })
      } finally {
        await cleanupUpload(received.path)
      }
    },

    async import(request) {
      await service.assertImportReady()
      const received = await receiveUpload(request, service.getUploadOptions())
      try {
        const url = new URL(request.url)
        const chatKey = url.searchParams.get('chat') ?? undefined
        const mnemonic = url.searchParams.get('mnemonic') ?? undefined
        const job = await service.enqueueImport({
          filePath: received.path,
          chatKey: chatKey === '' ? undefined : chatKey,
          mnemonic: mnemonic === '' ? undefined : mnemonic,
          bytes: received.bytes,
        })
        return jsonResponse({ ok: true, jobId: job.id, job })
      } catch (error) {
        await cleanupUpload(received.path)
        throw error
      }
    },

    async job(request) {
      const url = new URL(request.url)
      const id = url.searchParams.get('id') ?? ''
      return jsonResponse({ ok: true, job: service.getJob(id) })
    },

    async jobs() {
      return jsonResponse({ ok: true, jobs: service.listJobs() })
    },

    async cancel(request) {
      const body = await readJsonBody(request)
      if (typeof body.id !== 'string' || body.id === '') {
        throw new AppError('invalid_request', 'id is required', 400)
      }
      const job = await service.cancelJob(body.id)
      return jsonResponse({ ok: true, job })
    },

    async chats() {
      const result = await service.listChats()
      return jsonResponse({ ok: true, chats: result.chats, lance: result.lance })
    },

    async reembed(request) {
      const mnemonic = requireMnemonic(await readJsonBody(request))
      const job = await service.enqueueReembed(mnemonic)
      return jsonResponse({ ok: true, jobId: job.id, job })
    },

    async rebuild(request) {
      const mnemonic = requireMnemonic(await readJsonBody(request))
      const job = await service.enqueueRebuild(mnemonic)
      return jsonResponse({ ok: true, jobId: job.id, job })
    },

    async deleteChat(request) {
      const mnemonic = requireMnemonic(await readJsonBody(request))
      const job = await service.enqueueDelete(mnemonic)
      return jsonResponse({ ok: true, jobId: job.id, job })
    },

    async getSettings() {
      const result = await service.getSettings()
      return jsonResponse({ ok: true, settings: result.settings, apiKey: result.apiKey })
    },

    async updateSettings(request) {
      const body = await readJsonBody(request)
      const result = await service.updateSettings(body)
      return jsonResponse({ ok: true, settings: result.settings, apiKey: result.apiKey })
    },

    async checkSettings() {
      const check = await service.checkEmbedding()
      return jsonResponse({ ok: true, check })
    },

    async settings(request) {
      if (request.method === 'GET') return handlers.getSettings()
      if (request.method === 'POST') return handlers.updateSettings(request)
      throw new AppError('method_not_allowed', 'settings accepts GET or POST', 405)
    },
  }

  const definitions = [
    { key: 'peek', path: `${PREFIX}/peek`, methods: ['POST'], requestBody: 'streaming' },
    { key: 'import', path: `${PREFIX}/import`, methods: ['POST'], requestBody: 'streaming' },
    { key: 'job', path: `${PREFIX}/job`, methods: ['GET'], requestBody: 'buffered' },
    { key: 'jobs', path: `${PREFIX}/jobs`, methods: ['GET'], requestBody: 'buffered' },
    { key: 'cancel', path: `${PREFIX}/job/cancel`, methods: ['POST'], requestBody: 'buffered' },
    { key: 'chats', path: `${PREFIX}/chats`, methods: ['GET'], requestBody: 'buffered' },
    { key: 'reembed', path: `${PREFIX}/chats/reembed`, methods: ['POST'], requestBody: 'buffered' },
    { key: 'rebuild', path: `${PREFIX}/chats/rebuild-index`, methods: ['POST'], requestBody: 'buffered' },
    { key: 'deleteChat', path: `${PREFIX}/chats/delete`, methods: ['POST'], requestBody: 'buffered' },
    { key: 'settings', path: `${PREFIX}/settings`, methods: ['GET', 'POST'], requestBody: 'buffered' },
    { key: 'checkSettings', path: `${PREFIX}/settings/check`, methods: ['POST'], requestBody: 'buffered' },
  ]

  return definitions.map((definition) => ({
    path: definition.path,
    methods: definition.methods,
    requestBody: definition.requestBody,
    fetch: async (request) => {
      try {
        return await handlers[definition.key](request)
      } catch (error) {
        const failure = publicError(error)
        return jsonResponse({ ok: false, error: failure.body }, failure.status)
      }
    },
  }))
}
