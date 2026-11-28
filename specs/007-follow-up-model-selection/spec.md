# Feature Specification: Follow-up Model Selection

**Feature Branch**: `007-follow-up-model-selection`
**Status**: Implemented

## Goal

Allow users to recover from a failed or unsuitable model by switching the model on an existing OpenCode session before sending a follow-up, without creating a new session or changing task/default model preferences.

## User Stories

### US1 — Choose a model for a follow-up

As a user, I can select any model advertised by the connected OpenCode runtime before sending a follow-up message.

**Acceptance**: The selected model is validated against the connected runtime, applied to the task's existing session, and the follow-up is queued in that same session.

### US2 — Keep using the existing session model

As a user, I can leave model selection unchanged and continue with the model already selected in the OpenCode session.

**Acceptance**: Omitting the model does not invoke the OpenCode model-switch operation.

### US3 — Recover from model failure

As a user, I can choose another available model after a model error and continue in the existing session.

**Acceptance**: A failed run does not disable the follow-up composer; a valid alternate model can be selected and submitted without creating another session.

## Requirements

- **FR-001**: Follow-up requests MAY include a provider/model reference.
- **FR-002**: Foreman MUST validate a supplied model against the connected runtime's available chat models.
- **FR-003**: Foreman MUST apply a selected model using OpenCode's session-level model switch before queueing the follow-up.
- **FR-004**: A follow-up without a model MUST preserve the session's current model.
- **FR-005**: Changing a follow-up model MUST NOT update the task model override or Foreman default model preference.
- **FR-006**: Model switching and follow-up delivery MUST reuse the task's linked OpenCode session.
- **FR-007**: The UI MUST disclose that OpenCode's model switch applies to the session and remains active until changed.

## Out of Scope

- Creating a new session to retry a model failure.
- Automatically retrying failed requests with another model.
- Changing OpenCode's global default model or provider credentials.
