const fs = require('fs');
const path = require('path');
const https = require('https');
const { Telegraf, Markup } = require('telegraf');
const cron = require('node-cron');
const { CronExpressionParser } = require('cron-parser');
const config = require('./config');
const {
  initDb,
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
} = require('./db');

let cronTask = null;
let statsCronTask = null;
let openCronTask = null;
let postingSince = 0;
let postingOpenSince = 0;
let runtimePublicUrl = '';

const PROMO_CHANNELS = '@Huquq_study | @General_Huquq';

const INTERVAL_PRESETS = [
  { key: '30m', label: '⏱ Har 30 daqiqa', cron: '*/30 * * * *' },
  { key: '1h', label: '🕐 Har 1 soatda', cron: '0 * * * *' },
  { key: '2h', label: '🕑 Har 2 soatda', cron: '0 */2 * * *' },
  { key: '3h', label: '🕒 Har 3 soatda', cron: '0 */3 * * *' },
  { key: '6h', label: '🕕 Har 6 soatda', cron: '0 */6 * * *' },
  { key: 'day2h', label: '☀️ 08:00–22:00 (2 soatda)', cron: '0 8-22/2 * * *' },
];

const STATS_INTERVAL_PRESETS = [
  { key: '12_21', label: '🕛 12:00 va 21:00', cron: '0 12,21 * * *' },
  { key: '09_20', label: '🕘 09:00 va 20:00', cron: '0 9,20 * * *' },
  { key: '10_22', label: '🕙 10:00 va 22:00', cron: '0 10,22 * * *' },
];

const OPEN_INTERVAL_PRESETS = [
  { key: '19_00', label: '🕖 Har kuni 19:00', cron: '0 19 * * *' },
  { key: '20_00', label: '🕗 Har kuni 20:00', cron: '0 20 * * *' },
  { key: '21_00', label: '🕘 Har kuni 21:00', cron: '0 21 * * *' },
];

function escapeHtml(text) {
  return String(text || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function formatUserName(u) {
  const fullName = [u.first_name, u.last_name].filter(Boolean).join(' ').trim();
  const safeName = fullName ? escapeHtml(fullName) : `Foydalanuvchi #${escapeHtml(u.user_id)}`;
  const handle = u.username ? ` (@${escapeHtml(u.username)})` : '';
  return `${safeName}${handle}`;
}

function formatAnswerAlert(isCorrect, correctAnswer, explanation) {
  const prefix = isCorrect
    ? "✅ Barakalla! To'g'ri javob!\n\n📌 Asos: "
    : `❌ Noto'g'ri! To'g'ri javob: ${correctAnswer}\n\n📌 Asos: `;
  const maxExpLen = Math.min(150, 200 - prefix.length);
  const cleanExp = (explanation || 'Izoh mavjud emas.').replace(/\s+/g, ' ').trim();
  const shortExp =
    cleanExp.length > maxExpLen
      ? cleanExp.slice(0, maxExpLen - 3).trimEnd() + '...'
      : cleanExp;
  return prefix + shortExp;
}

function formatCorrectAlert(explanation) {
  return formatAnswerAlert(true, '', explanation);
}

function isAdmin(ctx) {
  return Boolean(ctx.from && String(ctx.from.id) === String(config.ADMIN_ID));
}

async function adminOnly(ctx, next) {
  if (!isAdmin(ctx)) {
    if (ctx.chat && ctx.chat.type === 'private') {
      await ctx.reply("⛔ Kechirasiz, bu buyruq faqat bot administratori uchun.");
    }
    return;
  }
  return next();
}

async function ensureInitialChannel() {
  const existing = await getChannels();
  if (existing.length === 0 && config.CHANNEL_ID) {
    await addOrUpdateChannel(config.CHANNEL_ID, config.CHANNEL_ID);
  }
}

async function getScheduleConfig(settingsMap = null) {
  const s = settingsMap || (await getAllSettings());
  const rawTest = s.cron_schedule || config.CRON_SCHEDULE;
  const rawStats = s.stats_cron_schedule || config.STATS_CRON_SCHEDULE;
  const rawOpen = s.open_cron_schedule || config.OPEN_CRON_SCHEDULE;

  return {
    testCron: cron.validate(rawTest) ? rawTest : '0 */2 * * *',
    statsCron: cron.validate(rawStats) ? rawStats : '0 12,21 * * *',
    openCron: cron.validate(rawOpen) ? rawOpen : '0 20 * * *',
    statsEnabled: (s.stats_auto_enabled ?? '1') === '1',
    openEnabled: (s.open_auto_enabled ?? '1') === '1',
    sendMode: s.send_mode || 'random',
  };
}

/**
 * Resolve photo input for Telegram sendPhoto:
 * 1) Cached telegram_file_id
 * 2) Local file on disk (when running locally)
 * 3) Fetch PNG buffer from Public Vercel CDN URL -> { source: buffer, filename }
 */
async function resolvePhotoInput(record, baseUrl = '') {
  if (record.telegram_file_id) {
    return record.telegram_file_id;
  }

  const publicImgPath = path.join(config.ROOT_DIR, 'public', record.image_path);
  const rootImgPath = path.join(config.ROOT_DIR, record.image_path);
  const localPath = fs.existsSync(publicImgPath)
    ? publicImgPath
    : fs.existsSync(rootImgPath)
      ? rootImgPath
      : null;

  if (!process.env.VERCEL && localPath) {
    return { source: localPath };
  }

  const effectiveBase = (baseUrl || runtimePublicUrl || config.PUBLIC_URL || '').replace(/\/$/, '');
  if (effectiveBase) {
    const cleanRel = String(record.image_path).replace(/^\/+/, '');
    const imgUrl = `${effectiveBase}/${cleanRel}`;
    const res = await fetch(imgUrl, { signal: AbortSignal.timeout(10000) });
    if (!res.ok) {
      throw new Error(`Rasm yuklab olinmadi (${res.status}): ${imgUrl}`);
    }
    const buf = Buffer.from(await res.arrayBuffer());
    return { source: buf, filename: path.basename(cleanRel) || 'question.png' };
  }

  if (localPath) {
    return { source: localPath };
  }

  throw new Error(
    `Rasm topilmadi (${record.image_path}). Vercelda PUBLIC_URL sozlanganiga ishonch hosil qiling.`
  );
}

function buildTestCaption(test) {
  return [
    `📘 <b>Milliy sertifikat test | ${test.question_number}-savol</b>`,
    '',
    "👇 To'g'ri javobni tanlang:",
    '',
    `📢 Bizning kanallar: ${PROMO_CHANNELS}`,
  ].join('\n');
}

function buildOpenQuestionCaption(oq) {
  const header = [
    `🧠 <b>KUN MASALASI (Ochiq savol) | ${oq.question_number}-savol</b>`,
    '',
    "✍️ O'ylab ko'ring va javobingizni tekshiring!",
    '',
  ].join('\n');

  const safeAns = escapeHtml(oq.answer_text);
  const answerLine = `🔑 <b>Javob:</b> <tg-spoiler>${safeAns}</tg-spoiler>\n`;
  const footer = `\n\n📢 Bizning kanallar: ${PROMO_CHANNELS}`;
  const expPrefix = '📌 <b>Asos:</b> <tg-spoiler>';
  const expSuffix = '</tg-spoiler>';

  const fixedLen = header.length + answerLine.length + expPrefix.length + expSuffix.length + footer.length;
  const maxExpLen = Math.max(80, 1000 - fixedLen);

  const safeExpRaw = escapeHtml((oq.explanation || '').replace(/\s+/g, ' ').trim());
  const shortExp =
    safeExpRaw.length > maxExpLen
      ? safeExpRaw.slice(0, maxExpLen - 3).trimEnd() + '...'
      : safeExpRaw;

  return `${header}${answerLine}${expPrefix}${shortExp}${expSuffix}${footer}`;
}

async function buildChannelStatsMessage() {
  const [stats, overview, leaders] = await Promise.all([
    getStats(),
    getSolverOverview(),
    getLeaderboard(10),
  ]);

  const lines = [
    '📊 <b>TEST STATISTIKASI VA REYTING</b>',
    '',
    `📚 Yuborilgan testlar: <b>${stats.sent}</b> ta`,
    `👥 Jami ishtirokchilar: <b>${overview.uniqueUsers}</b> nafar`,
    `📝 Bugungi yechilgan savollar: <b>${overview.todayAnswers}</b> ta (✅ ${overview.todayCorrect} to'g'ri)`,
    '',
  ];

  if (leaders.length === 0) {
    lines.push(
      '🏆 <b>Bilimdonlar reytingi:</b>',
      "<i>Hozircha javob yo'llaganlar yo'q. Birinchi bo'lib testlarni yeching!</i>"
    );
  } else {
    lines.push("🏆 <b>BIRINCHI O'RINDAGI BILIMDONLAR (TOP-10):</b>");
    const medals = ['🥇', '🥈', '🥉'];
    leaders.forEach((u, idx) => {
      const rank = medals[idx] || `${idx + 1}.`;
      lines.push(
        `${rank} <b>${formatUserName(u)}</b> — <b>${u.correct_count}</b> ta to'g'ri (${u.accuracy}%)`
      );
    });
  }

  lines.push(
    '',
    '💡 <i>Eslatma: Reytingda har bir savolga berilgan birinchi javob hisobga olinadi.</i>',
    '',
    `📢 Bizning kanallar: ${PROMO_CHANNELS}`
  );

  return lines.join('\n');
}

async function buildAdminHomeView() {
  const [stats, openStats, overview, channels, activeChannels, sched] = await Promise.all([
    getStats(),
    getOpenQuestionStats(),
    getSolverOverview(),
    getChannels(),
    getActiveChannels(),
    getScheduleConfig(),
  ]);

  const pct = stats.total > 0 ? ((stats.sent / stats.total) * 100).toFixed(1) : '0.0';
  const statsStatus = sched.statsEnabled ? sched.statsCron : "O'chirilgan";
  const openStatus = sched.openEnabled ? sched.openCron : "O'chirilgan";
  const modeLabel = sched.sendMode === 'sequential' ? '🔢 Ketma-ket' : '🔀 Tasodifiy (Random)';

  const text = [
    '🛠 <b>Admin Boshqaruv Paneli</b>',
    '',
    `📚 Yopiq testlar: <b>${stats.sent}/${stats.total}</b> (${pct}%) | ⏳ Qolgan: <b>${stats.remaining}</b>`,
    `🧠 Ochiq savollar: <b>${openStats.sent}/${openStats.total}</b> | ⏳ Qolgan: <b>${openStats.remaining}</b>`,
    `👥 Ishtirokchilar: <b>${overview.uniqueUsers}</b> nafar | 📝 Javoblar: <b>${overview.totalAnswers}</b>`,
    `📢 Faol kanallar: <b>${activeChannels.length}</b> / ${channels.length}`,
    `🎲 Yuborish tartibi: <b>${modeLabel}</b>`,
    `⏰ Test intervali: <code>${escapeHtml(sched.testCron)}</code>`,
    `🧠 Kun masalasi: <code>${escapeHtml(openStatus)}</code>`,
    `📈 Kunlik statistika: <code>${escapeHtml(statsStatus)}</code>`,
  ].join('\n');

  const keyboard = Markup.inlineKeyboard([
    [
      Markup.button.callback('📤 Yopiq test tashlash', 'adm_next'),
      Markup.button.callback('🧠 Ochiq savol tashlash', 'adm_next_open'),
    ],
    [
      Markup.button.callback('📊 Statistika', 'adm_stats'),
      Markup.button.callback('👥 Kim yechdi?', 'adm_solvers_0'),
    ],
    [
      Markup.button.callback('🏆 Reyting', 'adm_leaderboard'),
      Markup.button.callback('📢 Kanallar', 'adm_channels'),
    ],
    [
      Markup.button.callback('⏰ Intervallar', 'adm_interval'),
      Markup.button.callback('🔄 Qayta boshlash', 'adm_reset_confirm'),
    ],
    [
      Markup.button.callback(
        sched.sendMode === 'sequential' ? '🔀 Tartib: Ketma-ket → Random' : '🔢 Tartib: Random → Ketma-ket',
        'adm_toggle_mode'
      ),
    ],
    [
      Markup.button.callback('📈 Statistikani kanalga tashlash', 'adm_post_stats'),
    ],
  ]);

  return { text, keyboard };
}

async function buildStatsView() {
  const [stats, openStats, overview, recent] = await Promise.all([
    getStats(),
    getOpenQuestionStats(),
    getSolverOverview(),
    getRecentSentTests(5),
  ]);
  const acc =
    overview.totalAnswers > 0
      ? ((overview.totalCorrect / overview.totalAnswers) * 100).toFixed(1)
      : '0.0';

  const lines = [
    '📊 <b>Batafsil Statistika</b>',
    '',
    `📚 Yopiq testlar: <b>${stats.sent}/${stats.total}</b> (Qolgan: <b>${stats.remaining}</b>)`,
    `🧠 Ochiq savollar (36–45): <b>${openStats.sent}/${openStats.total}</b> (Qolgan: <b>${openStats.remaining}</b>)`,
    `👥 Jami yechgan ishtirokchilar: <b>${overview.uniqueUsers}</b> nafar`,
    `📝 Jami javoblar: <b>${overview.totalAnswers}</b> (To'g'ri: <b>${overview.totalCorrect}</b> — ${acc}%)`,
    `📅 Bugun yechilgan: <b>${overview.todayAnswers}</b> ta (<b>${overview.todayUsers}</b> nafar kishi)`,
    '',
    '<b>Oxirgi yuborilgan testlar:</b>',
  ];

  if (recent.length === 0) {
    lines.push("<i>Hali birorta test yuborilmagan.</i>");
  } else {
    for (const r of recent) {
      lines.push(
        `• <b>${r.variant} | ${r.question_number}-savol</b> — 👥 ${r.solver_count} kishi yechdi (✅ ${r.correct_count})`
      );
    }
  }

  return {
    text: lines.join('\n'),
    keyboard: Markup.inlineKeyboard([
      [
        Markup.button.callback('👥 Kim yechdi / Yechmadi', 'adm_solvers_0'),
        Markup.button.callback('🏆 Reyting', 'adm_leaderboard'),
      ],
      [
        Markup.button.callback('📈 Statistika vaqti', 'adm_stats_interval'),
        Markup.button.callback('🧠 Ochiq savol vaqti', 'adm_open_interval'),
      ],
      [Markup.button.callback('🔙 Orqaga', 'adm_home')],
    ]),
  };
}

async function buildSolversView(offset = 0) {
  const recent = await getRecentSentTests(20);
  if (recent.length === 0) {
    return {
      text: "👥 <b>Kim yechdi / Yechmadi</b>\n\n<i>Hali kanalga birorta ham test yuborilmagan.</i>",
      keyboard: Markup.inlineKeyboard([[Markup.button.callback('🔙 Orqaga', 'adm_home')]]),
    };
  }

  const idx = Math.max(0, Math.min(offset, recent.length - 1));
  const test = recent[idx];
  const { solvers, notSolvedUsers } = await getTestSolversReport(test.id);
  const correctCount = solvers.filter((s) => s.is_correct).length;
  const wrongCount = solvers.length - correctCount;

  const lines = [
    `👥 <b>Milliy sertifikat test | ${test.question_number}-savol</b> (<code>${test.variant}</code>)`,
    `📅 Yuborilgan: <i>${escapeHtml(test.sent_at || '-')}</i>`,
    '',
    `📊 Jami yechdi: <b>${solvers.length}</b> kishi (✅ ${correctCount} to'g'ri | ❌ ${wrongCount} xato)`,
    '',
    '<b>✅/❌ Yechganlar:</b>',
  ];

  if (solvers.length === 0) {
    lines.push("<i>Hali hech kim javob belgilamagan.</i>");
  } else {
    const shown = solvers.slice(0, 20);
    for (const s of shown) {
      const icon = s.is_correct ? '✅' : '❌';
      lines.push(`${icon} ${formatUserName(s)} — <b>${s.selected_answer}</b>`);
    }
    if (solvers.length > 20) {
      lines.push(`<i>...va yana ${solvers.length - 20} kishi</i>`);
    }
  }

  lines.push('', `<b>⏳ Hali yechmagan faol ishtirokchilar (${notSolvedUsers.length} ta):</b>`);
  if (notSolvedUsers.length === 0) {
    lines.push("<i>Barcha faol ishtirokchilar ushbu testni yechib bo'ldi!</i>");
  } else {
    const shownMissing = notSolvedUsers.slice(0, 15);
    for (const u of shownMissing) {
      lines.push(`• ${formatUserName(u)}`);
    }
    if (notSolvedUsers.length > 15) {
      lines.push(`<i>...va yana ${notSolvedUsers.length - 15} kishi</i>`);
    }
  }
  lines.push(
    '',
    "<i>Eslatma: Telegram maxfiyligi sababli faqat avval bot testlarida qatnashgan foydalanuvchilar ro'yxati ko'rinadi.</i>"
  );

  const navRow = [];
  if (idx + 1 < recent.length) {
    navRow.push(Markup.button.callback('◀️ Oldingi test', `adm_solvers_${idx + 1}`));
  }
  if (idx > 0) {
    navRow.push(Markup.button.callback('Keyingi test ▶️', `adm_solvers_${idx - 1}`));
  }

  const rows = [];
  if (navRow.length > 0) rows.push(navRow);
  rows.push([
    Markup.button.callback('🔄 Yangilash', `adm_solvers_${idx}`),
    Markup.button.callback('🔙 Orqaga', 'adm_home'),
  ]);

  return {
    text: lines.join('\n'),
    keyboard: Markup.inlineKeyboard(rows),
  };
}

async function buildLeaderboardView() {
  const leaders = await getLeaderboard(15);
  const lines = ['🏆 <b>Bilimdonlar Reytingi (Top-15)</b>', ''];

  if (leaders.length === 0) {
    lines.push("<i>Hozircha test yechgan ishtirokchilar yo'q.</i>");
  } else {
    const medals = ['🥇', '🥈', '🥉'];
    leaders.forEach((u, idx) => {
      const rank = medals[idx] || `${idx + 1}.`;
      lines.push(
        `${rank} <b>${formatUserName(u)}</b> — <b>${u.correct_count}</b>/${u.total_answered} to'g'ri (${u.accuracy}%)`
      );
    });
  }

  return {
    text: lines.join('\n'),
    keyboard: Markup.inlineKeyboard([
      [
        Markup.button.callback('📈 Kanalga tashlash', 'adm_post_stats'),
        Markup.button.callback('🔄 Yangilash', 'adm_leaderboard'),
      ],
      [Markup.button.callback('🔙 Orqaga', 'adm_home')],
    ]),
  };
}

async function buildChannelsView() {
  const channels = await getChannels();
  const lines = [
    '📢 <b>Kanallarni boshqarish</b>',
    '',
    "Kanal ustiga bosib uni <b>Faol</b> yoki <b>O'chiq</b> holatga o'tkazishingiz mumkin:",
  ];

  if (channels.length === 0) {
    lines.push('', "<i>Hozircha kanal qo'shilmagan.</i>");
  }

  const rows = channels.map((ch) => {
    const statusIcon = ch.is_active ? '✅' : '⏸';
    const label = ch.title && ch.title !== ch.chat_id ? `${ch.title} (${ch.chat_id})` : ch.chat_id;
    const shortLabel = label.length > 32 ? label.slice(0, 29) + '...' : label;
    return [
      Markup.button.callback(`${statusIcon} ${shortLabel}`, `adm_ch_toggle_${ch.id}`),
      Markup.button.callback('🗑', `adm_ch_del_${ch.id}`),
    ];
  });

  rows.push([
    Markup.button.callback("➕ Kanal qo'shish", 'adm_ch_add'),
    Markup.button.callback('🔙 Orqaga', 'adm_home'),
  ]);

  return {
    text: lines.join('\n'),
    keyboard: Markup.inlineKeyboard(rows),
  };
}

async function buildIntervalView() {
  const sched = await getScheduleConfig();
  const text = [
    '⏰ <b>Test yuborish intervalini sozlash</b>',
    '',
    `Joriy cron jadval: <code>${escapeHtml(sched.testCron)}</code>`,
    "<i>(Toshkent vaqti bo'yicha)</i>",
    '',
    "Tayyor intervallardan birini tanlang yoki qo'lda kiriting:",
  ].join('\n');

  const presetRows = [];
  for (let i = 0; i < INTERVAL_PRESETS.length; i += 2) {
    const pair = INTERVAL_PRESETS.slice(i, i + 2).map((p) => {
      const mark = sched.testCron === p.cron ? '✅ ' : '';
      return Markup.button.callback(`${mark}${p.label}`, `adm_int_${p.key}`);
    });
    presetRows.push(pair);
  }

  presetRows.push([Markup.button.callback("✍️ Qo'lda cron yozish", 'adm_int_custom')]);
  presetRows.push([
    Markup.button.callback('📈 Statistika vaqti', 'adm_stats_interval'),
    Markup.button.callback('🧠 Ochiq savol vaqti', 'adm_open_interval'),
  ]);
  presetRows.push([Markup.button.callback('🔙 Orqaga', 'adm_home')]);

  return {
    text,
    keyboard: Markup.inlineKeyboard(presetRows),
  };
}

async function buildStatsIntervalView() {
  const sched = await getScheduleConfig();
  const statusLabel = sched.statsEnabled ? '✅ Yoqilgan' : "⏸ O'chirilgan";
  const text = [
    '📈 <b>Kunlik statistika yuborish vaqti</b>',
    '',
    `Holat: <b>${statusLabel}</b>`,
    `Joriy jadval: <code>${escapeHtml(sched.statsCron)}</code>`,
    "<i>(Default: kuniga 2 marta — soat 12:00 va 21:00, Toshkent vaqti)</i>",
  ].join('\n');

  const rows = [
    [
      Markup.button.callback(
        sched.statsEnabled ? "⏸ Avto-statistikani o'chirish" : '✅ Avto-statistikani yoqish',
        'adm_st_toggle'
      ),
    ],
  ];

  for (const p of STATS_INTERVAL_PRESETS) {
    const mark = sched.statsCron === p.cron ? '✅ ' : '';
    rows.push([Markup.button.callback(`${mark}${p.label}`, `adm_st_${p.key}`)]);
  }

  rows.push([
    Markup.button.callback("✍️ Qo'lda cron yozish", 'adm_st_custom'),
    Markup.button.callback('🔙 Orqaga', 'adm_home'),
  ]);

  return {
    text,
    keyboard: Markup.inlineKeyboard(rows),
  };
}

async function buildOpenIntervalView() {
  const sched = await getScheduleConfig();
  const statusLabel = sched.openEnabled ? '✅ Yoqilgan' : "⏸ O'chirilgan";
  const text = [
    '🧠 <b>Kun masalasi (Ochiq savol 36–45) vaqti</b>',
    '',
    `Holat: <b>${statusLabel}</b>`,
    `Joriy jadval: <code>${escapeHtml(sched.openCron)}</code>`,
    "<i>(Default: har kuni kechqurun soat 20:00, Toshkent vaqti)</i>",
  ].join('\n');

  const rows = [
    [
      Markup.button.callback(
        sched.openEnabled ? "⏸ Kun masalasini o'chirish" : '✅ Kun masalasini yoqish',
        'adm_op_toggle'
      ),
    ],
  ];

  for (const p of OPEN_INTERVAL_PRESETS) {
    const mark = sched.openCron === p.cron ? '✅ ' : '';
    rows.push([Markup.button.callback(`${mark}${p.label}`, `adm_op_${p.key}`)]);
  }

  rows.push([
    Markup.button.callback("✍️ Qo'lda cron yozish", 'adm_op_custom'),
    Markup.button.callback('🔙 Orqaga', 'adm_home'),
  ]);

  return {
    text,
    keyboard: Markup.inlineKeyboard(rows),
  };
}

/**
 * Safely answer a Telegram callback query (ignoring expired query IDs on webhook retries).
 */
async function safeAnswerCbQuery(ctx, text, extra) {
  try {
    await ctx.answerCbQuery(text, extra);
  } catch (err) {
    if (!String(err.message).includes('query is too old')) {
      console.error('answerCbQuery xatosi:', err.message);
    }
  }
}

/**
 * Send photo directly via Web Fetch + FormData/JSON (avoids Telegraf MultipartStream hangs on Node 26).
 */
async function sendTelegramPhoto(chatId, photoInput, options = {}) {
  const apiUrl = `https://api.telegram.org/bot${config.BOT_TOKEN}/sendPhoto`;
  let res;

  if (typeof photoInput === 'string') {
    const payload = {
      chat_id: chatId,
      photo: photoInput,
      ...(options.caption ? { caption: options.caption } : {}),
      ...(options.parse_mode ? { parse_mode: options.parse_mode } : {}),
      ...(options.reply_markup ? { reply_markup: options.reply_markup } : {}),
    };
    res = await fetch(apiUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(15000),
    });
  } else {
    const buf = Buffer.isBuffer(photoInput.source)
      ? photoInput.source
      : fs.readFileSync(photoInput.source);
    const filename = photoInput.filename || 'question.png';
    const form = new FormData();
    form.append('chat_id', String(chatId));
    form.append('photo', new Blob([buf], { type: 'image/png' }), filename);
    if (options.caption) form.append('caption', options.caption);
    if (options.parse_mode) form.append('parse_mode', options.parse_mode);
    if (options.reply_markup) form.append('reply_markup', JSON.stringify(options.reply_markup));

    res = await fetch(apiUrl, {
      method: 'POST',
      body: form,
      signal: AbortSignal.timeout(20000),
    });
  }

  const data = await res.json();
  if (!data.ok) {
    throw new Error(`${data.error_code || res.status}: ${data.description || 'Telegram sendPhoto error'}`);
  }
  return data.result;
}

async function renderMenuMessage(ctx, text, keyboard) {
  try {
    await ctx.editMessageText(text, {
      parse_mode: 'HTML',
      ...keyboard,
    });
  } catch (err) {
    if (!String(err.message).includes('message is not modified')) {
      await ctx.reply(text, { parse_mode: 'HTML', ...keyboard });
    }
  }
}

async function sendNextTest(bot, baseUrl = '') {
  if (postingSince && Date.now() - postingSince < 25000) {
    return { sent: false, reason: 'busy' };
  }
  postingSince = Date.now();

  try {
    const t0 = Date.now();
    const activeChannels = await getActiveChannels();
    if (activeChannels.length === 0) {
      if (config.ADMIN_ID) {
        try {
          await bot.telegram.sendMessage(
            config.ADMIN_ID,
            "⚠️ Faol kanal topilmadi! /start bosib «📢 Kanallar» bo'limidan kanal qo'shing yoki yoqing."
          );
        } catch (_) {
          // Ignore notify error
        }
      }
      return { sent: false, reason: 'no_channels' };
    }

    const sendMode = await getSetting('send_mode', 'random');
    const test = await getNextUnsentTest(sendMode);
    if (!test) {
      const alreadyNotified = (await getSetting('empty_notified', '0')) === '1';
      if (!alreadyNotified && config.ADMIN_ID) {
        try {
          await bot.telegram.sendMessage(
            config.ADMIN_ID,
            "ℹ️ Bazadagi barcha 700 ta yopiq test (T-01 dan T-20 gacha) kanalga yuborilib bo'ldi!\n\nXohlasangiz quyidagi tugma orqali testlarni qayta boshlashingiz mumkin:",
            Markup.inlineKeyboard([
              [Markup.button.callback('🔄 700 ta testni qayta boshlash', 'adm_reset_confirm')],
            ])
          );
          await setSetting('empty_notified', '1');
        } catch (notifyErr) {
          console.error("Adminga tugaganlik haqida xabar yuborishda xatolik:", notifyErr.message);
        }
      }
      return { sent: false, reason: 'empty' };
    }

    console.log(`[sendNextTest] selected ${test.variant}#${test.question_number} in ${Date.now() - t0}ms`);
    const initialPhotoInput = await resolvePhotoInput(test, baseUrl);
    console.log(`[sendNextTest] resolved photo in ${Date.now() - t0}ms`);

    const keyboard = Markup.inlineKeyboard([
      ['A', 'B', 'C', 'D'].map((opt) =>
        Markup.button.callback(opt, `ans_${test.id}_${opt}`)
      ),
    ]);
    const caption = buildTestCaption(test);

    let cachedFileId = test.telegram_file_id || null;
    const deliveredTo = [];
    const failedChannels = [];

    for (const ch of activeChannels) {
      try {
        const photoInput = cachedFileId ? cachedFileId : initialPhotoInput;
        const sentMsg = await sendTelegramPhoto(ch.chat_id, photoInput, {
          caption,
          parse_mode: 'HTML',
          reply_markup: keyboard.reply_markup,
        });

        const photos = sentMsg.photo || [];
        if (!cachedFileId && photos.length > 0) {
          cachedFileId = photos[photos.length - 1].file_id;
        }
        deliveredTo.push(ch.chat_id);
      } catch (chErr) {
        console.error(`Kanalga yuborishda xatolik (${ch.chat_id}):`, chErr.message);
        failedChannels.push({ chat_id: ch.chat_id, error: chErr.message });
      }
    }

    if (deliveredTo.length === 0) {
      throw new Error(failedChannels[0]?.error || "Noma'lum xatolik");
    }

    await markTestAsSent(test.id, cachedFileId);
    await setSetting('empty_notified', '0');

    console.log(
      `[POSTED] ${test.variant} #${test.question_number} (id=${test.id}) -> ${deliveredTo.join(', ')} (${Date.now() - t0}ms)`
    );

    if (failedChannels.length > 0 && config.ADMIN_ID) {
      const failLines = failedChannels
        .map((f) => `• <code>${escapeHtml(f.chat_id)}</code>: ${escapeHtml(f.error)}`)
        .join('\n');
      try {
        await bot.telegram.sendMessage(
          config.ADMIN_ID,
          `⚠️ Test ba'zi kanallarga yuborilmadi:\n${failLines}`,
          { parse_mode: 'HTML' }
        );
      } catch (_) {
        // Ignore notify error
      }
    }

    return { sent: true, test, fileId: cachedFileId, deliveredTo, failedChannels };
  } catch (err) {
    console.error('Test yuborishda xatolik:', err);
    if (config.ADMIN_ID) {
      try {
        await bot.telegram.sendMessage(
          config.ADMIN_ID,
          `⚠️ Test yuborishda xatolik yuz berdi:\n<code>${escapeHtml(err.message)}</code>`,
          { parse_mode: 'HTML' }
        );
      } catch (_) {
        // Ignore secondary notification error
      }
    }
    return { sent: false, reason: 'error', error: err };
  } finally {
    postingSince = 0;
  }
}

async function sendNextOpenQuestion(bot, baseUrl = '') {
  if (postingOpenSince && Date.now() - postingOpenSince < 25000) {
    return { sent: false, reason: 'busy' };
  }
  postingOpenSince = Date.now();

  try {
    const activeChannels = await getActiveChannels();
    if (activeChannels.length === 0) {
      return { sent: false, reason: 'no_channels' };
    }

    const sendMode = await getSetting('send_mode', 'random');
    const oq = await getNextUnsentOpenQuestion(sendMode);
    if (!oq) {
      const alreadyNotified = (await getSetting('open_empty_notified', '0')) === '1';
      if (!alreadyNotified && config.ADMIN_ID) {
        try {
          await bot.telegram.sendMessage(
            config.ADMIN_ID,
            "ℹ️ Bazadagi barcha 200 ta ochiq savol (36–45) yuborilib bo'ldi!",
            Markup.inlineKeyboard([
              [Markup.button.callback('🔄 Ochiq savollarni qayta boshlash', 'adm_reset_confirm')],
            ])
          );
          await setSetting('open_empty_notified', '1');
        } catch (_) {
          // Ignore notify error
        }
      }
      return { sent: false, reason: 'empty' };
    }

    const initialPhotoInput = await resolvePhotoInput(oq, baseUrl);
    const caption = buildOpenQuestionCaption(oq);
    let cachedFileId = oq.telegram_file_id || null;
    const deliveredTo = [];
    const failedChannels = [];

    for (const ch of activeChannels) {
      try {
        const photoInput = cachedFileId ? cachedFileId : initialPhotoInput;
        const sentMsg = await sendTelegramPhoto(ch.chat_id, photoInput, {
          caption,
          parse_mode: 'HTML',
        });
        const photos = sentMsg.photo || [];
        if (!cachedFileId && photos.length > 0) {
          cachedFileId = photos[photos.length - 1].file_id;
        }
        deliveredTo.push(ch.chat_id);
      } catch (chErr) {
        console.error(`Ochiq savol yuborishda xatolik (${ch.chat_id}):`, chErr.message);
        failedChannels.push({ chat_id: ch.chat_id, error: chErr.message });
      }
    }

    if (deliveredTo.length === 0) {
      throw new Error(failedChannels[0]?.error || "Ochiq savol yuborib bo'lmadi");
    }

    await markOpenQuestionAsSent(oq.id, cachedFileId);
    await setSetting('open_empty_notified', '0');

    console.log(
      `[OPEN POSTED] ${oq.variant} #${oq.question_number} (id=${oq.id}) -> ${deliveredTo.join(', ')}`
    );
    return { sent: true, openQuestion: oq, deliveredTo, failedChannels };
  } catch (err) {
    console.error('Ochiq savol yuborishda xatolik:', err);
    return { sent: false, reason: 'error', error: err };
  } finally {
    postingOpenSince = 0;
  }
}

async function postChannelStats(bot) {
  const activeChannels = await getActiveChannels();
  if (activeChannels.length === 0) {
    return { sent: false, reason: 'no_channels' };
  }

  const message = await buildChannelStatsMessage();
  const deliveredTo = [];
  const failedChannels = [];

  for (const ch of activeChannels) {
    try {
      await bot.telegram.sendMessage(ch.chat_id, message, {
        parse_mode: 'HTML',
        disable_web_page_preview: true,
      });
      deliveredTo.push(ch.chat_id);
    } catch (err) {
      console.error(`Statistika yuborishda xatolik (${ch.chat_id}):`, err.message);
      failedChannels.push({ chat_id: ch.chat_id, error: err.message });
    }
  }

  if (deliveredTo.length === 0) {
    return {
      sent: false,
      reason: 'error',
      error: new Error(failedChannels[0]?.error || "Yuborib bo'lmadi"),
    };
  }

  console.log(`[STATS POSTED] -> ${deliveredTo.join(', ')}`);
  return { sent: true, deliveredTo, failedChannels };
}

function startScheduler(bot, scheduleExpr) {
  if (!cron.validate(scheduleExpr)) {
    throw new Error(`Noto'g'ri cron ifoda: ${scheduleExpr}`);
  }
  if (cronTask) {
    cronTask.stop();
    cronTask = null;
  }
  cronTask = cron.schedule(
    scheduleExpr,
    async () => {
      console.log(`[CRON] Navbatdagi test yuborilmoqda (${scheduleExpr})...`);
      await sendNextTest(bot);
    },
    { timezone: 'Asia/Tashkent' }
  );
  console.log(`[SCHEDULER] Testlar jadvali: "${scheduleExpr}" (Asia/Tashkent)`);
}

function startStatsScheduler(bot, scheduleExpr, enabled = true) {
  if (!cron.validate(scheduleExpr)) {
    throw new Error(`Noto'g'ri statistika cron ifoda: ${scheduleExpr}`);
  }
  if (statsCronTask) {
    statsCronTask.stop();
    statsCronTask = null;
  }
  if (!enabled) {
    console.log("[SCHEDULER] Kunlik statistika o'chirilgan.");
    return;
  }
  statsCronTask = cron.schedule(
    scheduleExpr,
    async () => {
      console.log(`[CRON] Kunlik statistika kanallarga yuborilmoqda (${scheduleExpr})...`);
      await postChannelStats(bot);
    },
    { timezone: 'Asia/Tashkent' }
  );
  console.log(`[SCHEDULER] Statistika jadvali: "${scheduleExpr}" (Asia/Tashkent)`);
}

function startOpenScheduler(bot, scheduleExpr, enabled = true) {
  if (!cron.validate(scheduleExpr)) {
    throw new Error(`Noto'g'ri ochiq savol cron ifoda: ${scheduleExpr}`);
  }
  if (openCronTask) {
    openCronTask.stop();
    openCronTask = null;
  }
  if (!enabled) {
    console.log("[SCHEDULER] Kunlik ochiq savol o'chirilgan.");
    return;
  }
  openCronTask = cron.schedule(
    scheduleExpr,
    async () => {
      console.log(`[CRON] Kun masalasi (ochiq savol) yuborilmoqda (${scheduleExpr})...`);
      await sendNextOpenQuestion(bot);
    },
    { timezone: 'Asia/Tashkent' }
  );
  console.log(`[SCHEDULER] Ochiq savol jadvali: "${scheduleExpr}" (Asia/Tashkent)`);
}

/**
 * Evaluate DB cron schedules for Vercel serverless /api/cron/tick.
 */
async function runCronTick(bot, baseUrl = '', nowDate = new Date()) {
  const settingsMap = await getAllSettings();
  const sched = await getScheduleConfig(settingsMap);
  const actions = {};

  async function isDue(lastKey, expr) {
    const parsed = CronExpressionParser.parse(expr, {
      currentDate: nowDate,
      tz: 'Asia/Tashkent',
    });
    const prevRun = parsed.prev().toDate();
    const lastStr = settingsMap[lastKey] || '';

    if (!lastStr) {
      const diffMs = nowDate.getTime() - prevRun.getTime();
      if (diffMs <= 30 * 60 * 1000) {
        return { due: true, prevRun };
      }
      await setSetting(lastKey, prevRun.toISOString());
      return { due: false, prevRun, initialized: true };
    }

    const lastDate = new Date(lastStr);
    if (Number.isNaN(lastDate.getTime()) || prevRun.getTime() > lastDate.getTime()) {
      return { due: true, prevRun };
    }
    return { due: false, prevRun };
  }

  const testCheck = await isDue('last_run_test', sched.testCron);
  if (testCheck.due) {
    const res = await sendNextTest(bot, baseUrl);
    if (res.sent || res.reason === 'empty') {
      await setSetting('last_run_test', testCheck.prevRun.toISOString());
    }
    actions.test = res;
  } else {
    actions.test = { skipped: true, prev: testCheck.prevRun.toISOString() };
  }

  if (sched.statsEnabled) {
    const statsCheck = await isDue('last_run_stats', sched.statsCron);
    if (statsCheck.due) {
      const res = await postChannelStats(bot);
      if (res.sent) {
        await setSetting('last_run_stats', statsCheck.prevRun.toISOString());
      }
      actions.stats = res;
    } else {
      actions.stats = { skipped: true, prev: statsCheck.prevRun.toISOString() };
    }
  } else {
    actions.stats = { disabled: true };
  }

  if (sched.openEnabled) {
    const openCheck = await isDue('last_run_open', sched.openCron);
    if (openCheck.due) {
      const res = await sendNextOpenQuestion(bot, baseUrl);
      if (res.sent || res.reason === 'empty') {
        await setSetting('last_run_open', openCheck.prevRun.toISOString());
      }
      actions.open = res;
    } else {
      actions.open = { skipped: true, prev: openCheck.prevRun.toISOString() };
    }
  } else {
    actions.open = { disabled: true };
  }

  return actions;
}

async function handleAddChannelInput(ctx) {
  const msg = ctx.message;
  const fwdChat =
    msg.forward_origin?.type === 'channel'
      ? msg.forward_origin.chat
      : msg.forward_from_chat;

  let targetChatId = null;
  if (fwdChat) {
    targetChatId = fwdChat.username ? `@${fwdChat.username}` : String(fwdChat.id);
  } else if (msg.text) {
    const raw = msg.text.trim();
    if (/^@[A-Za-z0-9_]{4,}$/.test(raw) || /^-100\d{5,}$/.test(raw) || /^-\d{5,}$/.test(raw)) {
      targetChatId = raw;
    } else if (/^https?:\/\/t\.me\/([A-Za-z0-9_]{4,})$/i.test(raw)) {
      const m = raw.match(/^https?:\/\/t\.me\/([A-Za-z0-9_]{4,})$/i);
      targetChatId = `@${m[1]}`;
    }
  }

  if (!targetChatId) {
    await ctx.reply(
      "❌ Noto'g'ri format! Kanal <code>@username</code> (masalan: <code>@Huquq_study</code>), <code>-100...</code> ID yuboring yoki kanaldan biror postni forward qiling.",
      {
        parse_mode: 'HTML',
        ...Markup.inlineKeyboard([[Markup.button.callback('❌ Bekor qilish', 'adm_cancel')]]),
      }
    );
    return;
  }

  try {
    const chatInfo = await ctx.telegram.getChat(targetChatId);
    const canonicalId = chatInfo.username ? `@${chatInfo.username}` : String(chatInfo.id);
    const title = chatInfo.title || canonicalId;

    let adminWarning = '';
    try {
      const me = await ctx.telegram.getMe();
      const member = await ctx.telegram.getChatMember(chatInfo.id, me.id);
      if (!['administrator', 'creator'].includes(member.status)) {
        adminWarning =
          '\n\n⚠️ <b>Diqqat:</b> Bot hali bu kanalga <b>admin</b> qilinmagan. Test yuborish uchun botni kanalga admin qiling!';
      }
    } catch (_) {
      adminWarning =
        "\n\n⚠️ <b>Eslatma:</b> Botning admin huquqini tekshirib bo'lmadi — kanalda bot admin ekanligiga ishonch hosil qiling.";
    }

    await addOrUpdateChannel(canonicalId, title);
    await setSetting('admin_input_state', '');

    const { text, keyboard } = await buildChannelsView();
    await ctx.reply(
      `✅ Kanal qo'shildi: <b>${escapeHtml(title)}</b> (<code>${escapeHtml(canonicalId)}</code>)${adminWarning}`,
      { parse_mode: 'HTML' }
    );
    await ctx.reply(text, { parse_mode: 'HTML', ...keyboard });
  } catch (err) {
    await ctx.reply(
      `❌ Kanalga ulanib bo'lmadi (<code>${escapeHtml(err.message)}</code>).\n\nAvval botni kanalga a'zo/admin qilib qo'shing va qayta urinib ko'ring.`,
      {
        parse_mode: 'HTML',
        ...Markup.inlineKeyboard([[Markup.button.callback('❌ Bekor qilish', 'adm_cancel')]]),
      }
    );
  }
}

function registerHandlers(bot, options = {}) {
  const isLocalPolling = Boolean(options.localPolling);

  const showHome = async (ctx) => {
    await setSetting('admin_input_state', '');
    const { text, keyboard } = await buildAdminHomeView();
    await ctx.reply(text, { parse_mode: 'HTML', ...keyboard });
  };

  bot.start(adminOnly, showHome);
  bot.command(['menu', 'admin'], adminOnly, showHome);

  bot.command('stats', adminOnly, async (ctx) => {
    try {
      const { text, keyboard } = await buildStatsView();
      await ctx.reply(text, { parse_mode: 'HTML', ...keyboard });
    } catch (err) {
      console.error('/stats xatosi:', err);
      await ctx.reply('❌ Statistikani olishda xatolik yuz berdi.');
    }
  });

  bot.command('next', adminOnly, async (ctx) => {
    try {
      const result = await sendNextTest(bot);
      if (result.sent) {
        await ctx.reply(
          `✅ Yuborildi: <b>Milliy sertifikat test | ${result.test.question_number}-savol</b> (<code>${result.test.variant}</code>)\n📢 Kanallar: ${result.deliveredTo.map((c) => `<code>${escapeHtml(c)}</code>`).join(', ')}`,
          { parse_mode: 'HTML' }
        );
      } else if (result.reason === 'no_channels') {
        await ctx.reply("⚠️ Hech qanday faol kanal yo'q! /menu orqali kanal qo'shing.");
      } else if (result.reason === 'empty') {
        await ctx.reply(
          'ℹ️ Zaxirada yuborilmagan yopiq test qolmagan.',
          Markup.inlineKeyboard([
            [Markup.button.callback('🔄 700 ta testni qayta boshlash', 'adm_reset_confirm')],
          ])
        );
      } else if (result.reason === 'busy') {
        await ctx.reply('⏳ Hozir boshqa test yuborilmoqda, biroz kuting.');
      } else {
        await ctx.reply(`❌ Test yuborilmadi: ${result.error?.message || "Noma'lum xato"}`);
      }
    } catch (err) {
      console.error('/next xatosi:', err);
      await ctx.reply('❌ Buyruqni bajarishda xatolik yuz berdi.');
    }
  });

  bot.command('interval', adminOnly, async (ctx) => {
    try {
      const rawText = ctx.message?.text || '';
      const newSchedule = rawText.replace(/^\/interval(?:@\w+)?\s*/i, '').trim();

      if (!newSchedule) {
        const { text, keyboard } = await buildIntervalView();
        await ctx.reply(text, { parse_mode: 'HTML', ...keyboard });
        return;
      }

      if (!cron.validate(newSchedule)) {
        await ctx.reply(
          "❌ Noto'g'ri cron formati! Masalan: <code>/interval 0 */2 * * *</code>",
          { parse_mode: 'HTML' }
        );
        return;
      }

      await setSetting('cron_schedule', newSchedule);
      if (isLocalPolling) startScheduler(bot, newSchedule);

      await ctx.reply(
        `✅ Yuborish jadvali yangilandi: <code>${escapeHtml(newSchedule)}</code>`,
        { parse_mode: 'HTML' }
      );
    } catch (err) {
      console.error('/interval xatosi:', err);
      await ctx.reply('❌ Jadvalni yangilashda xatolik yuz berdi.');
    }
  });

  // --- Admin Inline Callbacks ---
  bot.action('adm_home', adminOnly, async (ctx) => {
    await setSetting('admin_input_state', '');
    await ctx.answerCbQuery();
    const { text, keyboard } = await buildAdminHomeView();
    await renderMenuMessage(ctx, text, keyboard);
  });

  bot.action('adm_cancel', adminOnly, async (ctx) => {
    await setSetting('admin_input_state', '');
    await ctx.answerCbQuery('Bekor qilindi');
    const { text, keyboard } = await buildAdminHomeView();
    await renderMenuMessage(ctx, text, keyboard);
  });

  bot.action('adm_stats', adminOnly, async (ctx) => {
    await ctx.answerCbQuery();
    const { text, keyboard } = await buildStatsView();
    await renderMenuMessage(ctx, text, keyboard);
  });

  bot.action(/^adm_solvers_(\d+)$/, adminOnly, async (ctx) => {
    const offset = Number(ctx.match[1]);
    await ctx.answerCbQuery();
    const { text, keyboard } = await buildSolversView(offset);
    await renderMenuMessage(ctx, text, keyboard);
  });

  bot.action('adm_leaderboard', adminOnly, async (ctx) => {
    await ctx.answerCbQuery();
    const { text, keyboard } = await buildLeaderboardView();
    await renderMenuMessage(ctx, text, keyboard);
  });

  bot.action('adm_toggle_mode', adminOnly, async (ctx) => {
    const current = await getSetting('send_mode', 'random');
    const next = current === 'sequential' ? 'random' : 'sequential';
    await setSetting('send_mode', next);
    await ctx.answerCbQuery(
      next === 'random' ? '🔀 Tasodifiy (Random) rejim yoqildi' : '🔢 Ketma-ket rejim yoqildi'
    );
    const { text, keyboard } = await buildAdminHomeView();
    await renderMenuMessage(ctx, text, keyboard);
  });

  bot.action('adm_post_stats', adminOnly, async (ctx) => {
    await ctx.answerCbQuery('Statistika yuborilmoqda...');
    const res = await postChannelStats(bot);
    if (res.sent) {
      await ctx.reply(
        `✅ Statistika va reyting kanallarga yuborildi: ${res.deliveredTo.map((c) => `<code>${escapeHtml(c)}</code>`).join(', ')}`,
        { parse_mode: 'HTML' }
      );
    } else if (res.reason === 'no_channels') {
      await ctx.reply('⚠️ Faol kanal tanlanmagan!');
    } else {
      await ctx.reply(`❌ Yuborishda xatolik: ${res.error?.message || "Noma'lum xato"}`);
    }
  });

  bot.action('adm_next', adminOnly, async (ctx) => {
    await safeAnswerCbQuery(ctx, 'Yuborilmoqda...');
    const result = await sendNextTest(bot);
    if (result.sent) {
      await ctx.reply(
        `✅ Yuborildi: <b>Milliy sertifikat test | ${result.test.question_number}-savol</b> (<code>${result.test.variant}</code>)\n📢 Kanallar: ${result.deliveredTo.map((c) => `<code>${escapeHtml(c)}</code>`).join(', ')}`,
        { parse_mode: 'HTML' }
      );
    } else if (result.reason === 'no_channels') {
      await ctx.reply('⚠️ Faol kanal tanlanmagan!');
    } else if (result.reason === 'empty') {
      await ctx.reply(
        'ℹ️ Zaxirada yuborilmagan yopiq test qolmagan.',
        Markup.inlineKeyboard([
          [Markup.button.callback('🔄 700 ta testni qayta boshlash', 'adm_reset_confirm')],
        ])
      );
    } else if (result.reason === 'busy') {
      await ctx.reply('⏳ Hozir boshqa test yuborilmoqda.');
    } else {
      await ctx.reply(`❌ Test yuborilmadi: ${result.error?.message || "Noma'lum xato"}`);
    }
  });

  bot.action('adm_next_open', adminOnly, async (ctx) => {
    await safeAnswerCbQuery(ctx, 'Ochiq savol yuborilmoqda...');
    const result = await sendNextOpenQuestion(bot);
    if (result.sent) {
      const oq = result.openQuestion;
      await ctx.reply(
        `✅ Kun masalasi yuborildi: <b>${oq.variant} | ${oq.question_number}-savol</b>\n📢 Kanallar: ${result.deliveredTo.map((c) => `<code>${escapeHtml(c)}</code>`).join(', ')}`,
        { parse_mode: 'HTML' }
      );
    } else if (result.reason === 'no_channels') {
      await ctx.reply('⚠️ Faol kanal tanlanmagan!');
    } else if (result.reason === 'empty') {
      await ctx.reply(
        "ℹ️ Barcha 200 ta ochiq savol yuborilib bo'lgan.",
        Markup.inlineKeyboard([
          [Markup.button.callback('🔄 Ochiq savollarni qayta boshlash', 'adm_reset_confirm')],
        ])
      );
    } else if (result.reason === 'busy') {
      await ctx.reply('⏳ Hozir ochiq savol yuborilmoqda.');
    } else {
      await ctx.reply(`❌ Yuborilmadi: ${result.error?.message || "Noma'lum xato"}`);
    }
  });

  bot.action('adm_reset_confirm', adminOnly, async (ctx) => {
    await ctx.answerCbQuery();
    const [stats, openStats] = await Promise.all([getStats(), getOpenQuestionStats()]);
    await renderMenuMessage(
      ctx,
      [
        '🔄 <b>Testlarni qayta boshlash</b>',
        '',
        `📚 Yopiq testlar: <b>${stats.sent}</b> ta yuborilgan, <b>${stats.remaining}</b> ta qolgan.`,
        `🧠 Ochiq savollar: <b>${openStats.sent}</b> ta yuborilgan, <b>${openStats.remaining}</b> ta qolgan.`,
        '',
        'Qayta boshlashda rasmlar va Telegram <code>file_id</code> lari saqlanib qoladi, faqat <code>is_sent = 0</code> holatiga qaytariladi.',
        '',
        "⚠️ <b>Qaysi to'plamni qayta boshlamoqchisiz?</b>",
      ].join('\n'),
      Markup.inlineKeyboard([
        [Markup.button.callback('✅ 700 ta yopiq testni qayta boshlash', 'adm_reset_do')],
        [Markup.button.callback('✅ 200 ta ochiq savolni qayta boshlash', 'adm_reset_open_do')],
        [Markup.button.callback('❌ Bekor qilish', 'adm_home')],
      ])
    );
  });

  bot.action('adm_reset_do', adminOnly, async (ctx) => {
    const count = await resetAllTestsSentStatus();
    await ctx.answerCbQuery(`✅ ${count} ta test qayta faollashtirildi!`, { show_alert: true });
    const { text, keyboard } = await buildAdminHomeView();
    await renderMenuMessage(ctx, text, keyboard);
  });

  bot.action('adm_reset_open_do', adminOnly, async (ctx) => {
    const count = await resetAllOpenQuestionsSentStatus();
    await ctx.answerCbQuery(`✅ ${count} ta ochiq savol qayta faollashtirildi!`, { show_alert: true });
    const { text, keyboard } = await buildAdminHomeView();
    await renderMenuMessage(ctx, text, keyboard);
  });

  bot.action('adm_channels', adminOnly, async (ctx) => {
    await setSetting('admin_input_state', '');
    await ctx.answerCbQuery();
    const { text, keyboard } = await buildChannelsView();
    await renderMenuMessage(ctx, text, keyboard);
  });

  bot.action(/^adm_ch_toggle_(\d+)$/, adminOnly, async (ctx) => {
    const chId = Number(ctx.match[1]);
    const updated = await toggleChannel(chId);
    if (!updated) {
      await ctx.answerCbQuery('Kanal topilmadi', { show_alert: true });
      return;
    }
    await ctx.answerCbQuery(updated.is_active ? '✅ Kanal yoqildi' : "⏸ Kanal o'chirildi");
    const { text, keyboard } = await buildChannelsView();
    await renderMenuMessage(ctx, text, keyboard);
  });

  bot.action(/^adm_ch_del_(\d+)$/, adminOnly, async (ctx) => {
    const chId = Number(ctx.match[1]);
    const ch = await getChannelById(chId);
    if (!ch) {
      await ctx.answerCbQuery('Kanal topilmadi', { show_alert: true });
      return;
    }
    await deleteChannel(chId);
    await ctx.answerCbQuery(`🗑 O'chirildi: ${ch.chat_id}`);
    const { text, keyboard } = await buildChannelsView();
    await renderMenuMessage(ctx, text, keyboard);
  });

  bot.action('adm_ch_add', adminOnly, async (ctx) => {
    await setSetting('admin_input_state', 'waiting_channel');
    await ctx.answerCbQuery();
    await renderMenuMessage(
      ctx,
      [
        "➕ <b>Yangi kanal qo'shish</b>",
        '',
        'Quyidagilardan birini yuboring:',
        '1️⃣ Kanal username: <code>@kanal_nomi</code>',
        '2️⃣ Yopiq kanal ID: <code>-1001234567890</code>',
        '3️⃣ Yoki shu kanaldan biror postni menga <b>Forward</b> qiling.',
        '',
        "<i>Eslatma: Bot ushbu kanalda Admin bo'lishi kerak.</i>",
      ].join('\n'),
      Markup.inlineKeyboard([[Markup.button.callback('❌ Bekor qilish', 'adm_cancel')]])
    );
  });

  bot.action('adm_interval', adminOnly, async (ctx) => {
    await setSetting('admin_input_state', '');
    await ctx.answerCbQuery();
    const { text, keyboard } = await buildIntervalView();
    await renderMenuMessage(ctx, text, keyboard);
  });

  bot.action(/^adm_int_([a-z0-9]+)$/, adminOnly, async (ctx) => {
    const key = ctx.match[1];
    if (key === 'custom') {
      await setSetting('admin_input_state', 'waiting_interval');
      await ctx.answerCbQuery();
      await renderMenuMessage(
        ctx,
        [
          '✍️ <b>Cron intervalini kiriting</b>',
          '',
          'Misollar:',
          '• <code>*/15 * * * *</code> — har 15 daqiqada',
          '• <code>0 */2 * * *</code> — har 2 soatda',
          '• <code>0 9,14,20 * * *</code> — har kuni 09:00, 14:00, 20:00 da',
        ].join('\n'),
        Markup.inlineKeyboard([[Markup.button.callback('❌ Bekor qilish', 'adm_cancel')]])
      );
      return;
    }

    const preset = INTERVAL_PRESETS.find((p) => p.key === key);
    if (!preset) {
      await ctx.answerCbQuery("Noto'g'ri tanlov", { show_alert: true });
      return;
    }

    await setSetting('cron_schedule', preset.cron);
    if (isLocalPolling) startScheduler(bot, preset.cron);
    await ctx.answerCbQuery(`✅ Yangilandi: ${preset.cron}`);
    const { text, keyboard } = await buildIntervalView();
    await renderMenuMessage(ctx, text, keyboard);
  });

  bot.action('adm_stats_interval', adminOnly, async (ctx) => {
    await setSetting('admin_input_state', '');
    await ctx.answerCbQuery();
    const { text, keyboard } = await buildStatsIntervalView();
    await renderMenuMessage(ctx, text, keyboard);
  });

  bot.action('adm_st_toggle', adminOnly, async (ctx) => {
    const sched = await getScheduleConfig();
    const nextEnabled = !sched.statsEnabled;
    await setSetting('stats_auto_enabled', nextEnabled ? '1' : '0');
    if (isLocalPolling) startStatsScheduler(bot, sched.statsCron, nextEnabled);
    await ctx.answerCbQuery(nextEnabled ? '✅ Kunlik statistika yoqildi' : "⏸ O'chirildi");
    const { text, keyboard } = await buildStatsIntervalView();
    await renderMenuMessage(ctx, text, keyboard);
  });

  bot.action(/^adm_st_([a-z0-9_]+)$/, adminOnly, async (ctx) => {
    const key = ctx.match[1];
    if (key === 'custom') {
      await setSetting('admin_input_state', 'waiting_stats_interval');
      await ctx.answerCbQuery();
      await renderMenuMessage(
        ctx,
        [
          '✍️ <b>Kunlik statistika uchun cron kiriting</b>',
          '',
          'Misollar (kuniga 2 marta):',
          '• <code>0 12,21 * * *</code> — 12:00 va 21:00 da',
          '• <code>0 9,20 * * *</code> — 09:00 va 20:00 da',
        ].join('\n'),
        Markup.inlineKeyboard([[Markup.button.callback('❌ Bekor qilish', 'adm_cancel')]])
      );
      return;
    }

    const preset = STATS_INTERVAL_PRESETS.find((p) => p.key === key);
    if (!preset) {
      await ctx.answerCbQuery("Noto'g'ri tanlov", { show_alert: true });
      return;
    }

    await setSetting('stats_cron_schedule', preset.cron);
    await setSetting('stats_auto_enabled', '1');
    if (isLocalPolling) startStatsScheduler(bot, preset.cron, true);
    await ctx.answerCbQuery(`✅ Yangilandi: ${preset.cron}`);
    const { text, keyboard } = await buildStatsIntervalView();
    await renderMenuMessage(ctx, text, keyboard);
  });

  bot.action('adm_open_interval', adminOnly, async (ctx) => {
    await setSetting('admin_input_state', '');
    await ctx.answerCbQuery();
    const { text, keyboard } = await buildOpenIntervalView();
    await renderMenuMessage(ctx, text, keyboard);
  });

  bot.action('adm_op_toggle', adminOnly, async (ctx) => {
    const sched = await getScheduleConfig();
    const nextEnabled = !sched.openEnabled;
    await setSetting('open_auto_enabled', nextEnabled ? '1' : '0');
    if (isLocalPolling) startOpenScheduler(bot, sched.openCron, nextEnabled);
    await ctx.answerCbQuery(nextEnabled ? '✅ Kun masalasi yoqildi' : "⏸ O'chirildi");
    const { text, keyboard } = await buildOpenIntervalView();
    await renderMenuMessage(ctx, text, keyboard);
  });

  bot.action(/^adm_op_([a-z0-9_]+)$/, adminOnly, async (ctx) => {
    const key = ctx.match[1];
    if (key === 'custom') {
      await setSetting('admin_input_state', 'waiting_open_interval');
      await ctx.answerCbQuery();
      await renderMenuMessage(
        ctx,
        [
          '✍️ <b>Kun masalasi (ochiq savol) uchun cron kiriting</b>',
          '',
          'Misollar:',
          '• <code>0 20 * * *</code> — har kuni kechqurun 20:00 da',
          '• <code>30 19 * * *</code> — har kuni 19:30 da',
        ].join('\n'),
        Markup.inlineKeyboard([[Markup.button.callback('❌ Bekor qilish', 'adm_cancel')]])
      );
      return;
    }

    const preset = OPEN_INTERVAL_PRESETS.find((p) => p.key === key);
    if (!preset) {
      await ctx.answerCbQuery("Noto'g'ri tanlov", { show_alert: true });
      return;
    }

    await setSetting('open_cron_schedule', preset.cron);
    await setSetting('open_auto_enabled', '1');
    if (isLocalPolling) startOpenScheduler(bot, preset.cron, true);
    await ctx.answerCbQuery(`✅ Yangilandi: ${preset.cron}`);
    const { text, keyboard } = await buildOpenIntervalView();
    await renderMenuMessage(ctx, text, keyboard);
  });

  bot.on('message', adminOnly, async (ctx, next) => {
    if (ctx.chat?.type !== 'private') {
      return next();
    }
    const adminInputState = await getSetting('admin_input_state', '');
    if (!adminInputState) {
      return next();
    }

    if (adminInputState === 'waiting_channel') {
      await handleAddChannelInput(ctx);
      return;
    }

    if (
      adminInputState === 'waiting_interval' ||
      adminInputState === 'waiting_stats_interval' ||
      adminInputState === 'waiting_open_interval'
    ) {
      const expr = (ctx.message.text || '').trim();
      if (!cron.validate(expr)) {
        await ctx.reply(
          "❌ Noto'g'ri cron formati! Masalan: <code>0 */2 * * *</code> yoki <code>0 20 * * *</code>",
          {
            parse_mode: 'HTML',
            ...Markup.inlineKeyboard([[Markup.button.callback('❌ Bekor qilish', 'adm_cancel')]]),
          }
        );
        return;
      }

      await setSetting('admin_input_state', '');
      if (adminInputState === 'waiting_interval') {
        await setSetting('cron_schedule', expr);
        if (isLocalPolling) startScheduler(bot, expr);
        await ctx.reply(`✅ Test yuborish jadvali yangilandi: <code>${escapeHtml(expr)}</code>`, {
          parse_mode: 'HTML',
        });
      } else if (adminInputState === 'waiting_stats_interval') {
        await setSetting('stats_cron_schedule', expr);
        await setSetting('stats_auto_enabled', '1');
        if (isLocalPolling) startStatsScheduler(bot, expr, true);
        await ctx.reply(`✅ Statistika yuborish jadvali yangilandi: <code>${escapeHtml(expr)}</code>`, {
          parse_mode: 'HTML',
        });
      } else {
        await setSetting('open_cron_schedule', expr);
        await setSetting('open_auto_enabled', '1');
        if (isLocalPolling) startOpenScheduler(bot, expr, true);
        await ctx.reply(`✅ Kun masalasi jadvali yangilandi: <code>${escapeHtml(expr)}</code>`, {
          parse_mode: 'HTML',
        });
      }

      const { text, keyboard } = await buildAdminHomeView();
      await ctx.reply(text, { parse_mode: 'HTML', ...keyboard });
    }
  });

  // --- Public Quiz Answer Callback (1-attempt only) ---
  bot.action(/^ans_(\d+)_([ABCD])$/, async (ctx) => {
    try {
      const testId = Number(ctx.match[1]);
      const chosen = ctx.match[2];
      const test = await getTestById(testId);

      if (!test) {
        await ctx.answerCbQuery("⚠️ Kechirasiz, ushbu test bazadan topilmadi.", {
          show_alert: true,
        });
        return;
      }

      const isCorrect = chosen === test.correct_answer;

      if (ctx.from) {
        const result = await recordUserAnswer({
          testId: test.id,
          user: ctx.from,
          selectedAnswer: chosen,
          isCorrect,
        });

        if (!result.isFirstAttempt) {
          await ctx.answerCbQuery(
            `⚠️ Siz allaqachon javob bergansiz!\n\nSizning javobingiz: ${result.selectedAnswer}\nTo'g'ri javob: ${test.correct_answer}`,
            { show_alert: true }
          );
          return;
        }
      }

      await ctx.answerCbQuery(
        formatAnswerAlert(isCorrect, test.correct_answer, test.explanation),
        { show_alert: true }
      );
    } catch (err) {
      console.error('Callback query xatosi:', err);
      try {
        await ctx.answerCbQuery("⚠️ Xatolik yuz berdi, qayta urinib ko'ring.", {
          show_alert: false,
        });
      } catch (_) {
        // Ignore expired callback query errors
      }
    }
  });
}

function createBot(options = {}) {
  if (!config.BOT_TOKEN) {
    throw new Error("BOT_TOKEN ko'rsatilmagan!");
  }
  const agent = new https.Agent({ family: 4, keepAlive: false });
  const bot = new Telegraf(config.BOT_TOKEN, {
    telegram: { agent },
  });
  bot.catch((err, ctx) => {
    console.error(`Telegraf xatosi (${ctx.updateType}):`, err);
  });
  registerHandlers(bot, options);
  return bot;
}

/**
 * Prepare DB & handle one incoming Telegram webhook update (for Vercel).
 */
async function handleWebhookUpdate(update, baseUrl = '') {
  if (baseUrl) runtimePublicUrl = baseUrl;
  await initDb();
  await ensureInitialChannel();
  const bot = createBot({ localPolling: false });
  await bot.handleUpdate(update);
}

/**
 * Prepare DB & create a bot instance for Vercel cron routes.
 */
async function prepareServerlessBot(baseUrl = '') {
  if (baseUrl) runtimePublicUrl = baseUrl;
  await initDb();
  await ensureInitialChannel();
  return createBot({ localPolling: false });
}

/**
 * Local long-polling + node-cron startup (for npm start / PM2).
 */
async function bootstrap() {
  if (!config.BOT_TOKEN) {
    console.error("❌ .env faylida BOT_TOKEN ko'rsatilmagan!");
    process.exit(1);
  }
  if (!config.ADMIN_ID) {
    console.error("❌ .env faylida ADMIN_ID ko'rsatilmagan!");
    process.exit(1);
  }

  await initDb();
  await ensureInitialChannel();

  const [stats, openStats, channels, sched] = await Promise.all([
    getStats(),
    getOpenQuestionStats(),
    getChannels(),
    getScheduleConfig(),
  ]);

  console.log(
    `[DB] Yopiq testlar: ${stats.sent}/${stats.total} | Ochiq savollar: ${openStats.sent}/${openStats.total} | Kanallar: ${channels.length}`
  );
  if (stats.total === 0) {
    console.warn('⚠️ Baza bo\'sh! Avval "npm run parse" buyrug\'ini ishga tushiring.');
  }

  const bot = createBot({ localPolling: true });
  startScheduler(bot, sched.testCron);
  startStatsScheduler(bot, sched.statsCron, sched.statsEnabled);
  startOpenScheduler(bot, sched.openCron, sched.openEnabled);

  const shutdown = async (signal) => {
    console.log(`\n[${signal}] Bot to'xtatilmoqda...`);
    if (cronTask) cronTask.stop();
    if (statsCronTask) statsCronTask.stop();
    if (openCronTask) openCronTask.stop();
    bot.stop(signal);
    await closeDb();
    process.exit(0);
  };

  process.once('SIGINT', () => shutdown('SIGINT'));
  process.once('SIGTERM', () => shutdown('SIGTERM'));

  await bot.launch();
  console.log('🤖 Bot muvaffaqiyatli ishga tushdi!');
}

if (require.main === module) {
  bootstrap().catch(async (err) => {
    console.error('Botni ishga tushirishda fatal xatolik:', err);
    await closeDb();
    process.exit(1);
  });
}

module.exports = {
  formatCorrectAlert,
  formatAnswerAlert,
  buildTestCaption,
  buildOpenQuestionCaption,
  buildChannelStatsMessage,
  resolvePhotoInput,
  sendNextTest,
  sendNextOpenQuestion,
  postChannelStats,
  startScheduler,
  startStatsScheduler,
  startOpenScheduler,
  runCronTick,
  registerHandlers,
  createBot,
  handleWebhookUpdate,
  prepareServerlessBot,
  ensureInitialChannel,
  bootstrap,
};
