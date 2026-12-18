# Dashboard verification map

Run the doctor in [SKILL.md](../SKILL.md) from the repository root. Each command mounts a fresh fixture. Record the action, asserted result, test name and exit code. Keep failing output and identify missing prerequisites; skipped tests and untested navigation are not passes. Update the map with the tests when user journeys change.

- [OTC table](table.md) — switch from all rows to ten per page.
- [Cycle chart](chart.md) — change intervals while a previous request is pending.
- [Notifications](notifications.md) — open the drawer and mark messages read.
- Reversal follow-up: the combined client command also covers filtering the watch pool,
  inspecting the timeline, toggling independent chart markers and plotting volume averages.
  Run `env -u DB_STORAGE npm run test:server -- reversals` for historical cutoffs,
  partial bars, gaps, failed rebounds and US sessions, then
  `env -u DB_STORAGE npm run test:server -- telegramScheduler` for silent baseline,
  retry and deduplication. These use disposable fixtures and mock delivery.
