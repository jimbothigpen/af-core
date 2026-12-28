# Contributing to <service>

```bash
npm ci
npm run lint
npm run typecheck
npm run icons && npm run build
npm test
npm run verify
```

- One change per pull request, with a test.
- Add a line to `CHANGELOG.md`. List each changed name as `old` -> `new`; the old name is removed.
- Never commit secrets, internal host names, private addresses or personal paths.
- Do not change `.github/workflows/ci.yml`; it is the same in every service.
- A difference from the service standard needs a very good reason and the operator's approval.
