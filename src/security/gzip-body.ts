import type { IncomingMessage } from 'node:http'
import zlib from 'node:zlib'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import { ERROR_CODES, type ErrorCode } from '../contracts/constants.js'

export class TelemetryHttpError extends Error {
  readonly statusCode: number
  readonly code: ErrorCode
  readonly retryable: boolean
  readonly retryAfterMs?: number

  constructor(
    statusCode: number,
    code: ErrorCode,
    message: string,
    retryable = false,
    retryAfterMs?: number,
  ) {
    super(message)
    this.name = 'TelemetryHttpError'
    this.statusCode = statusCode
    this.code = code
    this.retryable = retryable
    this.retryAfterMs = retryAfterMs
  }
}

declare module 'fastify' {
  interface FastifyRequest {
    rawJsonBody?: string
    wireBodyBytes?: number
    inflatedBodyBytes?: number
  }
}

/**
 * 读取压缩前原始请求流并施加严格字节上限（默认 128 KB）。
 */
function readBoundedStream(stream: IncomingMessage, maxBytes: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let total = 0
    let settled = false

    const fail = (err: Error) => {
      if (settled) return
      settled = true
      stream.destroy()
      reject(err)
    }

    stream.on('data', (chunk: Buffer | string) => {
      if (settled) return
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      total += buf.byteLength
      if (total > maxBytes) {
        fail(
          new TelemetryHttpError(
            413,
            ERROR_CODES.PAYLOAD_TOO_LARGE,
            `Request payload exceeds ${maxBytes} bytes limit`,
          ),
        )
        return
      }
      chunks.push(buf)
    })

    stream.on('end', () => {
      if (settled) return
      settled = true
      resolve(Buffer.concat(chunks, total))
    })

    stream.on('error', (err) => {
      fail(
        new TelemetryHttpError(
          400,
          ERROR_CODES.INVALID_JSON,
          err instanceof Error ? err.message : 'Failed reading request stream',
        ),
      )
    })
  })
}

/**
 * 流式防 gzip 炸弹解压：逐块监控解压字节数，超过 maxInflatedBytes（默认 256 KB）立即中止并销毁流。
 */
export function gunzipBounded(compressed: Buffer, maxInflatedBytes: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const gunzip = zlib.createGunzip({ maxOutputLength: maxInflatedBytes + 1 })
    const chunks: Buffer[] = []
    let total = 0
    let settled = false

    const fail = (err: Error) => {
      if (settled) return
      settled = true
      gunzip.destroy()
      reject(err)
    }

    gunzip.on('data', (chunk: Buffer) => {
      if (settled) return
      total += chunk.byteLength
      if (total > maxInflatedBytes) {
        fail(
          new TelemetryHttpError(
            413,
            ERROR_CODES.PAYLOAD_TOO_LARGE,
            `Decompressed payload exceeds ${maxInflatedBytes} bytes limit`,
          ),
        )
        return
      }
      chunks.push(chunk)
    })

    gunzip.on('end', () => {
      if (settled) return
      settled = true
      resolve(Buffer.concat(chunks, total))
    })

    gunzip.on('error', (err: NodeJS.ErrnoException) => {
      if (err.code === 'ERR_BUFFER_TOO_LARGE' || /output length/i.test(err.message)) {
        fail(
          new TelemetryHttpError(
            413,
            ERROR_CODES.PAYLOAD_TOO_LARGE,
            `Decompressed payload exceeds ${maxInflatedBytes} bytes limit`,
          ),
        )
        return
      }
      fail(new TelemetryHttpError(400, ERROR_CODES.INVALID_JSON, 'Malformed gzip payload'))
    })

    gunzip.end(compressed)
  })
}

export function registerSafeJsonBodyParsers(
  app: FastifyInstance,
  limits: { maxBodyBytes: number; maxInflatedBytes: number },
): void {
  const parser = async (request: FastifyRequest, payload: IncomingMessage): Promise<unknown> => {
    const encodingHeader = request.headers['content-encoding']
    const encoding =
      typeof encodingHeader === 'string' ? encodingHeader.trim().toLowerCase() : ''

    if (encoding !== '' && encoding !== 'identity' && encoding !== 'gzip') {
      throw new TelemetryHttpError(
        415,
        ERROR_CODES.UNSUPPORTED_MEDIA_TYPE,
        `Unsupported Content-Encoding: ${encoding}`,
      )
    }

    const wireBuf = await readBoundedStream(payload, limits.maxBodyBytes)
    request.wireBodyBytes = wireBuf.byteLength

    const plainBuf =
      encoding === 'gzip'
        ? await gunzipBounded(wireBuf, limits.maxInflatedBytes)
        : wireBuf

    if (plainBuf.byteLength > limits.maxInflatedBytes) {
      throw new TelemetryHttpError(
        413,
        ERROR_CODES.PAYLOAD_TOO_LARGE,
        `Payload exceeds ${limits.maxInflatedBytes} bytes limit`,
      )
    }

    const rawJson = plainBuf.toString('utf8')
    request.inflatedBodyBytes = plainBuf.byteLength
    // 保存压缩前的精确 UTF-8 JSON 原文供 X-Telemetry-Digest 摘要验签
    request.rawJsonBody = rawJson

    if (rawJson.trim() === '') {
      throw new TelemetryHttpError(400, ERROR_CODES.INVALID_JSON, 'Request body cannot be empty')
    }

    let parsed: unknown
    try {
      parsed = JSON.parse(rawJson)
    } catch {
      throw new TelemetryHttpError(400, ERROR_CODES.INVALID_JSON, 'Invalid JSON payload')
    }

    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new TelemetryHttpError(400, ERROR_CODES.INVALID_JSON, 'JSON body must be an object')
    }

    return parsed
  }

  // 同时接管 application/json 与 text/plain（兼容 navigator.sendBeacon 免预检 JSON 上报）
  app.removeContentTypeParser('application/json')
  app.removeContentTypeParser('text/plain')
  app.addContentTypeParser('application/json', parser)
  app.addContentTypeParser('text/plain', parser)
}
