# Hotspot and Commit-Noise Reduction

Initiative removing per-PR Antigravity mirror churn, archiving terminal planning artifacts, and splitting the six runtime modules over 1,000 lines. Spec: [docs/specs/hotspot-noise-reduction.spec.md](../specs/hotspot-noise-reduction.spec.md). S1 and S8 are `critical` and are driven individually; S2-S7 run serially after S1.

## S1: ordinary PRs no longer check or regenerate the Antigravity mirror and release-time generate refreshes its declared outputs
Tasks:
- hotspot-noise-reduction-s1-release-only-mirror

## S2: terminal plan sidecars and Specs move to archive under the retention policy
Blocked by: hotspot-noise-reduction-s1-release-only-mirror
Tasks:
- hotspot-noise-reduction-s2-archive-planning

## S3: github_issue_tracker.ts is split into files of at most 1000 lines with unchanged exports
Blocked by: hotspot-noise-reduction-s1-release-only-mirror
Tasks:
- hotspot-noise-reduction-s3-split-issue-tracker

## S4: commands/kernel.ts is split into files of at most 1000 lines with unchanged exports
Blocked by: hotspot-noise-reduction-s1-release-only-mirror
Tasks:
- hotspot-noise-reduction-s4-split-kernel-command

## S5: assurance/coordinator.ts is split into files of at most 1000 lines with unchanged exports
Blocked by: hotspot-noise-reduction-s1-release-only-mirror
Tasks:
- hotspot-noise-reduction-s5-split-coordinator

## S6: host-core/runtime.ts is split into files of at most 1000 lines with unchanged exports
Blocked by: hotspot-noise-reduction-s1-release-only-mirror
Tasks:
- hotspot-noise-reduction-s6-split-host-runtime

## S7: .pi-extension/imm-canary-work.ts is split into files of at most 1000 lines with unchanged exports
Blocked by: hotspot-noise-reduction-s1-release-only-mirror
Tasks:
- hotspot-noise-reduction-s7-split-pi-canary-work

## S8: kernel/storage.ts is split into files of at most 1000 lines with unchanged exports
Blocked by: hotspot-noise-reduction-s1-release-only-mirror
Tasks:
- hotspot-noise-reduction-s8-split-kernel-storage
