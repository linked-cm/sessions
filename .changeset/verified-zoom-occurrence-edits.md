---
"@linked.cm/sessions": patch
---

Correct Zoom organizer edits for one-off meetings and individual dates of a recurring meeting. Check the current Zoom revision before writing and verify the edited date afterwards. Repeated commands keep their original intent across runtime restarts.

Hold reminders for an occurrence while its provider mapping needs review. A verified missing Zoom meeting holds the affected series' reminders until the schedule and applicable registrant data are fresh again. Organizer overviews can report `provider-missing` while keeping the last recorded schedule visible. Other series keep their own reminder eligibility.

The optional Calendar peer supports 0.2 and 0.3. See the backend and reminder runbooks for the organizer and scheduling behavior.
