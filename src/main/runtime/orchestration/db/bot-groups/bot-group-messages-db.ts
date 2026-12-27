import type Database from '../../../../sqlite/sync-database'
import {
  BotGroupGuestAuthor,
  BotGroupMessageSchema
} from '../../../../../shared/bots/groups/bot-group-schema'
import { lazyZodSchema } from '../../../../../shared/schema/lazy-zod-schema'
import type { BotGroupMessage, BotGroupTurn } from '../../../../../shared/bots/groups/bot-group'
import { BOT_GROUP_ROOM_READ } from './bot-group-room-read'

const MessageRecordSchema = lazyZodSchema(() =>
  BotGroupMessageSchema.omit({ sequence: true }).extend({
    guestAuthor: BotGroupGuestAuthor.optional()
  })
)

/** A downgraded host can still read a guest post and treats the text as quoted input. */
function encodeMessage(message: Omit<BotGroupMessage, 'sequence'>): string {
  const { author } = message
  if (author.kind !== 'guest') {
    return JSON.stringify(message)
  }
  return JSON.stringify({
    ...message,
    author: { kind: 'bot', id: `guest:${author.id}`, name: `Guest · ${author.name}` },
    guestAuthor: author,
    fromChat: true
  })
}

export type PendingGroupTurn = { message: BotGroupMessage; turn: BotGroupTurn }

export function runBotGroupTransaction(db: Database.Database, work: () => void): void {
  db.exec('SAVEPOINT bot_group_write')
  try {
    work()
    db.exec('RELEASE bot_group_write')
  } catch (error) {
    db.exec('ROLLBACK TO bot_group_write')
    db.exec('RELEASE bot_group_write')
    throw error
  }
}

export function decodeBotGroupMessageRow(row: Record<string, unknown>): BotGroupMessage {
  const { guestAuthor, ...message } = MessageRecordSchema.parse(JSON.parse(String(row.record)))
  if (guestAuthor) {
    message.author = guestAuthor
    delete message.fromChat
  }
  return { ...message, sequence: Number(row.sequence) }
}

export class BotGroupMessageStore {
  constructor(private readonly db: Database.Database) {}

  private messageRowFromDb(row: Record<string, unknown>): BotGroupMessage {
    const message = decodeBotGroupMessageRow(row)
    const workers = this.db.prepare(
      'SELECT dispatch_id FROM bot_group_worker_operations WHERE operation_id = ? ORDER BY rowid'
    )
    return {
      ...message,
      turns: message.turns.map(({ workerDispatchIds: _stored, ...turn }) => {
        const dispatchIds = workers
          .all(turn.operationId)
          .map((worker) => String(worker.dispatch_id))
        return dispatchIds.length > 0 ? { ...turn, workerDispatchIds: dispatchIds } : turn
      })
    }
  }

  private linkOperation(operationId: string, messageId: string): void {
    this.db
      .prepare('INSERT INTO bot_group_operations(operation_id, message_id) VALUES (?, ?)')
      .run(operationId, messageId)
  }

  listBotGroupMessages(
    groupId: string,
    limit = 40,
    beforeSequence = Number.MAX_SAFE_INTEGER
  ): BotGroupMessage[] {
    return this.db
      .prepare(
        'SELECT sequence, record FROM bot_group_messages WHERE group_id = ? AND sequence < ? ORDER BY sequence DESC LIMIT ?'
      )
      .all(groupId, beforeSequence, limit)
      .toReversed()
      .map((row) => this.messageRowFromDb(row))
  }

  listBotGroupRoomMessages(
    groupId: string,
    threadId: string | undefined,
    limit = 40,
    beforeSequence = Number.MAX_SAFE_INTEGER
  ): BotGroupMessage[] {
    return this.db
      .prepare(BOT_GROUP_ROOM_READ)
      .all(groupId, beforeSequence, threadId ?? '', limit)
      .toReversed()
      .map((row) => this.messageRowFromDb(row))
  }

  getBotGroupMessage(id: string): BotGroupMessage | null {
    const row = this.db
      .prepare('SELECT sequence, group_id, record FROM bot_group_messages WHERE id = ?')
      .get(id)
    const message = row && this.messageRowFromDb(row)
    return message?.id === id && message.groupId === row?.group_id ? message : null
  }

  getBotGroupRemoteAskMessage(requestId: string): BotGroupMessage | null {
    const row = this.db
      .prepare('SELECT message_id FROM bot_group_remote_asks WHERE request_id = ?')
      .get(requestId)
    return row ? this.getBotGroupMessage(String(row.message_id)) : null
  }

  getBotGroupOperationMessage(operationId: string, latestFor?: string): BotGroupMessage | null {
    const row = this.db
      .prepare(`SELECT m.id, m.sequence, m.group_id, m.record FROM bot_group_operations AS o
        JOIN bot_group_messages AS m ON m.id = o.message_id WHERE o.operation_id = ?
        AND (? IS NULL OR NOT EXISTS (
          SELECT 1 FROM bot_group_messages AS next, json_each(next.record, '$.turns') AS turn
          WHERE next.group_id = m.group_id AND next.sequence > m.sequence
            AND coalesce(json_extract(next.record, '$.threadId'), '') = coalesce(json_extract(m.record, '$.threadId'), '')
            AND json_extract(turn.value, '$.sessionId') = ?
        ))`)
      .get(operationId, latestFor ?? null, latestFor ?? null)
    if (!row) {
      return null
    }
    const message = this.messageRowFromDb(row)
    return message.id === row.id && message.groupId === row.group_id ? message : null
  }

  appendBotGroupMessage(
    message: Omit<BotGroupMessage, 'sequence'>,
    contexts = new Map<string, string>()
  ): BotGroupMessage {
    runBotGroupTransaction(this.db, () => {
      this.db
        .prepare('INSERT INTO bot_group_messages(id, group_id, record) VALUES (?, ?, ?)')
        .run(message.id, message.groupId, encodeMessage(message))
      for (const { requestId } of message.remoteAsks ?? []) {
        this.db
          .prepare(
            'INSERT OR IGNORE INTO bot_group_remote_asks(request_id, message_id) VALUES (?, ?)'
          )
          .run(requestId, message.id)
      }
      for (const { operationId } of message.turns) {
        this.linkOperation(operationId, message.id)
        const context = contexts.get(operationId)
        if (context !== undefined) {
          this.db
            .prepare(
              'INSERT INTO bot_group_pending(operation_id, group_id, context) VALUES (?, ?, ?)'
            )
            .run(operationId, message.groupId, context)
        }
      }
    })
    const stored = this.getBotGroupMessage(message.id)
    if (!stored) {
      throw new Error('The group message was not stored.')
    }
    return stored
  }

  updateBotGroupMessage({ sequence: _sequence, ...message }: BotGroupMessage): void {
    const turns = message.turns.map(({ workerDispatchIds: _workers, ...turn }) => turn)
    this.db
      .prepare('UPDATE bot_group_messages SET record = ? WHERE id = ? AND group_id = ?')
      .run(encodeMessage({ ...message, turns }), message.id, message.groupId)
  }

  retargetBotGroupMessage(messageId: string, operationId: string): void {
    const message = this.getBotGroupMessage(messageId)
    if (!message?.turns[0]) {
      return
    }
    runBotGroupTransaction(this.db, () => {
      const { error: _error, failure: _failure, ...turn } = message.turns[0]
      this.updateBotGroupMessage({ ...message, turns: [{ ...turn, operationId }] })
      this.linkOperation(operationId, messageId)
    })
  }

  bindBotGroupWorker(dispatchId: string, operationId: string): void {
    this.db
      .prepare(
        'INSERT OR IGNORE INTO bot_group_worker_operations(dispatch_id, operation_id) VALUES (?, ?)'
      )
      .run(dispatchId, operationId)
  }

  getBotGroupWorkerOperation(dispatchId: string): string | null {
    const row = this.db
      .prepare('SELECT operation_id FROM bot_group_worker_operations WHERE dispatch_id = ?')
      .get(dispatchId)
    return row ? String(row.operation_id) : null
  }

  listPendingBotGroupTurns(): PendingGroupTurn[] {
    return this.db
      .prepare('SELECT operation_id FROM bot_group_pending')
      .all()
      .flatMap((row) => {
        const message = this.getBotGroupOperationMessage(String(row.operation_id))
        const turn = message?.turns.find((turn) => turn.operationId === row.operation_id)
        return message && turn ? [{ message, turn }] : []
      })
  }

  getBotGroupPendingContext(operationId: string): string | null {
    const row = this.db
      .prepare('SELECT context FROM bot_group_pending WHERE operation_id = ?')
      .get(operationId)
    return row ? String(row.context) : null
  }

  markBotGroupOperationsDelivered(operationIds: readonly string[]): void {
    const remove = this.db.prepare('DELETE FROM bot_group_pending WHERE operation_id = ?')
    for (const operationId of operationIds) {
      remove.run(operationId)
    }
  }

  findBotGroupMailLine(sessionId: string, mailId: string): BotGroupMessage | null {
    const prefix = `mail:${sessionId}:`
    const id = this.db
      .prepare(
        `SELECT id FROM bot_group_messages WHERE id >= ? AND id < ? AND instr(id, ?) > 0
       ORDER BY sequence DESC`
      )
      .all(prefix, `${prefix}\uffff`, mailId)
      .map((row) => String(row.id))
      .find((candidate) =>
        candidate.slice(prefix.length).split('#', 1)[0]?.split(',').includes(mailId)
      )
    return id ? this.getBotGroupMessage(id) : null
  }
}
