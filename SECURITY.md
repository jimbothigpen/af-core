# Security Policy

## Supported Versions

| Release Line | Package Scope | Status |
| --- | --- | --- |
| `0.2.x` (`@agent-fabric/core`, `@agent-fabric/verify`, `af-template`), `0.1.x` (`@agent-fabric/models`) | Active maintenance | Supported |
| `0.1.x` (`@agent-fabric/core`, `@agent-fabric/verify`) | Legacy release line | Upgrade to `0.2.x` |

## Reporting a Vulnerability

Please report security vulnerabilities privately rather than opening a public issue:

- **GitHub Security Advisories:** [Report a vulnerability](https://github.com/jimbothigpen/af-core/security/advisories/new)
- **Email:** [jimbothigpen@gmail.com](mailto:jimbothigpen@gmail.com)

Include:
1. Affected package(s) and version(s).
2. A clear description of the vulnerability and potential impact.
3. Minimal reproduction steps or a proof-of-concept test case.

We aim to acknowledge reports within 72 hours and provide a remediation plan or patch release for confirmed issues in the supported release line.

## Public Repository Hygiene

This repository must never contain credentials, API tokens, internal hostnames, private IP addresses, or personal paths. Automated checks via `af-verify --only scrub` enforce this policy before merge and release.
