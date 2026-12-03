---
"immune-brain": minor
---

Run Authority Review and findings Verification on Herdr.app and a local herdr-core, not only inside Herdr TUI (Spec `review-transport-herdr-core`):

- **Transport selection**: inside Herdr (`HERDR_ENV=1` with `HERDR_WORKSPACE_ID`) the review session still runs on `herdr` with unchanged commands and no probe. Otherwise one bounded `imm-kernel session probe --provider herdr-core` admits a local core and the session runs on `herdr-core`. With neither, preparation fails closed with `review_transport_unavailable`, naming both transports. No configuration key is added.
- **Herdr.app placement**: when the Parent's terminal (`HC_TERMINAL_ID`) carries a `herdr.space` label, the herdr-core adapter copies that one label onto the session's `hc run`, so Herdr.app shows the Review as a new tab in the Parent's space. Without it, nothing is placed and `hc attach <address>` stays the viewer hint.
- **Host PATH**: the herdr-core adapter starts the Host with the Parent's `PATH`, so a Review in Herdr.app finds the same tools (for example the `node` behind the Immune-Brain MCP server) as one in Herdr TUI.
- **Admission**: the `authority` role is admitted on `herdr-core`, accepting the #495 dialog gap (a trust or sign-in dialog keeps `entry_submitted: false` and the round stays open for the user).
