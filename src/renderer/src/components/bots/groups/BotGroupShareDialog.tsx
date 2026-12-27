import { useCallback, useEffect, useId, useRef, useState } from 'react'
import { Share2 } from 'lucide-react'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger
} from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from '@/components/ui/select'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { useIntlLocale, useTranslate } from '@/i18n/use-translate'
import { callBotRpc } from '@/lib/bot-hosts'
import { refreshRoomWhileOpen } from '@/lib/bot-group-room-refresh'
import type { BotGroup } from '#shared/bots/groups/bot-group'
import {
  roomWebOrigin,
  type RoomLink,
  type RoomLinkRequest,
  type RoomLinksResult
} from '#shared/bots/groups/bot-group-sharing'
import { ShareLinkCopyButton } from '../sharing/ShareLinkCopyButton'

type Props = { group: BotGroup; threadId?: string }

export function BotGroupShareDialog({ group, threadId }: Props) {
  const t = useTranslate()
  const [open, setOpen] = useState(false)
  const label = t('bots.room.share', 'Share')
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <Tooltip>
        <TooltipTrigger asChild>
          <DialogTrigger asChild>
            <Button type="button" variant="chat-ghost" size="icon-xs" aria-label={label}>
              <Share2 className="size-3.5" />
            </Button>
          </DialogTrigger>
        </TooltipTrigger>
        <TooltipContent side="top" sideOffset={4}>
          {label}
        </TooltipContent>
      </Tooltip>
      {open && <RoomLinks key={threadId ?? group.id} group={group} threadId={threadId} />}
    </Dialog>
  )
}

function useRoomLinks({ group, threadId }: Props) {
  const [name, setName] = useState('')
  const [role, setRole] = useState<RoomLink['role']>('viewer')
  const [result, setResult] = useState<RoomLinksResult>()
  const [invitation, setInvitation] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(false)
  const current = useRef(0)
  const { id: groupId, hostId } = group
  const request = useCallback(
    async (action: RoomLinkRequest['action']) => {
      const seq = ++current.current
      if (action.kind !== 'list') {
        setBusy(true)
        setInvitation('')
      }
      const response = await callBotRpc<RoomLinksResult>({ hostId }, 'bots.groups.links', {
        groupId,
        threadId,
        action
      }).catch(() => null)
      if (action.kind !== 'list') {
        setBusy(false)
      }
      if (current.current !== seq) {
        return
      }
      if (!response) {
        setError(true)
        return
      }
      setResult(response)
      if (response.invitation) {
        setInvitation(response.invitation)
        setName('')
        setRole('viewer')
      } else {
        setInvitation((previous) => {
          if (!previous) {
            return ''
          }
          const id = new URL(previous).searchParams.get('room')
          return response.links.some((link) => link.id === id) ? previous : ''
        })
      }
      setError(false)
    },
    [hostId, groupId, threadId]
  )
  useEffect(() => {
    if (busy || error) {
      return
    }
    return refreshRoomWhileOpen(() => request({ kind: 'list' }), 5000)
  }, [request, busy, error])
  return { name, setName, role, setRole, result, invitation, busy, error, request }
}

function RoomLinks({ group, threadId }: Props) {
  const t = useTranslate()
  const nameId = useId()
  const addressId = useId()
  const [address, setAddress] = useState<string | null>(null)
  const [hours, setHours] = useState<1 | 24 | 168>(24)
  const { name, setName, role, setRole, result, invitation, busy, error, request } = useRoomLinks({
    group,
    threadId
  })
  const value = address ?? result?.localOrigin ?? ''
  const origin = roomWebOrigin(value)
  const validName =
    /^[\p{L}\p{M}\p{N} ._'-]+$/u.test(name.trim()) &&
    !result?.links.some((entry) => entry.name.toLowerCase() === name.trim().toLowerCase())
  const viewer = t('bots.room.viewer', 'Viewer')
  const contributor = t('bots.room.contributor', 'Contributor')
  const available = Boolean(
    result?.localOrigin && !group.remoteMembers?.length && group.members.length
  )
  return (
    <DialogContent surface="security" scrollable>
      <DialogHeader>
        <DialogTitle>{t('bots.room.title', 'Share this room')}</DialogTitle>
        <DialogDescription>
          {t(
            'bots.room.scope',
            'Anyone with a link can read past and future messages and agent replies in this room. Other threads stay private. Changing agents ends all links for this group.'
          )}
        </DialogDescription>
      </DialogHeader>
      {!result && !error && <p role="status">{t('bots.room.loading', 'Loading access…')}</p>}
      {result && !available && (
        <p className="text-sm text-muted-foreground">
          {t(
            'bots.room.unavailable',
            'Sharing needs Orca Web on the host and a group of agents on that host only.'
          )}
        </p>
      )}
      {available && (
        <form
          className="grid gap-3"
          onSubmit={(event) => {
            event.preventDefault()
            if (origin && validName && !busy) {
              void request({
                kind: 'create',
                revision: group.revision,
                name: name.trim(),
                role,
                hours,
                origin
              })
            }
          }}
        >
          <div className="grid gap-2">
            <Label htmlFor={nameId}>{t('bots.room.name', 'Guest name')}</Label>
            <Input
              id={nameId}
              required
              value={name}
              maxLength={48}
              placeholder={t('bots.room.oneLink', 'One link per person')}
              onChange={(event) => setName(event.target.value)}
              aria-invalid={Boolean(name && !validName)}
            />
            {name && !validName && (
              <p className="text-xs text-destructive">
                {t(
                  'bots.room.invalidName',
                  'Use a unique name with letters, numbers, spaces or basic punctuation.'
                )}
              </p>
            )}
          </div>
          <div className="flex flex-wrap gap-2">
            <Select
              value={role}
              onValueChange={(next) => setRole(next === 'contributor' ? next : 'viewer')}
            >
              <SelectTrigger aria-label={t('bots.room.role', 'Role')}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="viewer">{viewer}</SelectItem>
                <SelectItem value="contributor">{contributor}</SelectItem>
              </SelectContent>
            </Select>
            <Select
              value={String(hours)}
              onValueChange={(next) => setHours(next === '1' ? 1 : next === '168' ? 168 : 24)}
            >
              <SelectTrigger aria-label={t('bots.room.duration', 'Link duration')}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="1">{t('bots.room.hour', '1 hour')}</SelectItem>
                <SelectItem value="24">{t('bots.room.day', '24 hours')}</SelectItem>
                <SelectItem value="168">{t('bots.room.week', '7 days')}</SelectItem>
              </SelectContent>
            </Select>
          </div>
          {role === 'contributor' && (
            <p className="text-sm font-medium">
              {t(
                'bots.room.trust',
                'Contributors can direct agents that use your files, tools and accounts. Only invite people you trust with that access.'
              )}
            </p>
          )}
          <div className="grid gap-2">
            <Label htmlFor={addressId}>{t('bots.room.address', 'Orca Web address')}</Label>
            <Input
              id={addressId}
              type="url"
              required
              value={value}
              maxLength={512}
              aria-invalid={!origin}
              onChange={(event) => setAddress(event.target.value)}
            />
            <p className="text-xs text-muted-foreground">
              {t(
                'bots.room.addressHint',
                'The local address works on this computer or through an SSH tunnel. For other devices, enter your trusted HTTPS proxy origin. Orca won’t open a port.'
              )}
            </p>
          </div>
          <Button type="submit" disabled={!origin || !validName || busy}>
            {t('bots.room.create', 'Create link')}
          </Button>
        </form>
      )}
      {invitation && (
        <div className="grid gap-1">
          <p className="text-xs text-muted-foreground">
            {t('bots.room.once', 'Copy this private link now. It won’t be shown again.')}
          </p>
          <div className="flex items-center gap-2">
            <Input
              readOnly
              value={invitation}
              aria-label={t('bots.room.private', 'Private invitation link')}
              onFocus={(event) => event.target.select()}
            />
            <ShareLinkCopyButton url={invitation} />
          </div>
        </div>
      )}
      {error && (
        <div role="alert" className="text-sm">
          {t(
            'bots.room.manageError',
            'Couldn’t update access. Check the host connection and Orca version.'
          )}
          <Button variant="link" size="sm" onClick={() => void request({ kind: 'list' })}>
            {t('bots.room.retry', 'Refresh')}
          </Button>
        </div>
      )}
      {result?.links.length ? (
        <GuestList
          links={result.links}
          busy={busy}
          revoke={(id) => void request({ kind: 'revoke', id })}
        />
      ) : null}
    </DialogContent>
  )
}

function GuestList({
  links,
  busy,
  revoke
}: {
  links: RoomLink[]
  busy: boolean
  revoke: (id: string) => void
}) {
  const t = useTranslate()
  const locale = useIntlLocale()
  const viewer = t('bots.room.viewer', 'Viewer')
  const contributor = t('bots.room.contributor', 'Contributor')
  return (
    <div className="divide-y divide-border">
      {links.map((guest) => (
        <div key={guest.id} className="flex items-center justify-between gap-3 py-2">
          <div className="min-w-0 text-sm">
            <p className="truncate font-medium">
              {guest.name} · {guest.role === 'viewer' ? viewer : contributor}
            </p>
            <p className="text-xs text-muted-foreground">
              {guest.online && t('bots.room.online', 'Online · ')}
              {t('bots.room.expires', 'Expires {{date}}', {
                date: new Date(guest.expiresAt).toLocaleString(locale)
              })}
            </p>
          </div>
          <Button variant="outline" size="sm" disabled={busy} onClick={() => revoke(guest.id)}>
            {t('bots.room.revoke', 'Revoke')}
          </Button>
        </div>
      ))}
    </div>
  )
}
