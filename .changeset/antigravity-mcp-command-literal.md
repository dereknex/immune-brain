---
"immune-brain": patch
---

Fix the Antigravity MCP server failing to load (`fork/exec ${PLUGIN_ROOT}/bin/imm-node: no such file or directory`): `agy` expands `${PLUGIN_ROOT}` only inside MCP `args`, so `mcp_config.json` now launches the fixed `/bin/sh` command with the `bin/imm-node` wrapper path as its first argument, and the artifact closure check rejects a variable in an MCP `command`.
