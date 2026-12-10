// FutureSelf company pages: one serverless function renders every page.
//   /                      company directory (search + filters)
//   /companies/<slug>      one company's page
//   /index.json            compact list the directory searches
//   /sitemap.xml           every company page, for search engines
// Data: by default the live employer list in the repo (Izza's backend/data/companies.json),
// read straight from GitHub and refreshed every 10 minutes, so a company added there
// gets a page with no deploy. Set COMPANY_SOURCE=supabase (plus SUPABASE_URL and
// SUPABASE_ANON_KEY) to read the Supabase "companies" table instead.
const { toCompanyRows } = require('../lib/transform.js');
const DATA_URL = process.env.COMPANY_DATA_URL ||
  'https://raw.githubusercontent.com/futureselfdiscover/ai-advisor-futureself/main/backend/data/companies.json';

const FUTURESELF_URL = 'https://futureselfdiscover.com';

const FIELD_LABELS = {
  business_operations: 'Business & Operations', software_tech: 'Software & Tech', data_ai: 'Data & AI',
  government_policy: 'Government & Policy', electrical_hardware: 'Electrical & Hardware', healthcare_systems: 'Healthcare',
  environment_climate: 'Environment & Climate', higher_ed_edtech: 'Higher Ed & EdTech', economics_research: 'Economics & Research',
  cybersecurity: 'Cybersecurity', psychology_mental_health: 'Psychology & Mental Health', energy: 'Energy',
  performing_arts: 'Performing Arts', media_journalism: 'Media & Journalism', hr_org_development: 'HR & People',
  history_heritage: 'History & Heritage', research_labs: 'Research Labs', civil_construction: 'Civil & Construction',
  child_family_services: 'Child & Family Services', philosophy_ethics: 'Philosophy & Ethics', finance_banking: 'Finance & Banking',
  mechanical_aerospace: 'Mechanical & Aerospace', special_education: 'Special Education', public_health: 'Public Health',
  nonprofit_advocacy: 'Nonprofit & Advocacy', law_legal: 'Law & Legal', art_design: 'Art & Design',
  communications_pr: 'Communications & PR', biotech_pharma: 'Biotech & Pharma', chemical_materials: 'Chemical & Materials',
  consumer_retail: 'Consumer & Retail', consulting: 'Consulting', languages_culture: 'Languages & Culture',
  k12_education: 'K-12 Education', biomedical_devices: 'Biomedical Devices', insurance_risk: 'Insurance & Risk', music: 'Music',
  real_estate_planning: 'Real Estate & Planning', national_security: 'National Security', hospitality_tourism: 'Hospitality & Tourism',
  sports_recreation: 'Sports & Recreation'
};
const TYPE_LABELS = {
  fortune_500: 'Fortune 500', big_tech: 'Big Tech', big_four: 'Big Four', startup: 'Startup', large: 'Large company',
  large_private: 'Large private', mid_size: 'Mid-size', small_business: 'Small business', nonprofit: 'Nonprofit',
  government: 'Government', consulting: 'Consulting', nashville: 'Nashville', tennessee: 'Tennessee'
};
const label = (map, k) => map[k] || String(k).replace(/_/g, ' ').replace(/\b\w/g, (m) => m.toUpperCase());
const esc = (v) => String(v == null ? '' : v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const safeUrl = (u) => (/^https?:\/\//i.test(String(u || '')) ? String(u) : '#');

// ---------- data ----------
let cache = null, cacheAt = 0;
async function loadCompanies() {
  if (cache && Date.now() - cacheAt < 10 * 60 * 1000) return cache;
  try {
    if (process.env.COMPANY_SOURCE === 'supabase' && process.env.SUPABASE_URL && process.env.SUPABASE_ANON_KEY) {
      const r = await fetch(process.env.SUPABASE_URL + '/rest/v1/companies?select=*&order=name.asc', {
        headers: { apikey: process.env.SUPABASE_ANON_KEY, Authorization: 'Bearer ' + process.env.SUPABASE_ANON_KEY }
      });
      if (r.ok) { cache = await r.json(); cacheAt = Date.now(); return cache; }
    } else {
      const r = await fetch(DATA_URL);
      if (r.ok) { cache = toCompanyRows(await r.json()); cacheAt = Date.now(); return cache; }
    }
  } catch (e) { /* fall through to the last good copy */ }
  if (cache && cache.length) return cache;                   // keep serving the last good list
  try {                                                      // optional local copy (scripts/build-data.mjs)
    cache = JSON.parse(require('fs').readFileSync(require('path').join(__dirname, '..', 'data', 'companies.json'), 'utf8'));
    cacheAt = Date.now();
  } catch (e) { cache = []; cacheAt = 0; }                   // empty: try the source again next request
  return cache;
}

// ---------- shared look ----------
// Brand: FutureSelf logo blue, deep navy, warm gold (three colors), Raleway like Hivebrite.
const HIVEBRITE_LINKS = [
  ['Home', FUTURESELF_URL],
  ['Companies', '/'],
  ['Applications & Interviews', FUTURESELF_URL + '/page/application-and-interviews']
];
const CSS = `
:root{--navy:#1E3246;--slate:#2B3E50;--sky:#4A90E2;--sky-ink:#2F73C9;--sky-soft:#EAF3FD;--gold:#F2B33D;--gold-ink:#8A5A00;--gold-soft:#FFF4DC;
--ink:#1B2836;--muted:#5B6B7E;--line:#DFE6EE;--bg:#F6F8FB;--card:#fff;--radius:16px}
*{box-sizing:border-box}html{scroll-behavior:smooth}
body{margin:0;background:var(--bg);color:var(--ink);font:15px/1.6 Raleway,'Segoe UI',system-ui,-apple-system,Arial,sans-serif}
a{color:inherit}img{display:block}
.wrap{max-width:1180px;margin:0 auto;padding:0 24px}
.top{background:#fff;border-bottom:1px solid var(--line);position:sticky;top:0;z-index:20}
.top .wrap{height:66px;display:flex;align-items:center;gap:22px}
.brand{display:flex;align-items:center;gap:10px;text-decoration:none;color:#111;font-weight:500;font-size:21px;letter-spacing:-.2px;flex:none}
.brand img{width:36px;height:36px}
.menu{display:flex;gap:4px;align-items:center;flex:1}
.menu a{padding:8px 12px;border-radius:8px;text-decoration:none;font-weight:600;font-size:14px;color:#3A4756}
.menu a:hover{background:var(--bg)}.menu a.on{color:var(--navy);box-shadow:inset 0 -2px 0 var(--gold);border-radius:0}
.btn{display:inline-flex;align-items:center;gap:8px;padding:10px 16px;border-radius:10px;font-weight:700;font-size:14px;text-decoration:none;border:1px solid transparent;cursor:pointer;transition:transform .15s,box-shadow .15s,background .15s;white-space:nowrap}
.btn:hover{transform:translateY(-1px)}
.btn-navy{background:var(--navy);color:#fff}.btn-navy:hover{box-shadow:0 8px 18px rgba(30,50,70,.25)}
.btn-gold{background:var(--gold);color:var(--navy)}.btn-gold:hover{box-shadow:0 8px 18px rgba(242,179,61,.35)}
.btn-ghost{background:rgba(255,255,255,.06);border-color:rgba(255,255,255,.4);color:#fff}
.btn-line{background:#fff;border-color:var(--line);color:var(--navy)}
.pill{display:inline-block;padding:4px 10px;border-radius:999px;font-size:12px;font-weight:700;margin:0 6px 6px 0}
.pill.sky{background:var(--sky-soft);color:var(--sky-ink)}.pill.gold{background:var(--gold-soft);color:var(--gold-ink)}.pill.gray{background:#EEF2F6;color:#46546A}
.badge{flex:none;border-radius:14px;background:var(--sky-soft);color:var(--navy);display:grid;place-items:center;font-weight:800;border:1px solid #D3E4F8}
.hero{position:relative;overflow:hidden;background:radial-gradient(120% 140% at 100% 0%,rgba(74,144,226,.35) 0%,rgba(74,144,226,0) 55%),linear-gradient(135deg,#16263A 0%,var(--navy) 55%,#24405C 100%);color:#fff}
.hero .mark-bg{position:absolute;right:-40px;top:50%;transform:translateY(-50%);width:340px;height:340px;opacity:.07;pointer-events:none}
.eyebrow{font-size:12px;font-weight:800;letter-spacing:.12em;color:var(--gold);text-transform:uppercase}
.h2{display:flex;align-items:center;gap:10px;margin:0 0 14px;font-size:20px;color:var(--navy)}
.h2:before{content:"";width:4px;height:20px;border-radius:2px;background:var(--gold)}
.foot{background:var(--navy);color:#C9D5E2;margin-top:48px}
.foot .wrap{padding:34px 24px 30px;display:grid;grid-template-columns:1.2fr 1fr;gap:24px;align-items:start}
.foot img{width:190px;height:auto;margin-bottom:8px}
.foot .links a{display:inline-block;margin:0 16px 8px 0;color:#fff;text-decoration:none;font-weight:600;font-size:14px}
.foot .links a:hover{color:var(--gold)}
.foot small{display:block;color:#93A4B7;font-size:12px;line-height:1.55;margin-top:6px}
:focus-visible{outline:3px solid var(--gold);outline-offset:2px}
@media(max-width:900px){.menu{display:none}.top .wrap{justify-content:space-between}.foot .wrap{grid-template-columns:1fr}}
@media(max-width:600px){.wrap{padding:0 16px}.brand span{display:none}}
`;
function shell({ title, description, canonical, body, extraHead = '' }) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)}</title><meta name="description" content="${esc(description)}">${canonical ? `<link rel="canonical" href="${esc(canonical)}">` : ''}
<link rel="icon" href="/brand/futureself-mark.png"><meta property="og:image" content="/brand/futureself-logo.png">
<link rel="preconnect" href="https://fonts.googleapis.com"><link href="https://fonts.googleapis.com/css2?family=Raleway:wght@400;500;600;700;800&display=swap" rel="stylesheet">
<style>${CSS}</style>${extraHead}</head><body>
<header class="top"><div class="wrap">
  <a class="brand" href="${FUTURESELF_URL}"><img src="/brand/futureself-mark.png" alt="FutureSelf"><span>FutureSelf</span></a>
  <nav class="menu" aria-label="FutureSelf">${HIVEBRITE_LINKS.map((l) => `<a href="${esc(l[1])}"${l[0] === 'Companies' ? ' class="on"' : ''}>${esc(l[0])}</a>`).join('')}</nav>
  <a class="btn btn-navy" href="${FUTURESELF_URL}" target="_blank" rel="noopener">Join FutureSelf</a>
</div></header>
${body}
<footer class="foot"><div class="wrap">
  <div><img src="/brand/futureself-logo-white.png" alt="FutureSelf: Explore + Build + Grow">
    <small>Company profiles are compiled from public information, with AI assistance, to help students explore employers. They are not affiliated with or endorsed by the companies shown. Always confirm details on a company's own careers site before applying.</small></div>
  <div class="links">${HIVEBRITE_LINKS.map((l) => `<a href="${esc(l[1])}">${esc(l[0])}</a>`).join('')}<a href="${FUTURESELF_URL}" target="_blank" rel="noopener">Ask Compass</a></div>
</div></footer>
</body></html>`;
}
const initials = (name) => String(name).replace(/\([^)]*\)/g, '').split(/[\s&\-]+/).filter((w) => /^[A-Za-z0-9]/.test(w) && !/^(of|the|and|for|inc\.?|llc|llp|co\.?)$/i.test(w)).slice(0, 2).map((w) => w[0].toUpperCase()).join('') || '•';
const fmtEmployees = (n) => (n ? '~' + Number(n).toLocaleString('en-US') + ' employees' : '');
const TYPE_ORDER = ['fortune_500', 'big_tech', 'big_four', 'startup', 'large', 'mid_size', 'small_business', 'nonprofit', 'government', 'consulting'];

// ---------- company page ----------
function companyPage(c, all, origin) {
  const fields = c.fields || [];
  const types = TYPE_ORDER.filter((t) => (c.categories || []).includes(t)).slice(0, 2);
  const meta = [c.hq, c.founded ? 'Founded ' + c.founded : '', fmtEmployees(c.employees)].filter(Boolean);
  const fits = fields.map((f) => `<div class="fit"><div class="fit-h">${esc(label(FIELD_LABELS, f))}</div><p>${esc((c.why || {})[f] || 'Roles related to this field.')}</p>
    <a class="fit-ask" href="${FUTURESELF_URL}" target="_blank" rel="noopener">Ask Compass about these roles &rarr;</a></div>`).join('');
  const sameState = (o) => (o.states || []).filter((s) => (c.states || []).includes(s)).length;
  const similar = all.filter((o) => o.slug !== c.slug && (o.fields || []).some((f) => fields.includes(f)))
    .sort((a, b) => sameState(b) - sameState(a)).slice(0, 6);
  const locs = (c.locations || []).map((l) => `<span class="pill gray">${esc(l)}</span>`).join('');
  const facts = [['Headquarters', c.hq], ['Founded', c.founded], ['Size', c.employees ? fmtEmployees(c.employees) : ''],
    ['Type', types.map((t) => label(TYPE_LABELS, t)).join(', ')], ['States', (c.states || []).join(', ')]].filter((r) => r[1]);
  const css = `
  .hero .wrap{position:relative;display:flex;gap:26px;align-items:center;flex-wrap:wrap;padding-top:46px;padding-bottom:44px}
  .hero .badge{width:96px;height:96px;font-size:34px;background:#fff;border:0;box-shadow:0 12px 30px rgba(0,0,0,.25)}
  .hero h1{margin:6px 0 4px;font-size:42px;line-height:1.1;letter-spacing:-.6px}
  .meta{color:#D5E0EC;margin:0 0 12px}
  .actions{display:flex;gap:10px;flex-wrap:wrap;margin-top:8px}
  .grid{display:grid;grid-template-columns:1fr 330px;gap:24px;margin-top:28px;align-items:start}
  .card{background:var(--card);border:1px solid var(--line);border-radius:var(--radius);padding:22px}
  .fits{display:grid;grid-template-columns:repeat(auto-fill,minmax(240px,1fr));gap:12px}
  .fit{border:1px solid var(--line);border-radius:14px;padding:16px;background:#fff;box-shadow:inset 0 3px 0 var(--sky);transition:box-shadow .15s,transform .15s}
  .fit:hover{transform:translateY(-2px);box-shadow:inset 0 3px 0 var(--sky),0 10px 22px rgba(30,50,70,.08)}
  .fit-h{font-weight:800;color:var(--navy);margin-bottom:4px}.fit p{margin:0 0 10px;color:#4A586A;font-size:14px}
  .fit-ask{font-size:13px;font-weight:700;color:var(--sky-ink);text-decoration:none}.fit-ask:hover{text-decoration:underline}
  .roles{display:flex;gap:16px;align-items:center;justify-content:space-between;flex-wrap:wrap;background:var(--gold-soft);border-color:#F3DDA6}
  .roles p{margin:2px 0 0;color:#5E4B22}
  .facts{width:100%;border-collapse:collapse;font-size:14px}.facts td{padding:9px 0;border-bottom:1px solid var(--line);vertical-align:top}
  .facts td:first-child{color:var(--muted);width:40%}.facts tr:last-child td{border-bottom:0}
  .sim{display:grid;grid-template-columns:repeat(auto-fill,minmax(205px,1fr));gap:10px}
  .sim a{display:flex;gap:10px;align-items:center;padding:12px;border:1px solid var(--line);border-radius:12px;text-decoration:none;background:#fff;transition:border-color .15s,transform .15s}
  .sim a:hover{border-color:var(--sky);transform:translateY(-1px)}.sim .badge{width:38px;height:38px;font-size:13px;border-radius:10px}
  .sim b{display:block;font-size:14px;color:var(--navy)}.sim .sub{font-size:12px;color:var(--muted)}
  .join{position:relative;overflow:hidden;background:var(--navy);color:#fff;border:0}
  .join img{width:44px;height:44px;margin-bottom:10px}.join h3{margin:0 0 6px;font-size:19px}.join .tag{color:var(--gold);font-weight:800;font-size:12px;letter-spacing:.1em;text-transform:uppercase}
  .join p{color:#D5E0EC;margin:6px 0 14px;font-size:14px}
  .stack>*+*{margin-top:18px}
  @media(max-width:920px){.grid{grid-template-columns:1fr}.hero h1{font-size:32px}}`;
  const body = `
<section class="hero"><img class="mark-bg" src="/brand/futureself-mark-white.png" alt=""><div class="wrap">
  <div class="badge" aria-hidden="true">${esc(initials(c.name))}</div>
  <div style="flex:1;min-width:260px">
    <div class="eyebrow">FutureSelf company profile</div>
    <h1>${esc(c.name)}</h1>
    <div class="meta">${meta.map(esc).join(' &middot; ')}</div>
    <div>${types.map((t) => `<span class="pill gold">${esc(label(TYPE_LABELS, t))}</span>`).join('')}${fields.slice(0, 3).map((f) => `<span class="pill sky">${esc(label(FIELD_LABELS, f))}</span>`).join('')}</div>
    <div class="actions">
      <a class="btn btn-gold" href="${esc(safeUrl(c.careers_url))}" target="_blank" rel="noopener nofollow">Visit careers site &#8599;</a>
      <a class="btn btn-ghost" href="${FUTURESELF_URL}" target="_blank" rel="noopener">Ask Compass about ${esc(c.name)}</a>
    </div>
  </div>
</div></section>
<main class="wrap grid">
  <div class="stack">
    <section class="card"><h2 class="h2">Where you could fit</h2><div class="fits">${fits || '<p>Explore roles on the careers site.</p>'}</div></section>
    <section class="card roles"><div><h2 class="h2" style="margin:0">Open roles</h2><p>Live, vetted roles for ${esc(c.name)} are coming soon. For now, see current openings on their careers site.</p></div>
      <a class="btn btn-navy" href="${esc(safeUrl(c.careers_url))}" target="_blank" rel="noopener nofollow">See openings &#8599;</a></section>
    ${similar.length ? `<section class="card"><h2 class="h2">Similar employers</h2><div class="sim">${similar.map((o) => `<a href="/companies/${esc(o.slug)}"><span class="badge">${esc(initials(o.name))}</span><span><b>${esc(o.name)}</b><span class="sub">${esc(o.hq || '')}</span></span></a>`).join('')}</div></section>` : ''}
  </div>
  <aside class="stack">
    <section class="card"><h2 class="h2">Quick facts</h2><table class="facts">${facts.map((r) => `<tr><td>${esc(r[0])}</td><td>${esc(r[1])}</td></tr>`).join('')}</table></section>
    ${locs ? `<section class="card"><h2 class="h2">Locations</h2>${locs}</section>` : ''}
    <section class="card join"><img src="/brand/futureself-mark-white.png" alt=""><div class="tag">Explore + Build + Grow</div>
      <h3>Plan your path with FutureSelf</h3><p>Join FutureSelf to ask Compass about ${esc(c.name)}, build your plan, and connect with students and professionals.</p>
      <a class="btn btn-gold" href="${FUTURESELF_URL}" target="_blank" rel="noopener">Join FutureSelf</a></section>
  </aside>
</main>`;
  return shell({
    title: `${c.name} careers for students | FutureSelf`,
    description: `What ${c.name} does, where students could fit, and where to apply. A FutureSelf company profile.`,
    canonical: origin + '/companies/' + c.slug,
    body, extraHead: `<style>${css}</style>`
  });
}

// ---------- directory ----------
function directoryPage(all) {
  const fieldCounts = {};
  all.forEach((c) => (c.fields || []).forEach((f) => { fieldCounts[f] = (fieldCounts[f] || 0) + 1; }));
  const fieldOpts = Object.keys(fieldCounts).sort((a, b) => label(FIELD_LABELS, a).localeCompare(label(FIELD_LABELS, b)))
    .map((f) => `<option value="${esc(f)}">${esc(label(FIELD_LABELS, f))} (${fieldCounts[f]})</option>`).join('');
  const topFields = Object.keys(fieldCounts).sort((a, b) => fieldCounts[b] - fieldCounts[a]).slice(0, 8);
  const typeOpts = TYPE_ORDER.filter((t) => t !== 'big_four').map((t) => `<option value="${t}">${esc(label(TYPE_LABELS, t))}</option>`).join('');
  const states = [...new Set(all.flatMap((c) => c.states || []))].sort();
  const stateOpts = states.map((s) => `<option value="${esc(s)}">${esc(s)}</option>`).join('');
  const css = `
  .hero .wrap{position:relative;padding-top:56px;padding-bottom:46px}
  .hero h1{margin:8px 0 10px;font-size:44px;letter-spacing:-.8px;line-height:1.08;max-width:720px}.hero h1 em{font-style:normal;color:var(--gold)}
  .hero p{margin:0 0 24px;color:#D5E0EC;font-size:17px;max-width:620px}
  .search{display:flex;align-items:center;gap:8px;background:#fff;border-radius:14px;padding:6px 6px 6px 14px;max-width:680px;box-shadow:0 14px 34px rgba(0,0,0,.25)}
  .search svg{flex:none;color:var(--muted)}
  .search input{flex:1;border:0;font:inherit;font-size:16px;padding:10px 4px;outline:none;color:var(--ink);background:transparent;min-width:0}
  .stats{display:flex;gap:28px;flex-wrap:wrap;margin-top:22px}.stats b{display:block;font-size:24px;color:#fff}.stats span{font-size:13px;color:#AFC0D2}
  .quick{display:flex;gap:8px;flex-wrap:wrap;margin:22px 0 4px}
  .quick button{font:inherit;font-size:13px;font-weight:700;padding:7px 12px;border-radius:999px;border:1px solid var(--line);background:#fff;color:#3A4756;cursor:pointer;transition:all .15s}
  .quick button:hover{border-color:var(--sky);color:var(--sky-ink)}.quick button.on{background:var(--navy);border-color:var(--navy);color:#fff}
  .filters{display:flex;gap:10px;flex-wrap:wrap;align-items:center;margin:14px 0 16px}
  .filters select{font:inherit;font-size:14px;padding:9px 12px;border:1px solid var(--line);border-radius:10px;background:#fff;color:var(--ink);max-width:260px}
  .count{margin-left:auto;color:var(--muted);font-size:14px}
  .cards{display:grid;grid-template-columns:repeat(auto-fill,minmax(265px,1fr));gap:14px}
  .co{display:flex;gap:14px;padding:16px;background:#fff;border:1px solid var(--line);border-radius:16px;text-decoration:none;transition:border-color .15s,box-shadow .15s,transform .15s}
  .co:hover{border-color:var(--sky);box-shadow:0 12px 26px rgba(30,50,70,.09);transform:translateY(-2px)}
  .co .badge{width:48px;height:48px;font-size:16px}
  .co b{display:block;color:var(--navy);font-size:15.5px;line-height:1.3}.co .hq{font-size:13px;color:var(--muted);margin:2px 0 8px}
  .co .pill{font-size:11px;padding:3px 8px}
  .more{display:flex;justify-content:center;margin:24px 0 0}
  .empty{padding:40px;text-align:center;color:var(--muted);grid-column:1/-1}
  @media(max-width:700px){.hero h1{font-size:32px}.count{margin-left:0;width:100%}.quick{flex-wrap:nowrap;overflow-x:auto;padding-bottom:6px;scrollbar-width:none}.quick button{flex:none}}`;
  const body = `
<section class="hero"><img class="mark-bg" src="/brand/futureself-mark-white.png" alt=""><div class="wrap">
  <div class="eyebrow">Explore + Build + Grow</div>
  <h1>Find where you fit at <em>${all.length.toLocaleString('en-US')}</em> employers</h1>
  <p>See what companies do, which roles match your major, and where to apply. Built by FutureSelf for students planning what's next.</p>
  <label class="search"><svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/></svg>
    <input id="q" type="search" placeholder="Search a company, city or state" aria-label="Search companies" autocomplete="off"></label>
  <div class="stats"><div><b>${all.length.toLocaleString('en-US')}</b><span>employers</span></div><div><b>${Object.keys(fieldCounts).length}</b><span>career fields</span></div><div><b>${states.length}</b><span>states and regions</span></div></div>
</div></section>
<main class="wrap">
  <div class="quick" id="quick"><button type="button" class="on" data-f="">All fields</button>${topFields.map((f) => `<button type="button" data-f="${esc(f)}">${esc(label(FIELD_LABELS, f))}</button>`).join('')}</div>
  <div class="filters">
    <select id="field" aria-label="Field"><option value="">Every field</option>${fieldOpts}</select>
    <select id="type" aria-label="Company type"><option value="">All company types</option>${typeOpts}</select>
    <select id="state" aria-label="State"><option value="">All states</option>${stateOpts}</select>
    <span class="count" id="count"></span>
  </div>
  <div class="cards" id="cards"></div>
  <div class="more"><button class="btn btn-line" id="more" type="button">Show more companies</button></div>
</main>
<script>
(function(){
  var FIELD=${JSON.stringify(FIELD_LABELS)}, TYPE=${JSON.stringify(TYPE_LABELS)}, ORDER=${JSON.stringify(TYPE_ORDER)};
  var lab=function(m,k){return m[k]||String(k).replace(/_/g,' ').replace(/\\b\\w/g,function(x){return x.toUpperCase();});};
  var esc=function(v){return String(v==null?'':v).replace(/[&<>"]/g,function(ch){return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[ch];});};
  var ini=function(n){return (String(n).replace(/\\([^)]*\\)/g,'').split(/[\\s&\\-]+/).filter(function(w){return /^[A-Za-z0-9]/.test(w)&&!/^(of|the|and|for|inc\\.?|llc|llp|co\\.?)$/i.test(w);}).slice(0,2).map(function(w){return w[0].toUpperCase();}).join(''))||'•';};
  var all=[], shown=0, list=[], PAGE=48;
  var q=document.getElementById('q'), f=document.getElementById('field'), t=document.getElementById('type'), s=document.getElementById('state');
  var cards=document.getElementById('cards'), more=document.getElementById('more'), count=document.getElementById('count'), quick=document.getElementById('quick');
  function card(c){
    var type=ORDER.filter(function(x){return (c.t||[]).indexOf(x)>-1;})[0];
    var pills=(type?'<span class="pill gold">'+esc(lab(TYPE,type))+'</span>':'')+(c.f||[]).slice(0,1).map(function(x){return '<span class="pill sky">'+esc(lab(FIELD,x))+'</span>';}).join('');
    return '<a class="co" href="/companies/'+esc(c.s)+'"><span class="badge">'+esc(ini(c.n))+'</span><span><b>'+esc(c.n)+'</b><div class="hq">'+esc(c.h||'')+'</div>'+pills+'</span></a>';
  }
  function syncQuick(){[].forEach.call(quick.children,function(b){b.classList.toggle('on',b.getAttribute('data-f')===f.value);});}
  function apply(){
    var term=q.value.trim().toLowerCase();
    list=all.filter(function(c){
      if(f.value&&(c.f||[]).indexOf(f.value)<0)return false;
      if(t.value&&(c.t||[]).indexOf(t.value)<0)return false;
      if(s.value&&(c.st||[]).indexOf(s.value)<0)return false;
      if(term&&(c.n+' '+(c.h||'')+' '+(c.st||[]).join(' ')).toLowerCase().indexOf(term)<0)return false;
      return true;
    });
    shown=0; cards.innerHTML=''; render(); syncQuick();
  }
  function render(){
    var next=list.slice(shown,shown+PAGE); shown+=next.length;
    cards.insertAdjacentHTML('beforeend',next.map(card).join(''));
    if(!list.length)cards.innerHTML='<div class="empty">No companies match. Try a different search or filter.</div>';
    more.style.display=shown<list.length?'':'none';
    count.textContent=list.length.toLocaleString('en-US')+' companies';
  }
  quick.addEventListener('click',function(e){var b=e.target.closest('button');if(!b)return;f.value=b.getAttribute('data-f');apply();});
  [q,f,t,s].forEach(function(el){el.addEventListener(el===q?'input':'change',apply);});
  more.addEventListener('click',render);
  fetch('/index.json').then(function(r){return r.json();}).then(function(d){all=d;apply();});
})();
</script>`;
  return shell({ title: 'Company Explorer | FutureSelf', description: 'Explore employers, see where your major fits, and find where to apply. Built by FutureSelf for students.', body, extraHead: `<style>${css}</style>` });
}

function notFound() {
  return shell({ title: 'Company not found | FutureSelf', description: 'Company not found.',
    body: '<main class="wrap" style="padding:70px 24px;text-align:center"><h1 style="color:#1E3246">We could not find that company</h1><p><a class="btn btn-navy" href="/">Browse all companies</a></p></main>' });
}

module.exports = async function handler(req, res) {
  const all = await loadCompanies();
  const url = new URL(req.url, 'http://x');
  const proto = (req.headers['x-forwarded-proto'] || 'https').split(',')[0];
  const origin = proto + '://' + (req.headers['x-forwarded-host'] || req.headers.host || 'localhost');
  const view = url.searchParams.get('view');
  const slug = url.searchParams.get('slug');
  res.setHeader('Cache-Control', 'public, s-maxage=3600, stale-while-revalidate=86400');

  if (view === 'index') {
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    return res.end(JSON.stringify(all.map((c) => ({ s: c.slug, n: c.name, h: c.hq, f: c.fields, t: c.categories, st: c.states }))));
  }
  if (view === 'sitemap') {
    res.setHeader('Content-Type', 'application/xml; charset=utf-8');
    return res.end('<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">' +
      '<url><loc>' + esc(origin) + '/</loc></url>' + all.map((c) => '<url><loc>' + esc(origin) + '/companies/' + esc(c.slug) + '</loc></url>').join('') + '</urlset>');
  }
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  if (slug) {
    const c = all.find((x) => x.slug === slug);
    if (!c) { res.statusCode = 404; return res.end(notFound()); }
    return res.end(companyPage(c, all, origin));
  }
  return res.end(directoryPage(all));
};
