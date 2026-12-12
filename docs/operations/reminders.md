# Session reminders and Calendar

## Configure the runtime

Use `createSessionRuntime` from `@linked.cm/sessions/backend/main`. The host
supplies the authorized private main binding, automation identity, clock, channel
adapters, templates and provider credential references. Construction is inert.
Start and stop the runtime through the host lifecycle. Run one active reminder
worker per binding and let the old worker drain before replacing it.
[Main backend](main-backend.md) · [Configuration](configuration.md)

An authorized organizer sets the connection's reminder policy, offsets, late
grace and template versions. Provider-registry recipients also require an enabled
audience for the selected session and a verified registry. Preview validates the
scope and projected work without creating a send attempt. Delivery requires the
host's explicit activation and a permitted channel adapter.

## Verify and operate delivery

The runtime uses `GraphSessionReminderReader`, `SessionReminderWorkSource` and
the Notifications worker. The timer filters future work before history and
dispatch. At handoff, the worker holds the occurrence reservation and rechecks
the current schedule, membership, destination and policy. Series or connection
changes wait for active handoffs in their scope and take priority over later
handoffs in that scope. The worker can defer a busy occurrence and continue with
other due work. Deferral records no send attempt. The next poll checks whether
that reminder is still eligible.

An authoritative refresh briefly reserves the series to compare rosters and
invalidate changed occurrences. Writes for affected registrants reserve just
those occurrences. Unchanged verified rosters can dispatch without rewriting
their registrant rows. The timer skips an observation write if its occurrence
is busy and checks the current schedule before persisting a new observation.
A restarted runtime requires a new verified refresh before using an interrupted
refresh state. Initial projection, coverage changes and repairs require verified
series coverage.

When Zoom reports that a previously synced meeting does not exist, the
checkpoint holds reminder delivery for that series, including policies that
normally allow the last known schedule. Other series keep their own eligibility.
The organizer can still see the last recorded dates. A fresh complete Zoom
sync restores the schedule. Provider-registry delivery then waits for a fresh
roster before reusing personal join links. Ordinary provider outages still follow
the series policy.

An authorized organizer can read the occurrence status with
`getOccurrenceReminders` and use `setOccurrenceRemindersPaused` with the
returned generation. A stale generation produces a conflict. Reload the status
before retrying. A pause waits for an active provider handoff to finish. Once
acknowledged, it blocks later handoffs for that occurrence. If the request
expires while waiting, reload the status to confirm whether the pause was saved.
An authorized refresh can prepare a replacement roster during a pause. Resume
requires that the occurrence, policy, connection and registry still match the
verified roster. The existing delivery
ledger controls what remains eligible after resume.

Record the exact occurrence, local time and UTC, runtime/package revisions,
approved audience rule, expected count and due window. Check that an ordinary
preview reflects the final approved scope before enabling a real send. Test the
same build and store with synthetic recipients at representative scale. Measure
time to first attempt and last acceptance, including competing future work, and
size the window from that evidence.

Run a supervised observer outside the delivery process, with a durable log and
a confirmed primary and backup alert route. Verify observer death, missing attempts,
partial completion and window closure. If there is a fallback, reconcile the
ledger and the provider before acting on any uncertain result. The operator
records the go decision after the last refresh and verifies provider-side results
and ledger counts after the window. Keep live delivery disabled until the
[readiness checks](readiness.md#scheduled-delivery-readiness) pass.

Logs and monitoring carry counts, timestamps, fixed failure categories and opaque
references. Personal join links and recipient addresses stay in protected provider
or registry data. Access to approved recipients and their personal links remains
bound to the recipient and occurrence. An accepted or uncertain attempt requires
evidence before any further delivery decision.

## Calendar

Import `toCalendarEvent` from `@linked.cm/sessions/calendar` for the pure app
projection. The event includes dates, timezone, title and schedule state. The
join route remains application-authorized. The projection preserves known dates
and suppresses quick join for stale or canceled events.
