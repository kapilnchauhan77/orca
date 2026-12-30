import type { BotGroupRuntime } from './bot-group-runtime'

type Waiter = { groupId: string; linkId: string; wake: () => void }
const pending = new WeakMap<BotGroupRuntime, Set<Waiter>>()

/** A wake carries no room data. The caller must recheck the invitation after every wake. */
export function wakeGuestReads(groups: BotGroupRuntime, groupId?: string): void {
  const waiting = pending.get(groups)
  if (!waiting) {
    return
  }
  for (const waiter of waiting) {
    if (groupId === undefined || waiter.groupId === groupId) {
      waiter.wake()
    }
  }
}

export function waitForGuestChange(
  groups: BotGroupRuntime,
  grant: { groupId: string; id: string; expiresAt: number },
  signal: AbortSignal
): Promise<void> | null {
  const waiting = pending.get(groups) ?? new Set<Waiter>()
  if (waiting.size >= 128) {
    return null
  }
  let sameLink = 0
  for (const waiter of waiting) {
    if (waiter.linkId === grant.id && ++sameLink >= 2) {
      return null
    }
  }
  signal.throwIfAborted()
  pending.set(groups, waiting)
  return new Promise((resolve) => {
    const wake = () => {
      waiting.delete(waiter)
      clearTimeout(timer)
      signal.removeEventListener('abort', wake)
      resolve()
    }
    const waiter = { groupId: grant.groupId, linkId: grant.id, wake }
    waiting.add(waiter)
    signal.addEventListener('abort', wake, { once: true })
    const timer = setTimeout(wake, Math.min(7_000, grant.expiresAt - Date.now()))
    timer.unref()
  })
}
