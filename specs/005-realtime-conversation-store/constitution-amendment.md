# Constitution Amendment: Foreman-Owned Conversation Store

**Constitution version**: 2.0.0 → 2.1.0  
**Date**: 2026-11-28  
**Approval**: Owner-approved on 2026-11-28  
**Reason**: Feature 005 establishes a Foreman-owned durable conversation read model, requires complete Foreman backups to include that conversation data, and defines protection requirements for sensitive tool interaction content.

## Owner-approved architectural direction

- Foreman owns a normalized, durable copy of user-visible conversation content in its
  SQLite database. This is the primary read model for the Foreman conversation UI.
- OpenCode remains authoritative for live execution state and is the upstream transcript
  source used to reconcile Foreman's persisted conversation copy.
- The Foreman conversation UI MUST render committed history without requiring OpenCode
  to be available.
- Live SSE events MUST be published to the UI before asynchronous persistence completes.
  Persistence state must distinguish pending, committed, and degraded content.
- Foreman backups MUST include the normalized conversation history and supported tool
  interaction details needed to reconstruct the persisted Foreman experience.
- Conversation persistence and backup MUST exclude provider credentials and secrets
  detected and redacted by the documented best-effort redaction layer. Tool payloads are
  size-limited, and truncation is visible. Hidden model reasoning is never persisted.

## Article changes

- **Article II**: Foreman's SQLite ownership now explicitly includes a normalized,
  durable copy of user-visible session conversation content. OpenCode remains the runtime
  authority and upstream transcript source for reconciliation. The prohibition on direct
  access to OpenCode's internal database is unchanged.
- **Article VI**: Foreman's persisted conversation read model is authoritative for
  rendering its committed history. OpenCode remains authoritative for current runtime
  state and the upstream source for transcript reconciliation. Reconciliation must not
  blindly overwrite newer content with older or partial snapshots.
- **Article IX**: Backups now include Foreman-owned normalized conversation history and
  supported tool details. Credentials, provider secrets, and redacted secrets remain
  excluded. Tool content must be protected by documented redaction and size limits;
  hidden reasoning is excluded.

## Compatibility and migration

- Existing tasks, projects, and execution-event history remain intact.
- The new Conversation Store is introduced through a versioned SQLite migration.
- Existing OpenCode sessions are not migrated by direct database access. Where history
  is needed, it is obtained through supported OpenCode APIs and reconciled idempotently.
- Existing backup/restore flows must be versioned so older backup packages remain
  identifiable and are not mistaken for packages containing conversation history.

## Security qualification

Secret redaction is best-effort; it is not a guarantee that all sensitive values can be
identified. The implementation must test common credential formats and configured
secrets, avoid logging raw tool payloads, enforce payload-size limits, and make any
truncation visible. The existing execution-event audit sanitization policy must not be
weakened to satisfy conversation persistence.

## Governance

Constitution v2.1.0 supersedes v2.0.0 for subsequent Foreman work. Feature 005 is the
record of the product requirements and acceptance criteria supporting this amendment.
