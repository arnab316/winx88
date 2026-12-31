# FirePay — deposits and payouts

Ported from the sister deployment. Two independent halves that happen to share
one HTTP client and one webhook URL.

## Environment

Nothing works until these are in `.env`. Keys live there only, never in Git.

| Variable | What it is | Default |
|---|---|---|
| `FIREPAY_API_KEY` | Bearer API key. **Required** — without it `configured` is false and every call answers 424 instead of pretending. | — |
| `FIREPAY_API_BASE` | API root. | `https://firepay.online/v1` |
| `FIREPAY_CALLBACK_BASE` | Where FirePay calls **us**, server to server. The **API** host. | falls back to `APP_BASE_URL` |
| `PLAYER_BASE_URL` | Where FirePay sends the **player's browser** back to. The **site** host. | — (logs a warning and falls back to the API host, which serves no pages) |
| `FIREPAY_CHANNEL` | `cashout` or `personal`, for deposits only. | `cashout` |

`FIREPAY_CALLBACK_BASE` and `PLAYER_BASE_URL` are two different hosts on
purpose. Conflating them is how the sister deployment once sent players to an
API domain that serves no pages.

## Before it can take money

1. Run migrations `2490000000000` (deposits) and `2500000000000` (payouts).
   Both are also ensured at boot, but the gateway row is not — that only comes
   from the migration.
2. Check the gateway row exists: `SELECT * FROM payment_gateways WHERE name = 'FirePay'`.
   `FirepayService` resolves its own gateway id **by this exact name**, so
   renaming the row breaks deposits.
3. Deposits are ON per wallet by default (a wallet with no row counts as on).
   **Payouts are OFF** per wallet until an admin switches one on in the admin
   panel — real money leaves the building through that switch.

## The rule that shapes everything

FirePay does not sign its webhooks. There is no HMAC, no secret and no
signature header anywhere in their specification, so an unauthenticated POST
claiming `deposit.approved` is indistinguishable from a forgery.

So the body is never believed. It is used for exactly one thing: working out
*which* deposit or payout to go and ask about. The answer comes from
`GET /v1/deposits/:id` or `GET /v1/withdrawals/:id`, authenticated with our API
key over TLS, and that is what decides whether money moves. A forged webhook
costs one outbound API call and nothing else.

Every arriving webhook is recorded in `firepay_webhook_events` first — an audit
trail, never an authority.

## Statuses

A payout is `PROCESSING` from the moment it is handed to a gateway until that
gateway's authenticated answer arrives. The player's money stays locked
throughout, and the row is committed as `PROCESSING` **before** FirePay is
called, so a second click, a second admin or a retry can never send it twice.

Anything that treats `PENDING` as the only open withdrawal state has to include
`PROCESSING` too. `requestWithdrawal`'s one-at-a-time guard already does.

## Reconcilers

- Deposits: `POST /firepay/admin/reconcile`, run by an admin when something looks stuck.
- Payouts: a cron every 2 minutes, plus `POST /firepay/admin/withdrawals/reconcile`.

A payout stuck `PROCESSING` with no FirePay id is the one case a human must
decide: `POST /firepay/admin/withdrawals/:id/resolve` with `MARK_PAID` or
`REFUND`. `REFUND` is refused when FirePay gave us an id, because then FirePay's
own answer decides and refunding would risk paying twice.
