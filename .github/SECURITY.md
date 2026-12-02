# Security Policy

## Supported Versions

Security fixes target the active **Immune-Brain** `v12` (`11.x` package / `v12` runtime line) release on `main` and `stable`. Earlier major versions and retired v3/batch runtimes are unsupported.

| Version | Supported |
| ------- | --------- |
| `v12` (`main` / latest `11.x`) | :white_check_mark: |
| `< v12` (legacy v3 / retired batch runtime) | :x: |

## Reporting a Vulnerability

Do **not** open a public GitHub Issue for security vulnerabilities, credential leaks, or Kernel authority bypasses.

1. Report privately via GitHub Security Advisories for `dereknex/immune-brain`:
   `https://github.com/dereknex/immune-brain/security/advisories/new`
2. Include the affected file paths, reproduction steps or failing assertion, potential security/authority boundary impact, and any tested mitigation.
3. Initial acknowledgment is provided within **3 business days**, with severity triage and a remediation timeline once the issue is reproduced.
