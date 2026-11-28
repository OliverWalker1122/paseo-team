# Security Policy

## Supported versions

Only the latest release on `main` receives security fixes.

## Reporting a vulnerability

Please do not open a public issue for security problems.

Report it privately through [GitHub Security Advisories](https://github.com/OliverWalker1122/paseo-team/security/advisories/new). Include:

- what an attacker could do and under which conditions
- steps or a proof of concept to reproduce it
- the Paseo version and provider involved

You can expect an acknowledgement within 7 days. Once a fix is ready, we will publish an advisory and credit you unless you prefer to stay anonymous.

## Scope

Of particular interest:

- credentials, tokens, or `.env` contents leaking into cross-provider handoff transcripts or logs
- config loading or saving escaping the intended config path (for example via symlinks)
- permission hook bypasses allowing unintended auto-approval of non-orchestration tools or superseded sessions
