# WolfClash

Files: `index.html` (user app) • `admin.html` (admin panel at `/admin`) • `server.js` • `package.json` • `manifest.json` • `sw.js` • `assetlinks.json` • icon PNGs

## 1. GitHub
Push all project files to one repository.

## 2. Upstash
Create a Redis database and copy the **REST URL** and **REST TOKEN**.
Without the Upstash variables the server only runs on your own machine with `ALLOW_MEMORY_DB=1`, and data is lost on restart (testing only). On Render it refuses to start without Upstash.

## 3. Render
New → Web Service → select the repository. Build command: `npm install` • Start command: `npm start`

Environment variables:

| Key | Value |
|---|---|
| UPSTASH_REDIS_REST_URL / UPSTASH_REDIS_REST_TOKEN | From Upstash |
| JWT_SECRET | A long random string |
| ADMIN_USER / ADMIN_PASS | Admin login. The password must be at least 8 characters and not `admin123`, otherwise admin login stays disabled |
| ZAPUPI_KEY | Your ZapUPI key |
| ZAPUPI_WEBHOOK_TOKEN | A random secret added to the webhook URL |
| BASE_URL | `https://your-app.onrender.com` (no trailing slash) |
| ZAPUPI_API | Optional. ZapUPI API base URL |
| CLOUDINARY_CLOUD_NAME / CLOUDINARY_API_KEY / CLOUDINARY_API_SECRET | Image hosting (free Cloudinary account → Dashboard) |
| TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID | Telegram alerts (see below) |
| ALLOW_REDIS_IMAGES=1 | Optional legacy fallback that stores images in Redis (not recommended) |
| ALLOW_MEMORY_DB=1 | Testing only |

## 4. ZapUPI
Webhook URL: `https://your-app.onrender.com/api/webhook?t=<ZAPUPI_WEBHOOK_TOKEN>`
The server never trusts the webhook body. It re-checks every order with ZapUPI before crediting the wallet. Verify the field names in `server.js` against the latest ZapUPI docs.

## 5. Admin
Open `https://your-app.onrender.com/admin`. In Settings you can change the app name, logo, banners, bonuses, maintenance mode and more.

## Telegram alerts
1. Open Telegram, talk to **@BotFather**, send `/newbot` and copy the bot token.
2. Send any message to your new bot (or add it to a group or channel as admin).
3. Get your chat ID, for example by opening `https://api.telegram.org/bot<TOKEN>/getUpdates` and reading `chat.id`.
4. Set `TELEGRAM_BOT_TOKEN` and `TELEGRAM_CHAT_ID` on Render and redeploy.
5. In Admin → Settings press **Send test Telegram alert**.

You get an alert for: new user, successful deposit, deposit needing manual review, new withdrawal request, new support ticket, live chat message (at most one every 5 minutes per chat), match full, and match auto-cancelled.

## Push notifications
- Phone alerts use Web Push. VAPID keys are created automatically and stored in Redis, so no setup is needed.
- New users see an "Allow notifications" popup on their first visit. Users can also switch it on or off in **Menu → Push notifications**.
- Admin → Settings has a master switch (**Push notifications enabled**). The user detail window shows how many devices a user has registered.
- Phone alerts need HTTPS. On iPhone they only work after the app is added to the Home Screen.

## Features
**User app:** login and signup • home with banners, announcement and quick actions • daily reward • promo codes • referral • games and matches (countdown, room ID after joining, slot or team position selection) • wallet (deposit / win / bonus) with full transaction history (All / Credit / Debit) • add cash through ZapUPI with bonus preview • withdraw (fee and daily limit) • leaderboard (weekly / monthly / all time) • statistics • profile • notifications and push • support tickets and live chat • rules, FAQ, about and terms.

**Admin:** dashboard with 7-day chart and KPIs • maintenance toggle • bonus to all users • matches (create, edit, duplicate, room, start, result, cancel and refund) • match view (registered players list, room update, messages, slot map, move and kick with refund) • daily auto-match schedules • games • users (search, details with full transaction history and CSV download, balance adjustment with reason, ban, reset password, CSV) • withdrawals (approve / reject, CSV) • deposits (re-check gateway, manual approve) • promo codes • support tickets • notifications • settings (bonus tiers, banners, images, content pages) • activity log • Telegram alerts.

## Security and reliability
- Rate limits on login, signup and admin login, and on deposit, withdraw, promo, daily reward, join and upload.
- Redis save failures roll back the change and return HTTP 503 (no fake success).
- Results are validated before any balance changes. A second publish is rejected.
- Image uploads are checked for type, magic bytes and size, then stored on Cloudinary.
- `/api/admin/stats` returns `dbKB` (size of the single Redis JSON blob). Keep an eye on it.

## Notes
- A free Render service sleeps after 15 minutes of inactivity, so the first load is slow. Data stays safe in Upstash.
- Real-money deposits and withdrawals depend on your ZapUPI setup. Check the legal and age requirements for your region yourself.

## Sign in with Google (free)
1. Google Cloud Console → APIs & Services → Credentials → **Create OAuth client ID → Web application**.
2. Authorized JavaScript origins: your `BASE_URL` (e.g. `https://yourapp.onrender.com`).
3. Authorized redirect URIs: `BASE_URL/api/google/redirect`.
4. Paste the Client ID in **Admin → Customize App → Sign in with Google** (or set the `GOOGLE_CLIENT_ID` env var on Render).

New Google users pick a username and add a mobile number once; returning users sign in directly. Existing users with the same email are linked automatically.

## Live support chat
The old ticket system is removed. Users chat with support from **Menu → Help and support**; admins reply from **Admin → Live Support** (WhatsApp-style inbox, saved replies, read ticks, mark resolved). Old tickets are merged into each user's chat automatically on the first start.

## Customize App (Admin)
Colours/theme presets, show/hide features (Add cash, Withdraw, Daily reward, Refer, Promo, Leaderboard, Rules, Google), chat settings, FAQ editor, extra menu links and app images.

## What is new in this version
- Sign in with Google, live support chat (old tickets merged), Customize App page in admin.
- New dark "Arena" look for the user app; admin is white by default with a moon button for black mode.
- Admin remembers the page on refresh and back button (/admin#/users, /admin#/tickets/<id>).
- Faster: gzip for pages and API, ETag revalidation, service worker caching for icons/fonts and an offline-friendly app shell.
- Icons (icon-192.png, icon-512.png, icon-maskable-512.png, apple-touch-icon.png) are not part of this zip; keep your existing ones next to server.js.
