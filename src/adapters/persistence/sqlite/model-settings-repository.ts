import type { ModelReference, ModelSettingsRepository } from "../../../application/ports/repositories"
import { SqliteDatabase } from "./database"

type ModelPreferenceRow = { provider_id: string; model_id: string }

/** Stores Foreman's model preference separately from OpenCode connection secrets. */
export class SqliteModelSettingsRepository implements ModelSettingsRepository {
  constructor(private readonly database: SqliteDatabase) {}

  getDefaultModel(): ModelReference | undefined {
    const row = this.database.connection.prepare("SELECT provider_id, model_id FROM model_preferences WHERE id = 1").get() as ModelPreferenceRow | undefined
    return row ? { providerID: row.provider_id, id: row.model_id } : undefined
  }

  saveDefaultModel(model: ModelReference | undefined): void {
    if (!model) {
      this.database.connection.prepare("DELETE FROM model_preferences WHERE id = 1").run()
      return
    }
    const providerID = model.providerID.trim()
    const id = model.id.trim()
    if (!providerID || providerID.length > 200 || !id || id.length > 300) throw new Error("A valid provider and model ID are required")
    this.database.connection.prepare(`INSERT INTO model_preferences (id, provider_id, model_id, updated_at)
      VALUES (1, @providerID, @id, @updatedAt)
      ON CONFLICT(id) DO UPDATE SET provider_id=excluded.provider_id, model_id=excluded.model_id, updated_at=excluded.updated_at`)
      .run({ providerID, id, updatedAt: Date.now() })
  }
}
