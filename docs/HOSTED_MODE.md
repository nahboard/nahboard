# Hosted Mode Configuration

By default, Nahboard runs in ungated MIT self-hosted mode (`HOSTED_MODE` unset or `false`). Enable optional multi-tenant hosted features by setting `HOSTED_MODE=true` along with the environment variables below.

---

## Core Environment Variables

| Variable                 | Required | Description                                                                                                      |
| :----------------------- | :------- | :--------------------------------------------------------------------------------------------------------------- |
| `HOSTED_MODE`            | Yes      | Set to `true` to enable OAuth requirement, plan entitlements, SSRF checks, and adaptive poll headers.            |
| `APP_BASE_URL`           | Yes      | Canonical public origin (e.g. `https://cloud.example.com`) used for OAuth callbacks, device login, and Stripe.   |
| `HOSTED_SIGNUPS_ENABLED` | No       | Set to `false` to pause new signups and logins (`503`). Defaults to enabled.                                     |
| `HOSTED_UPLOADS_ENABLED` | No       | Set to `false` to pause blob uploads (`503`). Defaults to enabled.                                               |
| `SIGNUP_CODE`            | No       | If set, allows `POST /api/signup` with a matching code. When unset in hosted mode, anonymous signup is disabled. |

---

For Workers, set `HOSTED_MODE=true` in the build environment and supply provider secrets separately. Set `WORKER_DOMAINS` (comma-separated, e.g. `app.example.com`) to bind custom domains during `cf deploy`. Hosted notifiers require public HTTPS targets and reject redirects. Self-hosted deployments may use private endpoints.

## OAuth & Magic-Link Auth

| Provider       | Env Variables                                                                                                                                                          | Callback URL                                 |
| :------------- | :--------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :------------------------------------------- |
| **GitHub**     | `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET`                                                                                                                             | `${APP_BASE_URL}/api/auth/github/callback`   |
| **Google**     | `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`                                                                                                                             | `${APP_BASE_URL}/api/auth/google/callback`   |
| **Magic Link** | `CF_EMAIL_SENDING=true` + `EMAIL_FROM` _(Cloudflare Email Service `send_email` binding)_, `RESEND_API_KEY`, or `EMAIL_WEBHOOK_URL` (+ optional `EMAIL_WEBHOOK_SECRET`) | `${APP_BASE_URL}/api/auth/magic-link/verify` |
| **Turnstile**  | `TURNSTILE_SITE_KEY`, `TURNSTILE_SECRET_KEY`, `TURNSTILE_HOSTNAMES` _(optional bot check on magic-link)_                                                               | Server-side Siteverify                       |

The RFC 8628 CLI device authorization flow (`nahboard login`) uses `/api/auth/device/code`, `/api/auth/device/approve`, `/api/auth/device/token`, and the browser verification page at `/device`. Hosted login requires HTTPS outside localhost. Wait at least five seconds between pending device polls. Match the user code before approving. Open magic links in the browser that requested them.

---

## Object Storage (R2 / S3) & Presigning

- On Cloudflare Workers, set `R2_BUCKET_NAME` in the deploy environment to bind `BLOBS` in `cloudflare.config.ts`.
- To enable direct presigned PUT/GET URLs (`/api/orgs/:orgRef/blobs/presign` and `/presign-get/:key`), also configure S3-compatible credentials: `S3_ENDPOINT`, `S3_BUCKET`, `S3_REGION`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`, and optionally `S3_FORCE_PATH_STYLE`.
- PUT the exact reserved size using all returned headers, including `If-None-Match: *`. Confirm with the same user, key and size within 15 minutes. The storage provider must enforce conditional writes and signed lengths.
- Deletion removes access immediately. Old versions, expired reservations and failed storage deletes are collected on later writes to the org, after any signed PUT expires.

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

Webhook payloads are verified with HMAC-SHA256 (`Stripe-Signature`) and deduplicated in `stripe_webhook_events`. Only subscription events with configured base prices and active or trialing status grant a paid plan. New subscriptions must carry the server-issued checkout reference.

---

## Database Sharding

The API currently uses the primary DB. The shard column and resolver are preparatory only. Keep organizations on `primary`.

Exports include retained entries, the caller’s own ping conversations and a blob manifest.

---

## API Endpoints Added for Hosted Mode

- **Auth:** `GET /api/auth/providers`, `POST /api/auth/logout`, `GET /api/auth/{github,google}/{start,callback}`, `POST /api/auth/magic-link`, `GET /api/auth/magic-link/verify`, `POST /api/auth/device/{code,approve,token}`, `GET /device`, `GET /join/:code`
- **Org Management:** `GET /api/orgs/:orgRef/usage`, `GET /api/orgs/:orgRef/export`, `GET /api/orgs/:orgRef/audit`, `PATCH/DELETE /api/orgs/:orgRef/members/:userId`
- **Blobs:** `GET /api/orgs/:orgRef/blobs`, `POST /api/orgs/:orgRef/blobs/{presign,confirm}`, `GET /api/orgs/:orgRef/blobs/presign-get/:key`
- **Billing:** `GET /api/orgs/:orgRef/billing`, `POST /api/orgs/:orgRef/billing/{checkout,portal}`, `POST /api/webhooks/stripe`
