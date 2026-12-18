---
name: verify-dashboard
description: Verify Crypto Metrics Dashboard React behavior for the OTC table, chart intervals and notification drawer using focused Jest and Testing Library checks. Use after related UI changes, not as a live integration test.
---

# Verify Dashboard

## Launch

From the project root with client dependencies installed, read [the feature map](features/README.md). Each drive starts Jest in a fresh process and mounts the real component in jsdom with fixtures. No running dashboard, database, login or bot is needed. Do not start the local launcher for these checks.

## Doctor

Run before driving; require exit 0 and the expected checkout and dependency versions. If dependencies are missing, report the prerequisite rather than using a shared app.

```sh
git rev-parse HEAD && node -v && npm -v && node -e "for (const m of ['react','react-scripts','@testing-library/react','jest']) console.log(m, require(m+'/package.json').version)"
```

## Drive

Run the command in the relevant feature file or run all three suites together. For a retained transcript use Bash:

```bash
set -o pipefail
proof=$(mktemp -d "${TMPDIR:-/tmp}/verify-dashboard.XXXXXX") || exit 1
printf 'Evidence: %s\n' "$proof"
CI=true npm run test:client -- --verbose --runTestsByPath src/components/__tests__/{OtcIndexTable,OtcCycleChart,NotificationCenter}.test.jsx 2>&1 | tee "$proof/client.txt"
```

## Evidence

Record the candidate, command, exit status, test names, counts and transcript path. Require exit 0 **and** a passing named case for each claimed action. Do not count absent or skipped cases. Report the action and observed assertion from the feature map. The service calls and chart renderer are mocked where noted; this does not prove browser layout, backend persistence, market data or delivery. Verify those separately when affected.

## Cleanup

Jest unmounts the components and exits after each command, including failed runs. Check that the process returned and `test -s "$proof/client.txt"` succeeds after the combined run. Retain the transcript; no ports or shared app processes need cleanup.
