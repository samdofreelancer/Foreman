# Feature Specification: OpenCode Model Management

**Feature Branch**: `006-model-management`
**Status**: Draft

## Goal

Make model selection explicit and observable in Foreman without changing OpenCode's global configuration.

## User Stories

### US1 — Configure a Foreman default model

As a Foreman user, I can discover models available from the connected OpenCode runtime and choose one default model for new tasks.

**Acceptance**: Model options come from supported OpenCode APIs; the selected default is persisted in Foreman's database and survives restart; clearing the selection returns to OpenCode's own default.

### US2 — Override the model per task

As a user, I can optionally select a model on an individual task.

**Acceptance**: A task-specific model takes precedence over the Foreman default. If neither is set, OpenCode chooses its own default.

### US3 — See the model that actually responded

As a user, I can identify the model that produced each assistant response.

**Acceptance**: The conversation UI displays the provider/model reported by OpenCode assistant-message metadata, not the requested model or an inferred value.

## Requirements

- **FR-001**: Foreman MUST discover available providers/models through the connected OpenCode API.
- **FR-002**: Foreman MUST persist its default model independently of OpenCode configuration and credentials.
- **FR-003**: Session creation MUST apply precedence: task override, Foreman default, then OpenCode default (omit the model field).
- **FR-004**: Users MUST be able to clear the Foreman default.
- **FR-005**: Foreman MUST reject a configured model that is not available from the connected runtime.
- **FR-006**: Conversation model labels MUST use the model identity reported by OpenCode assistant messages.
- **FR-007**: When OpenCode is disconnected, persisted model settings and conversation history MUST remain readable; model discovery and changes requiring validation MUST be unavailable.
- **FR-008**: Model preferences MUST be included in Foreman backups; runtime credentials and connection settings MUST remain excluded.
- **FR-009**: Existing task-level model overrides MUST remain compatible.

## Out of Scope

- Changing OpenCode global configuration or provider credentials.
- Managing provider authentication or API keys.
- Automatically switching models during a running session.
