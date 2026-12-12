---
"immune-brain": patch
---

Fix false `layout_not_ready` ("kernel store is unreadable: unable to open database file") failures when inspecting or verifying a cleanly closed WAL-mode `.imm/state/kernel.sqlite` with no `-shm` sidecar under Bun's `node:sqlite`: share a `withReadOnlySqlite()` helper across `readKernelStoreFacts`, `verifyStoreFile`, `classifyStoreFile`, and migration store verification that falls back to a `PRAGMA query_only = ON` connection when `{ readOnly: true }` cannot materialize WAL journal state, and include `blocking_path: ".imm/state/kernel.sqlite"` when the store is genuinely unreadable or misbound.
