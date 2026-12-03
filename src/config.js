const path = require('path');
require('dotenv').config({ path: path.resolve(__dirname, '..', '.env') });

const ROOT_DIR = path.resolve(__dirname, '..');

function computeDefaultPublicUrl() {
  if (process.env.PUBLIC_URL) return process.env.PUBLIC_URL.replace(/\/$/, '');
  if (process.env.VERCEL_PROJECT_PRODUCTION_URL) {
    return `https://${process.env.VERCEL_PROJECT_PRODUCTION_URL}`;
  }
  if (process.env.VERCEL_URL) {
    return `https://${process.env.VERCEL_URL}`;
  }
  return '';
}

module.exports = {
  ROOT_DIR,
  PDF_PATH: path.join(ROOT_DIR, 'HUQUQ_MILLIY_SERTIFIKAT_20_VARIANT_KITOB.pdf'),
  IMAGES_DIR: path.join(ROOT_DIR, 'public', 'images'),
  DB_PATH: path.join(ROOT_DIR, 'data', 'tests.db'),
  BOT_TOKEN: process.env.BOT_TOKEN || '',
  CHANNEL_ID: process.env.CHANNEL_ID || '',
  ADMIN_ID: process.env.ADMIN_ID || '',
  CRON_SCHEDULE: process.env.CRON_SCHEDULE || '0 */2 * * *',
  STATS_CRON_SCHEDULE: process.env.STATS_CRON_SCHEDULE || '0 12,21 * * *',
  OPEN_CRON_SCHEDULE: process.env.OPEN_CRON_SCHEDULE || '0 20 * * *',
  TURSO_DATABASE_URL: process.env.TURSO_DATABASE_URL || '',
  TURSO_AUTH_TOKEN: process.env.TURSO_AUTH_TOKEN || '',
  WEBHOOK_SECRET: process.env.WEBHOOK_SECRET || '',
  CRON_SECRET: process.env.CRON_SECRET || '',
  PUBLIC_URL: computeDefaultPublicUrl(),
};
