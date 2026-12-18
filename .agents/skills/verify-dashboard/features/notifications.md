# Notification drawer

Users can inspect alerts and mark individual messages or all messages read.

## Sub-features

- `notifications-open` — unread badge and message contents.
- `notifications-read` — individual and bulk read actions.

## How to get to it (user POV)

Open the notification button on the global navigation bar.

## Driving it with Testing Library

Preconditions: two unread fixture messages including a BTC alert.

- **Open and mark read.** Run `CI=true npm run test:client -- --runTestsByPath src/components/__tests__/NotificationCenter.test.jsx -t 'shows Telegram notification content and supports read actions'`. Opening 打开通知中心，2 条未读 reveals 高质量进场期初期 and 场外：1080. Marking that message read requests ID 7; 全部已读 requests bulk read once.

## Gotchas

Only the service calls are asserted for mutations. No stored read state or Telegram delivery is verified.
