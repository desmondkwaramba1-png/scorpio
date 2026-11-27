# Moving Scorpio off Fly.io (Cloudflare Tunnel + one small server)

**Architecture**

```
browser -> www.scorpio.co.zw (Vercel, frontend)
              |  /api/* proxied by Vercel
              v
        api.scorpio.co.zw (Cloudflare)  --tunnel-->  your server: api container (Node + SQLite)
covers & product files: Cloudflare R2 (unchanged)      nightly DB backup -> private R2 bucket
```

Why a server and not Workers/Containers: the app is Node + SQLite with
synchronous transactions guarding money. Cloudflare Containers have ephemeral
disk and Workers/D1 would mean rewriting the payment code. A small server keeps
the app exactly as tested.

## 0. What you need
- A Linux server (Ubuntu 24.04), **2 GB RAM**, 20 GB disk, ideally in or near
  Johannesburg. Fly used 2 GB; uploads stream through the API.
- Cloudflare account that manages DNS for `scorpio.co.zw` (move the nameservers
  to Cloudflare first if it does not yet, and give DNS time to propagate).
- A **private** R2 bucket for backups (no public access, no r2.dev URL).
- The environment values listed in `.env.production.example`.
- The backup already taken: `final-backup.sqlite` and `uploads.tgz`.

## 1. Cloudflare Tunnel
Zero Trust > Networks > Tunnels > Create tunnel > Cloudflared. Name it
`scorpio-api`. Copy the **token** (-> `TUNNEL_TOKEN`). Add a public hostname:
`api.scorpio.co.zw` -> service `http://api:4000`.

## 2. Server
```bash
# as root on a fresh server
apt update && apt -y upgrade
ufw default deny incoming && ufw allow OpenSSH && ufw --force enable   # tunnel needs no inbound ports
curl -fsSL https://get.docker.com | sh
adduser deploy && usermod -aG docker deploy
```
Then as `deploy`:
```bash
git clone -b migrate/cloudflare https://github.com/desmondkwaramba1-png/scorpio.git
cd scorpio/deploy
cp .env.production.example .env.production && nano .env.production   # fill values
```

## 3. Restore the data and start (dry run: the live site still runs on Fly)
Copy the two backup files up (`scp` from your PC), then:
```bash
./restore.sh ~/final-backup.sqlite ~/uploads.tgz
docker compose up -d --build
docker compose logs -f api            # expect: "SCORPIO API running on port 4000"
curl https://api.scorpio.co.zw/api/health      # {"status":"ok"}
```
This copy is a snapshot; **do not let real users write to it yet.** Use this
step only to prove it boots.

## 4. Cutover (do it at a quiet hour; ~10 minutes of downtime)
1. **Freeze Fly:** `flyctl machine stop --app scorpio-api` (stops writes).
2. **Final backup from Fly:** as before, take `/tmp/final-backup.sqlite` using
   SQLite's backup API and download it (`flyctl ssh sftp get`). If Fly can no
   longer start the machine, use the Fly volume snapshot / the last backup.
3. **Restore on the server:** `FORCE=1 ./restore.sh ~/final-backup.sqlite` then
   `docker compose restart api`.
4. **Point the frontend at the new API** (from your PC, in the repo):
   ```bash
   sed -i 's#https://scorpio-api.fly.dev#https://api.scorpio.co.zw#g' client/vercel.json admin/vercel.json
   git commit -am "Point frontend at api.scorpio.co.zw" && git push origin main
   ```
   Vercel redeploys the frontend. **This is the moment the old CapShield
   requirement disappears**, because the new API does not ask for it.
5. **Verify** (below).

## 5. Verify after cutover
- `https://www.scorpio.co.zw` loads, products show, covers load.
- Sign up with a new email, verify, log in, log out, log in with Google.
- Free product: "buy", then Read it in the reader.
- Upload a product cover + PDF as a creator (direct upload to the API host).
- Admin app loads and lists payouts.
- Place a small real EcoCash order and confirm it completes (the payment
  reconciler runs every minute).
- Logs: `docker compose logs api | grep -i -E "error|backup"` shows
  `[backup] uploaded db/zimselar-...` after about 5 minutes if backups are on.

## 6. Rollback
Fly data is untouched until you destroy the app. To roll back: revert the
`vercel.json` change and push, start the Fly machine. (Any orders placed on the
new server in the meantime would have to be copied back by hand, so decide
quickly.)

## 7. Afterwards
- Keep `scorpio-backup-2026-11-27/` for at least a month.
- After ~2 weeks of stable running: `flyctl apps destroy scorpio-api` and clear
  the overdue Fly invoice; delete the unused `CAP_SHIELD_SECRET`.
- Server upkeep: `docker compose pull && docker compose up -d --build` to
  update; `unattended-upgrades` for OS patches.
- Restore from an R2 backup: download `db/zimselar-YYYY-MM-DD.sqlite.gz`,
  `gunzip`, then `FORCE=1 ./restore.sh <file>`.

## Costs (rough)
Server $5 to $12/month, Cloudflare Tunnel/DNS/R2 free tier at this scale,
Vercel unchanged. This replaces Fly's single machine (shared-cpu, 2 GB).
