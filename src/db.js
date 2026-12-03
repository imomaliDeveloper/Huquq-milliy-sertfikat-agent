const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');
const { createClient } = require('@libsql/client');
const config = require('./config');

let clientInstance = null;
let initPromise = null;

/**
 * Create or return the singleton libSQL client (local SQLite file or remote Turso).
 */
function getClient() {
  if (clientInstance) return clientInstance;

  if (config.TURSO_DATABASE_URL) {
    clientInstance = createClient({
      url: config.TURSO_DATABASE_URL,
      authToken: config.TURSO_AUTH_TOKEN || undefined,
    });
  } else {
    const dbDir = path.dirname(config.DB_PATH);
    if (!fs.existsSync(dbDir)) {
      fs.mkdirSync(dbDir, { recursive: true });
    }
    const fileUrl = pathToFileURL(config.DB_PATH).href;
    clientInstance = createClient({ url: fileUrl });
  }

  return clientInstance;
}

/**
 * Ensure database schema is initialized once per runtime instance.
 */
async function initDb() {
  if (initPromise) return initPromise;

  initPromise = (async () => {
    const client = getClient();
    try {
      await client.execute('SELECT 1 FROM open_questions LIMIT 1');
      return client;
    } catch (_) {
      // Schema not initialized yet; create tables
    }

    await client.batch(
      [
        `CREATE TABLE IF NOT EXISTS tests (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          variant TEXT NOT NULL,
          question_number INTEGER NOT NULL,
          image_path TEXT NOT NULL,
          telegram_file_id TEXT DEFAULT NULL,
          correct_answer TEXT NOT NULL CHECK (correct_answer IN ('A', 'B', 'C', 'D')),
          explanation TEXT NOT NULL,
          is_sent INTEGER NOT NULL DEFAULT 0,
          sent_at DATETIME DEFAULT NULL,
          UNIQUE(variant, question_number)
        )`,
        `CREATE INDEX IF NOT EXISTS idx_tests_unsent ON tests (is_sent, id)`,
        `CREATE TABLE IF NOT EXISTS bot_settings (
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL
        )`,
        `CREATE TABLE IF NOT EXISTS channels (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          chat_id TEXT NOT NULL UNIQUE,
          title TEXT DEFAULT NULL,
          is_active INTEGER NOT NULL DEFAULT 1,
          created_at DATETIME DEFAULT (datetime('now', 'localtime'))
        )`,
        `CREATE TABLE IF NOT EXISTS user_answers (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          test_id INTEGER NOT NULL,
          user_id TEXT NOT NULL,
          username TEXT DEFAULT NULL,
          first_name TEXT DEFAULT NULL,
          last_name TEXT DEFAULT NULL,
          selected_answer TEXT NOT NULL CHECK (selected_answer IN ('A', 'B', 'C', 'D')),
          is_correct INTEGER NOT NULL CHECK (is_correct IN (0, 1)),
          attempts INTEGER NOT NULL DEFAULT 1,
          answered_at DATETIME DEFAULT (datetime('now', 'localtime')),
          UNIQUE(test_id, user_id),
          FOREIGN KEY (test_id) REFERENCES tests(id) ON DELETE CASCADE
        )`,
        `CREATE INDEX IF NOT EXISTS idx_user_answers_test ON user_answers (test_id)`,
        `CREATE INDEX IF NOT EXISTS idx_user_answers_user ON user_answers (user_id)`,
        `CREATE TABLE IF NOT EXISTS open_questions (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          variant TEXT NOT NULL,
          question_number INTEGER NOT NULL,
          image_path TEXT NOT NULL,
          telegram_file_id TEXT DEFAULT NULL,
          answer_text TEXT NOT NULL,
          explanation TEXT NOT NULL,
          is_sent INTEGER NOT NULL DEFAULT 0,
          sent_at DATETIME DEFAULT NULL,
          UNIQUE(variant, question_number)
        )`,
        `CREATE INDEX IF NOT EXISTS idx_open_questions_unsent ON open_questions (is_sent, id)`,
      ],
      'write'
    );
    return client;
  })();

  try {
    return await initPromise;
  } catch (err) {
    initPromise = null;
    throw err;
  }
}

/**
 * Batch upsert closed test records (used by scripts/parsePdf.js).
 */
async function upsertTestsBatch(records) {
  const client = await initDb();
  const sql = `
    INSERT INTO tests (variant, question_number, image_path, correct_answer, explanation)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(variant, question_number) DO UPDATE SET
      image_path = excluded.image_path,
      correct_answer = excluded.correct_answer,
      explanation = excluded.explanation
  `;
  const chunkSize = 100;
  for (let i = 0; i < records.length; i += chunkSize) {
    const chunk = records.slice(i, i + chunkSize).map((r) => ({
      sql,
      args: [r.variant, r.question_number, r.image_path, r.correct_answer, r.explanation],
    }));
    await client.batch(chunk, 'write');
  }
}

/**
 * Batch upsert open question records (36-45).
 */
async function upsertOpenQuestionsBatch(records) {
  const client = await initDb();
  const sql = `
    INSERT INTO open_questions (variant, question_number, image_path, answer_text, explanation)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(variant, question_number) DO UPDATE SET
      image_path = excluded.image_path,
      answer_text = excluded.answer_text,
      explanation = excluded.explanation
  `;
  const chunkSize = 100;
  for (let i = 0; i < records.length; i += chunkSize) {
    const chunk = records.slice(i, i + chunkSize).map((r) => ({
      sql,
      args: [r.variant, r.question_number, r.image_path, r.answer_text, r.explanation],
    }));
    await client.batch(chunk, 'write');
  }
}

async function resetTests() {
  const client = await initDb();
  await client.execute('DELETE FROM tests');
}

async function resetOpenQuestions() {
  const client = await initDb();
  await client.execute('DELETE FROM open_questions');
}

async function getNextUnsentTest(mode = 'random') {
  const client = await initDb();
  const orderClause =
    mode === 'sequential' ? 'ORDER BY variant ASC, question_number ASC' : 'ORDER BY RANDOM()';
  const res = await client.execute(
    `SELECT id, variant, question_number, image_path, telegram_file_id, correct_answer, explanation, is_sent, sent_at
     FROM tests
     WHERE is_sent = 0
     ${orderClause}
     LIMIT 1`
  );
  return res.rows[0] || null;
}

async function getTestById(id) {
  const client = await initDb();
  const res = await client.execute({
    sql: `SELECT id, variant, question_number, image_path, telegram_file_id, correct_answer, explanation, is_sent, sent_at
          FROM tests WHERE id = ?`,
    args: [Number(id)],
  });
  return res.rows[0] || null;
}

async function markTestAsSent(id, telegramFileId = null) {
  const client = await initDb();
  await client.execute({
    sql: `UPDATE tests
          SET is_sent = 1,
              sent_at = datetime('now', '+5 hours'),
              telegram_file_id = COALESCE(?, telegram_file_id)
          WHERE id = ?`,
    args: [telegramFileId, Number(id)],
  });
}

async function getStats() {
  const client = await initDb();
  const res = await client.execute(
    `SELECT
       COUNT(*) AS total,
       SUM(CASE WHEN is_sent = 1 THEN 1 ELSE 0 END) AS sent,
       SUM(CASE WHEN is_sent = 0 THEN 1 ELSE 0 END) AS remaining
     FROM tests`
  );
  const row = res.rows[0] || {};
  return {
    total: Number(row.total || 0),
    sent: Number(row.sent || 0),
    remaining: Number(row.remaining || 0),
  };
}

async function getSetting(key, fallback = null) {
  const client = await initDb();
  const res = await client.execute({
    sql: 'SELECT value FROM bot_settings WHERE key = ?',
    args: [String(key)],
  });
  return res.rows[0] ? String(res.rows[0].value) : fallback;
}

async function getAllSettings() {
  const client = await initDb();
  const res = await client.execute('SELECT key, value FROM bot_settings');
  const map = {};
  for (const row of res.rows) {
    map[String(row.key)] = String(row.value);
  }
  return map;
}

async function setSetting(key, value) {
  const client = await initDb();
  await client.execute({
    sql: `INSERT INTO bot_settings (key, value)
          VALUES (?, ?)
          ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    args: [String(key), String(value)],
  });
}

async function getChannels() {
  const client = await initDb();
  const res = await client.execute(
    'SELECT id, chat_id, title, is_active, created_at FROM channels ORDER BY id ASC'
  );
  return res.rows;
}

async function getActiveChannels() {
  const client = await initDb();
  const res = await client.execute(
    'SELECT id, chat_id, title, is_active, created_at FROM channels WHERE is_active = 1 ORDER BY id ASC'
  );
  return res.rows;
}

async function getChannelById(id) {
  const client = await initDb();
  const res = await client.execute({
    sql: 'SELECT id, chat_id, title, is_active, created_at FROM channels WHERE id = ?',
    args: [Number(id)],
  });
  return res.rows[0] || null;
}

async function addOrUpdateChannel(chatId, title = null) {
  const client = await initDb();
  await client.execute({
    sql: `INSERT INTO channels (chat_id, title, is_active)
          VALUES (?, ?, 1)
          ON CONFLICT(chat_id) DO UPDATE SET
            title = COALESCE(excluded.title, channels.title),
            is_active = 1`,
    args: [String(chatId), title],
  });
  const res = await client.execute({
    sql: 'SELECT id, chat_id, title, is_active, created_at FROM channels WHERE chat_id = ?',
    args: [String(chatId)],
  });
  return res.rows[0] || null;
}

async function toggleChannel(id) {
  const client = await initDb();
  await client.execute({
    sql: 'UPDATE channels SET is_active = CASE WHEN is_active = 1 THEN 0 ELSE 1 END WHERE id = ?',
    args: [Number(id)],
  });
  return getChannelById(id);
}

async function deleteChannel(id) {
  const client = await initDb();
  await client.execute({
    sql: 'DELETE FROM channels WHERE id = ?',
    args: [Number(id)],
  });
}

async function recordUserAnswer({ testId, user, selectedAnswer, isCorrect }) {
  const client = await initDb();
  const userId = String(user.id);
  const existingRes = await client.execute({
    sql: 'SELECT id, selected_answer, is_correct FROM user_answers WHERE test_id = ? AND user_id = ?',
    args: [Number(testId), userId],
  });
  const existing = existingRes.rows[0];

  if (existing) {
    await client.execute({
      sql: `UPDATE user_answers
            SET username = COALESCE(?, username),
                first_name = COALESCE(?, first_name),
                last_name = COALESCE(?, last_name)
            WHERE id = ?`,
      args: [user.username || null, user.first_name || null, user.last_name || null, Number(existing.id)],
    });
    return {
      isFirstAttempt: false,
      selectedAnswer: String(existing.selected_answer),
      firstIsCorrect: Boolean(Number(existing.is_correct)),
    };
  }

  await client.execute({
    sql: `INSERT INTO user_answers (test_id, user_id, username, first_name, last_name, selected_answer, is_correct, answered_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, datetime('now', '+5 hours'))`,
    args: [
      Number(testId),
      userId,
      user.username || null,
      user.first_name || null,
      user.last_name || null,
      selectedAnswer,
      isCorrect ? 1 : 0,
    ],
  });

  return {
    isFirstAttempt: true,
    selectedAnswer,
    firstIsCorrect: Boolean(isCorrect),
  };
}

async function getSolverOverview() {
  const client = await initDb();
  const overallRes = await client.execute(
    `SELECT
       COUNT(DISTINCT user_id) AS unique_users,
       COUNT(*) AS total_answers,
       COALESCE(SUM(is_correct), 0) AS total_correct
     FROM user_answers`
  );
  const todayRes = await client.execute(
    `SELECT
       COUNT(DISTINCT user_id) AS today_users,
       COUNT(*) AS today_answers,
       COALESCE(SUM(is_correct), 0) AS today_correct
     FROM user_answers
     WHERE date(answered_at) = date('now', '+5 hours')`
  );
  const o = overallRes.rows[0] || {};
  const t = todayRes.rows[0] || {};
  return {
    uniqueUsers: Number(o.unique_users || 0),
    totalAnswers: Number(o.total_answers || 0),
    totalCorrect: Number(o.total_correct || 0),
    todayUsers: Number(t.today_users || 0),
    todayAnswers: Number(t.today_answers || 0),
    todayCorrect: Number(t.today_correct || 0),
  };
}

async function getLeaderboard(limit = 10) {
  const client = await initDb();
  const res = await client.execute({
    sql: `SELECT
            user_id,
            MAX(username) AS username,
            MAX(first_name) AS first_name,
            MAX(last_name) AS last_name,
            COUNT(*) AS total_answered,
            COALESCE(SUM(is_correct), 0) AS correct_count,
            ROUND(100.0 * COALESCE(SUM(is_correct), 0) / COUNT(*), 1) AS accuracy,
            MIN(answered_at) AS first_answered
          FROM user_answers
          GROUP BY user_id
          ORDER BY correct_count DESC, accuracy DESC, total_answered DESC, first_answered ASC
          LIMIT ?`,
    args: [Number(limit)],
  });
  return res.rows.map((r) => ({
    ...r,
    total_answered: Number(r.total_answered || 0),
    correct_count: Number(r.correct_count || 0),
    accuracy: Number(r.accuracy || 0),
  }));
}

async function getRecentSentTests(limit = 20) {
  const client = await initDb();
  const res = await client.execute({
    sql: `SELECT
            t.id,
            t.variant,
            t.question_number,
            t.sent_at,
            COUNT(ua.id) AS solver_count,
            COALESCE(SUM(ua.is_correct), 0) AS correct_count
          FROM tests t
          LEFT JOIN user_answers ua ON ua.test_id = t.id
          WHERE t.is_sent = 1
          GROUP BY t.id
          ORDER BY t.sent_at DESC, t.id DESC
          LIMIT ?`,
    args: [Number(limit)],
  });
  return res.rows.map((r) => ({
    ...r,
    id: Number(r.id),
    question_number: Number(r.question_number),
    solver_count: Number(r.solver_count || 0),
    correct_count: Number(r.correct_count || 0),
  }));
}

async function getTestSolversReport(testId) {
  const client = await initDb();
  const solversRes = await client.execute({
    sql: `SELECT user_id, username, first_name, last_name, selected_answer, is_correct, attempts, answered_at
          FROM user_answers
          WHERE test_id = ?
          ORDER BY is_correct DESC, answered_at ASC`,
    args: [Number(testId)],
  });

  const missingRes = await client.execute({
    sql: `SELECT
            ua.user_id,
            MAX(ua.username) AS username,
            MAX(ua.first_name) AS first_name,
            MAX(ua.last_name) AS last_name
          FROM user_answers ua
          WHERE ua.user_id NOT IN (
            SELECT user_id FROM user_answers WHERE test_id = ?
          )
          GROUP BY ua.user_id
          ORDER BY MAX(ua.answered_at) DESC`,
    args: [Number(testId)],
  });

  return {
    solvers: solversRes.rows.map((s) => ({
      ...s,
      is_correct: Number(s.is_correct),
      attempts: Number(s.attempts || 1),
    })),
    notSolvedUsers: missingRes.rows,
  };
}

async function getNextUnsentOpenQuestion(mode = 'random') {
  const client = await initDb();
  const orderClause =
    mode === 'sequential' ? 'ORDER BY variant ASC, question_number ASC' : 'ORDER BY RANDOM()';
  const res = await client.execute(
    `SELECT id, variant, question_number, image_path, telegram_file_id, answer_text, explanation, is_sent, sent_at
     FROM open_questions
     WHERE is_sent = 0
     ${orderClause}
     LIMIT 1`
  );
  return res.rows[0] || null;
}

async function markOpenQuestionAsSent(id, telegramFileId = null) {
  const client = await initDb();
  await client.execute({
    sql: `UPDATE open_questions
          SET is_sent = 1,
              sent_at = datetime('now', '+5 hours'),
              telegram_file_id = COALESCE(?, telegram_file_id)
          WHERE id = ?`,
    args: [telegramFileId, Number(id)],
  });
}

async function getOpenQuestionStats() {
  const client = await initDb();
  const res = await client.execute(
    `SELECT
       COUNT(*) AS total,
       SUM(CASE WHEN is_sent = 1 THEN 1 ELSE 0 END) AS sent,
       SUM(CASE WHEN is_sent = 0 THEN 1 ELSE 0 END) AS remaining
     FROM open_questions`
  );
  const row = res.rows[0] || {};
  return {
    total: Number(row.total || 0),
    sent: Number(row.sent || 0),
    remaining: Number(row.remaining || 0),
  };
}

async function resetAllTestsSentStatus() {
  const client = await initDb();
  const res = await client.execute('UPDATE tests SET is_sent = 0, sent_at = NULL');
  await setSetting('empty_notified', '0');
  return Number(res.rowsAffected || 0);
}

async function resetAllOpenQuestionsSentStatus() {
  const client = await initDb();
  const res = await client.execute('UPDATE open_questions SET is_sent = 0, sent_at = NULL');
  await setSetting('open_empty_notified', '0');
  return Number(res.rowsAffected || 0);
}

async function closeDb() {
  if (clientInstance) {
    clientInstance.close();
    clientInstance = null;
    initPromise = null;
  }
}

module.exports = {
  getClient,
  initDb,
  upsertTestsBatch,
  upsertOpenQuestionsBatch,
  resetTests,
  resetOpenQuestions,
  getNextUnsentTest,
  getTestById,
  markTestAsSent,
  getStats,
  getSetting,
  getAllSettings,
  setSetting,
  getChannels,
  getActiveChannels,
  getChannelById,
  addOrUpdateChannel,
  toggleChannel,
  deleteChannel,
  recordUserAnswer,
  getSolverOverview,
  getLeaderboard,
  getRecentSentTests,
  getTestSolversReport,
  getNextUnsentOpenQuestion,
  markOpenQuestionAsSent,
  getOpenQuestionStats,
  resetAllTestsSentStatus,
  resetAllOpenQuestionsSentStatus,
  closeDb,
};
