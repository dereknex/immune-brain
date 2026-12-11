---
"immune-brain": patch
---

Storage layout inspection no longer blocks on unrecognized top-level `.imm/state` entries: they are listed in `unrecognized_paths` and surface as Pi warnings, while Kernel-owned or known entries still fail closed with a `blocking_path` and a recovery that never advises moving Kernel state. The serial Initiative untracked-TaskIntent refusal now checks only Slices the run reaches, so a critical stop reports first, and the Pi `enroll` halted result keeps its own recovery per `halt_reason`.
