import type Database from "better-sqlite3"

export class SqliteInboxReadRepository {
  constructor(private readonly database: { connection: Database.Database }) {}

  listReadAt(): Record<string, number> {
    const rows = this.database.connection.prepare("SELECT item_id, read_at FROM inbox_read_state").all() as Array<{ item_id: string; read_at: number }>
    return Object.fromEntries(rows.map((row) => [row.item_id, row.read_at]))
  }

  markRead(itemId: string, readAt = Date.now()): void {
    this.database.connection.prepare("INSERT INTO inbox_read_state(item_id, read_at) VALUES (?, ?) ON CONFLICT(item_id) DO NOTHING").run(itemId, readAt)
  }
}
