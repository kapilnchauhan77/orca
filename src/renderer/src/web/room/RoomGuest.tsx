import '../../assets/renderer.css'
import { useLayoutEffect, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { ArrowRight, Bot, Check, Users, Send } from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Textarea } from '@/components/ui/textarea'
import { useIntlLocale, useTranslate } from '@/i18n/use-translate'
import {
  ROOM_TEXT_LIMIT,
  type RoomLine,
  type RoomPage
} from '#shared/bots/groups/bot-group-sharing'
import { openRoom, type RoomClient } from './room-client'
import { RoomText } from './RoomText'
import { useGuestRoom } from './use-guest-room'

export function mountRoom(id: string, secret: string) {
  const root = document.getElementById('root')
  if (root) {
    document.documentElement.classList.toggle(
      'dark',
      matchMedia('(prefers-color-scheme: dark)').matches
    )
    createRoot(root).render(<RoomGuest client={openRoom(id, secret)} />)
  }
}

function Post({ line }: { line: RoomLine }) {
  const t = useTranslate()
  const locale = useIntlLocale()
  const at = new Date(line.at)
  const statuses = {
    pending: t('bots.room.pending', 'Waiting for a reply…'),
    completed: t('bots.room.completed', 'Finished without a reply'),
    failed: t('bots.room.failed', 'Failed'),
    interrupted: t('bots.room.interrupted', 'Interrupted'),
    stopped: t('bots.room.stopped', 'Stopped')
  }
  return (
    <article className="space-y-4 text-sm leading-6 wrap-anywhere">
      {line.speaker !== 'agent' && (
        <div>
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <strong className="font-medium">
              {line.speaker === 'guest'
                ? t('bots.room.guest', '{{name}} · Guest', { name: line.name })
                : t('bots.room.owner', 'Host')}
            </strong>
            {line.asked && (
              <span className="inline-flex items-center gap-1 text-xs text-muted-foreground">
                <ArrowRight className="size-3 shrink-0" />
                {line.asked.join(', ')}
              </span>
            )}
            <time
              className="text-xs text-muted-foreground"
              dateTime={at.toISOString()}
              title={at.toLocaleString(locale)}
            >
              {at.toLocaleString(locale, {
                month: 'short',
                day: 'numeric',
                hour: 'numeric',
                minute: '2-digit'
              })}
            </time>
          </div>
          <RoomText text={line.text || t('bots.room.attachment', 'Attachment omitted')} />
        </div>
      )}
      {line.replies.map((reply) => (
        <div key={reply.name} className="border-l-2 border-border pl-4">
          <div className="flex items-center gap-2 font-medium">
            <Bot className="size-4 text-muted-foreground" /> {reply.name}
            {line.replyTo && (
              <span className="text-xs font-normal text-muted-foreground">
                {t('bots.room.replyTo', 'Reply to {{name}}', { name: line.replyTo })}
              </span>
            )}
          </div>
          {reply.text && <RoomText text={reply.text} />}
          {(!reply.text || reply.status !== 'completed') && (
            <p className="text-xs text-muted-foreground">{statuses[reply.status]}</p>
          )}
        </div>
      ))}
    </article>
  )
}

function RoomGuest({ client }: { client: RoomClient }) {
  const t = useTranslate()
  const locale = useIntlLocale()
  const { feed, ended, offline, failed, sending, before, setBefore, post, leave } =
    useGuestRoom(client)
  const [text, setText] = useState(client.retry?.text ?? '')
  const [targets, setTargets] = useState<string[]>(client.retry?.targets ?? [])
  const viewport = useRef<HTMLDivElement>(null)
  const follow = useRef(true)
  useLayoutEffect(() => {
    const element = viewport.current
    if (element && follow.current) {
      element.scrollTop = element.scrollHeight
    }
  }, [feed?.page])
  const disconnected = t('bots.room.offline', 'Can’t reach the host. Reconnecting…')
  if (!feed || ended) {
    return (
      <main className="grid min-h-dvh place-items-center bg-background p-6 text-center text-sm text-foreground">
        <p role="status">
          {ended
            ? t('bots.room.ended', 'Room access ended. Ask the host for a new link.')
            : offline
              ? disconnected
              : t('bots.room.joining', 'Opening room…')}
        </p>
      </main>
    )
  }
  const { viewer, online, page } = feed
  const contributor = viewer.role === 'contributor'
  const agents = page.agents
  const unavailable = targets.some((id) => !agents.some((agent) => agent.id === id))
  const send = async () => {
    if (text.trim() && !unavailable && (await post(text.trim(), targets))) {
      follow.current = true
      setText('')
    }
  }
  return (
    <main className="flex h-dvh flex-col bg-background text-foreground">
      <header className="border-b border-border">
        <div className="mx-auto flex max-w-3xl items-center gap-3 px-4 py-3">
          <Users className="size-5 shrink-0 text-muted-foreground" />
          <div className="min-w-0 flex-1">
            <h1 className="truncate text-sm font-semibold">{page.title}</h1>
            <p className="truncate text-xs text-muted-foreground" title={online.join(', ')}>
              {t('bots.room.here', 'Online · {{names}}', { names: online.join(', ') })}
            </p>
          </div>
          <Button variant="ghost" size="sm" onClick={leave}>
            {t('bots.room.leave', 'Leave')}
          </Button>
        </div>
      </header>
      {offline && (
        <p className="p-2 text-center text-sm text-muted-foreground" role="status">
          {disconnected}
        </p>
      )}
      <div
        role="log"
        aria-label={t('bots.room.conversation', 'Shared conversation')}
        aria-live="polite"
        ref={viewport}
        className="scrollbar-sleek min-h-0 flex-1 overflow-y-auto select-text"
        onScroll={(event) => {
          const el = event.currentTarget
          follow.current = el.scrollHeight - el.scrollTop - el.clientHeight < 48
        }}
      >
        <div className="mx-auto max-w-3xl space-y-6 px-4 py-5">
          {page.before && (
            <Button
              variant="outline"
              size="sm"
              onClick={() => {
                follow.current = true
                setBefore(page.before ?? undefined)
              }}
            >
              {t('bots.room.earlier', 'Earlier messages')}
            </Button>
          )}
          {page.lines.length === 0 && (
            <p className="py-10 text-center text-sm text-muted-foreground">
              {t('bots.room.empty', 'No messages yet.')}
            </p>
          )}
          {page.lines.map((line) => (
            <Post key={line.sequence} line={line} />
          ))}
        </div>
      </div>
      <footer className="border-t border-border pb-[env(safe-area-inset-bottom)]">
        <div className="mx-auto grid max-w-3xl gap-2 p-4">
          <div className="flex items-center gap-2 text-xs text-muted-foreground">
            <span className="truncate">{viewer.name}</span>
            <Badge variant="secondary">
              {contributor
                ? t('bots.room.contributor', 'Contributor')
                : t('bots.room.viewer', 'Viewer')}
            </Badge>
            <span className="ml-auto truncate">
              {t('bots.room.expires', 'Expires {{date}}', {
                date: new Date(viewer.expiresAt).toLocaleString(locale)
              })}
            </span>
          </div>
          {before ? (
            <Button
              variant="outline"
              onClick={() => {
                follow.current = true
                setBefore(undefined)
              }}
            >
              {t('bots.room.latest', 'Back to latest')}
            </Button>
          ) : contributor ? (
            <form
              className="grid gap-2"
              onSubmit={(event) => {
                event.preventDefault()
                void send()
              }}
            >
              <AgentPicker
                agents={agents}
                targets={targets}
                setTargets={setTargets}
                sending={sending}
              />
              <Textarea
                aria-label={t('bots.room.message', 'Message')}
                aria-keyshortcuts="Control+Enter Meta+Enter"
                className="max-h-36 resize-none"
                value={text}
                placeholder={
                  targets.length
                    ? t('bots.room.prompt', 'Ask the selected agents…')
                    : t('bots.room.note', 'Post a note without starting an agent…')
                }
                maxLength={ROOM_TEXT_LIMIT}
                disabled={sending}
                onChange={(event) => setText(event.target.value)}
                onKeyDown={(event) => {
                  if (
                    event.key === 'Enter' &&
                    (event.metaKey || event.ctrlKey) &&
                    !event.nativeEvent.isComposing &&
                    !event.repeat
                  ) {
                    event.preventDefault()
                    event.currentTarget.form?.requestSubmit()
                  }
                }}
              />
              {unavailable && (
                <p role="alert" className="text-xs">
                  {t(
                    'bots.room.paused',
                    'An agent is unavailable. Clear your selection and choose again.'
                  )}
                </p>
              )}
              {failed && (
                <p role="alert" className="text-xs">
                  {t(
                    'bots.room.postError',
                    'No confirmation. Check the room, then retry the same message if needed.'
                  )}
                </p>
              )}
              <div className="flex items-center justify-between gap-3">
                <p className="text-xs text-muted-foreground">
                  {t('bots.room.context', 'Everyone here, including agents, can read your posts.')}
                </p>
                <Button size="sm" disabled={!text.trim() || sending || unavailable} type="submit">
                  <Send />
                  {sending ? t('bots.room.sending', 'Sending…') : t('bots.room.send', 'Send')}
                </Button>
              </div>
            </form>
          ) : (
            <p className="text-xs text-muted-foreground">
              {t(
                'bots.room.readOnly',
                'Read-only access. Ask the host for a contributor link to post.'
              )}
            </p>
          )}
        </div>
      </footer>
    </main>
  )
}

function AgentPicker({
  agents,
  targets,
  setTargets,
  sending
}: {
  agents: RoomPage['agents']
  targets: string[]
  setTargets: (targets: string[]) => void
  sending: boolean
}) {
  const t = useTranslate()
  return (
    <div className="scrollbar-sleek flex items-center gap-1 overflow-x-auto py-1">
      <span className="mr-1 shrink-0 text-xs text-muted-foreground">
        {t('bots.room.ask', 'Ask agents')}
      </span>
      {agents.map(({ id, name }) => {
        const picked = targets.includes(id)
        return (
          <Button
            key={id}
            disabled={sending}
            type="button"
            size="xs"
            variant={picked ? 'secondary' : 'outline'}
            aria-pressed={picked}
            onClick={() =>
              setTargets(picked ? targets.filter((target) => target !== id) : [...targets, id])
            }
          >
            {picked && <Check className="size-3" />}
            {name}
          </Button>
        )
      })}
      {targets.length > 0 && (
        <Button
          type="button"
          size="xs"
          variant="ghost"
          disabled={sending}
          onClick={() => setTargets([])}
        >
          {t('bots.room.clear', 'Clear')}
        </Button>
      )}
    </div>
  )
}
