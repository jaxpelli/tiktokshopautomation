# TikTok Shop alerts

A small Cloudflare Worker that sends iPhone push alerts for a TikTok Shop storefront:

- **New order**: what was bought (product, variant, quantity), total, ship-by time, filament and print time.
- **Ship-by reminders**: 24 hours and 4 hours before the deadline, and when overdue.
- **Cancellations** of orders you were already alerted about.
- **Low filament**: when an order takes a spool below its threshold.
- **Reconnect reminder**: when TikTok's access to the shop is about to expire.

Alerts go through the free [ntfy](https://ntfy.sh) iPhone app for now. A home-screen stats app comes later.

## How it works

- TikTok calls `POST /webhook/tiktok` when an order changes. The Worker checks the signature, answers right away, then fetches the order's full details.
- Every 15 minutes a timer pulls recently updated orders (in case TikTok missed a webhook) and sends any due ship-by reminders.
- Everything is stored in a Cloudflare D1 database (`schema.sql`).

## Setup

1. `npm install`
2. `npx wrangler login` (free Cloudflare account)
3. `npx wrangler d1 create tiktok-shop-alerts`, then put the printed `database_id` in `wrangler.toml`
4. `npx wrangler d1 execute tiktok-shop-alerts --remote --file=schema.sql`
5. In `wrangler.toml` set `TIKTOK_APP_KEY` and `TIKTOK_AUTH_URL` (Partner Center > your app)
6. Secrets: `npx wrangler secret put TIKTOK_APP_SECRET`, `NTFY_TOPIC` (a long random name), `ADMIN_TOKEN` (a long random password)
7. `npx wrangler deploy`
8. In Partner Center set the app's redirect URL to `https://<worker>/oauth/callback` and the webhook URL to `https://<worker>/webhook/tiktok`, with Order status change, Cancellation status change and Upcoming authorization expiration events turned on
9. Open `https://<worker>/oauth/start` and authorize your shop
10. On the iPhone, install ntfy and subscribe to your `NTFY_TOPIC`. Test with:
    `curl -X POST -H "Authorization: Bearer $ADMIN_TOKEN" https://<worker>/admin/test-push`

## Materials and spools

Load the SKU-to-filament list (one row per filament a SKU uses, numbers from the Flashforge slicer):

```sh
curl -X PUT -H "Authorization: Bearer $ADMIN_TOKEN" https://<worker>/admin/materials \
  -d '[{"seller_sku":"FROG-GRN","filament":"PLA Green","grams":40,"print_minutes":90}]'
```

Set spool stock:

```sh
curl -X PUT -H "Authorization: Bearer $ADMIN_TOKEN" https://<worker>/admin/spools \
  -d '[{"filament":"PLA Green","grams_left":1000,"low_threshold_g":200}]'
```

Each new order deducts its filament once. Cancelled orders don't put it back, since the print may already be done.

Quick stats: `GET /stats` with the same header.

## Not yet verified against the live API

These come from third-party summaries of TikTok's docs and are the first things to check on the first real order:

- Webhook signature: HMAC-SHA256 keyed with the app secret over `app_key + body` (`src/tiktok.ts`, `verifyWebhook`)
- The webhook `data` carries `order_id`
- Line items are one unit each (a `quantity` field is used if present)
- `rts_sla_time` is the ship-by deadline shown in Seller Center

## Development

`npm test` (logic and signing), `npm run typecheck`, `npm run dev` (local Worker).
