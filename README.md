# okx-candle-feed

Posts OKX 4h candles to the trading bot every five minutes, from a GitHub Actions
runner, because OKX refuses the bot's own address on the candle endpoints.

Nothing here trades, sizes, cancels or holds keys. It reads eight public candle
series and posts them. The bot decides everything else.

## How it authenticates

No secret. The job asks GitHub for a signed OIDC token (`permissions: id-token: write`)
and sends it with each post. The bot verifies GitHub's signature, that the token
names this repository, and that it came from `refs/heads/main`. Anything else is
refused. Nothing needs to be pasted into two places and nothing can leak.

## Setup

1. Add `.github/workflows/feed.yml` (the file is handed over separately, because the
   API token used to create this repo cannot write workflow files).
2. Actions, `candle-feed`, Run workflow, once, to see a green run.
3. After that the five-minute schedule keeps it going. Nothing else to do.

## Why the schedule can be late and it does not matter

GitHub's cron has a five-minute floor and runs can start late or be skipped under
load. The feed does not depend on punctuality: the bot ignores feed data older than
60 minutes, so any run inside the hour keeps every 4h close covered. That is why this
is a continuous feed instead of six jobs aimed at the closes.

## Keeping it enabled

GitHub disables scheduled workflows after 60 days without repository activity. The
last step writes today's date to `heartbeat.txt` once a day and commits it, which is
activity, so the schedule stays on. If it is ever disabled anyway, GitHub emails the
owner and one tap re-enables it; the bot keeps working meanwhile by calling OKX
directly.

## Running it by hand

```
node feed.js --probe     # where this runner is, and whether OKX answers it
node feed.js             # post every pinned pair once
node feed.js --pair BTC-USDT-SWAP
```
