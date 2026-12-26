# Maria
My portfolio

## Guestbook

Visitors draw a note and pin it to a shared wall. Everyone sees the same 10 most recent notes.

**How it works**

- `index.html` talks to one Vercel Function, `api/guestbook.mjs`, served at `/api/guestbook`.
- Notes are stored in Upstash Redis (Vercel Marketplace integration). The function runs in Mumbai (`bom1`, set in `vercel.json`).
- Adding a note runs one Redis Lua script that checks the rate limit, adds the note and trims the wall to 10. Redis runs a script as one atomic step, so the limit holds even when people submit at the same moment. The oldest note is deleted permanently.
- Each note is a 300×310 JPEG drawn in the browser. The server fully decodes it (`api/_lib/jpeg.mjs`, no dependencies) and rejects anything else.
- The page checks for new notes every 30 seconds while the Guestbook is on screen and the tab is visible. If the database can't be reached, the board says so and keeps retrying.

**Environment variables** (Vercel → Project → Settings → Environment Variables; never commit them)

| Variable | Set by | Purpose |
|---|---|---|
| `KV_REST_API_URL`, `KV_REST_API_TOKEN` | Upstash integration | Database access |
| `GB_ADMIN_KEY` | You, as a **Secret** | Deleting notes. At least 32 characters; delete is switched off without it. Generate one with `openssl rand -base64 32`. |

**Deleting a note**

Do this from a terminal. Never paste the admin key into a browser.

1. Find the note's id: right-click the note, choose Inspect, and copy `data-id` from its `<li class="pin">`. Or list every note:

   ```sh
   curl -s https://maria-gilt-nine.vercel.app/api/guestbook \
     | node -e 'for (const n of JSON.parse(require("fs").readFileSync(0)).notes) console.log(n.id, new Date(n.t).toISOString(), n.n)'
   ```

2. Delete it. `read -rs` keeps the key off the screen and out of shell history; sending the header through stdin keeps it out of the process list.

   ```sh
   read -rs GB_ADMIN_KEY   # paste the key, press Enter
   printf 'Authorization: Bearer %s\n' "$GB_ADMIN_KEY" \
     | curl -s -X DELETE -H @- "https://maria-gilt-nine.vercel.app/api/guestbook?id=<id>"
   unset GB_ADMIN_KEY
   ```

**Rate limit and its limits**

Each visitor can pin 3 notes in any rolling 10 minutes. A "visitor" is an IP address (for IPv6, its /64 network). This is a speed bump, not identity:

- **Shared addresses.** People behind one public address share one limit: mobile carriers that put many customers behind one address (common in South Asia), offices, schools, cafés and VPN exits. One person pinning 3 notes can block others on that network for up to 10 minutes.
- **Easy to get around.** VPNs, proxies, Tor, cloud servers or a phone that changes address all give someone more than 3 notes. A person with many addresses can still replace the whole wall; the admin delete above is the fix.
- **IPv6 grouping is a guess.** Many ISPs give each customer a /56 or /48, which contains many /64s, so one customer can still rotate. Rarely, one /64 is shared by many people.
- **It only counts accepted notes.** Rejected or invalid requests don't count, so it doesn't slow down a flood of requests. For that, add Vercel's firewall rate-limit rule (the Hobby plan includes one).
- **Only trustworthy on Vercel.** Vercel sets `x-forwarded-for` itself and ignores values sent by visitors. Behind another proxy, the address would come from somewhere else.
- **Privacy.** The address is only used inside the function and stored as a keyed hash for at most 10 minutes. Changing `GB_ADMIN_KEY` changes the hashes, which resets everyone's window.

**Notes from the old version**

Before the shared wall, notes were saved only in each visitor's own browser (`localStorage`, key `maria-guestbook-v2`). The current code never reads, changes or deletes that data.
