# Registration operations

Updated 2026-10-29. Backend entry point: `@linked.cm/sessions/backend/registration`.

The host constructs `GraphRegistrationRepository` from an authorized scoped Linked dataset binding and a private codec, then injects it into `RegistrationService`. It must also inject a provider-neutral `SessionProvider`, read-only canonical account/person resolver, audience authorizer, generated-address service, and explicit lease/preview durations. No imports start a worker, read credentials, or mutate accounts or teams. Request-bound `commands(ctx)` captures trusted context; never take actor/person/scope from browser request data.

All three identity choices are supported: `webid-email`, `account-email`, and `user-provided`. Generated identity remains selectable when the account has an email. Missing input prompts for that route; it never silently switches routes. A successful registration persists identity independently of later profile/default changes. The application join URL stays stable; `resolveJoin` reauthorizes the current person and returns the recipient-specific private URL only for an approved usable registration. There is no default early-join block; a host may configure `joinEarlyMinutes`.

Before returning a personal link, the main runtime re-reads registration and schedule state under its existing scoped coordinator, after the audience check. A cancellation, later join window, or mapping hold takes effect before the link is returned. If the schedule or policy changed during that decision, a new join request starts with the current values.

## Register, change, cancel

1. Call `register` with an explicit scope and client idempotency key. Provider connection/session ID plus canonical person form the graph guard, including local session aliases. An existing occurrence registration reused for that occurrence creates nothing. Expanding partial occurrence coverage into a series throws `sessions.registration.scopeOverlapRequiresConfirmation` with zero provider writes; a future UI must offer an explicit scope transition.
2. Call `previewIdentityChange` for the authorized person's current registration. Previewing never cancels or creates. `confirmIdentityChange` checks actor/person, expiry, policy and registration revisions, provider reference and exact coverage. Identical normalized email changes provenance without recreating the provider registration.
3. A real email change first checkpoints the intent, then cancels the old provider registration, then creates the replacement. A definite cancellation rejection leaves the old registration usable. A definite replacement rejection returns repair-required; `retryDefinitiveFailure` is an explicit retry route. No automatic cancellation occurs before confirmation.
4. `cancelRegistration` handles a current registration. A prepared undispatched create can be abandoned without a provider write. An unknown create is reconciled first. A pending replacement cancellation can be converted to a cancel-only intent, avoiding unwanted replacement.

## Unknown outcomes and recovery

Provider dispatch is preceded by a durable encrypted checkpoint and a paginated registrant-ID snapshot. A lost result remains uncertain, including after process restart. Reconciliation accepts exactly one newly observed matching registration or confirmed cancellation; it never repeats an uncertain POST/DELETE blindly. Absence alone does not prove a POST never occurred. The optional trusted `notAppliedEvidence` adapter must supply an auditable evidence reference before declaring that no write happened. `failureDisposition` defaults every thrown provider error to uncertain; classify a failure definitive only with definite no-write evidence. Review ambiguous multiple matches or provider-binding conflicts manually.

Imported registrations require trusted proof through `claimVerifier`: an existing provider-ID association or verified email claim. Merely typing an email does not claim someone else's link. An immutable scoped provider registrant binding prevents two canonical people sharing the same provider registration.

## Storage and host requirements

The repository routes models to the binding's sessions graph and uses supported Linked conditional updates. Initialization markers and provider bindings are immutable infrastructure records: preserve them with backups and deny ordinary edits/deletes. Guards use an owner token, generation, expiry, and scope in each row-update predicate. Before changing a current row, an immutable `RegistrationRevision` stores its encrypted previous snapshot, preserving older identities and private join values across multiple replacements. Retention and key rotation must retain all referenced decryption keys; never publish or log ciphertext contents, private join URLs, account emails or keys.

Core 2.45 returns null for absent optional literal values and can omit a projected object relation when the same relation is traversed in a `selectAll` WHERE. The repository validates null-aware policy values and uses two scoped direct reads for canonical alias membership instead of trusting that omitted relation.

This is a provider-neutral durable boundary; avoid wrapping an asynchronous queued provider adapter and treating its queued result as confirmed. A host must configure the actual provider adapter and its outcome semantics deliberately. The synthetic proof does not certify live Zoom capabilities, current CN gateway authorization, Fuseki 6.2/inference, or production account resolution. Those consumer binding checks remain I1 prerequisites.
