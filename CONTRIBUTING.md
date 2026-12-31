# Contributing Guide

Thank you for considering a contribution to this project.

## Principles

- **Zero build step & zero runtime dependencies:** Everything deployed to Cloudflare Pages lives inside `public/` and must run directly in modern browsers and the Pages Worker runtime without a bundler.
- **Privacy and secret hygiene:** Never include real API keys, tokens, passwords, `.env` files, personal email addresses, local filesystem paths, private domains/IPs, or large audio captures (`*.wav`) in commits, tests, or issues.
- **Preserve compatibility:** Avoid renaming DOM IDs, CSS class hooks, or `/api/*` JSON fields in `public/` without checking and updating the corresponding tests in `direct_lab/`.

## Local Verification

Before submitting a pull request, ensure Node.js 20+ and Python 3.12+ are available, then run:

```bash
# Syntax checks for public/*.js, admin.html inline scripts, and scripts/pack.py
npm run check

# All 4 automated test suites (DSP, regression, multi-role, worker security)
npm test

# Build and verify dist/deploy.zip integrity (ignored by .gitignore)
npm run pack
```

## Pull Request Checklist

- [ ] No real API keys, access codes, personal metadata, or private proxy URLs anywhere in the diff.
- [ ] No `*.wav`, `*.zip`, `dist/`, `__pycache__/`, or temporary scratch files staged for commit.
- [ ] `npm run check`, `npm test`, and `npm run pack` all pass locally.
- [ ] User-facing documentation (`README.md`, `DEPLOY.md`) is updated if behavior, env vars, or options change.
- [ ] Commit messages and PR description clearly explain **what** changed and **why**.

## Security Reports

Do not file public issues for security vulnerabilities. Follow [SECURITY.md](SECURITY.md) instead.
