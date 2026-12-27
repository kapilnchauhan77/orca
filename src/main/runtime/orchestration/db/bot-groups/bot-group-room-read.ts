// The worker and the in-memory store must select the exact same thread and page.
export const BOT_GROUP_ROOM_READ = `SELECT sequence, record FROM bot_group_messages
  WHERE group_id = ? AND sequence < ? AND coalesce(json_extract(record, '$.threadId'), '') = ?
  ORDER BY sequence DESC LIMIT ?`
