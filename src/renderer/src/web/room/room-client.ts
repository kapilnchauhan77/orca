import {
  ROOM_VISIT_PATH,
  RoomVisit,
  type RoomVisitResult
} from '#shared/bots/groups/bot-group-sharing'

export type RoomClient = ReturnType<typeof openRoom>

export class EndedInvitation extends Error {}
export class RoomBusy extends Error {
  constructor(readonly retryMs: number) {
    super('Room busy')
  }
}

export function waitForRetry(ms: number, signal: AbortSignal, reconnect = false) {
  return new Promise<void>((resolve) => {
    if (signal.aborted) {
      resolve()
      return
    }
    const finish = () => {
      clearTimeout(timer)
      signal.removeEventListener('abort', finish)
      window.removeEventListener('online', finish)
      resolve()
    }
    const timer = setTimeout(finish, ms)
    signal.addEventListener('abort', finish, { once: true })
    if (reconnect) {
      window.addEventListener('online', finish, { once: true })
    }
  })
}

export function openRoom(id: string, secret: string) {
  const key = `orca.room.${id}`
  const retryKey = `${key}.pending`
  const secure = window.isSecureContext && window.top === window && /^[\da-f-]{36}$/.test(id)
  let token = secure ? secret : ''
  let nextPostAt = 0
  let retry: Extract<RoomVisit, { kind: 'post' }> | null = null
  try {
    if (secure && !secret) {
      token = sessionStorage.getItem(key) ?? ''
    }
    const stored = token && sessionStorage.getItem(retryKey)
    const pending = stored ? RoomVisit.safeParse(JSON.parse(stored)).data : undefined
    if (pending?.kind === 'post') {
      retry = pending
    }
  } catch {
    // A private browser may allow the current visit only.
  }
  function remember(post: Extract<RoomVisit, { kind: 'post' }> | null) {
    try {
      if (post) {
        sessionStorage.setItem(retryKey, JSON.stringify(post))
      } else {
        sessionStorage.removeItem(retryKey)
      }
    } catch {
      // The current tab still holds the same retry id in memory.
    }
  }
  function forget() {
    token = ''
    nextPostAt = 0
    remember(null)
    try {
      sessionStorage.removeItem(key)
    } catch {
      // Storage was unavailable.
    }
  }
  async function visit(request: RoomVisit, signal: AbortSignal): Promise<RoomVisitResult> {
    if (!/^[\w-]{43}$/.test(token)) {
      throw new EndedInvitation()
    }
    if (request.kind === 'post') {
      remember(request)
      const delay = Math.ceil(nextPostAt - performance.now())
      if (delay > 0) {
        await waitForRetry(delay, signal)
        signal.throwIfAborted()
      }
    }
    const response = await fetch(ROOM_VISIT_PATH, {
      method: 'POST',
      credentials: 'omit',
      cache: 'no-store',
      redirect: 'error',
      referrerPolicy: 'origin',
      headers: {
        'Content-Type': 'application/json',
        'X-Orca-Room': id,
        Authorization: `Bearer ${token}`
      },
      body: JSON.stringify(request),
      signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)])
    })
    if (response.status === 403) {
      forget()
      throw new EndedInvitation()
    }
    if (response.status === 429) {
      const delay = Number(response.headers.get('X-Orca-Retry-Ms')) || 500
      throw new RoomBusy(Math.min(1000, Math.max(50, delay)))
    }
    if (!response.ok) {
      throw new Error('Room unavailable')
    }
    const result: RoomVisitResult = await response.json()
    if (result.viewer.id !== id || !token) {
      throw new EndedInvitation()
    }
    if (request.kind === 'post') {
      remember(null)
      nextPostAt = performance.now() + Math.min(1000, result.nextPostMs ?? 0)
    }
    try {
      sessionStorage.setItem(key, token)
    } catch {
      // Keep the secret in memory only.
    }
    return result
  }
  return { visit, forget, retry }
}
