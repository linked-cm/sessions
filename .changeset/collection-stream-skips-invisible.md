---
"@linked.cm/sessions": patch
---

A collection subscriber's live stream no longer ends when one event it may not see is published. `authorizeSession` answering false, or throwing, now drops that event, and the stream stays open for the next visible one. Before, any organizer's command or connection id on the shared bus could repeatedly close every organizer's stream. The stream's own authority (`authorize`) is still rechecked on every pass, and losing it still closes the stream.

Recheck app authority after an asynchronous ownership check, before delivering the hint. If a denied hint displaced another resource's queued change, reconnect and refetch to avoid hiding an update. The queue remains bounded and never emits the denied hint.
