import type { z } from 'zod'
import type { BotGroupResume } from '#shared/bots/groups/bot-group-sharing'
import { canResumeRoomTurn } from '#shared/bots/groups/bot-group-turn-end'
import type { BotGroupRuntime } from './bot-group-runtime'

/** A continuation is a new queued turn on the same seat. Never replay completed tool calls or fan out again. */
export async function resumeRoomTurn(
  groups: BotGroupRuntime,
  { groupId, threadId, operationId, revision }: z.infer<typeof BotGroupResume>
): Promise<string> {
  const interrupted = groups.store.operationMessage(operationId)
  const turn = interrupted?.turns.find((candidate) => candidate.operationId === operationId)
  if (
    !interrupted ||
    interrupted.groupId !== groupId ||
    interrupted.threadId !== threadId ||
    !turn ||
    !canResumeRoomTurn(interrupted, turn)
  ) {
    throw new Error('This agent turn cannot be continued.')
  }
  const messageId = `resume:${operationId}`
  await groups.send(
    {
      groupId,
      threadId,
      revision,
      messageId,
      followUps: 'queue',
      text: 'Continue your last interrupted task in this room. Keep its original scope and permissions. Check the results of earlier actions first and avoid repeating completed steps. If the task or its state is unclear, ask before proceeding.'
    },
    {
      targeted: {
        author: { kind: 'owner' },
        targets: [turn.botId],
        check: () => {
          const room = groups.store.room(groupId, threadId)
          const saved = groups.store.operationMessage(operationId, turn.sessionId)
          const current = saved?.turns.find((entry) => entry.operationId === operationId)
          if (
            !saved ||
            !current ||
            saved.id !== interrupted.id ||
            !canResumeRoomTurn(saved, current) ||
            !room.members.some(
              (seat) => seat.botId === turn.botId && seat.sessionId === turn.sessionId
            ) ||
            !groups.runtime.parts.bots.records
              .list()
              .some((bot) => bot.id === turn.botId && !bot.paused)
          ) {
            throw new Error(
              'The agent has changed, paused or moved on. Send a new message instead.'
            )
          }
        }
      }
    }
  )
  return messageId
}
