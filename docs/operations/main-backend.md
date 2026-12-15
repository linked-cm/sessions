---
summary: Main-only session runtime composition, private host admission, process lifecycle and uncertainty recovery.
---

# Main-only session backend

Use `@linked.cm/sessions/backend/main` for new composition. The older backend
entries are deprecated compatibility while S5/IS retire the remaining consumers.

`createMainZoomServices` constructs the main organizer, provider, grant store,
registration service, direct command evidence, sync, tasks and verified webhook.
It reads no environment/secret file and starts no task. The host supplies its
current authenticated context, existing authorization policies, private binding,
encrypted keyring, registered OAuth callback choices and provider credentials.
Credentials stay in the backend and never enter organizer DTOs.

The binding requires canonical `branchId:'main'`, the host-resolved exact physical
`mainBranchId`/`executionBranchId`, the designated `automationActorId`, a mandatory
current actor/data authorizer and `verifyPrivateAccess`. The host must actually
inspect its backend-only dataset policy; returning from a stub callback or supplying
a TypeScript literal is not proof of private isolation. Current generic query,
raw-query and graph access denial across every physical store is an IS/IC gate.
Main helpers snapshot context and invoke those policies before private/provider I/O.

Management activation is an independent server callback and is checked again after
asynchronous permission checks. Existing project/manage/provider authorization is
injected explicitly, with no allow-by-default implementation. The app retains its
runtime; Create Now forwards fixed private methods and receives safe DTOs.

## Lifecycle and recovery

Start only the designated active runtime by explicitly passing automation enabled
and calling `tasks.start()`. Default-off construction starts no timers or sends.
Repeated start owns one loop, slow work never overlaps the next audit, and `stop()`
discards queued hints, prevents new starts and drains owned in-flight work. Deployment
must stop the old runtime before starting its replacement. Multiple active processes
are unsupported; this is process serialization, not distributed fencing.

Signed Zoom webhooks validate raw bytes, time and account binding before adding a
small identifier to the active process. They never persist full webhook payloads.
The process re-reads current provider truth and periodically audits domain checkpoints.
A crash can lose an in-memory hint; the audit repairs known records. Provider failures
retain last-known schedules and visible retry health. Actual Retry-After is respected;
no participant, invitation, chat or safety-action cap is introduced.
Each Zoom REST request has a ten-second transport deadline. A timed-out write
uses the existing reconciliation path for unknown outcomes.

OAuth state is expiring, actor/scope-bound and one use; verifiers/grants are encrypted.
Rotation is serialized per connection and recorded uncertain before the external POST.
The Zoom token exchange has a ten-second transport deadline, including the response body.
An explicit invalid-token response to a Zoom read can trigger one refresh and one
retry. Concurrent reads of the same rejected token share the rotation. The retry
uses the original account and host and rechecks its target authorization before I/O.
Mutations retain their existing outcome and reconciliation path.

An unresolved rotation requires reauthorization. The organizer reports an uncertain
rotation or a missing bound grant as unavailable. When Zoom explicitly rejects the
replacement token, the app marks the still-current grant disconnected. A delayed
rejection cannot change a more recent authorization. Reauthorization
preserves the existing connection's identity and refuses a different Zoom account.

Creates/edits record attributed encrypted domain evidence before external mutation.
Accepted provider snapshots are retained before local projection; repair performs a
GET/reconciliation of current truth, never another create. Final results are not
reprojected on repeated requests. The designated authenticated background processor
can repair another requester's projection while preserving requester attribution;
it does not impersonate that person. A crash after an external effect but before any
confirmed local outcome remains uncertain. Unknown creates require provider/operator
evidence and are never guessed from a title/email or blindly retried.

An ambiguous old/new occurrence-ID change retains existing local IDs/history and
returns mapping-review. Reminders and change notices for that series stay on hold
until mapping review is complete, including when its reminder policy normally
permits last-known data during a provider outage. Explicit reviewed mapping repair
is available. Successful
awaited domain writes publish only identifier hints; failed writes publish nothing.
Publication failure does not undo committed records, so reconnect/focus refetch is
required in S4. SSE itself is not implemented by this phase.

## Registration

The main and compatibility adapters use one shared registration workflow. Main
persistence has no graph lease/guard/initialization API. Process coordination is
shared by the runtime; provider ID associations serialize across people. Business
revisions, one-use previews, encrypted operations/history and association evidence
remain domain records.

All three email routes remain explicit: generated WebID address, stored account email,
and a different email supplied at registration. A stored email does not override a
chosen generated route. Registration does not modify Account, Person, WebID, current
team or memberships. Same-email provenance changes require confirmation but no
provider recreation. Cancel failure retains the usable old link; replacement failure
shows repair; unknown provider outcomes reconcile before any repeated mutation.
Generated receiver/domain and actual Zoom compatibility still need configured pilot
proof; no issuer, DNS/MX or login behavior changes here.

## Integration remaining

S4 owns package SSE/client lifecycle; S5 owns revised reminder/Calendar composition.
IS owns real private graph/process-kill persistence, the current consumer assembly,
provider/policy integration and removal of deprecated old composition. IC owns actual
CN-to-app delegated calls/SSE and browser evidence. The configured live pilot proves
real Zoom scopes, callbacks, registrations and mail/device behavior. Unit query mocks
are not evidence of graph atomicity or deployed private-store access.


### Runtime write validation and retry boundaries

Organizer settings are a strict versioned supported subset. Unsupported provider
settings remain managed in Zoom; omitting settings on an edit preserves them.
Commands for individual occurrences keep their operation target but reconcile the
current full series after confirmation. Current app grants and provider account
binding are checked again after credentials load and immediately before mutation.
Organizer occurrence edits compare the displayed revision against the current
series snapshot before changing the selected Zoom occurrence. Direct provider
callers can continue to use the revision from an occurrence-specific read. A
one-off organizer edit updates the meeting itself and keeps the projected local
occurrence ID after Zoom confirms it is a scheduled one-off. A recurring response
with missing dates cannot widen an occurrence edit to the whole series.
Readback must name the requested meeting and must agree with the selected
occurrence when Zoom returns its row. A contradictory response produces an
uncertain command result and cannot project another meeting.

To move a fixed-time Zoom series, send the full expected set of active
`{startUtc, endUtc}` windows as `expectedOccurrences` on `updateSettings` or
`SessionEdit`, along with the new schedule fields. An edit without this evidence
is refused before PATCH. The confirmation checks dates independently of Zoom's
occurrence IDs. A partial or contradictory provider result remains uncertain.
Title changes and individual date moves use their existing revision checks.

Registration target/policy authorization is refreshed after waits; identical
concurrent confirmation retries return the same persisted operation result.


Registration business checks cross the credential-await boundary via a private
request-local guard, checked by the HTTP transport just before mutation. A refused
new registration POST is a definite no-write for that POST. For replacements, a
refused DELETE preserves the old registration; once DELETE confirms, any refused
replacement POST leaves cancellation plus explicit repair status, never the old
join link. Confirmation refreshes its preview/route/target before destructive
changes; plain own data inputs are required, and accessor/exotic records refuse
without evaluation. These checks do not provide a distributed transaction with Zoom.
