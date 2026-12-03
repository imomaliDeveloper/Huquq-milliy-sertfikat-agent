const config = require('../src/config');
const { initDb, getStats, getOpenQuestionStats, getChannels } = require('../src/db');

module.exports = async function handler(req, res) {
  try {
    await initDb();
    const [stats, openStats, channels] = await Promise.all([
      getStats(),
      getOpenQuestionStats(),
      getChannels(),
    ]);

    res.status(200).json({
      ok: true,
      mode: config.TURSO_DATABASE_URL ? 'turso' : 'local-sqlite',
      tests: stats,
      openQuestions: openStats,
      channelsCount: channels.length,
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
};
