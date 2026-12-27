import { useCallback, useEffect, useRef, useState } from 'react'
import { createNonSecureContextUuid } from '#shared/identifiers/non-secure-context-uuid'
import type { RoomPage, RoomVisit, RoomVisitResult } from '#shared/bots/groups/bot-group-sharing'
import { EndedInvitation, RoomBusy, type RoomClient } from './room-client'

type Feed = RoomVisitResult & { page: RoomPage }

function waitForRetry(ms: number, signal: AbortSignal, reconnect = false) {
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

async function postWithRetry(client: RoomClient, request: RoomVisit, signal: AbortSignal) {
  try {
    return await client.visit(request, signal)
  } catch (error) {
    if (!(error instanceof RoomBusy)) {
      throw error
    }
    await waitForRetry(error.retryMs, signal)
    signal.throwIfAborted()
    return client.visit(request, signal)
  }
}

export function useGuestRoom(client: RoomClient) {
  const [feed, setFeed] = useState<Feed>()
  const [ended, setEnded] = useState(false)
  const [offline, setOffline] = useState(false)
  const [failed, setFailed] = useState(Boolean(client.retry))
  const [sending, setSending] = useState(false)
  const [before, setBefore] = useState<number>()
  const pending = useRef(client.retry)
  const active = useRef<AbortController | null>(null)
  const lastPostVersion = useRef<string | undefined>(undefined)
  const leave = useCallback(() => {
    active.current?.abort()
    client.forget()
    setEnded(true)
    setFeed(undefined)
  }, [client])

  useEffect(() => {
    if (ended) {
      return
    }
    if (sending) {
      const sendingController = active.current
      return () => sendingController?.abort()
    }
    const controller = new AbortController()
    active.current = controller
    let version = before === undefined ? lastPostVersion.current : undefined
    lastPostVersion.current = undefined
    let backoff = 500
    const refresh = async () => {
      try {
        const result = await client.visit(
          { kind: 'read', version, before, waitForChange: Boolean(version) },
          controller.signal
        )
        if (controller.signal.aborted) {
          return
        }
        version = result.version
        backoff = 500
        setOffline(false)
        setFeed((current) => {
          if (
            !result.page &&
            current &&
            current.online.length === result.online.length &&
            current.online.every((name, i) => name === result.online[i])
          ) {
            return current
          }
          const page = result.page ?? current?.page
          return page && { ...result, page }
        })
        void refresh()
      } catch (error) {
        if (controller.signal.aborted) {
          return
        }
        if (error instanceof EndedInvitation) {
          leave()
          return
        }
        if (!(error instanceof RoomBusy)) {
          setOffline(true)
        }
        const busy = error instanceof RoomBusy
        await waitForRetry(busy ? error.retryMs : backoff, controller.signal, !busy)
        backoff = Math.min(backoff * 2, 5_000)
        if (!controller.signal.aborted) {
          void refresh()
        }
      }
    }
    void refresh()
    return () => controller.abort()
  }, [client, before, ended, leave, sending])

  async function post(text: string, targets: string[]): Promise<boolean> {
    if (sending || ended) {
      return false
    }
    active.current?.abort()
    const controller = new AbortController()
    active.current = controller
    setSending(true)
    setFailed(false)
    const previous = pending.current
    const same =
      previous?.text === text && JSON.stringify(previous.targets) === JSON.stringify(targets)
    const request: RoomVisit = {
      kind: 'post',
      text,
      targets,
      messageId: same ? previous.messageId : createNonSecureContextUuid()
    }
    pending.current = request
    try {
      const result = await postWithRetry(client, request, controller.signal)
      setSending(false)
      if (controller.signal.aborted) {
        return false
      }
      pending.current = null
      if (result.page) {
        lastPostVersion.current = result.version
        setFeed({ ...result, page: result.page })
      }
      setBefore(undefined)
      setOffline(false)
      return true
    } catch (error) {
      setSending(false)
      if (error instanceof EndedInvitation) {
        leave()
      } else {
        setFailed(true)
      }
      return false
    }
  }

  return { feed, ended, offline, failed, sending, before, setBefore, post, leave }
}
