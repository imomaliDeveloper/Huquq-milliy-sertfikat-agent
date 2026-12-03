# Huquqshunoslik Test Tashlovchi Telegram Bot

`HUQUQ_MILLIY_SERTIFIKAT_20_VARIANT_KITOB.pdf` (20 ta variant: **700 ta yopiq test** `1–35` va **200 ta ochiq savol** `36–45`) kitobidan savollarni rasmga qirqib, SQLite/Turso bazasiga saqlaydigan va Telegram kanallarga avtomatik yuborib turuvchi Node.js + `telegraf` bot.

Ham **lokal/VPS (Polling + PM2)** da, ham **Vercel (Webhook + Turso + cron-job.org)** da 24/7 ishlaydi.

## Loyiha Tuzilishi

- `scripts/parsePdf.js` — PDF dan 700 ta yopiq test + 200 ta ochiq savolni `public/images/` ga qirqib, bazaga yozadi.
- `scripts/pushToTurso.js` — Lokal `data/tests.db` bazasini Turso bulutli SQLite'ga yuklaydi (`npm run db:push`).
- `src/db.js` — `@libsql/client` asosidagi asinxron baza qatlami (lokal fayl va Turso bilan ishlaydi).
- `src/bot.js` — Telegraf boti, tugmali Admin panel, 1-urinishli test tekshiruvi, reyting va jadvallar.
- `api/webhook.js` — Vercel Webhook endpoint (`POST /api/webhook`).
- `api/cron/tick.js` — Vercel uchun aqlli scheduler endpoint (DB dagi `CRON_SCHEDULE`, `STATS_CRON_SCHEDULE`, `OPEN_CRON_SCHEDULE` vaqtlarini tekshirib yuboradi).
- `api/setup.js` — Telegram webhook'ni avtomatik ro'yxatdan o'tkazish (`GET /api/setup?secret=...`).
- `api/health.js` — Baza va bot holatini tekshirish (`GET /api/health`).
- `public/images/` — 900 ta test rasmi (Vercel CDN orqali tezkor uzatiladi).

---

## Vercel + Webhook da 24/7 Ishga Tushirish

1. **Turso (bepul bulutli SQLite) yarating:**
   - [turso.tech](https://turso.tech) saytida ro'yxatdan o'tib, yangi database yarating.
   - `TURSO_DATABASE_URL` (`libsql://...`) va `TURSO_AUTH_TOKEN` ni oling.
   - Lokal `.env` faylingizga ushbu 2 ta qiymatni qo'shib, bazani yuklang:
     ```bash
     npm run db:push
     ```

2. **Vercel'ga Deploy qiling:**
   - Loyihani GitHub'ga yuklang (`public/images/` bilan birga; `.env`, `data/`, `node_modules/` `.gitignore` orqali chiqarib tashlangan) yoki `npx vercel --prod` bilan deploy qiling.
   - Vercel Project **Settings → Environment Variables** bo'limiga quyidagilarni kiriting:
     - `BOT_TOKEN`
     - `CHANNEL_ID`
     - `ADMIN_ID`
     - `TURSO_DATABASE_URL`
     - `TURSO_AUTH_TOKEN`
     - `WEBHOOK_SECRET` (o'zingiz o'ylab topgan uzun tasodifiy satr)
     - `CRON_SECRET` (o'zingiz o'ylab topgan uzun tasodifiy satr)
     - `PUBLIC_URL` (`https://sizning-loyingiz.vercel.app`)
   - **Muhim:** Vercel'da *Deployment Protection / Vercel Authentication* ni **Public / Disabled** holatida qoldiring (Production uchun shunday bo'ladi), aks holda Telegram `public/images/` rasmlarini o'qiy olmaydi.

3. **Telegram Webhook'ni ulang:**
   Brauzerda quyidagi havolani 1 marta oching:
   ```text
   https://sizning-loyingiz.vercel.app/api/setup?secret=CRON_SECRET_QIYMATI
   ```
   `"ok": true` javobi chiqsa webhook ulandi!

4. **24/7 Avtomatik Cron (GitHub Actions — tayyor qo'shilgan, bepul):**
   - Tashqi sayt (`cron-job.org`) shart emas! Loyihada `.github/workflows/cron.yml` tayyor yozilgan — har 10 daqiqada Vercel'dagi `/api/cron/tick` ni chaqirib turadi.
   - GitHub repozitoriyangizda **Settings → Secrets and variables → Actions → New repository secret** bo'limiga faqat 2 ta qiymat qo'shing:
     - `PUBLIC_URL` = `https://sizning-loyingiz.vercel.app`
     - `CRON_SECRET` = Vercel'ga kiritgan `CRON_SECRET` qiymatingiz
   - GitHub **Actions** bo'limidan `Telegram Bot Cron Tick` workflow'ni ochib, **Enable workflow** (yoki **Run workflow**) ni bosing. Shundan keyin barcha testlar, kunlik statistika va ochiq savollar 24/7 avtomatik tashlanaveradi!

---

## Lokal / VPS (PM2) da Ishga Tushirish

```bash
npm install
npm run parse
npm start
```

VPS serverda PM2 bilan:
```bash
npm install -g pm2
pm2 start ecosystem.config.js
pm2 startup
pm2 save
```
