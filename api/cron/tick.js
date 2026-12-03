const { prepareServerlessBot, runCronTick } = require('../../src/bot');
const { getRequestBaseUrl, isAuthorizedCron } = require('../_utils');

module.exports = async function handler(req, res) {
  if (!isAuthorizedCron(req)) {
    res.status(401).json({ ok: false, error: 'Unauthorized' });
    return;
  }

  try {
    const baseUrl = getRequestBaseUrl(req);
    const bot = await prepareServerlessBot(baseUrl);
    const actions = await runCronTick(bot, baseUrl);
    res.status(200).json({ ok: true, actions });
  } catch (err) {
    console.error('Cron tick xatosi:', err);
    res.status(500).json({ ok: false, error: err.message });
  }
};
