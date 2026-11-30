# FOMO wallet alerts poller

Scheduled GitHub Actions job that checks the 8 vetted watchlist wallets and POSTs new swaps to the existing Vercel pipeline (`https://fomo-wallet-alerts.vercel.app/api/helius`). Filtering, ntfy pushes, and the paper log all stay on Vercel. This repo never holds keys, signs, or trades.

## Why this repo is public

GitHub bills Actions in whole minutes, rounded up. A run every 5 minutes is 8,640 runs/month. On a **private** repo that would use 8,640 of the 2,000 free minutes on GitHub Free, even if each run lasts 20 seconds. A `*/10` schedule would still be 4,320 minutes, also over the cap.

**Public** repos get standard GitHub-hosted minutes at no charge, so `*/5` stays free. There are **no secrets in this repository**. `HELIUS_API_KEY` and `WEBHOOK_SECRET` live only in Actions secrets. Wallet addresses in `wallets.json` are already public on-chain.

The workflow is limited to `schedule` and `workflow_dispatch` (no `pull_request` trigger) and only runs when `github.repository == 'ItsPranavC/fomo-wallet-alerts-poller'`.

## Secrets (required)

In the repo: Settings → Secrets and variables → Actions → New repository secret.

| Name | Value |
|---|---|
| `HELIUS_API_KEY` | The existing Helius key |
| `WEBHOOK_SECRET` | The same secret the Vercel app expects in the `Authorization` header |

Do not commit these. Do not paste them into issues or chat.

With GitHub CLI (from a machine that already has the values in the environment, not printed):

```bash
gh secret set HELIUS_API_KEY --repo ItsPranavC/fomo-wallet-alerts-poller
gh secret set WEBHOOK_SECRET --repo ItsPranavC/fomo-wallet-alerts-poller
```

## What each run does

1. Restores last-seen signatures from the Actions cache (lookback is 30 minutes if the cache is missing, so a cache eviction cannot replay hours of history).
2. `getSignaturesForAddress` for each wallet (1 Helius credit each).
3. Parses **new** signatures only with the Helius Enhanced Transactions API (`POST /v0/transactions`, max 100 per call, 100 credits per call). Falls back to `getTransaction` with `maxSupportedTransactionVersion: 1` if parse misses a tx.
4. POSTs the enhanced txs (buys and sells — any watched-wallet token transfer that is not pure SOL) to `/api/helius`. The fallback `getTransaction` reshape includes pre/post token balances so the Vercel app can estimate % of position sold. The Vercel app durably dedupes signatures so overlaps with a previous run cannot double-alert.
5. POSTs `/api/heartbeat` so the daily 8am CT watchdog still works.
6. Saves cursors back to the Actions cache.

Typical runtime is well under one minute (`timeout-minutes: 1`).

## Keepalive

GitHub disables scheduled workflows if the repository has no commits or other activity for 60 days. **Workflow runs alone do not count.** `.github/workflows/keepalive.yml` makes a monthly commit to `.keepalive` to reset that clock. You can also push any small commit, or run the keepalive workflow manually.

## Caveats

- GitHub cron can lag 5–15 minutes under load. The 30-minute lookback covers that.
- This is a research signal only. Trades stay manual in FOMO. Not financial advice.
