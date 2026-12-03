const { prepareServerlessBot, sendNextOpenQuestion } = require('../../src/bot');
const { getRequestBaseUrl, isAuthorizedCron } = require('../_utils');

module.exports = async function handler(req, res) {
  if (!isAuthorizedCron(req)) {
    res.status(401).json({ ok: false, error: 'Unauthorized' });
    return;
  }

  try {
    const baseUrl = getRequestBaseUrl(req);
    const bot = await prepareServerlessBot(baseUrl);
    const result = await sendNextOpenQuestion(bot, baseUrl);
    res.status(200).json({ ok: true, result });
  } catch (err) {
    console.error('Cron open xatosi:', err);
    res.status(500).json({ ok: false, error: err.message });
  }
};
