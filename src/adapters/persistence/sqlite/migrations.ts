import type Database from "better-sqlite3"

export type Migration = { version: number; name: string; up: (database: Database.Database) => void }

export const migrations: Migration[] = [
  {
    version: 1,
    name: "initial-foreman-domain",
    up(database) {
      database.exec(`
        CREATE TABLE projects (
          id TEXT PRIMARY KEY NOT NULL,
          name TEXT NOT NULL CHECK(length(trim(name)) BETWEEN 1 AND 120),
          directory TEXT NOT NULL UNIQUE,
          created_at INTEGER NOT NULL CHECK(created_at >= 0),
          updated_at INTEGER NOT NULL CHECK(updated_at >= created_at)
        );
        CREATE TABLE tasks (
          id TEXT PRIMARY KEY NOT NULL,
          title TEXT NOT NULL CHECK(length(trim(title)) BETWEEN 1 AND 200),
          description TEXT,
          project_directory TEXT NOT NULL,
          project_name TEXT,
          agent TEXT,
          model_json TEXT,
          column_name TEXT NOT NULL CHECK(column_name IN ('todo', 'ready', 'doing', 'done')),
          session_id TEXT UNIQUE,
          created_at INTEGER NOT NULL CHECK(created_at >= 0),
          updated_at INTEGER NOT NULL CHECK(updated_at >= created_at),
          started_at INTEGER,
          finished_at INTEGER,
          last_error TEXT,
          CHECK(column_name != 'doing' OR session_id IS NOT NULL)
        );
        CREATE INDEX tasks_project_directory_idx ON tasks(project_directory);
        CREATE INDEX tasks_column_updated_idx ON tasks(column_name, updated_at DESC);
        CREATE TRIGGER tasks_session_id_immutable
        BEFORE UPDATE OF session_id ON tasks
        WHEN OLD.session_id IS NOT NULL AND NEW.session_id IS NOT OLD.session_id
        BEGIN
          SELECT RAISE(ABORT, 'task session id is immutable');
        END;
        CREATE TABLE activity_events (
          id TEXT PRIMARY KEY NOT NULL,
          type TEXT NOT NULL CHECK(length(trim(type)) BETWEEN 1 AND 100),
          summary TEXT NOT NULL CHECK(length(trim(summary)) BETWEEN 1 AND 500),
          task_id TEXT,
          project_id TEXT,
          metadata_json TEXT NOT NULL CHECK(json_valid(metadata_json)),
          occurred_at INTEGER NOT NULL CHECK(occurred_at >= 0)
        );
        CREATE INDEX activity_task_time_idx ON activity_events(task_id, occurred_at DESC);
        CREATE INDEX activity_time_idx ON activity_events(occurred_at DESC);
        CREATE TRIGGER activity_events_append_only_update
        BEFORE UPDATE ON activity_events
        BEGIN
          SELECT RAISE(ABORT, 'activity events are append-only');
        END;
        CREATE TRIGGER activity_events_append_only_delete
        BEFORE DELETE ON activity_events
        BEGIN
          SELECT RAISE(ABORT, 'activity events are append-only');
        END;
      `)
    },
  },
  {
    version: 2,
    name: "task-execution-claims-and-prompt-state",
    up(database) {
      database.exec(`
        ALTER TABLE tasks ADD COLUMN initial_prompt_state TEXT
          CHECK(initial_prompt_state IS NULL OR initial_prompt_state IN ('pending', 'sent', 'failed'));
        CREATE TABLE task_start_claims (
          task_id TEXT PRIMARY KEY NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
          claim_token TEXT NOT NULL UNIQUE,
          claimed_at INTEGER NOT NULL CHECK(claimed_at >= 0)
        );
      `)
    },
  },
  {
    version: 3,
    name: "runtime-connection-settings",
    up(database) {
      database.exec(`
        CREATE TABLE runtime_connection_settings (
          id INTEGER PRIMARY KEY CHECK(id = 1),
          mode TEXT NOT NULL CHECK(mode IN ('managed', 'external')),
          endpoint TEXT,
          executable TEXT,
          username TEXT,
          secret_ref TEXT,
          credential_required INTEGER NOT NULL DEFAULT 0 CHECK(credential_required IN (0, 1)),
          auto_connect INTEGER NOT NULL DEFAULT 0 CHECK(auto_connect IN (0, 1)),
          updated_at INTEGER NOT NULL CHECK(updated_at >= 0),
          CHECK((mode = 'managed' AND endpoint IS NULL) OR (mode = 'external' AND endpoint IS NOT NULL))
        );
      `)
    },
  },
  {
    version: 4,
    name: "persistent-execution-timeline",
    up(database) {
      database.exec(`
        CREATE TABLE execution_events (
          id TEXT PRIMARY KEY NOT NULL,
          task_id TEXT NOT NULL,
          session_id TEXT NOT NULL,
          assistant_message_id TEXT,
          tool_call_id TEXT,
          type TEXT NOT NULL CHECK(length(trim(type)) BETWEEN 1 AND 100),
          tool_name TEXT CHECK(tool_name IS NULL OR length(tool_name) <= 100),
          detail TEXT CHECK(detail IS NULL OR length(detail) <= 240),
          attempt INTEGER CHECK(attempt IS NULL OR attempt >= 0),
          occurred_at INTEGER NOT NULL CHECK(occurred_at >= 0)
        );
        CREATE INDEX execution_events_task_time_idx ON execution_events(task_id, occurred_at, id);
        CREATE INDEX execution_events_session_idx ON execution_events(session_id, occurred_at);
        CREATE TRIGGER execution_events_append_only_update
        BEFORE UPDATE ON execution_events
        BEGIN SELECT RAISE(ABORT, 'execution events are append-only'); END;
        CREATE TRIGGER execution_events_append_only_delete
        BEFORE DELETE ON execution_events
        BEGIN SELECT RAISE(ABORT, 'execution events are append-only'); END;
      `)
    },
  },
  {
    version: 5,
    name: "foreman-owned-conversation-store",
    up(database) {
      database.exec(`
        CREATE TABLE conversation_sessions (
          session_id TEXT PRIMARY KEY NOT NULL,
          task_id TEXT NOT NULL UNIQUE REFERENCES tasks(id) ON DELETE CASCADE,
          last_committed_sequence INTEGER NOT NULL DEFAULT 0 CHECK(last_committed_sequence >= 0),
          persistence_status TEXT NOT NULL DEFAULT 'persisted' CHECK(persistence_status IN ('persisted', 'degraded')),
          updated_at INTEGER NOT NULL CHECK(updated_at >= 0)
        );
        CREATE INDEX conversation_sessions_task_idx ON conversation_sessions(task_id);
        CREATE TABLE conversation_messages (
          session_id TEXT NOT NULL REFERENCES conversation_sessions(session_id) ON DELETE CASCADE,
          message_id TEXT NOT NULL,
          ordinal INTEGER NOT NULL CHECK(ordinal >= 0),
          role TEXT NOT NULL CHECK(role IN ('user', 'assistant')),
          message_json TEXT NOT NULL CHECK(json_valid(message_json)),
          updated_at INTEGER NOT NULL CHECK(updated_at >= 0),
          PRIMARY KEY(session_id, message_id),
          UNIQUE(session_id, ordinal)
        );
        CREATE INDEX conversation_messages_order_idx ON conversation_messages(session_id, ordinal);
      `)
    },
  },
  {
    version: 6,
    name: "foreman-default-model-preference",
    up(database) {
      database.exec(`
        CREATE TABLE model_preferences (
          id INTEGER PRIMARY KEY CHECK(id = 1),
          provider_id TEXT NOT NULL CHECK(length(trim(provider_id)) BETWEEN 1 AND 200),
          model_id TEXT NOT NULL CHECK(length(trim(model_id)) BETWEEN 1 AND 300),
          updated_at INTEGER NOT NULL CHECK(updated_at >= 0)
        );
      `)
    },
  },
  {
    version: 7,
    name: "inbox-read-state",
    up(database) {
      database.exec(`CREATE TABLE inbox_read_state (item_id TEXT PRIMARY KEY NOT NULL, read_at INTEGER NOT NULL CHECK(read_at >= 0));`)
    },
  },
]
