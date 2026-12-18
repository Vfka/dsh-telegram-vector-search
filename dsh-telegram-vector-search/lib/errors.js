/**
 * Small shared error/response helpers for the Host service and HTTP routes.
 */
export class AppError extends Error {
  /**
   * @param {string} code stable machine-readable code
   * @param {string} message user-facing message (never include secrets)
   * @param {number} [status] HTTP status
   * @param {unknown} [details] optional safe details
   */
  constructor(code, message, status = 400, details = undefined) {
    super(message)
    this.name = 'AppError'
    this.code = code
    this.status = status
    if (details !== undefined) this.details = details
  }
}

/** Convert an unknown thrown value into the route error envelope. */
export function publicError(error) {
  if (error instanceof AppError) {
    return {
      status: error.status,
      body: {
        code: error.code,
        message: error.message,
        ...(error.details === undefined ? {} : { details: error.details }),
      },
    }
  }
  return {
    status: 500,
    body: {
      code: 'internal_error',
      message: error instanceof Error ? error.message : String(error),
    },
  }
}

/** JSON response with no-store caching. */
export function jsonResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    },
  })
}
