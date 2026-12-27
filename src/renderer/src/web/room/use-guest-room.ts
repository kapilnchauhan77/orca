import { useCallback, useEffect, useRef, useState } from 'react'
import { createNonSecureContextUuid } from '#shared/identifiers/non-secure-context-uuid'
import { refreshRoomWhileOpen } from '@/lib/bot-group-room-refresh'
import type { RoomPage, RoomVisit, RoomVisitResult } from '#shared/bots/groups/bot-group-sharing'
import { EndedInvitation, type RoomClient } from './room-client'

type Feed = RoomVisitResult & { page: RoomPage }

export function useGuestRoom(client: RoomClient) {
  const [feed, setFeed] = useState<Feed>()
  const [ended, setEnded] = useState(false)
  const [offline, setOffline] = useState(false)
  const [failed, setFailed] = useState(Boolean(client.retry))
  const [sending, setSending] = useState(false)
  const [before, setBefore] = useState<number>()
  const pending = useRef(client.retry)
  const active = useRef<AbortController | null>(null)
  const leave = useCallback(() => {
    active.current?.abort()
    client.forget()
    setEnded(true)
    setFeed(undefined)
  }, [client])

  useEffect(() => {
    if (ended || sending) {
      return
    }
    const controller = new AbortController()
    active.current = controller
    let version: string | undefined
    const refresh = async () => {
      try {
        const result = await client.visit({ kind: 'read', version, before }, controller.signal)
        if (controller.signal.aborted) {
          return
        }
        version = result.version
        setOffline(false)
        setFeed((current) => {
          const page = result.page ?? current?.page
          return page && { ...result, page }
        })
      } catch (error) {
        if (controller.signal.aborted) {
          return
        }
        if (error instanceof EndedInvitation) {
          leave()
          return
        }
        setOffline(true)
      }
    }
    const stop = refreshRoomWhileOpen(refresh, 2500)
    return () => {
      stop()
      controller.abort()
    }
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
      const result = await client.visit(request, controller.signal)
      setSending(false)
      if (controller.signal.aborted) {
        return false
      }
      pending.current = null
      if (result.page) {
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
