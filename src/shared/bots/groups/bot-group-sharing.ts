import { z } from 'zod'
import { lazyZodSchema } from '../../schema/lazy-zod-schema'

export const ROOM_VISIT_PATH = '/api/room'
export const ROOM_TEXT_LIMIT = 8000

export function roomWebOrigin(input: string): string | null {
  try {
    const url = new URL(input)
    const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
    if (
      (url.protocol !== 'https:' && !(local && url.protocol === 'http:')) ||
      url.username ||
      url.password ||
      url.pathname !== '/' ||
      url.search ||
      url.hash
    ) {
      return null
    }
    return url.origin
  } catch {
    return null
  }
}

export const BotGroupLinks = lazyZodSchema(() =>
  z.object({
    groupId: z.string().min(1),
    threadId: z.string().min(1).optional(),
    action: z.discriminatedUnion('kind', [
      z.object({ kind: z.literal('list') }),
      z.object({
        kind: z.literal('create'),
        revision: z.number().int().positive(),
        name: z
          .string()
          .trim()
          .min(1)
          .max(48)
          .regex(/^[\p{L}\p{M}\p{N} ._'-]+$/u),
        role: z.enum(['viewer', 'contributor']),
        hours: z.union([z.literal(1), z.literal(24), z.literal(168)]),
        origin: z
          .string()
          .max(512)
          .refine((value) => roomWebOrigin(value) === value)
      }),
      z.object({ kind: z.literal('revoke'), id: z.string().uuid() })
    ])
  })
)

export const BotGroupResume = lazyZodSchema(() =>
  z.object({
    groupId: z.string().min(1),
    threadId: z.string().min(1).optional(),
    revision: z.number().int().positive(),
    operationId: z.string().min(1).max(512)
  })
)

export const RoomVisit = lazyZodSchema(() =>
  z.discriminatedUnion('kind', [
    z.strictObject({
      kind: z.literal('read'),
      before: z.number().int().positive().optional(),
      version: z.string().max(100).optional(),
      waitForChange: z.boolean().optional()
    }),
    z.strictObject({
      kind: z.literal('post'),
      messageId: z.string().uuid(),
      text: z.string().trim().min(1).max(ROOM_TEXT_LIMIT),
      targets: z.array(z.string().min(1).max(128)).max(32)
    })
  ])
)

export type RoomVisit = z.infer<typeof RoomVisit>
export type RoomLinkRequest = z.infer<typeof BotGroupLinks>
export type RoomRef = Pick<RoomLinkRequest, 'groupId' | 'threadId'>
export type RoomLink = {
  id: string
  name: string
  role: 'viewer' | 'contributor'
  expiresAt: number
  online: boolean
}

export type RoomLinksResult = {
  links: RoomLink[]
  localOrigin: string | null
  invitation?: string
}

export type RoomLine = {
  sequence: number
  at: number
  speaker: 'host' | 'guest' | 'agent'
  name?: string
  asked?: string[]
  replyTo?: string
  text: string
  replies: {
    name: string
    text: string | null
    status: 'pending' | 'completed' | 'stopped' | 'failed' | 'interrupted'
  }[]
}

export type RoomPage = {
  title: string
  agents: { id: string; name: string }[]
  lines: RoomLine[]
  before: number | null
}

export type RoomVisitResult = {
  viewer: RoomLink
  online: string[]
  version: string
  nextPostMs?: number
  page?: RoomPage
}
