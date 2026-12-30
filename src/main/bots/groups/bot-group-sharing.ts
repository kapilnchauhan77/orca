import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import type { BotGroup, BotGroupMessage, BotGroupTurn } from '#shared/bots/groups/bot-group'
import { botGroupTurnReplyText } from '#shared/bots/groups/bot-group'
import { quietBotResultText } from '#shared/bot-quiet-result'
import type {
  RoomLine,
  RoomLink,
  RoomLinkRequest,
  RoomLinksResult,
  RoomPage,
  RoomRef,
  RoomVisit,
  RoomVisitResult
} from '#shared/bots/groups/bot-group-sharing'
import type { RoomGrant } from '../../runtime/orchestration/db/bot-groups/bot-group-links-db'
import { decodeBotGroupMessageRow } from '../../runtime/orchestration/db/bot-groups/bot-group-messages-db'
import { orchestrationReader } from '../../runtime/orchestration/db/reader-worker/orchestration-reader-client'
import { hasAttachmentStoreReference } from '../chats/bot-attachment-images'
import { botGroupRoomTitle } from './bot-group-member-chat-names'
import { maskStorePaths } from './bot-group-store-path-mask'
import { presentBotGroupPageMessage } from './bot-group-turn-rows'
import { waitForGuestChange, wakeGuestReads } from './bot-group-guest-waits'
import type { BotGroupRuntime } from './bot-group-runtime'

const hash = (value: string) => createHash('sha256').update(value).digest('hex')
const roster = (room: BotGroup) =>
  JSON.stringify(
    room.members
      .map(({ botId, sessionId }) => [botId, sessionId])
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  )

export class RoomAccessDenied extends Error {}
export class RoomRateLimited extends Error {
  constructor(readonly retryMs = 500) {
    super('Room busy')
  }
}

type Visitor = {
  seen: number
  posted?: { next: number; messageId: string }
  posting?: boolean
  nextRequest: number
  page?: { before?: number; version: string; change: number; at: number }
}
const visitors = new WeakMap<BotGroupRuntime, Map<string, Visitor>>()

function reserveGuestPost(visitor: Visitor, messageId: string, now: number): void {
  if (visitor.posting) {
    throw new RoomRateLimited()
  }
  // Allow two messages together, then one per second. Retries preserve their reservation.
  if (visitor.posted?.messageId !== messageId) {
    const next = Math.max(now, visitor.posted?.next ?? now)
    if (next - now > 1000) {
      throw new RoomRateLimited(next - now - 1000)
    }
    visitor.posted = { next: next + 1000, messageId }
  }
  visitor.posting = true
}

function presence(groups: BotGroupRuntime) {
  let current = visitors.get(groups)
  if (!current) {
    current = new Map()
    visitors.set(groups, current)
  }
  const cutoff = Date.now() - 15_000
  for (const [id, entry] of current) {
    if (!entry.posting && entry.seen < cutoff) {
      current.delete(id)
    }
  }
  return current
}

function listLinks(
  groups: BotGroupRuntime,
  ref: RoomRef,
  room: BotGroup,
  grants = groups.store.links.list(ref)
): RoomLink[] {
  const online = presence(groups)
  const seats = roster(room)
  return grants
    .filter((grant) => grant.roster === seats && !room.remoteMembers?.length)
    .map(({ id, name, role, expiresAt }) => ({ id, name, role, expiresAt, online: online.has(id) }))
}

/** Only the owner's Orca can mint a guest link. The secret is returned once, never in the list. */
export function manageRoomLinks(
  groups: BotGroupRuntime,
  { action, ...ref }: RoomLinkRequest,
  localOrigin: string | null
): RoomLinksResult {
  const room = groups.store.room(ref.groupId, ref.threadId)
  const links = groups.store.links
  let invitation: string | undefined
  if (action.kind === 'revoke') {
    links.remove(ref, action.id)
    wakeGuestReads(groups, ref.groupId)
  } else if (action.kind === 'create') {
    groups.runtime.parts.bots.records.assertEnabled()
    if (
      !localOrigin ||
      room.revision !== action.revision ||
      room.remoteMembers?.length ||
      !room.members.length
    ) {
      throw new Error('Open an up-to-date room with agents on this host and Orca Web enabled.')
    }
    const active = listLinks(groups, ref, room)
    if (
      active.length >= 32 ||
      active.some((link) => link.name.toLowerCase() === action.name.toLowerCase())
    ) {
      throw new Error('Use a distinct guest name and at most 32 active links per room.')
    }
    const secret = randomBytes(32).toString('base64url')
    const id = randomUUID()
    const { name, role, origin, hours } = action
    links.add({
      ...ref,
      id,
      name,
      role,
      origin,
      digest: hash(secret),
      roster: roster(room),
      expiresAt: Date.now() + hours * 3_600_000
    })
    invitation = `${origin}/web-index.html?room=${id}#${secret}`
  }
  return { localOrigin, links: listLinks(groups, ref, room), ...(invitation ? { invitation } : {}) }
}

function requireRoom(groups: BotGroupRuntime, digest: string, origin: string) {
  if (!groups.ownsDatabase() || !groups.runtime.parts.bots.records.enabled()) {
    throw new RoomAccessDenied()
  }
  const grants = groups.store.links.list({ digest, origin })
  const grant = grants.find((entry) => entry.digest === digest)
  if (!grant) {
    throw new RoomAccessDenied()
  }
  const room = groups.store.room(grant.groupId, grant.threadId)
  if (room.remoteMembers?.length || grant.roster !== roster(room)) {
    throw new RoomAccessDenied()
  }
  return { grant, room, grants }
}

type Reply = RoomLine['replies'][number]

function replyStatus(turn: BotGroupTurn): Reply['status'] {
  if (turn.error || turn.outcome === 'failure') {
    return 'failed'
  }
  if (turn.outcome === 'unconfirmed' || turn.outcome === 'interruption') {
    return 'interrupted'
  }
  if (turn.revoked || turn.outcome === 'cancellation' || turn.outcome === 'superseded') {
    return 'stopped'
  }
  return turn.reply === undefined && !turn.outcome ? 'pending' : 'completed'
}

// Project only room prose. Never send raw group records, errors, file paths from attachments or tool journals.
function guestLine(message: BotGroupMessage, parent?: BotGroupMessage): RoomLine {
  const { author, sequence, createdAt } = message
  const human =
    author.kind !== 'bot' && !message.automationRun && !message.command && !message.memorySource
  const visible = presentBotGroupPageMessage(message)
  return {
    sequence,
    at: createdAt,
    speaker: author.kind === 'guest' ? 'guest' : human ? 'host' : 'agent',
    ...(author.kind !== 'owner' ? { name: author.name } : {}),
    ...(human && message.turns.length ? { asked: message.turns.map((turn) => turn.botName) } : {}),
    ...(parent?.author.kind === 'guest' ? { replyTo: parent.author.name } : {}),
    text: human ? maskStorePaths(message.text, '[attachment]') : '',
    replies: visible.turns.flatMap((turn, index): Reply[] => {
      if (turn.openerKeepsTurn || turn.continuedBy) {
        return []
      }
      const saved = message.turns[index].reply
      const text = botGroupTurnReplyText(
        typeof saved === 'string' ? quietBotResultText(saved) : turn.reply,
        turn.answer
      )
      return [
        {
          name: turn.botName,
          status: replyStatus(turn),
          text: text && maskStorePaths(text, '[attachment]')
        }
      ]
    })
  }
}

function presentPage(
  groups: BotGroupRuntime,
  group: BotGroup,
  grant: RoomGrant,
  messages: BotGroupMessage[]
): RoomPage {
  const inRoom = new Map(messages.map((message) => [message.id, message]))
  const lines: RoomLine[] = []
  let bytes = 0
  for (let i = messages.length - 1; i >= 0 && lines.length < 40; i--) {
    const post = messages[i]
    const line = guestLine(post, post.serves && inRoom.get(post.serves.id))
    bytes += Buffer.byteLength(JSON.stringify(line))
    if (bytes > 1024 * 1024 && lines.length) {
      break
    }
    lines.unshift(line)
  }
  const bots = groups.runtime.parts.bots.records.list()
  return {
    title: botGroupRoomTitle(group, grant.threadId),
    agents: group.members.flatMap(({ botId }) => {
      const bot = bots.find((entry) => entry.id === botId)
      return bot && !bot.paused ? [{ id: bot.id, name: bot.name }] : []
    }),
    lines,
    before: messages.length > lines.length ? lines[0].sequence : null
  }
}

export async function visitRoom(
  groups: BotGroupRuntime,
  secret: string,
  origin: string,
  request: RoomVisit,
  context?: {
    linkId: string
    signal?: AbortSignal
    accepting: () => boolean
    track: (post: () => Promise<void>) => Promise<void>
  }
): Promise<RoomVisitResult> {
  const digest = hash(secret)
  const access = () => {
    if (context && !context.accepting()) {
      throw new RoomAccessDenied()
    }
    const current = requireRoom(groups, digest, origin)
    if (context && current.grant.id !== context.linkId) {
      throw new RoomAccessDenied()
    }
    return current
  }
  let current = access()
  const { grant, room } = current
  const online = presence(groups)
  const now = Date.now()
  const visitor: Visitor = online.get(grant.id) ?? { seen: now, nextRequest: now }
  // Refill one request every 500ms so a burst of notifications can't stall reads for 5s.
  if (visitor.nextRequest - now > 4500) {
    throw new RoomRateLimited(visitor.nextRequest - now - 4500)
  }
  visitor.nextRequest = Math.max(now, visitor.nextRequest) + 500
  visitor.seen = now
  online.set(grant.id, visitor)
  if (request.kind === 'post') {
    const { messageId, text, targets } = request
    if (
      grant.role !== 'contributor' ||
      hasAttachmentStoreReference(text) ||
      targets.length !== new Set(targets).size ||
      targets.some((id) => !room.members.some((member) => member.botId === id))
    ) {
      throw new RoomAccessDenied()
    }
    const send = async () => {
      await groups.send(
        {
          groupId: grant.groupId,
          threadId: grant.threadId,
          revision: room.revision,
          messageId: `guest:${grant.id}:${messageId}`,
          text,
          followUps: 'queue'
        },
        {
          targeted: {
            author: { kind: 'guest', id: grant.id, name: grant.name, targets },
            targets,
            check: () => {
              if (access().grant.role !== 'contributor') {
                throw new RoomAccessDenied()
              }
              const bots = groups.runtime.parts.bots.records.list()
              if (targets.some((target) => !bots.some((bot) => bot.id === target && !bot.paused))) {
                throw new Error('The selected agent is unavailable.')
              }
            }
          }
        }
      )
    }
    reserveGuestPost(visitor, messageId, now)
    try {
      await (context ? context.track(send) : send())
    } finally {
      visitor.posting = false
    }
    current = access()
  }
  const previous = visitor.page
  const before = request.kind === 'read' ? request.before : undefined
  const samePage =
    previous &&
    request.kind === 'read' &&
    request.version === previous.version &&
    before === previous.before
  const following = samePage && request.waitForChange && context?.signal
  if (following) {
    if (groups.changeVersion === previous.change) {
      const wake = waitForGuestChange(groups, grant, following)
      if (!wake) {
        throw new RoomRateLimited()
      }
      await wake
    }
    following.throwIfAborted()
    // Coalesce revisions during an active turn. An idle room still wakes immediately.
    const remaining = previous.at + 64 - Date.now()
    if (remaining > 0) {
      await delay(remaining, undefined, { signal: following })
    }
    current = access()
    visitor.seen = Date.now()
  }
  const links = listLinks(groups, grant, current.room, current.grants)
  const viewer = links.find((link) => link.id === grant.id)
  if (!viewer) {
    throw new RoomAccessDenied()
  }
  const onlineNames = links.filter((link) => link.online).map((link) => link.name)
  if (samePage && groups.changeVersion === previous.change && Date.now() - previous.at < 10_000) {
    return { viewer, online: onlineNames, version: previous.version }
  }
  const change = groups.changeVersion
  const { groupId, threadId } = grant
  const rows = await orchestrationReader().read(groups.db, 'roomGuestMessages', {
    groupId,
    threadId,
    limit: 41,
    before
  })
  const messages =
    rows?.map(decodeBotGroupMessageRow) ?? groups.store.roomMessages(groupId, threadId, 41, before)
  if (messages.some((message) => message.groupId !== groupId || message.threadId !== threadId)) {
    throw new RoomAccessDenied()
  }
  // Revocations and roster edits can commit while the reader holds its snapshot.
  const page = presentPage(groups, access().room, grant, messages)
  const version = hash(JSON.stringify(page))
  // One credit per server revision. Aborted, repeated and concurrent reads still cost a request.
  if (following && !following.aborted && visitor.page === previous && change !== previous.change) {
    visitor.nextRequest = Math.max(Date.now(), visitor.nextRequest - 500)
  }
  visitor.page = { before, version, change, at: Date.now() }
  const nextPostMs = (visitor.posted?.next ?? 0) - Date.now() - 1000
  return {
    viewer,
    online: onlineNames,
    version,
    ...(request.kind === 'post' && nextPostMs > 0
      ? { nextPostMs: Math.min(1000, nextPostMs) }
      : {}),
    ...(request.kind === 'read' && request.version === version ? {} : { page })
  }
}
