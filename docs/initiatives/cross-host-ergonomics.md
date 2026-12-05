# Cross-Host Ergonomics and Generic Product Hardening

Initiative resolving cross-host ergonomics, packaging, MCP schema/runtime, Enrollment diagnostics, supervised session stability, QA timeout classification, and long-run Review/Initiative continuity in a host-neutral, repository-generic way. Spec: [docs/specs/cross-host-ergonomics.spec.md](../specs/cross-host-ergonomics.spec.md). S3 is `critical` and is driven individually; S1, S2, S4, and S5 are `material`.

## S1: packaged plugin paths are install-safe and imm-kernel intent author supports --from, fail-fast stdin, and subcommand --help
Tasks:
- cross-host-ergonomics-s1-packaged-paths-and-cli

## S2: MCP and CLI wrappers resolve runtime PATH, status supports omitted task_id and top-level stale-bundle blocking, and MCP schemas are complete and compact
Blocked by: cross-host-ergonomics-s1-packaged-paths-and-cli
Tasks:
- cross-host-ergonomics-s2-mcp-runtime-and-schema

## S3: Enrollment separates staged vs in-scope dirt, reports generic upstream-ahead and pre-gate wait notices, pre-projects risk-floor presence, and updates this repo's qa-baseline
Blocked by: cross-host-ergonomics-s2-mcp-runtime-and-schema
Tasks:
- cross-host-ergonomics-s3-enrollment-clean-diagnostics

## S4: supervised sessions wait before prompt and kill reliably on stop without blind resend, and QA classifies timeouts separately with a 180s shorthand default
Tasks:
- cross-host-ergonomics-s4-session-and-qa-timeout

## S5: Review briefs group declared derived files for bundle proof and upfront-confirmed serial Initiatives survive runtime reload
Blocked by: cross-host-ergonomics-s2-mcp-runtime-and-schema, cross-host-ergonomics-s3-enrollment-clean-diagnostics, cross-host-ergonomics-s4-session-and-qa-timeout
Tasks:
- cross-host-ergonomics-s5-review-brief-and-serial-continuity
