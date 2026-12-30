import type { IncomingMessage, RequestListener, ServerResponse } from 'node:http'
import { RoomVisit, roomWebOrigin } from '#shared/bots/groups/bot-group-sharing'
import { discoverStoredBotGroups } from '../../../bots/groups/bot-group-runtime-registry'
import type { OrcaRuntimeService } from '../../orca-runtime'
import type { ClientAdmission } from './client-admission'
import { classifyNetworkSource } from '../transports/websocket/source-admission/network-source-class'

const MAX_BYTES = 64 * 1024

function refuse(response: ServerResponse, status: number): void {
  response.writeHead(status, { Connection: 'close' }).end()
}

async function readBody(request: IncomingMessage) {
  const chunks: Buffer[] = []
  let bytes = 0
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    bytes += chunk.length
    if (bytes > MAX_BYTES) {
      return null
    }
    chunks.push(chunk)
  }
  try {
    return RoomVisit.safeParse(JSON.parse(Buffer.concat(chunks).toString('utf8'))).data
  } catch {
    return null
  }
}

/** One purpose-built guest endpoint on the web listener. No RPC dispatch, pairing, cookies or CORS. */
export function roomWebRequests(
  runtime: OrcaRuntimeService,
  admission: ClientAdmission
): RequestListener {
  return (request, response) => {
    response.setHeader('Cache-Control', 'no-store')
    response.setHeader('X-Content-Type-Options', 'nosniff')
    const { origin, authorization } = request.headers
    const linkId = request.headers['x-orca-room']
    const secret = /^Bearer ([\w-]{43})$/.exec(authorization ?? '')?.[1]
    if (
      classifyNetworkSource(request.socket.remoteAddress) !== 'loopback' ||
      request.method !== 'POST' ||
      !secret ||
      !origin ||
      roomWebOrigin(origin) !== origin ||
      typeof linkId !== 'string' ||
      !/^[\da-f-]{36}$/.test(linkId) ||
      request.headers['content-type'] !== 'application/json' ||
      Number(request.headers['content-length']) > MAX_BYTES
    ) {
      refuse(response, 403)
      return
    }
    if (admission.isFenced) {
      refuse(response, 503)
      return
    }
    request.setTimeout(10_000, () => request.destroy())
    const closed = new AbortController()
    response.once('close', () => closed.abort())
    const accepting = () => !admission.isFenced && !response.destroyed
    const handle = async () => {
      const input = await readBody(request)
      if (!input || !accepting()) {
        refuse(response, 400)
        return
      }
      const groups =
        runtime.parts.bots.records.enabled() && (await discoverStoredBotGroups(runtime))
      if (!groups) {
        refuse(response, 403)
        return
      }
      const { visitRoom, RoomAccessDenied, RoomRateLimited } =
        await import('../../../bots/groups/bot-group-sharing')
      try {
        const result = await visitRoom(groups, secret, origin, input, {
          linkId,
          signal: closed.signal,
          accepting,
          track: (work) => admission.trackRequest(work)
        })
        if (accepting()) {
          response
            .writeHead(200, { 'Content-Type': 'application/json' })
            .end(JSON.stringify(result))
        } else if (!response.destroyed) {
          refuse(response, 503)
        }
      } catch (error) {
        if (error instanceof RoomRateLimited && !admission.isFenced && !response.destroyed) {
          response.setHeader('Retry-After', '1')
          response.setHeader('X-Orca-Retry-Ms', String(Math.min(1000, error.retryMs)))
        }
        refuse(
          response,
          admission.isFenced
            ? 503
            : error instanceof RoomAccessDenied
              ? 403
              : error instanceof RoomRateLimited
                ? 429
                : 409
        )
      }
    }
    void handle().catch(() => {
      if (!response.destroyed && !response.headersSent) {
        refuse(response, 503)
      }
    })
  }
}
