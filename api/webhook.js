const config = require('../src/config');
const { handleWebhookUpdate } = require('../src/bot');
const { getRequestBaseUrl } = require('./_utils');

module.exports = async function handler(req, res) {
  if (req.method !== 'POST') {
    res.status(200).json({ ok: true, message: 'Telegram webhook endpoint is active.' });
    return;
  }

  if (config.WEBHOOK_SECRET) {
    const token = req.headers['x-telegram-bot-api-secret-token'];
    if (token !== config.WEBHOOK_SECRET) {
      res.status(401).json({ ok: false, error: 'Unauthorized webhook token' });
      return;
    }
  }

  try {
    const update = typeof req.body === 'string' ? JSON.parse(req.body) : req.body;
    if (!update || typeof update !== 'object') {
      res.status(400).json({ ok: false, error: 'Invalid update payload' });
      return;
    }

    const baseUrl = getRequestBaseUrl(req);
    await handleWebhookUpdate(update, baseUrl);
    res.status(200).json({ ok: true });
  } catch (err) {
    console.error('Webhook xatosi:', err);
    res.status(200).json({ ok: false, error: err.message });
  }
};
