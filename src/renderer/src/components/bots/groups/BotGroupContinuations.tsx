import { useMemo, useState } from 'react'
import { RotateCcw } from 'lucide-react'
import { toast } from 'sonner'
import type { BotGroup, BotGroupMessage, BotGroupTurn } from '#shared/bots/groups/bot-group'
import { canResumeRoomTurn } from '#shared/bots/groups/bot-group-turn-end'
import { Button } from '@/components/ui/button'
import { useTranslate } from '@/i18n/use-translate'
import { callBotRpc } from '@/lib/bot-hosts'
import type { BotGroupSession } from './BotGroupSessionReader'

export function BotGroupContinuations({
  group,
  threadId,
  messages,
  sessions
}: {
  group: BotGroup
  threadId?: string
  messages: readonly BotGroupMessage[]
  sessions: ReadonlyMap<string, BotGroupSession>
}) {
  const t = useTranslate()
  const [resuming, setResuming] = useState<string>()
  const latest = useMemo(() => {
    const seats = new Map<string, BotGroupTurn>()
    for (const message of messages) {
      for (const turn of message.turns) {
        if (canResumeRoomTurn(message, turn)) {
          seats.set(turn.sessionId, turn)
        } else {
          seats.delete(turn.sessionId)
        }
      }
    }
    return seats
  }, [messages])
  const actions = group.members.flatMap(({ botId, sessionId }) => {
    const session = sessions.get(sessionId)
    const queue = session?.queuedMessages
    if (queue?.pause && queue.queueCapable) {
      const name =
        messages
          .findLast((entry) => entry.turns.some((turn) => turn.sessionId === sessionId))
          ?.turns.find((turn) => turn.sessionId === sessionId)?.botName ?? botId
      return [
        {
          id: sessionId,
          label: t('bots.room.resumeQueue', 'Resume {{name}}’s queue', { name }),
          disabled: queue.queuePending !== null,
          run: () => queue.resume()
        }
      ]
    }
    const turn = latest.get(sessionId)
    if (!turn || session?.isWorking || queue?.cards.length) {
      return []
    }
    return [
      {
        id: turn.operationId,
        label: t('bots.room.continue', 'Continue with {{name}}', { name: turn.botName }),
        disabled: false,
        run: async () => {
          await callBotRpc(group, 'bots.groups.resume', {
            groupId: group.id,
            threadId,
            operationId: turn.operationId,
            revision: group.revision
          })
          return true
        }
      }
    ]
  })
  if (!actions.length) {
    return null
  }
  const resume = async (action: (typeof actions)[number]) => {
    setResuming(action.id)
    const resumed = await Promise.resolve()
      .then(action.run)
      .catch(() => false)
    setResuming(undefined)
    if (!resumed) {
      toast.error(
        t(
          'bots.room.resumeFailed',
          'Couldn’t continue this turn. Check the host and the agent’s latest message.'
        )
      )
    }
  }
  return (
    <div className="scrollbar-sleek flex shrink-0 items-center gap-2 overflow-x-auto px-3 pb-2 text-xs text-chat-foreground-faint">
      <span className="shrink-0">{t('bots.room.unfinished', 'Unfinished work')}</span>
      {actions.map((action) => (
        <Button
          key={action.id}
          variant="outline"
          size="xs"
          disabled={action.disabled || Boolean(resuming)}
          onClick={() => void resume(action)}
        >
          <RotateCcw className="size-3" />
          {action.label}
        </Button>
      ))}
    </div>
  )
}
