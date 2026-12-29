# Private temp-mail — ottstream.my.id

Private temp-mail for temporary signups, running entirely on Cloudflare
(no VPS, not open to the public).

## How it works

- Cloudflare Email Routing catch-all sends all mail for
  `*@ottstream.my.id` to the Worker `private-temp-mail`.
- The Worker parses MIME, extracts OTP codes and links, and stores mail
  in D1 (`private-temp-mail`) with a 1-hour expiry.
- Inbox UI: https://inbox.ottstream.my.id/
  - **Open Inbox** — email address + one shared read token (all inboxes).
  - **Create Inbox** — separate create token, entered only in the page,
    never in the URL. Generated addresses are English/Hindu
    `first_last` names, reserved in D1 to avoid repeats.
  - No auto-creation on load/refresh.
  - The mailbox is shown first at the top of the page; the read/create
    token inputs and open/create controls are at the bottom. The most
    recent message is auto-selected whenever new mail arrives, so the
    Copy OTP button always shows the latest OTP. On mobile the selected
    message (with Copy OTP) is shown above the inbox list.

## ntfy forwarding

Mail for specific predefined addresses is also published to an ntfy topic.
Both the ntfy endpoint and the address list live in
[`src/ntfy-config.js`](src/ntfy-config.js) — edit that file and redeploy
to change them. Forwarded notifications include To / From / Subject /
OTP / body preview / first link. Mail to unlisted addresses is never
forwarded, and an ntfy failure never affects mail storage.

If the ntfy instance requires auth, set an `NTFY_TOKEN` secret on the
Worker (never commit it).

## Files

- `src/worker.js` — email handler + API + UI (single Worker)
- `src/ntfy-config.js` — ntfy endpoint + forwarded addresses
- `schema.sql` — D1 schema
- `wrangler.toml.example` — config template

## Deploy notes

- Worker secrets: `CREATE_TOKEN`, `READ_TOKEN` (set via Cloudflare,
  never committed). Deploying with `keep_bindings: ["secret_text"]`
  preserves existing secrets.
- D1 binding name must be `DB`.
- Email Routing catch-all rule must point to this Worker.
