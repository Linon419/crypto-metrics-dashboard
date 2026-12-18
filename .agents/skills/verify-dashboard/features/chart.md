# Cycle chart

Switching timeframes must keep the newest price visible even if the previous response arrives late.

## Sub-features

- `chart-interval` — interval selection and stale response handling.

## How to get to it (user POV)

On /dashboard choose BTC from a coin card or the OTC table, then 新版图 → 1h.

## Driving it with Testing Library

Preconditions: the BTC fixture holds the initial 4h response until the 1h response arrives.

- **Select 1h.** Run `CI=true npm run test:client -- --runTestsByPath src/components/__tests__/OtcCycleChart.test.jsx -t 'keeps the newest interval result when an older request resolves last'`. Expect Close 205.00 both before and after the delayed 4h response.

## Gotchas

The chart library and data services are mocked. This does not exercise either navigation path or canvas painting.
