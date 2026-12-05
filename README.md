# @linked.cm/sessions

Session management for Linked applications. Zoom is the first provider. The package supports meeting import, organizer operations, registration, reminders, and event-driven updates.

## Host integration

For a new app, use the main backend entry point `@linked.cm/sessions/backend/main`. The host supplies authorization, access to the private store, the keyring, and exact provider callback URLs. See the [backend runbook](docs/operations/main-backend.md) and the [isolated host guide](docs/operations/isolated-host-proof.md).

## Build and test

This branch targets Linked Core 3. Run these commands after Calendar 0.2, Notifications and the matching Sessions ontology are published.

```sh
npm install
npm test
npm run typecheck
npm run build
```

[MIT License](LICENSE)
