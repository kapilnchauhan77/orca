import type { RoomLink, RoomRef } from '#shared/bots/groups/bot-group-sharing'

export type RoomGrant = RoomRef &
  Omit<RoomLink, 'online'> & {
    digest: string
    origin: string
    roster: string
  }

export const ROOM_LINK_TABLES = `CREATE TABLE IF NOT EXISTS bot_group_links (
    id TEXT PRIMARY KEY, token_hash TEXT NOT NULL UNIQUE,
    group_id TEXT NOT NULL, thread_id TEXT NOT NULL,
    name TEXT NOT NULL, role TEXT NOT NULL CHECK(role IN ('viewer','contributor')),
    expires_at INTEGER NOT NULL, origin TEXT NOT NULL, roster TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS bot_group_links_room ON bot_group_links(group_id, thread_id);
  CREATE INDEX IF NOT EXISTS bot_group_links_expiry ON bot_group_links(expires_at);
  CREATE TRIGGER IF NOT EXISTS bot_group_links_expire AFTER INSERT ON bot_group_links
    BEGIN DELETE FROM bot_group_links WHERE expires_at <= unixepoch() * 1000; END;
  CREATE TRIGGER IF NOT EXISTS bot_group_links_roster AFTER UPDATE OF record ON bot_groups
    WHEN CASE WHEN NOT json_valid(OLD.record) OR NOT json_valid(NEW.record) THEN 1
      ELSE json_array_length(NEW.record, '$.remoteMembers') > 0 OR
      json_array_length(OLD.record, '$.members') IS NOT json_array_length(NEW.record, '$.members') OR
      EXISTS (SELECT value ->> '$.botId', value ->> '$.sessionId' FROM json_each(OLD.record, '$.members')
              EXCEPT SELECT value ->> '$.botId', value ->> '$.sessionId' FROM json_each(NEW.record, '$.members')) END
    BEGIN DELETE FROM bot_group_links WHERE group_id = OLD.id; END;
  CREATE TRIGGER IF NOT EXISTS bot_group_links_threads AFTER UPDATE OF record ON bot_groups
    WHEN json_valid(NEW.record)
    BEGIN
      DELETE FROM bot_group_links WHERE group_id = OLD.id AND thread_id <> ''
        AND NOT EXISTS (
          SELECT 1 FROM json_each(NEW.record, '$.threads') AS thread
          WHERE thread.value ->> '$.id' = thread_id
            AND json_array_length(thread.value, '$.members') = json_array_length(roster)
            AND NOT EXISTS (
              SELECT value ->> '$[0]', value ->> '$[1]' FROM json_each(roster)
              EXCEPT SELECT value ->> '$.botId', value ->> '$.sessionId' FROM json_each(thread.value, '$.members')
            )
        );
    END;
  CREATE TRIGGER IF NOT EXISTS bot_group_links_cleanup AFTER DELETE ON bot_groups
    BEGIN DELETE FROM bot_group_links WHERE group_id = OLD.id; END;`

export function decodeRoomGrant(row: Record<string, unknown>): RoomGrant {
  if (row.role !== 'viewer' && row.role !== 'contributor') {
    throw new Error('Unknown room role.')
  }
  return {
    id: String(row.id),
    digest: String(row.token_hash),
    groupId: String(row.group_id),
    threadId: row.thread_id ? String(row.thread_id) : undefined,
    name: String(row.name),
    role: row.role,
    expiresAt: Number(row.expires_at),
    origin: String(row.origin),
    roster: String(row.roster)
  }
}
