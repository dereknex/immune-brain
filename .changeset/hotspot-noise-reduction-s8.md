---
"immune-brain": patch
---

Split the Kernel authority store `runtime/kernel/storage.ts` into a facade plus `storage_core.ts`, `storage_commit.ts` and `storage_reconcile.ts`, each under 1,000 lines. The facade re-exports the same 37 runtime exports and every exported type, so importers and behavior are unchanged.
