import { afterEach, expect, it, onTestFinished, vi } from 'vitest'
import { setStructuredAgentSessionHost } from '../../native-chat/agent-session-wire/host/structured-agent-session-registry'
import { createQueuedMessageTestRig } from '../../native-chat/agent-session-wire/host/testing/structured-agent-session-queued-message-rig.test-fixture'
import { eventually } from '../../native-chat/agent-session-wire/host/testing/structured-agent-session-queued-message-rig-provider.test-fixture'
import { room, setup } from './bot-group-recovery.test-fixture'
import { manageRoomLinks, RoomAccessDenied, RoomRateLimited, visitRoom } from './bot-group-sharing'
import { resumeRoomTurn } from './bot-group-resume'
import type { RoomLink } from '#shared/bots/groups/bot-group-sharing'

const origin = 'https://rooms.example.org'
const ref = { groupId: 'release', threadId: 'blue' }
const post = {
  kind: 'post' as const,
  messageId: 'db7c1d64-61b5-45d9-96c6-d19b6568a29c',
  text: 'Review the branch',
  targets: ['scout', 'forge']
}

function sharedRoom() {
  const { db, groups, store } = setup({
    parts: { chatHost: { ensureStructuredAgentSessionHost: async () => {} } },
    bots: {
      records: {
        assertEnabled: () => {},
        enabled: () => true,
        list: () =>
          ['scout', 'forge'].map((id) => ({
            id,
            name: id,
            hostId: 'local',
            agent: 'claude',
            avatar: null
          }))
      }
    }
  })
  const members = ['scout', 'forge'].map((botId) => ({
    botId,
    sessionId: `bot-group-member-${botId}`
  }))
  const group = {
    ...room(),
    threads: [{ id: 'blue', title: 'Blue', createdAt: 1, members }]
  }
  store.put(group)
  const invite = (name: string, role: RoomLink['role']) => {
    const result = manageRoomLinks(
      groups,
      { ...ref, action: { kind: 'create', hours: 1, name, role, origin, revision: 1 } },
      origin
    )
    const url = new URL(result.invitation!)
    return { secret: url.hash.slice(1), id: url.searchParams.get('room')! }
  }
  return { db, groups, store, group, invite }
}

afterEach(() => {
  vi.useRealTimers()
})

it('keeps a queued guest request on its original agent across a native session crash', async () => {
  const { groups, store, invite } = sharedRoom()
  const sessionId = 'bot-group-member-scout'
  const rig = await createQueuedMessageTestRig({ sessionId, agent: 'claude', restartable: true })
  setStructuredAgentSessionHost(rig.host)
  onTestFinished(async () => {
    setStructuredAgentSessionHost(null)
    await rig.dispose()
  })
  await rig.workingSend()
  const { secret } = invite('Mina', 'contributor')
  await visitRoom(groups, secret, origin, { ...post, targets: ['scout'] })
  const operation = store.roomMessages('release', 'blue')[0].turns[0].operationId
  await eventually(async () => {
    expect(await rig.drafts()).toMatchObject([{ messageId: operation }])
    expect(groups.deliveries.size).toBe(0)
  })
  await rig.crashRestartHostFromDisk()
  setStructuredAgentSessionHost(rig.host)
  expect(await rig.queuePause()).toMatchObject({ reason: 'restarted' })
  expect(await rig.drafts()).toMatchObject([{ messageId: operation }])
  expect(await rig.journal().queuedMessages.get(operation)).toMatchObject({
    body: { memorySource: 'Room guest Mina in Blue' }
  })
  expect(store.pending()).toHaveLength(0)
  expect(await rig.resume()).toMatchObject({ ok: true })
  await eventually(async () => {
    if (rig.host.collaboratorsForTests().sessions.get(sessionId)?.child?.phase === 'starting') {
      rig.proveOpen()
    }
    expect(await rig.handoff(operation)).toMatchObject({ queuedMessageId: operation })
  })
  expect(await rig.queuePause()).toBeNull()
  expect(await rig.drafts()).toHaveLength(0)
})

it('limits guests to one thread and projects only room text, even on a failed agent turn', async () => {
  const { groups, store, db, invite } = sharedRoom()
  const { secret } = invite('Mina', 'viewer')
  const message = {
    id: 'private',
    groupId: ref.groupId,
    text: 'private',
    createdAt: 1,
    author: { kind: 'owner' as const },
    turns: []
  }
  store.append(message)
  store.append({
    ...message,
    ...ref,
    text: 'published',
    id: 'public',
    images: [{ path: '/private/image', name: 'private.png', bytes: 1 }],
    turns: [
      {
        botId: 'scout',
        sessionId: 'private-session',
        agent: 'claude',
        avatar: null,
        botName: 'Scout',
        operationId: 'private-operation',
        error: 'private logs'
      }
    ]
  })
  await expect(visitRoom(groups, secret, origin, post)).rejects.toThrow(RoomAccessDenied)
  await expect(
    visitRoom(groups, secret, 'https://other.example', { kind: 'read' })
  ).rejects.toThrow(RoomAccessDenied)
  const result = await visitRoom(groups, secret, origin, { kind: 'read' })
  expect(result.page?.lines).toEqual([
    {
      at: 1,
      sequence: 2,
      speaker: 'host',
      asked: ['Scout'],
      text: 'published',
      replies: [{ name: 'Scout', text: null, status: 'failed' }]
    }
  ])
  expect(JSON.stringify(result)).not.toContain('private')
  expect(store.messages('release').length).toBe(2)
  db.db.exec(
    "UPDATE bot_group_messages SET record=json_set(record, '$.groupId', 'another-room') WHERE id='public'"
  )
  await expect(visitRoom(groups, secret, origin, { kind: 'read' })).rejects.toThrow(
    RoomAccessDenied
  )
})

it('wakes a waiting reader on a new post and denies the next wait if its link is revoked', async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  const { groups, invite } = sharedRoom()
  const reader = invite('Mina', 'viewer')
  const writer = invite('Lee', 'contributor')
  const held = (version: string, signal = new AbortController().signal) =>
    visitRoom(
      groups,
      reader.secret,
      origin,
      { kind: 'read', version, waitForChange: true },
      {
        linkId: reader.id,
        accepting: () => !signal.aborted,
        signal,
        track: (work) => work()
      }
    )
  const initial = await visitRoom(groups, reader.secret, origin, { kind: 'read' })
  const waiting = held(initial.version)
  await visitRoom(groups, writer.secret, origin, { ...post, targets: [] })
  const received = await waiting
  expect(received.page?.lines.map((line) => line.text)).toEqual([post.text])
  // Revisions in a busy room must not exhaust the reader's allowance before revocation.
  for (let i = 0; i < 12; i++) {
    const update = held(received.version)
    vi.setSystemTime(Date.now() + 80)
    groups.changed(ref.groupId)
    expect((await update).version).toEqual(received.version)
  }
  const disconnect = new AbortController()
  const aborted = held(received.version, disconnect.signal)
  disconnect.abort()
  await expect(aborted).rejects.toMatchObject({ name: 'AbortError' })
  const revoked = held(received.version)
  manageRoomLinks(groups, { ...ref, action: { kind: 'revoke', id: reader.id } }, origin)
  await expect(revoked).rejects.toThrow(RoomAccessDenied)
})

it('denies repeated connect-and-abort requests even with a valid room version', async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  const { groups, invite } = sharedRoom()
  const reader = invite('Mina', 'viewer')
  const { version } = await visitRoom(groups, reader.secret, origin, { kind: 'read' })
  for (let i = 0; i < 9; i++) {
    const controller = new AbortController()
    const read = visitRoom(
      groups,
      reader.secret,
      origin,
      { kind: 'read', version, waitForChange: true },
      {
        signal: controller.signal,
        linkId: reader.id,
        accepting: () => !controller.signal.aborted,
        track: (work) => work()
      }
    )
    controller.abort()
    await expect(read).rejects.toMatchObject({ name: 'AbortError' })
  }
  await expect(visitRoom(groups, reader.secret, origin, { kind: 'read' })).rejects.toThrow(
    RoomRateLimited
  )
})

it('admits one attributed post per guest retry and reserves only the selected agent sessions', async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  const { groups, store, invite } = sharedRoom()
  const mina = invite('Mina', 'contributor')
  const lee = invite('Lee', 'contributor')
  await expect(
    visitRoom(groups, mina.secret, origin, { ...post, targets: ['stranger'] })
  ).rejects.toThrow(RoomAccessDenied)
  await Promise.all([
    visitRoom(groups, mina.secret, origin, post),
    visitRoom(groups, lee.secret, origin, { ...post, targets: [], text: 'I can review' })
  ])
  await vi.waitFor(() => expect(groups.deliveries.size).toBe(0))
  await visitRoom(groups, mina.secret, origin, post)
  await expect(visitRoom(groups, mina.secret, origin, { ...post, targets: [] })).rejects.toThrow()
  vi.setSystemTime(Date.now() + 2000)
  await visitRoom(groups, mina.secret, origin, post)
  const lines = store.roomMessages('release', 'blue')
  expect(lines.map((line) => line.author)).toEqual([
    { kind: 'guest', id: mina.id, name: 'Mina', targets: ['scout', 'forge'] },
    { kind: 'guest', id: lee.id, name: 'Lee', targets: [] }
  ])
  expect(lines.map((line) => line.turns.map((turn) => turn.sessionId))).toEqual([
    ['bot-group-member-scout', 'bot-group-member-forge'],
    []
  ])
  const note = { ...post, targets: [], messageId: 'db7c1d64-61b5-45d9-96c6-d19b6568a29d' }
  const next = { ...note, messageId: 'db7c1d64-61b5-45d9-96c6-d19b6568a29e' }
  await visitRoom(groups, lee.secret, origin, note)
  await visitRoom(groups, lee.secret, origin, note)
  expect((await visitRoom(groups, lee.secret, origin, next)).nextPostMs).toBe(1000)
  const last = { ...note, messageId: 'db7c1d64-61b5-45d9-96c6-d19b6568a29f' }
  await expect(visitRoom(groups, lee.secret, origin, last)).rejects.toThrow(RoomRateLimited)
  vi.setSystemTime(Date.now() + 1000)
  await visitRoom(groups, lee.secret, origin, last)
  await visitRoom(groups, lee.secret, origin, last)
  expect(store.roomMessages('release', 'blue')).toHaveLength(5)
})

it('keeps guest attribution across an older host writing the post back', async () => {
  const { groups, store, db, invite } = sharedRoom()
  const { secret, id } = invite('Mina', 'contributor')
  await visitRoom(groups, secret, origin, { ...post, targets: [] })
  const row = db.db
    .prepare(`SELECT json_extract(record, '$.author.kind') AS author,
    json_extract(record, '$.fromChat') AS quoted FROM bot_group_messages`)
    .get()
  expect(row).toMatchObject({ author: 'bot', quoted: 1 })
  db.db.exec("UPDATE bot_group_messages SET record=json_remove(record, '$.guestAuthor')")
  const message = store.messages('release')[0]
  expect(message.author).toEqual({ kind: 'guest', name: 'Mina', id, targets: [] })
  expect(message.fromChat).toBeUndefined()
})

it('rejects an in-flight write if the host revokes it, and expires other links independently', async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  const { groups, store, invite } = sharedRoom()
  const first = invite('Mina', 'contributor')
  const second = invite('Lee', 'viewer')
  const waiting = visitRoom(groups, first.secret, origin, post)
  const result = manageRoomLinks(
    groups,
    { ...ref, action: { kind: 'revoke', id: first.id } },
    origin
  )
  await expect(waiting).rejects.toThrow(RoomAccessDenied)
  expect(store.messages('release')).toEqual([])
  expect(result.links.map((link) => link.name)).toEqual(['Lee'])
  await visitRoom(groups, second.secret, origin, { kind: 'read' })
  vi.setSystemTime(Date.now() + 3_600_001)
  await expect(visitRoom(groups, second.secret, origin, { kind: 'read' })).rejects.toThrow(
    RoomAccessDenied
  )
})

it('withdraws links on a roster change, even if the old roster returns', async () => {
  const { groups, store, group, invite } = sharedRoom()
  const { secret } = invite('Lee', 'viewer')
  const thread = group.threads[0]
  store.put({ ...group, threads: [{ ...thread, title: 'Renamed' }] })
  await expect(visitRoom(groups, secret, origin, { kind: 'read' })).resolves.toBeDefined()
  store.put({ ...group, threads: [{ ...thread, members: thread.members.slice(0, 1) }] })
  store.put(group)
  await expect(visitRoom(groups, secret, origin, { kind: 'read' })).rejects.toThrow(
    RoomAccessDenied
  )
  const next = invite('Lee', 'viewer')
  store.put({ ...group, members: [] })
  store.put(group)
  await expect(visitRoom(groups, next.secret, origin, { kind: 'read' })).rejects.toThrow(
    RoomAccessDenied
  )
})

it('queues one continuation on the interrupted seat across concurrent resume requests', async () => {
  const { groups, store } = sharedRoom()
  store.append({
    ...ref,
    id: 'post',
    text: 'review',
    createdAt: 1,
    author: { kind: 'owner' },
    turns: [
      {
        botId: 'scout',
        sessionId: 'bot-group-member-scout',
        agent: 'claude',
        avatar: null,
        botName: 'Scout',
        operationId: 'op',
        outcome: 'interruption',
        reply: null
      }
    ]
  })
  const params = { ...ref, operationId: 'op', revision: 1 }
  await expect(resumeRoomTurn(groups, { ...params, threadId: undefined })).rejects.toThrow(
    'cannot be continued'
  )
  await Promise.all([resumeRoomTurn(groups, params), resumeRoomTurn(groups, params)])
  await vi.waitFor(() => expect(groups.deliveries.size).toBe(0))
  expect(
    store.roomMessages('release', 'blue').map((line) => line.turns.map((turn) => turn.sessionId))
  ).toEqual([['bot-group-member-scout'], ['bot-group-member-scout']])
})

it('refuses stale continuations once a different request has reached that member', async () => {
  const { groups, store } = sharedRoom()
  for (const operationId of ['first', 'second']) {
    store.append({
      ...ref,
      id: operationId,
      text: 'check',
      createdAt: 1,
      author: { kind: 'owner' },
      turns: [
        {
          botId: 'scout',
          sessionId: 'bot-group-member-scout',
          agent: 'claude',
          avatar: null,
          botName: 'Scout',
          operationId,
          outcome: 'interruption',
          reply: null
        }
      ]
    })
  }
  await expect(
    resumeRoomTurn(groups, { ...ref, operationId: 'first', revision: 1 })
  ).rejects.toThrow('moved on')
  expect(store.messages('release')).toHaveLength(2)
})
