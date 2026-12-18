# Crypto Metrics Dashboard

`src/` is the React client. `server/` holds the Express API, SQLite models,
migrations and tests. `telegram-bot/` sends notifications. `scripts/` contains
local launchers and packaging tools.

## Protect user data

- Access `database.sqlite`, `database.sqlite-*`, `backups/`, `outputs/` and
  `logs/` only when the original request requires it. Use disposable test data.
- Get explicit authorization before destructive operations, production changes,
  publishing tickets or sending real notifications. Never include secrets in evidence.

## Choose the smallest safe workflow

1. **Local** — For a small reversible fix, implement directly and check the affected path.
2. **Feature** — For business rules, API/UI changes or substantial refactors, define
   acceptance cases, test regressions and get independent read-only review.
3. **High risk** — For migrations, auth, money, privacy or multi-session work,
   also record dependencies, ownership, rollback and handoff. Verify the integrated
   result, not just individual tasks.

One owner integrates and reports results. Keep one writer per shared file or
contract. Use the current runtime's capabilities; no specific model, role name
or orchestrator is required. Ask before switching runtimes.

## Verify and report

- UI: `npm run test:client -- --runTestsByPath <test-file>`; see
  `.agents/skills/verify-dashboard/SKILL.md` for repeatable component checks.
- Server: `env -u DB_STORAGE npm run test:server` (temporary SQLite by default).
- Client build: `npm run build` when bundling or integration is affected.

Review the actual candidate including new files. Fix findings and repeat affected
checks and review after changes. If required review is unavailable or inconclusive,
report the gap, not a pass. Include commands, observed results and remaining risks;
keep implementation, verification, merge and release distinct.
