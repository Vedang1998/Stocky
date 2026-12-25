# ProPo morning check

For Vee. Five minutes a day, once the first store has installed ProPo. If all five points look right, you are done.

| | Where | All is well when |
|---|---|---|
| 1 | ProPo in the test store, Home | It opens in a few seconds, and "Shopify sync" shows Products and Inventory levels synced within about a day |
| 2 | [Railway](https://railway.com/dashboard), project ProPo | `web`, `worker`, `Postgres` and `Redis` are green. `release` is not running, which is normal |
| 3 | `worker`, Logs | There are new lines today, and a search for `Nightly catalog sync:` and for `Nightly order reconcile:` each finds a line from the last 24 hours |
| 4 | `worker`, Logs, search `failed:` | Nothing, or a few different lines. Not one store again and again, and not page after page |
| 5 | `Postgres`, Metrics | Disk is below 70% of its size (35 of 50 GB) |

Then read support@. Until ProPo warns us by itself, a merchant's e-mail can be the first sign.

## When something is not right

| What you see | What it means | Do this first |
|---|---|---|
| `worker` is red | Pages open, but stock and orders stay as they were. Nothing is lost, the changes wait | Press Restart. Changes come in within a minute |
| `worker` is green, but has no new line for an hour while stores are selling | It hangs. Same effect, and it does not restart by itself | Restart `worker` |
| `worker` log is full of `ECONNREFUSED` | It cannot reach Redis, which hands out the work | Restart `Redis` and wait six minutes |
| "ProPo couldn't load this page", or `Can't reach database server` in a log | The database is away and no page works | Look at [Railway's status](https://status.railway.com). If that is green, restart `Postgres`, then `worker` if it is red |
| `No space left on device`, or disk above 70% | When the disk is full, saves and all changes from Shopify fail | Make the `Postgres` volume larger (Resize). It can grow, never shrink. ProPo goes on by itself |
| `failed:` for one store, "no longer renews the access token" | Shopify refuses that store. Others are fine | Wait a day. If it stays, ask the merchant to open ProPo once |
| `failed:` for all stores, with 403 | Shopify refuses ProPo itself | Change nothing. Tell Claude at once |
| `failed:` for all stores, with 429 or 5xx | Trouble at Shopify | Look at [Shopify's status](https://www.shopifystatus.com). ProPo keeps trying for about four hours |
| No `Nightly` line in 24 hours | The night read was missed, so lost messages are not made good | Restart `worker`. It catches up by itself |
| `Unfinished stock changes at` a store | A receipt, count or transfer stopped half-way and waits for a person | Ask the merchant to open that document and finish it |
| Home says "The last sync did not finish" | About 20 tries failed in a row | Press Sync catalog. If it fails again, tell Claude the time |

## Always

- Restart is safe. A job that was running starts again or goes on.
- Do not press Remove, Redeploy or Rollback, and never delete a volume or backup. Ask Claude first.
- If a restart has not helped after ten minutes, tell Claude what you saw and when, with a picture. Never put store names or log lines on GitHub, it is public.
- A merchant who says ProPo wrote wrong stock comes before everything on this page.

*Tried on a local copy on 25 December 2026, not on Railway. It counts on pull requests 491, 505 and 521 being live.*
