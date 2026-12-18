# OTC table

Users can reduce a long list to a page of ten coins.

## Sub-features

- `table-page` — page size and displayed range.

## How to get to it (user POV)

On /dashboard, scroll below the liquidity chart to 场外指数表 and open the page size selector.

## Driving it with Testing Library

Preconditions: desktop table with 25 fixture coins.

- **Choose 10 条/页.** Run `CI=true npm run test:client -- --runTestsByPath src/components/__tests__/OtcIndexTable.test.jsx -t 'can switch from showing all back to paged rows'`. Expect 第 1-10 条，共 25 条 and 11 rows including the header.

## Gotchas

The fixture mounts the table directly, not the mobile layout or live data feed.
