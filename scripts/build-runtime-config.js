const fs = require('fs');
const path = require('path');
const dotenv = require('dotenv');

dotenv.config({ path: path.join(process.cwd(), '.env') });

const allowed = [
  'ADEEGO_API_URL',
  'ADEEGO_PRINTER_IP',
  'ADEEGO_PRINTER_SUBNET',
  'OPENAI_MODEL',
  'OPENAI_OAUTH_PORT',
  'OPENAI_OAUTH_ORIGINATOR',
];
const config = Object.fromEntries(
  allowed.filter((key) => process.env[key]).map((key) => [key, process.env[key]])
);

const couchUrl = String(process.env.ADEEGO_COUCHDB_URL || process.env.COUCHDB_URL || '').trim();
if (couchUrl) {
  try {
    const parsed = new URL(couchUrl);
    if (!parsed.username && !parsed.password) config.ADEEGO_COUCHDB_URL = couchUrl;
    else console.warn('CouchDB URL contains credentials and was excluded from the packaged runtime config.');
  } catch {
    console.warn('Invalid CouchDB URL was excluded from the packaged runtime config.');
  }
}

fs.mkdirSync(path.join(process.cwd(), 'out'), { recursive: true });
fs.writeFileSync(
  path.join(process.cwd(), 'out', 'runtime-config.json'),
  `${JSON.stringify(config, null, 2)}\n`,
  { mode: 0o644 }
);
