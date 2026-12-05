---
"immune-brain": patch
---

Refresh the Antigravity mirror only at release time:

- **CI**: ordinary PRs no longer run `build-antigravity-plugin.ts --check`; `verify:release` still checks the mirror and `changeset:version` still regenerates it, so the Version Packages commit is the only commit that touches `plugins/immune-brain-antigravity/`'s generated files.
- **Generator**: `build-antigravity-plugin.ts` now also rewrites its `antigravity-plugin-artifact` outputs in `docs/agents/derived-files.json`, so a release after a change that adds a runtime file passes `verify:release`.
- **Pre-release installs**: try Antigravity pre-releases from `immune-brain@next`; `main` may lag the shared sources between releases.
