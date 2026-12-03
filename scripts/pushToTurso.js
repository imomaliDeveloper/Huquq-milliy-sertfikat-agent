const path = require('path');
const { pathToFileURL } = require('url');
const { createClient } = require('@libsql/client');
const config = require('../src/config');

/**
 * Push all local data from data/tests.db to remote Turso database (TURSO_DATABASE_URL).
 */
async function main() {
  if (!config.TURSO_DATABASE_URL || !config.TURSO_AUTH_TOKEN) {
    console.error('❌ .env faylida TURSO_DATABASE_URL va TURSO_AUTH_TOKEN ko\'rsatilmagan!');
    process.exit(1);
  }

  const localClient = createClient({ url: pathToFileURL(config.DB_PATH).href });
  const remoteClient = createClient({
    url: config.TURSO_DATABASE_URL,
    authToken: config.TURSO_AUTH_TOKEN,
  });

  console.log('1/4. Turso bazasida jadvallar yaratilmoqda...');
  await remoteClient.batch(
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

  async function batchWrite(sql, rows, mapArgs) {
    const chunkSize = 50;
    for (let i = 0; i < rows.length; i += chunkSize) {
      const chunk = rows.slice(i, i + chunkSize).map((r) => ({ sql, args: mapArgs(r) }));
      await remoteClient.batch(chunk, 'write');
    }
  }

  console.log('2/4. Yopiq testlar (700) yuklanmoqda...');
  const testsRes = await localClient.execute('SELECT * FROM tests ORDER BY id ASC');
  await batchWrite(
    `INSERT INTO tests (id, variant, question_number, image_path, telegram_file_id, correct_answer, explanation, is_sent, sent_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(variant, question_number) DO UPDATE SET
       image_path = excluded.image_path,
       telegram_file_id = COALESCE(tests.telegram_file_id, excluded.telegram_file_id),
       correct_answer = excluded.correct_answer,
       explanation = excluded.explanation,
       is_sent = MAX(tests.is_sent, excluded.is_sent),
       sent_at = COALESCE(tests.sent_at, excluded.sent_at)`,
    testsRes.rows,
    (r) => [
      r.id,
      r.variant,
      r.question_number,
      r.image_path,
      r.telegram_file_id,
      r.correct_answer,
      r.explanation,
      r.is_sent,
      r.sent_at,
    ]
  );

  console.log('3/4. Ochiq savollar (200) yuklanmoqda...');
  const openRes = await localClient.execute('SELECT * FROM open_questions ORDER BY id ASC');
  await batchWrite(
    `INSERT INTO open_questions (id, variant, question_number, image_path, telegram_file_id, answer_text, explanation, is_sent, sent_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(variant, question_number) DO UPDATE SET
       image_path = excluded.image_path,
       telegram_file_id = COALESCE(open_questions.telegram_file_id, excluded.telegram_file_id),
       answer_text = excluded.answer_text,
       explanation = excluded.explanation,
       is_sent = MAX(open_questions.is_sent, excluded.is_sent),
       sent_at = COALESCE(open_questions.sent_at, excluded.sent_at)`,
    openRes.rows,
    (r) => [
      r.id,
      r.variant,
      r.question_number,
      r.image_path,
      r.telegram_file_id,
      r.answer_text,
      r.explanation,
      r.is_sent,
      r.sent_at,
    ]
  );

  console.log('4/4. Kanallar, sozlamalar va javoblar yuklanmoqda...');
  const chRes = await localClient.execute('SELECT * FROM channels');
  await batchWrite(
    `INSERT INTO channels (chat_id, title, is_active, created_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(chat_id) DO NOTHING`,
    chRes.rows,
    (r) => [r.chat_id, r.title, r.is_active, r.created_at]
  );

  const setRes = await localClient.execute('SELECT * FROM bot_settings');
  await batchWrite(
    `INSERT INTO bot_settings (key, value)
     VALUES (?, ?)
     ON CONFLICT(key) DO NOTHING`,
    setRes.rows,
    (r) => [r.key, r.value]
  );

  const ansRes = await localClient.execute('SELECT * FROM user_answers');
  await batchWrite(
    `INSERT INTO user_answers (test_id, user_id, username, first_name, last_name, selected_answer, is_correct, attempts, answered_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(test_id, user_id) DO NOTHING`,
    ansRes.rows,
    (r) => [
      r.test_id,
      r.user_id,
      r.username,
      r.first_name,
      r.last_name,
      r.selected_answer,
      r.is_correct,
      r.attempts,
      r.answered_at,
    ]
  );

  localClient.close();
  remoteClient.close();

  console.log(
    `✅ Muvaffaqiyatli! Turso bazasiga ${testsRes.rows.length} ta yopiq test, ${openRes.rows.length} ta ochiq savol, ${chRes.rows.length} ta kanal va ${ansRes.rows.length} ta javob yuklandi.`
  );
}

main().catch((err) => {
  console.error('❌ Turso ga yuklashda xatolik:', err);
  process.exit(1);
});
