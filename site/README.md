# SeatSavvy on Cloudflare (no 24/7 PC needed)

This folder is the whole SeatSavvy website and ticket bot, running as a Cloudflare Worker.
Cloudflare redeploys it automatically whenever this folder changes on GitHub. The event list
(`../events.json`) and fees (`../fees.json`) are read straight from this repo.

- `public/`: the website (index.html, og-image.png)
- `src/worker.js`: the server: Discord login, tickets, Messenger requests, Close button
- `wrangler.toml`: Cloudflare settings

## One-time setup

### 1. Create the Worker from this repo
Cloudflare dashboard → **Workers & Pages** → **Create** → **Import a repository** → GitHub →
`janloid69/seatsavvy-events`.
- Project name: **seatsavvy-events**
- Root directory (under advanced/build settings): **site**
- Build command: leave empty. Deploy command: `npx wrangler deploy`
- Optional: build watch paths `site/*`, so updates to events.json don't trigger rebuilds.

### 2. Add the settings
Worker **seatsavvy-events** → **Settings** → **Variables and Secrets** → **Add** (copy the values from
`.env` on the old PC):

| Name | Type | Where to find it |
|---|---|---|
| DISCORD_CLIENT_ID | Text | Developer Portal → OAuth2 |
| DISCORD_CLIENT_SECRET | **Secret** | Developer Portal → OAuth2 → Reset Secret |
| DISCORD_BOT_TOKEN | **Secret** | Developer Portal → Bot → Reset Token |
| DISCORD_PUBLIC_KEY | Text | Developer Portal → General Information → Public Key |
| DISCORD_GUILD_ID | Text | same as .env |
| TICKET_CATEGORY_ID | Text | same as .env |
| STAFF_ROLE_ID | Text | same as .env |
| NO_DISCORD_CATEGORY_ID | Text | same as .env |
| MESSENGER_URL | Text | same as .env |
| TICKET_START | Text (optional) | next SS number, e.g. `120`, so numbers don't repeat |

Click **Deploy** after saving.

### 3. Point seatsavvy.site at the Worker
1. Cloudflare → seatsavvy.site → **DNS** → delete the `seatsavvy.site` record that points to the tunnel
   (`…cfargotunnel.com`).
2. Worker **seatsavvy-events** → **Settings** → **Domains & Routes** → **Add** → **Custom domain** → `seatsavvy.site`.

### 4. Discord Developer Portal
- **General Information → Interactions Endpoint URL**: `https://seatsavvy.site/interactions` → Save.
  Discord tests the address when you save, so do this after step 3 works.
- **OAuth2 → Redirects** keeps `https://seatsavvy.site/callback` (no change).

### 5. Turn off the old PC server
Close the SeatSavvy server and the cloudflared tunnel on the 24/7 PC, and remove them from startup.

### 6. Check
Open `https://seatsavvy.site/api/status`. It should show `"bot_ready": true`, `"problems": []` and
`"host": "cloudflare-worker"`.

## Notes
- The bot shows as **offline** in Discord. That's expected: it no longer keeps a live connection.
  Tickets, the Close button and Messenger requests all still work.
- Logs: Worker **seatsavvy-events** → **Logs** (Observability).
- Ticket numbers continue after the highest `web-`/`msg-` channel still in the server, or from
  `TICKET_START` if that's higher.
