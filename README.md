# School WhatsApp Service (VPS)

Sends the guardian WhatsApp messages for the RFID attendance system.
The school software (cPanel) calls this service; you log in once by scanning a QR code.

## 1. VPS requirements
- Ubuntu 22.04 / 24.04 (1 GB RAM minimum, 2 GB recommended)
- Node.js 18 or newer
- A WhatsApp number for the school (keep that phone online with internet)

## 2. Install (run on the VPS as root or with sudo)
```bash
# Node.js 20
curl -fsSL https://deb.nodesource.com/setup_20.x | sudo -E bash -
sudo apt-get install -y nodejs

# Libraries Chrome needs (whatsapp-web.js runs a headless Chrome)
sudo apt-get install -y ca-certificates fonts-liberation libasound2t64 libatk-bridge2.0-0 libatk1.0-0 \
  libcups2 libdrm2 libgbm1 libgtk-3-0 libnspr4 libnss3 libxcomposite1 libxdamage1 libxfixes3 \
  libxkbcommon0 libxrandr2 xdg-utils  || sudo apt-get install -y libasound2

# Copy this folder to the VPS, e.g. /opt/whatsapp-service, then:
cd /opt/whatsapp-service
cp .env.example .env
nano .env          # set API_KEY to a long random secret (e.g. output of: openssl rand -hex 24)
npm install
```

## 3. Run it forever (pm2)
```bash
sudo npm install -g pm2
pm2 start index.js --name school-whatsapp
pm2 save
pm2 startup        # follow the one command it prints, so it starts after a reboot
pm2 logs school-whatsapp    # watch the log
```

## 4. Open the port
```bash
sudo ufw allow 3001/tcp
```
Better: put it behind HTTPS with nginx (e.g. `https://wa.yourdomain.com` → `http://127.0.0.1:3001`)
and only allow your cPanel server's IP.

## 5. Connect the school software
Admin → **RFID Attendance → WhatsApp Settings**
- Service URL: `http://<VPS-IP>:3001` (or your https address)
- API Key: the same `API_KEY` as in `.env`
- Click **Check status** → a QR code appears → on the school phone open WhatsApp →
  Linked devices → Link a device → scan it. Status becomes **Ready**.
- Send a **test message**, then switch **Send WhatsApp messages** on.

## API (all requests need header `X-API-Key`)
| Method | Path | Body / reply |
|---|---|---|
| GET | /status | `{success, state: starting/qr/ready/disconnected, number}` |
| GET | /qr | `{success, state, qr: "data:image/png;base64,..."}` |
| POST | /send | `{phone: "01712345678", message: "..."}` → `{success, id}` |
| POST | /logout | logs the number out; a new QR appears |

Messages are sent one at a time with a 2-second gap (`SEND_GAP_SECONDS`) to keep the number safe.
Numbers like `01712345678` are converted to `8801712345678` automatically.

## "Can't link device" / "Couldn't link device" when scanning the QR
WhatsApp changes its web app often; an old library or an old saved session then refuses to link.
Do these in order on the VPS (`cd /opt/whatsapp-service` or wherever the folder is):

1. **Update the library and clear the old session**
   ```bash
   pm2 stop school-whatsapp
   npm install whatsapp-web.js@latest
   rm -rf .wwebjs_auth .wwebjs_cache
   pm2 start school-whatsapp && pm2 logs school-whatsapp
   ```
   (In the school software you can also press **Reset session** on the WhatsApp page — it clears the session without SSH.)
2. **On the phone:** update WhatsApp from Play Store / App Store, open WhatsApp → Linked devices and
   remove old devices (a number can have at most 4). Make sure the phone has good internet while linking,
   keep WhatsApp open on the phone until it says linked.
3. **Clock:** `timedatectl` on the VPS must show the correct time (`sudo timedatectl set-ntp true`).
4. **Use Google Chrome instead of the bundled browser** (helps on some VPS):
   ```bash
   wget -q https://dl.google.com/linux/direct/google-chrome-stable_current_amd64.deb
   sudo apt-get install -y ./google-chrome-stable_current_amd64.deb
   echo "CHROME_PATH=/usr/bin/google-chrome" >> .env
   pm2 restart school-whatsapp
   ```
5. Still failing? Pin a known-good WhatsApp Web build: add to `.env`
   `WA_WEB_VERSION_URL=https://raw.githubusercontent.com/wppconnect-team/wa-version/main/html/<version>.html`
   (pick a recent file from that GitHub folder), then `pm2 restart school-whatsapp`.

Watch `pm2 logs school-whatsapp` while scanning — "Authenticated" then "WhatsApp ready" means it linked.
