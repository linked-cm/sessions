# Portable organizer service and host composition

`@linked.cm/sessions/backend/management` exports
`createSessionManagementService(options)`, `SessionManagementService` and the
plain-data `SessionManagementAPI` contract. This module starts no worker, reads no
environment variables and installs no server routes. It imports no consuming app.

For complete Zoom organizer composition, `createZoomOrganizerServices` accepts
the trusted binding, governance authorizer, private keyring, intended consuming-app
owner, explicit OAuth/sync configuration, trusted app routes and optional clock.
It constructs the existing real grant/OAuth/provider/command/sync/reminder services
and returns `.service` with those ports. Its local job store is always delivery
disabled, and direct provider mutation primitives reject writes. No dummy runtime
or manual twelve-service bootstrap is needed. The consuming app's separately
supervised owner performs queued commands. Pure reminder projection is reused
for preview without installing a notification dispatch runtime.

Construct it with one explicit trusted `ModelBinding`, governance `authorize`,
`provider`, `oauth`, `grants`, `commands`, `sync`, `jobs`, `reminderSource` and
`reminderRules`. Reuse the existing Zoom/registration/reminder services and private
keyring; these are not a second provider integration. All bound services must
share dataset object, data root, organization/app/environment/branch and graph
routing owner. The factory rejects mixed bindings. Resolve the caller and scope
on the server. Governance authorization precedes model or provider work, and model
data authorization remains a separate check.

For a routing host, pass `graphRouting: 'host'`. Validate and configure the host's
actual child-store graph routes before using the service. The package then does
not pin a shared router's global shape mapping to the most recently selected app.
The default `package` mode retains the standalone named-graph behavior. This is
routing ownership, not permission: existing connection/class and actor rights must
protect private records through every query path, including raw/graph/nested
queries. Named graphs and safe RPC responses alone do not provide that protection.

For physical copy-on-write use `createCopyOnWriteSessionBinding`: provide the
trusted dataset, data root, organization/app/environment with **no logical branch
field**, the full admitted `executionBranchId`, and a callback verifying the
current routed branch and actor before each operation. Record scope and IDs then
remain stable when main data is copied; the host's physical branch selection
provides isolation. This neither routes drafts into main nor rewrites copied IDs.
Standalone callers can continue using explicitly partitioned RuntimeScope.branchId.
Do not convert an already populated standalone deployment without a separate
data migration; this new host contract has not been applied to any live app.

Temporary authorization workflows still bind to their originating execution
branch. OAuth state IDs and encrypted registration-preview envelopes cannot be
consumed from an inherited draft copy. Copied provider grants do not authorize
external effects by themselves: transport authorization and separately activated
supervised workers retain that responsibility. A copied graph owner is not local
delivery activation. A branch-neutral scope is not permission to reuse a binding
under another admitted physical branch.

The organizer API offers scoped overview, registered OAuth callback choices,
connection authorization, discovery/import, durable create/edit, safe command
status, per-app connection availability and a read-only volume preview. Overview
and command status use a positive whitelist; no raw model rows, credential/key
references, personal join links or decrypted provider command results are returned.
The OAuth authorization URL is returned only to its authorized requester to open
Zoom. Its callback is selected from registered server configuration; users do not
paste authorization codes into forms. Existing owned connection IDs can be
reauthorized without replacing them. Separate apps use their own scoped
connections; editing an array does not confer authority in another app's graph.

Create/edit requests need a stable operation ID retained across UI response loss.
The backend supplies the Zoom host from the authorized grant, rejecting a
client-supplied host. Requests enqueue the existing durable command handler;
returning a job ID means queued, not completed. `commandStatus` returns its honest
pending/confirmed/conflict/failed/uncertain state without leaking the result.
Confirmed create/edit commands enqueue the existing `zoom.reconcile` handler so
their actual schedule appears in the graph. `ZoomBackendTasks` also calls
`enqueueConfirmedSyncs` before its regular audits, recovering a crash between the
confirmed encrypted result and follow-up enqueue. Recovery reads the provider; it
does not repeat the create. Unknown mutations still require reconciliation.

The volume preview reads current graph snapshots and calls the pure reminder
projection. It does not observe/mutate source revisions, enqueue jobs, call a
provider, change ownership or send. It is a prospective count under current
policies, not a guarantee of eventual delivery after preferences or schedule change.

CN's host composition must use its existing admitted project/app/branch, strict
app data root and routed dataset with copy-on-write. Its request binding is not a
background worker binding. A supervised consuming-app runtime owns dispatch and
must use the identical normalized scope tokens, graph data, keyring and configured
delivery owner. CN enqueue stores can keep local delivery disabled. The public
owner DTO distinguishes graph ownership from process-local delivery activation.
Never start another worker in a page or treat a copied graph owner as activation.

New packages are not published by this implementation. Develop with isolated
packed fixtures; publish a reviewed immutable dependency set before adding normal
exact registry dependencies and a generated app lock. Do not commit absolute
developer paths, temporary tarballs or a fabricated lock resolution. Real CN
binding/rights, registered Zoom callbacks/scopes and actual provider/device
configuration remain release gates, documented in the canonical plan.
