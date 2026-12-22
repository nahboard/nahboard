# Hosted Mode Configuration

By default, Nahboard runs in ungated MIT self-hosted mode (`HOSTED_MODE` unset or `false`). Enable optional multi-tenant hosted features by setting `HOSTED_MODE=true` along with the environment variables below.

---

## Core Environment Variables

| Variable                      | Required | Description                                                                                                      |
| :---------------------------- | :------- | :--------------------------------------------------------------------------------------------------------------- |
| `HOSTED_MODE`                 | Yes      | Set to `true` to enable OAuth requirement, plan entitlements, SSRF checks, and adaptive poll headers.            |
| `APP_BASE_URL`                | Yes      | Canonical public origin (e.g. `https://cloud.example.com`) used for OAuth callbacks, device login, and Stripe.   |
| `HOSTED_SIGNUPS_ENABLED`      | No       | Set to `false` to pause new signups and logins (`503`). Defaults to enabled.                                     |
| `HOSTED_UPLOADS_ENABLED`      | No       | Set to `false` to pause blob uploads (`503`). Defaults to enabled.                                               |
| `ALLOW_PRIVATE_NOTIFIER_URLS` | No       | Defaults to `false` in hosted mode (requires `https://` and blocks loopback, RFC1918, and link-local hosts).     |
| `SIGNUP_CODE`                 | No       | If set, allows `POST /api/signup` with a matching code. When unset in hosted mode, anonymous signup is disabled. |

---

## OAuth & Magic-Link Auth

| Provider       | Env Variables                                                                               | Callback URL                                 |
| :------------- | :------------------------------------------------------------------------------------------ | :------------------------------------------- |
| **GitHub**     | `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET`                                                  | `${APP_BASE_URL}/api/auth/github/callback`   |
| **Google**     | `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`                                                  | `${APP_BASE_URL}/api/auth/google/callback`   |
| **Magic Link** | `RESEND_API_KEY`, `EMAIL_FROM` _(or `EMAIL_WEBHOOK_URL` + optional `EMAIL_WEBHOOK_SECRET`)_ | `${APP_BASE_URL}/api/auth/magic-link/verify` |

The RFC 8628 CLI device authorization flow (`nahboard login`) uses `/api/auth/device/code`, `/api/auth/device/approve`, `/api/auth/device/token`, and the browser verification page at `/device`.

---

## Object Storage (R2 / S3) & Presigning

- On Cloudflare Workers, set `R2_BUCKET_NAME` in the deploy environment to bind `BLOBS` in `cloudflare.config.ts`.
- To enable direct presigned PUT/GET URLs (`/api/orgs/:orgRef/blobs/presign` and `/presign-get/:key`), also configure S3-compatible credentials: `S3_ENDPOINT`, `S3_BUCKET`, `S3_REGION`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`, and optionally `S3_FORCE_PATH_STYLE`.
- Active object metadata is tracked in the `blobs` table; delete operations soft-delete metadata immediately.

---

## Stripe Billing & Webhooks

Configure the Stripe webhook endpoint at `${APP_BASE_URL}/api/webhooks/stripe` for these events:

- `checkout.session.completed`
- `customer.subscription.created`
- `customer.subscription.updated`
- `customer.subscription.deleted`
- `invoice.payment_failed`

Required/optional env variables:

- `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`
- `STRIPE_PRICE_PRO_MONTHLY`, `STRIPE_PRICE_PRO_YEARLY`
- `STRIPE_PRICE_TEAM_MONTHLY`, `STRIPE_PRICE_TEAM_YEARLY`
- `STRIPE_PRICE_TEAM_SEAT_MONTHLY` (optional per-seat add-on)
- `STRIPE_PRICE_STORAGE_50GB` (optional storage add-on)

Webhook payloads are verified with HMAC-SHA256 (`Stripe-Signature`) and deduplicated in `stripe_webhook_events`.

---

## Database Sharding (Optional)

Organizations default to `shard_id = 'primary'` (the main `DB` binding). To route specific orgs to separate D1 databases, update `organizations.shard_id` and either:

- Bind `DB_SHARD_<ID>` in your Worker config, or
- Pass a `resolveOrgDb` hook to `createApp()` in `src/app.ts`.

See `src/lib/sharding.ts` for lookup semantics.

---

## API Endpoints Added for Hosted Mode

- **Auth:** `GET /api/auth/providers`, `POST /api/auth/logout`, `GET /api/auth/{github,google}/{start,callback}`, `POST /api/auth/magic-link`, `GET /api/auth/magic-link/verify`, `POST /api/auth/device/{code,approve,token}`, `GET /device`, `GET /join/:code`
- **Org Management:** `GET /api/orgs/:orgRef/usage`, `GET /api/orgs/:orgRef/export`, `GET /api/orgs/:orgRef/audit`, `PATCH/DELETE /api/orgs/:orgRef/members/:userId`
- **Blobs:** `GET /api/orgs/:orgRef/blobs`, `POST /api/orgs/:orgRef/blobs/{presign,confirm}`, `GET /api/orgs/:orgRef/blobs/presign-get/:key`
- **Billing:** `GET /api/orgs/:orgRef/billing`, `POST /api/orgs/:orgRef/billing/{checkout,portal}`, `POST /api/webhooks/stripe`
