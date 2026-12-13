---
"@linked.cm/sessions": patch
---

Recover Zoom reads when Zoom rejects an access token before its recorded expiry.
Concurrent rejected reads share one token refresh. A retry uses the original
account and host and rechecks operation access. Mutations keep their existing
reconciliation behavior.

Show definitive grant rejection and unresolved token rotation in the organizer.
Reauthorizing the same Zoom account restores the existing connection.

Bound OAuth exchanges and Zoom REST requests to ten seconds per HTTP attempt.
A timed-out write retains its uncertain outcome for reconciliation.
