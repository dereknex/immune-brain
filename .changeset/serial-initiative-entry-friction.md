---
"immune-brain": patch
---

Serial Initiative entry no longer trips over its own state: the runtime-written `.imm/state/serial-initiative.json` is recognized by the storage layout check, an Initiative whose queued Slice TaskIntent is not Git-tracked is refused before the upfront confirmation with the paths to add, and `layout_not_ready` names the offending path with one recovery action.
