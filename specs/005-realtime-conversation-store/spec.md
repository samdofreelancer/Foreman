# Feature Specification: Real-time Conversation Store

**Feature Branch**: `005-realtime-conversation-store`  
**Created**: 2026-11-28  
**Status**: Implemented and deployed — 2026-11-28  
**Input**: Owner direction: render OpenCode SSE events immediately in Foreman while persisting them asynchronously in Foreman's own database; the UI must recover conversation history without depending on OpenCode being available.

## Product Decision

Foreman owns a durable, normalized Conversation Store in its SQLite database. The
Conversation Store is the primary read model for the Foreman conversation UI. OpenCode
remains the execution runtime and the upstream source used to reconcile conversation
content and runtime state.

The live path is **render-first, persist-asynchronously**:

1. Receive and validate an OpenCode event.
2. Apply the event to the in-memory conversation projection and publish it to connected
   Foreman clients immediately.
3. Enqueue the normalized change for ordered SQLite persistence without waiting for the
   database write before rendering.
4. Track persistence progress and reconcile any uncommitted gap against the supported
   OpenCode transcript API after recovery.

The UI MUST NOT wait for SQLite persistence before showing a valid live event. Conversely,
the UI MUST NOT imply that an event is durable until Foreman confirms its persistence.

## Existing Capabilities to Preserve

- One Foreman task owns at most one OpenCode session; follow-ups continue in that session.
- OpenCode integration remains behind the existing adapter boundary and uses supported
  APIs/events only. Direct access to OpenCode's internal database remains forbidden.
- Persistent execution events already stored by Foreman remain available and are not
  replaced by the conversation projection.
- Tool execution remains grouped within an assistant turn, with individual tool details
  expandable. Streaming text must not be erased by a stale or partial transcript poll.
- The application shell, tasks, and previously persisted conversation remain usable when
  OpenCode is unavailable.

## User Scenarios & Testing

### User Story 1 — See live responses without database latency (Priority: High)

As a developer, I see assistant text and tool activity as soon as Foreman receives the
corresponding OpenCode SSE event, even if SQLite writes are slower.

**Independent Test**: inject a sequence of text-delta and tool lifecycle events while
delaying the persistence adapter. Verify that the connected UI renders each event in
order before the persistence promise resolves.

**Acceptance Scenarios**:

1. **Given** a task has an active OpenCode session, **When** Foreman receives a valid text
   delta, **Then** the delta is visible in the conversation UI without waiting for a DB
   write or transcript poll.
2. **Given** SQLite persistence is deliberately delayed, **When** multiple SSE events
   arrive, **Then** the UI continues rendering them in their received order.
3. **Given** a tool starts, succeeds, or fails, **When** its event is received, **Then** the
   assistant execution group and corresponding tool status update immediately.
4. **Given** a live event has not yet been committed, **When** the user views the message,
   **Then** Foreman does not represent it as durably saved.

### User Story 2 — Recover conversation after reload or reconnect (Priority: High)

As a developer, I can reload Foreman or reconnect after a network interruption and see
the conversation already captured by Foreman without requiring OpenCode to be online.

**Independent Test**: persist a conversation containing user messages, assistant text,
tool calls, tool results, and errors; stop OpenCode; restart/reload Foreman; verify the
conversation is reconstructed from Foreman's SQLite database.

**Acceptance Scenarios**:

1. **Given** conversation records have been committed to Foreman's database, **When** the
   browser reloads, **Then** the complete persisted conversation is rendered from the
   Foreman Conversation Store.
2. **Given** OpenCode is unavailable, **When** a task with persisted conversation history
   is opened, **Then** Foreman renders that history and clearly marks live runtime state as
   unavailable or stale.
3. **Given** the browser disconnects and reconnects while a run is active, **When** it
   resumes, **Then** it hydrates the persisted conversation and receives subsequent live
   events without duplicating already displayed messages or parts.
4. **Given** a task has no conversation records yet, **When** it is opened, **Then** the
   empty conversation state is rendered without creating an OpenCode session.

### User Story 3 — Preserve ordered, duplicate-free conversation data (Priority: High)

As a developer, I can trust that streamed text, assistant turns, tool calls, and tool
results are associated with the correct task/session and appear exactly once in order.

**Independent Test**: replay duplicated and out-of-order event deliveries, including a
reconnect boundary, and verify deterministic projection and persistence.

**Acceptance Scenarios**:

1. **Given** events belong to a linked OpenCode session, **When** Foreman ingests them,
   **Then** each event is associated with the correct task and session.
2. **Given** an event is delivered more than once, **When** it is ingested again, **Then**
   idempotency prevents duplicate messages, parts, or tool executions.
3. **Given** events are received in sequence, **When** they are persisted asynchronously,
   **Then** committed records retain deterministic per-session ordering.
4. **Given** multiple tasks execute concurrently, **When** their events arrive interleaved,
   **Then** no conversation data crosses task/session boundaries.
5. **Given** a partial assistant transcript is returned by a reconciliation read,
   **When** it is merged with newer live deltas, **Then** the newer content is not removed
   or overwritten by the partial snapshot.

### User Story 4 — Recover from persistence failure and process restart (Priority: High)

As a developer, I can distinguish live-but-not-yet-persisted content from durable history,
and Foreman can recover a persistence gap where the upstream transcript is available.

**Independent Test**: force SQLite writes to fail temporarily, continue delivering events,
restore the database, and verify ordered retry and reconciliation without duplicate data.

**Acceptance Scenarios**:

1. **Given** SQLite temporarily rejects a write, **When** an event is received, **Then**
   Foreman still renders it immediately and records a visible persistence-degraded state.
2. **Given** a persistence write fails transiently, **When** the database becomes writable,
   **Then** Foreman retries pending writes in order and marks them persisted only after
   commit succeeds.
3. **Given** Foreman restarts with a gap between its last committed sequence and the
   upstream transcript, **When** OpenCode is reachable, **Then** the recovery service
   reconciles the missing conversation records through supported APIs.
4. **Given** Foreman restarts with an uncommitted gap and OpenCode is unavailable,
   **When** the task is opened, **Then** Foreman preserves committed history and explicitly
   identifies that the latest uncommitted portion may be incomplete; it MUST NOT invent
   missing content or report it as persisted.
5. **Given** the persistence queue reaches its configured capacity, **When** more events
   arrive, **Then** Foreman applies an explicit bounded backpressure/degradation policy and
   never silently drops events.

### User Story 5 — Inspect complete assistant/tool turns (Priority: Medium)

As a developer, I can inspect the assistant's final response and expand individual tool
calls to see their supported input, output, and error details.

**Independent Test**: persist a multi-step assistant turn with multiple tool calls and
verify the same grouped presentation after reload with OpenCode offline.

**Acceptance Scenarios**:

1. **Given** an assistant turn contains multiple tool calls and text parts, **When** the
   conversation is rendered, **Then** the parts are grouped into the same assistant turn
   rather than presented as unrelated chat bubbles.
2. **Given** a tool call has input, output, or error details, **When** the user expands that
   tool, **Then** Foreman displays the persisted details associated with that tool call.
3. **Given** a tool call is still running, **When** its lifecycle changes, **Then** its
   existing UI item updates instead of creating a duplicate item.
4. **Given** the user expands execution details while polling/reconciliation occurs,
   **When** the conversation projection refreshes, **Then** the expansion state is not
   reset during the current browser session.

## Functional Requirements

- **FR-001**: The system MUST maintain a Foreman-owned Conversation Store in SQLite,
  separate from OpenCode's internal storage.
- **FR-002**: The Conversation Store MUST represent normalized conversation messages and
  parts, including user messages, assistant text, tool calls, tool lifecycle/status,
  supported tool input/output/error details, ordering, and upstream identifiers where
  available.
- **FR-003**: The Foreman conversation UI MUST read its canonical persisted history from
  the Conversation Store, not depend on fetching the OpenCode transcript on every render.
- **FR-004**: The event ingestion path MUST update the in-memory conversation projection
  and publish the live update before awaiting SQLite persistence.
- **FR-005**: SQLite persistence MUST execute asynchronously relative to UI publication.
  A slow or temporarily unavailable database MUST NOT block valid live rendering.
- **FR-006**: The system MUST expose persistence progress/state so the UI can distinguish
  pending, persisted, and persistence-degraded content.
- **FR-007**: Persistence MUST preserve deterministic per-session event ordering and use
  stable upstream/event/part identifiers or equivalent idempotency keys to prevent
  duplicate records during retries and reconnects.
- **FR-008**: The persistence queue MUST be bounded, retry transient failures, expose
  terminal/degraded failures, and apply an explicit backpressure policy. It MUST NOT
  silently discard accepted conversation events.
- **FR-009**: The system MUST track the last committed sequence/checkpoint per session so
  it can identify persistence gaps after a process restart.
- **FR-010**: The recovery service MUST reconcile gaps using supported OpenCode transcript
  and session APIs only. It MUST NOT access OpenCode's internal database or filesystem
  storage internals.
- **FR-011**: Reconciliation MUST be idempotent and MUST NOT overwrite newer live content
  with an older or partial transcript snapshot.
- **FR-012**: A task's persisted conversation MUST remain readable when OpenCode is
  disconnected, stopped, or unavailable.
- **FR-013**: The UI MUST clearly distinguish persisted history from live content whose
  persistence is pending or degraded.
- **FR-014**: The existing execution-event history MUST remain intact and retain its
  existing sanitization policy. Conversation records and execution audit events are
  separate models with separate purposes.
- **FR-015**: Existing task/session ownership rules MUST remain unchanged: one task maps
  to at most one OpenCode session, and follow-ups reuse that session.
- **FR-016**: Schema changes MUST use versioned, safe SQLite migrations and preserve all
  existing tasks, projects, and execution events.
- **FR-017**: The system MUST provide automated tests for event ordering, idempotency,
  persistence delay/failure, queue saturation, process restart, reconnect, reconciliation,
  and OpenCode-unavailable recovery.

## Data and Consistency Requirements

- The normalized Conversation Store is the UI read model and durable Foreman-owned copy;
  it is not a replacement for OpenCode's execution runtime or a direct mutation channel
  into OpenCode.
- OpenCode remains authoritative for current runtime state and remains the upstream
  reconciliation source for session transcript content.
- An event becomes **persisted** only after the SQLite transaction commits successfully.
- Rendering an event MUST NOT wait for the persistence commit. Therefore, a process crash
  between publication and commit can leave a short-lived live-only gap. Foreman MUST
  detect that gap and reconcile it from OpenCode when possible; when not possible, it MUST
  disclose incompleteness rather than claim lossless durability.
- Per-session ordering MUST be stable across normal ingestion, retry, reconnect, and
  reconciliation. The implementation must define how native OpenCode identifiers and
  timestamps map to Foreman sequence/checkpoint values.
- The Conversation Store MUST retain enough normalized data to reproduce the conversation
  UI without calling OpenCode. Raw SSE payloads are not required as the canonical UI data
  model; any retained diagnostic metadata must be explicitly allowlisted and sanitized.

## Security and Privacy Requirements

- **SEC-001**: Conversation data is local user data and MUST remain in Foreman's protected
  application data store. It MUST NOT be written to browser logs or general diagnostic
  logs.
- **SEC-002**: Foreman MUST apply secret redaction to tool input/output and other
  conversation content before persistence and before inclusion in backups. At minimum,
  the redaction layer MUST cover configured credentials and common credential formats
  (for example API keys, bearer tokens, passwords, and private-key blocks). Redaction is
  best-effort and MUST NOT be represented as a guarantee that every secret can be
  detected. The implementation MUST provide tests with representative secret fixtures.
- **SEC-003**: Tool input/output persistence MUST enforce configurable maximum payload
  sizes and a documented truncation policy. Truncated content MUST be visibly identified
  in the UI; the system MUST NOT silently present truncated content as complete.
- **SEC-004**: Conversation retention MUST be limited to user-visible messages and
  supported tool interaction details needed to reconstruct the Foreman conversation.
  Hidden model reasoning, chain-of-thought, provider credentials, and unrelated runtime
  secrets MUST NOT be persisted.
- **SEC-005**: Conversation content MUST NOT be exposed through unauthenticated remote
  interfaces. Existing local-service origin and network security requirements remain in
  force.
- **SEC-006**: Existing redaction/sanitization rules for execution audit events MUST NOT be
  weakened merely to populate the Conversation Store. Conversation content and audit
  metadata require distinct storage paths and access policies.
- **SEC-007**: No direct read or write access to OpenCode's internal database is permitted.

## Success Criteria

- **SC-001**: With an artificial 1-second SQLite write delay, live text and tool status are
  rendered without waiting for that delay.
- **SC-002**: After a successful commit, a browser reload reconstructs the same visible
  conversation with OpenCode stopped.
- **SC-003**: Replaying the same event stream at least three times produces no duplicate
  messages, parts, or tool calls.
- **SC-004**: A temporary database failure does not block live rendering; after recovery,
  pending records are committed in order or a visible unreconciled gap is reported.
- **SC-005**: A process restart with OpenCode reachable restores the conversation and
  reconciles missing records without duplicate content.
- **SC-006**: Existing tasks, projects, and execution-event history remain intact after
  migration and deployment.
- **SC-007**: The conversation UI can render persisted messages, tool details, and final
  responses without an OpenCode connection.

## Scope Boundaries

### In Scope

- Foreman-owned normalized conversation persistence in SQLite.
- Render-first live event projection with asynchronous ordered persistence.
- Persistence status, retry, bounded queue/backpressure, and sequence checkpoints.
- Recovery and reconciliation using supported OpenCode APIs.
- Reload/reconnect rendering from Foreman's Conversation Store.
- Tests for concurrency, failure, crash/restart, ordering, and duplicate delivery.

### Out of Scope

- Replacing OpenCode as the agent execution runtime.
- Direct access to OpenCode's internal database or undocumented storage.
- Reimplementing every OpenCode chat feature or changing model/tool execution semantics.
- Multi-user collaboration, cloud sync, or remote conversation hosting.
- Persisting chain-of-thought or hidden model reasoning. Only user-visible conversation
  content and supported tool interaction details are in scope.
- Treating the in-memory queue as a durable message broker. SQLite remains the durable
  store; pre-commit loss is handled through explicit gap detection and reconciliation.

## Resolved Product and Constitution Decisions

Owner-approved on 2026-11-28:

1. **Conversation ownership — RESOLVED**: Foreman owns the normalized, durable copy of
   user-visible conversation content and uses it as the primary UI read model. OpenCode
   remains authoritative for live execution state and is the upstream transcript source
   for reconciliation. This decision is recorded in Constitution Articles II and VI.
2. **Backup — RESOLVED**: Foreman backup MUST include the normalized conversation history
   and supported tool interaction details required to reconstruct the persisted Foreman
   experience. Credentials and redacted secrets MUST be excluded. This decision is
   recorded in Constitution Article IX.
3. **Tool input/output protection — RESOLVED**: Persist only user-visible conversation
   content and supported tool interaction details; apply best-effort secret redaction
   before persistence and backup, enforce payload-size limits with visible truncation,
   and never persist hidden reasoning or provider credentials. Redaction is not a
   guarantee of complete secret detection.

The Foreman Constitution has been amended from v2.0.0 to v2.1.0. The amendment rationale
is recorded in `constitution-amendment.md`. No implementation plan or task breakdown is
included in this specification phase.

## Implementation Record

- SQLite schema v5 adds `conversation_sessions` and `conversation_messages`, with one
  conversation session per task, per-session committed checkpoints, and persisted status.
- The runtime event handler publishes to SSE subscribers first. Execution-audit persistence
  and conversation snapshot persistence are scheduled independently after publication.
- Conversation persistence coalesces high-frequency events with a short debounce, serializes
  snapshots per session, bounds pending sessions, retries transient failures, and exposes a
  degraded state when persistence cannot keep up or SQLite is unavailable.
- Snapshots are obtained through the supported OpenCode session-context API. Stable message
  and tool identifiers make replay idempotent. Partial/older snapshots cannot reorder
  existing history, shorten longer text, or regress terminal tool states.
- Startup marks prior snapshots as requiring reconciliation. When OpenCode reconnects,
  Foreman reconciles each linked session; until then, persisted messages remain readable and
  the UI communicates that completeness has not yet been revalidated.
- The conversation API reads only the Foreman SQLite read model. Live SSE text is merged in
  the UI and explicitly marked pending until the persisted transcript catches up.
- Full backup/restore includes normalized conversation messages and tool details. Secret
  redaction and payload limits are applied before persistence; truncation is represented in
  the stored message and visible in the conversation UI.
- Verification at implementation: TypeScript typecheck, Vitest unit/integration suite,
  production build, and desktop/mobile Chromium E2E suite. The E2E suite reports one
  intentionally skipped viewport-specific test.
