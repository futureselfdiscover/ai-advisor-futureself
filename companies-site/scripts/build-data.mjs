// Optional: writes data/companies.json (a local copy of the company rows) for
// offline previews. The live site reads Izza's list directly, so this is not
// needed to deploy. Run: node scripts/build-data.mjs [path-to-source]
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const { toCompanyRows } = require('../lib/transform.js');

const here = path.dirname(fileURLToPath(import.meta.url));
const src = process.argv[2] || path.join(here, '..', '..', 'backend', 'data', 'companies.json');
const out = path.join(here, '..', 'data', 'companies.json');
const rows = toCompanyRows(JSON.parse(fs.readFileSync(src, 'utf8')));
fs.mkdirSync(path.dirname(out), { recursive: true });
fs.writeFileSync(out, JSON.stringify(rows));
console.log('wrote', rows.length, 'companies to', out);
