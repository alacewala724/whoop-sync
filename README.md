# whoop-sync

A small service that connects to WHOOP with WHOOP's official developer login, copies your daily WHOOP numbers into the Notion **Daily Log** (the database your health dashboard reads), and gives Claude a connector with four tools: sync now, read recent days, read body measurements, and status.

It writes only the WHOOP columns of each day (recovery, HRV, resting HR, strain, sleep, sleep onset, calories burned, lifts, workout minutes, Zone 2 minutes, workouts). Weight, food and notes you log with Claude are never touched.

## Setup

1. **WHOOP developer app.** Sign in at developer-dashboard.whoop.com with your WHOOP account and create an app. Scopes: read:recovery, read:cycles, read:workout, read:sleep, read:profile, read:body_measurement. Leave the redirect URL for step 4.
2. **Notion integration.** At notion.so/profile/integrations create an internal integration (read and update content). Copy its secret. Open the Daily Log database in Notion, then ••• > Connections > add the integration.
3. **Railway.** Create an account (the Free plan is enough), then New Project > Deploy from GitHub repo > `whoop-sync`. In the service:
   - Settings > Networking > Generate Domain. Your address looks like `https://whoop-sync-production-xxxx.up.railway.app`.
   - Right-click the service > Attach Volume, mount path `/data`.
   - Variables: add every name in `.env.example` with your values. `WHOOP_REDIRECT_URI` is your address plus `/callback`. `ADMIN_KEY` is a long random string you make up (40 letters and digits).
4. **Back in the WHOOP app**, set the redirect URL to the same `…/callback` address.
5. **Connect WHOOP.** Open `https://<your address>/connect?key=<ADMIN_KEY>` and approve. The first sync copies up to two years of days into Notion (about 10 minutes).
6. **Claude connector.** In Claude, Settings > Connectors > Add custom connector, URL `https://<your address>/mcp/<ADMIN_KEY>`, no OAuth.

## Running

- Syncs the last `SYNC_DAYS` days (default 4) whenever it has been `SYNC_EVERY_MIN` minutes (default 180) since the last sync, checked every 15 minutes while running and on every wake-up.
- `GET /sync?key=<ADMIN_KEY>&days=30` forces a sync. `GET /` shows whether WHOOP is connected and the last sync time.
- WHOOP refresh tokens rotate on every refresh, so they are kept in `/data/whoop-tokens.json` on the volume. Without the volume a redeploy forgets them and you repeat step 5.
- `npm test` runs an offline test with fake WHOOP and Notion responses.
