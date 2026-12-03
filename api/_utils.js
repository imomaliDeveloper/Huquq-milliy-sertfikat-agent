const config = require('../src/config');

function getRequestBaseUrl(req) {
  if (config.PUBLIC_URL) return config.PUBLIC_URL;
  const proto = req.headers['x-forwarded-proto'] || 'https';
  const host = req.headers['x-forwarded-host'] || req.headers.host;
  return host ? `${proto}://${host}` : '';
}

function isAuthorizedCron(req) {
  if (!config.CRON_SECRET) return true;
  const authHeader = req.headers.authorization || '';
  const bearer = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
  const querySecret = req.query?.secret || '';
  return bearer === config.CRON_SECRET || querySecret === config.CRON_SECRET;
}

module.exports = {
  getRequestBaseUrl,
  isAuthorizedCron,
};
