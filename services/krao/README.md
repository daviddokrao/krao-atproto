# Krao production backend

Everything Krao runs, on one host, from one image:

| Container               | What                                                                                 | Public at                            |
| ----------------------- | ------------------------------------------------------------------------------------ | ------------------------------------ |
| `pds`                   | accounts, repos, blobs (SQLite + disk in the `pds` volume)                           | `pds.<domain>`, handles `*.<domain>` |
| `appview`               | `app.bsky.*` reads: data plane + API + firehose indexing (`../bsky/krao-appview.ts`) | `api.<domain>`                       |
| `bsync`                 | mutes and private data for the AppView                                               | –                                    |
| `ozone`, `ozone-daemon` | moderation                                                                           | `mod.<domain>`                       |
| `indexer`               | wallets, tips, gates, NFTs, feeds, discovery, short links                            | `idx.<domain>`                       |
| `chat`                  | DMs and groups (`chat.bsky.*`)                                                       | `chat.<domain>`                      |
| `video`                 | video uploads and HLS                                                                | `video.<domain>`                     |
| `rewards`               | referral codes, points, KYC                                                          | `rewards.<domain>`                   |
| `push`                  | device tokens and push notifications (in place of Bluesky's courier)                 | –                                    |
| `plc-mirror`            | checked copy of plc.directory that DIDs resolve through (`deploy/plc-mirror.md`)     | –                                    |
| `backup`                | daily backups                                                                        | –                                    |
| `monitor`               | health checks and alerts (`monitor/`)                                                | `127.0.0.1:2594` on the host         |
| `postgres`              | AppView, bsync and Ozone data                                                        | –                                    |
| `caddy`                 | TLS and routing (`Caddyfile`)                                                        | ports 80/443                         |

Krao is its own network: the AppView indexes only this PDS, and nothing
talks to Bluesky's services.

## Before the first start

1. **A host.** 4 vCPU, 8 GB RAM, 160 GB disk is plenty to start; Docker
   with the compose plugin.
2. **DNS** for `<domain>`: A records for `pds`, `api`, `mod`, `idx`,
   `chat`, `video`, `rewards` and a wildcard `*` (user handles), all to the
   host. No proxying (Caddy needs to answer the ACME challenges itself).
3. **S3** (any compatible store): a _private_ bucket for gated media, and
   one for backups (preferably at another provider). If the gated media
   bucket keeps versions, add a lifecycle rule expiring noncurrent versions
   (e.g. after 30 days): deleted gated media must not live on in old
   versions.
4. **`.env`**: `cp .env.example .env` and fill it in. Keep a copy of the
   keys offline: the PLC rotation keys control everyone's DIDs.
5. **Ozone's DID**, once, on the PLC directory:

   ```bash
   docker compose build push
   docker run --rm --env-file .env krao-backend node services/krao/create-ozone-did.mjs
   ```

   Put the printed DID in `OZONE_SERVER_DID`.

## Start, update, check

```bash
docker compose up -d --build        # start, or update to the checked-out commit
docker compose ps                   # all "running"
docker compose logs -f appview      # one service's logs
curl https://idx.<domain>/_health   # firehose freshness, backlogs
```

SQLite schemas migrate themselves on start (`krao_migration` table);
Postgres ones too. Updates are `git pull` then `up -d --build`.

## After the first start

1. **Admins.** Sign up in the app with `KRAO_REWARDS_BOOTSTRAP_CODE`. Put the
   admins' DIDs in `KRAO_REWARDS_ADMIN_DIDS` / `OZONE_ADMIN_DIDS`, then
   remove the bootstrap code from `.env`, disable it in the referral admin
   screen and `docker compose up -d`.
2. **Feeds.** From a Krao account, create the `app.bsky.feed.generator`
   records `latest` and `popular` with `did: did:web:idx.<domain>` (as
   `deploy/seed-local.mjs` does for the demo). Put that account's DID in
   `KRAO_OFFICIAL_FEED_DIDS`: token pages link only its `holders-<symbol>`
   feeds.
3. **Lexicons.** Publish `lexicons/net/krao` in the same account and add
   the `_lexicon` TXT records (`deploy/dns-lexicon.md`), so OAuth clients
   can ask for `include:net.krao.authWeb3` / `authMiniApp`. Mini Apps are
   reviewed by the safety admins (`docs/krao/miniapps.md`).
4. **Moderation.** Publish the labeler record for Ozone's DID and add the
   moderators, following Ozone's own setup guide. Then add Krao's own labels
   (`labeler-labels.json`, eg `impersonation-suspect` from the indexer's
   impersonation checks):
   `docker run --rm --env-file .env -e KRAO_LABELER_PASSWORD=... krao-backend node services/krao/set-labeler-labels.mjs`.
   Admin roles beyond `.env` are granted in the app (Krao admin > Roles);
   every admin action is in its log (`net.krao.admin.getAuditLog`).
5. **The app** builds against these settings (`krao-app/.env`):

   ```
   EXPO_PUBLIC_DEFAULT_SERVICE=https://pds.<domain>
   EXPO_PUBLIC_PUBLIC_API=https://api.<domain>
   EXPO_PUBLIC_BLUESKY_PROXY_DID=did:web:api.<domain>
   EXPO_PUBLIC_CHAT_PROXY_DID=did:web:chat.<domain>
   EXPO_PUBLIC_KRAO_INDEXER_URL=https://idx.<domain>
   EXPO_PUBLIC_KRAO_GATE_DID=did:web:idx.<domain>
   EXPO_PUBLIC_KRAO_CHAT_URL=https://chat.<domain>
   EXPO_PUBLIC_KRAO_VIDEO_URL=https://video.<domain>
   EXPO_PUBLIC_KRAO_VIDEO_DID=did:web:video.<domain>
   EXPO_PUBLIC_KRAO_REWARDS_URL=https://rewards.<domain>
   EXPO_PUBLIC_KRAO_REWARDS_DID=did:web:rewards.<domain>
   EXPO_PUBLIC_KRAO_HANDLE_DOMAIN=.<domain>
   EXPO_PUBLIC_KRAO_DISCOVER_FEED=at://<feed account>/app.bsky.feed.generator/popular
   EXPO_PUBLIC_KRAO_LABELER=<Ozone handle or DID>
   ```

   and never `EXPO_PUBLIC_KRAO_DEV_WALLET`.

## Push notifications

Without keys, `push` only logs what it would send. For real pushes put in
`./secrets`:

- Android: a Firebase service account JSON for the `io.krao.app` project
  (`KRAO_PUSH_FCM_SERVICE_ACCOUNT_FILE=/secrets/fcm.json`); the app also
  needs that project's `google-services.json` at build time.
- iOS: an APNs auth key (`KRAO_PUSH_APNS_KEY_FILE=/secrets/apns.p8`, with
  `KRAO_PUSH_APNS_KEY_ID` and `KRAO_PUSH_APNS_TEAM_ID`).

The AppView hands device tokens to `push` as its courier; `push` reads the
AppView's notifications (likes, replies, follows, ...) and Krao's own events
(chat messages, tips, points, KYC), applies each person's push settings,
blocks and mutes, and sends. Pushes are in Vietnamese for accounts whose app
language is Vietnamese (the app calls `net.krao.push.setLanguage` on
`rewards`, which passes it to `push`), in English otherwise.

## Backups

`backup` runs every `KRAO_BACKUP_EVERY_HOURS` and keeps `KRAO_BACKUP_KEEP`
archives in `KRAO_BACKUP_DIR` (and in `KRAO_BACKUP_S3_BUCKET` if set). Each
archive holds every SQLite database (copied with `VACUUM INTO`, then
`integrity_check`), a `pg_dump`, and the PDS blobs and videos. A backup that
fails a check is thrown away and the older ones kept. Gated media in S3 is
not in it: use the bucket's versioning, with the expiry rule above.

One now: `docker compose run --rm backup node services/krao/backup.mjs`

**Restore** into empty volumes:

```bash
docker compose down
docker volume rm krao_pds krao_indexer krao_chat krao_video krao_rewards krao_push krao_postgres
docker compose up -d postgres
docker compose run --rm backup node services/krao/restore.mjs /backups/krao-backup-<time>.tar
docker compose up -d
```

## Monitoring

`monitor` (`monitor/monitor.mjs`, same image) checks every minute:

- the health endpoint of `pds`, `appview`, `ozone`, `bsync`, `indexer`,
  `chat`, `video`, `rewards` and `push`. **`rewards` down is urgent:**
  sign-up (referral codes) and phone verification fail closed, so nobody
  can sign up, post or chat;
- the PLC mirror's lag behind plc.directory
  (`KRAO_MONITOR_PLC_MIRROR_MAX_LAG_SEC`) and operations it refused;
- the indexer's firehose freshness (no event for
  `KRAO_MONITOR_FIREHOSE_MAX_AGE_SEC`; a quiet network looks the same) and
  its failed events;
- disk use of every data volume (`KRAO_MONITOR_DISK_MAX_PERCENT`);
- the age of the newest backup archive (`KRAO_MONITOR_BACKUP_MAX_AGE_HOURS`).

A check alerts after two failed rounds in a row, once, then every
`KRAO_ALERT_REPEAT_HOURS` while it stays down, and once more when it
recovers. Alerts go to `KRAO_ALERT_WEBHOOK_URL` as JSON
(`{source, domain, text, events: [{check, status, detail}]}`), or as a
Telegram message with `KRAO_ALERT_FORMAT=telegram` (URL
`https://api.telegram.org/bot<token>/sendMessage`,
`KRAO_ALERT_TELEGRAM_CHAT_ID`). Without a URL they are only in
`docker compose logs monitor`. A webhook that fails gets the alert again on
the next round.

```bash
curl -s http://127.0.0.1:2594/status   # every check, from the host
node --test services/krao/monitor/monitor.test.mjs
```

The monitor runs on the host it watches: also point an outside uptime check
at `https://pds.<domain>/xrpc/_health`.

**When an alert comes:**

- **A service is down:** `docker compose ps`, then
  `docker compose logs --tail 200 <service>`; `docker compose up -d
<service>` restarts it. Video jobs survive a restart (they are in
  `video`'s `jobs.sqlite`); so do chat, rewards and push data.
- **Indexer failed events:** the error of each is in the `failed_event`
  table of `indexer.sqlite` (often an RPC that was down while a smart wallet
  link was checked). Once the cause is fixed, a safety admin
  (`KRAO_SAFETY_ADMIN_DIDS`) calls `net.krao.indexer.admin.replayFailedEvents`
  (service auth for `did:web:idx.<domain>`): it indexes them again from the
  PDS and returns `{replayed, failed, remaining}`.
- **Indexer firehose silent:** compare with recent posts; if the network is
  busy, restart `indexer` (it resumes from its cursor).
- **Disk:** `docker system df`; old images (`docker image prune`), backups
  in `KRAO_BACKUP_DIR`, then more disk.
- **Backup too old:** `docker compose logs backup`; run one by hand (see
  Backups).

## AI hashtag categories

The indexer sorts hashtags into categories (crypto, DeFi, NFT, news, tech,
entertainment, sports, lifestyle, community, spam, other) so that apps can
browse by category and trending can hide spam hashtags. It is off until
`KRAO_AI_PROVIDER=anthropic` and `ANTHROPIC_API_KEY` are set (see `.env`).

- Every `KRAO_AI_TAG_INTERVAL_MS` (10 minutes) it takes the week's top
  `KRAO_AI_TAG_TRENDING_TOP` hashtags and those in at least
  `KRAO_AI_TAG_MIN_POSTS` posts, that have no category (or an AI category
  older than 30 days), and sends them in batches of 50 with up to 3 public
  sample posts each. Samples have no author, mention, link, wallet or phone
  number, and gated posts are never sampled. **This sends data to Anthropic
  (USA):** have the data transfer assessment and the privacy policy ready
  before turning it on.
- Cost: every call is recorded in the indexer's `ai_usage` table (tokens and
  estimated dollars). Past `KRAO_AI_DAILY_BUDGET_USD` per UTC day it stops
  and posts one alert to `KRAO_ALERT_WEBHOOK_URL`. A day's estimate:
  `sqlite3 krao-indexer.sqlite "select day, sum(costUsd) from ai_usage group by day"`.
- Model: `KRAO_AI_MODEL` (default `claude-opus-5-5`). Haiku costs about 40
  times less; compare both on real Vietnamese hashtags before choosing.
- Admins fix mistakes with `net.krao.safety.admin.setTagCategory` (an admin
  category is never changed by the AI; omit the category to clear it) and
  review with `net.krao.safety.admin.listTagCategories`. Both need a safety
  admin and are in the admin log.
- A bad key stops the worker for 6 hours (look for `Krao AI:` in
  `docker compose logs indexer`); the dev-env uses `KRAO_AI_PROVIDER=fake`.

## Rehearsal

`bash services/krao/rehearsal/run.sh` runs this whole stack on one machine
(Linux or WSL with Docker) under `krao.test`: a local PLC instead of
plc.directory, SeaweedFS for S3, Caddy's own CA for TLS. It signs people up,
posts, follows, likes, chats, uploads gated media and checks the pushes,
then backs up, wipes every volume, restores, and checks it is all back.
`run.sh down` removes it. Run it before changing this directory.

## Limits

One host with SQLite suits up to roughly ten thousand active people. Past
that: Postgres for the PDS account data, more AppView processes, and the
chat service moved off SQLite.
