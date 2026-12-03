const config = require('../src/config');
const { createBot } = require('../src/bot');
const { initDb } = require('../src/db');
const { getRequestBaseUrl, isAuthorizedCron } = require('./_utils');

module.exports = async function handler(req, res) {
  if (!isAuthorizedCron(req)) {
    res.status(401).json({ ok: false, error: 'Unauthorized' });
    return;
  }

  try {
    await initDb();
    const baseUrl = getRequestBaseUrl(req);
    if (!baseUrl) {
      res.status(400).json({ ok: false, error: 'PUBLIC_URL aniqlanmadi' });
      return;
    }

    const webhookUrl = `${baseUrl}/api/webhook`;
    const bot = createBot({ localPolling: false });
    const opts = config.WEBHOOK_SECRET ? { secret_token: config.WEBHOOK_SECRET } : {};

    await bot.telegram.setWebhook(webhookUrl, opts);
    const info = await bot.telegram.getWebhookInfo();

    res.status(200).json({
      ok: true,
      webhookUrl,
      hasSecretToken: Boolean(config.WEBHOOK_SECRET),
      pendingUpdateCount: info.pending_update_count,
    });
  } catch (err) {
    console.error('Webhook setup xatosi:', err);
    res.status(500).json({ ok: false, error: err.message });
  }
};
