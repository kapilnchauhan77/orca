import type { StructuredAgentSessionHost } from '../../native-chat/agent-session-wire/host/structured-agent-session-host'
import type { AgentSessionJournal } from '../../native-chat/agent-session-journal/store/journal-store'

/** A provider death can precede its journal commit and never emit a normal reply. */
export function observeGroupInterruption(
  host: Pick<StructuredAgentSessionHost, 'observeJournalPublications'>,
  sessionId: string,
  itemId: string,
  settled: (turnId: string) => void
): void {
  let closed = false
  let reading = false
  let pending = false
  const close = () => {
    closed = true
    clearTimeout(timer)
    unsubscribe()
  }
  const inspect = (journal: AgentSessionJournal) => {
    if (reading) {
      pending = true
      return
    }
    reading = true
    void journal
      .readInOrder((reads) => reads.item(itemId))
      .then((item) => {
        reading = false
        if (closed) {
          return
        }
        if (item?.body.kind === 'turn' && item.body.state !== 'running') {
          close()
          if (item.body.state === 'interrupted') {
            settled(item.body.turnId)
          }
        } else if (pending) {
          pending = false
          inspect(journal)
        }
      })
      .catch((error: unknown) => {
        close()
        console.warn('[bot-groups] could not read interrupted turn', error)
      })
  }
  const timer = setTimeout(close, 30_000)
  timer.unref()
  const unsubscribe = host.observeJournalPublications(sessionId, inspect, (journal) => {
    if (journal) {
      inspect(journal)
    }
  })
}
