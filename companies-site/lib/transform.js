// Turns Izza's employer list (backend/data/companies.json) into company page rows.
// Keeps companies whose careers link was checked, drops duplicates, adds a URL slug.
function slugify(name) {
  return String(name).toLowerCase()
    .replace(/&/g, ' and ').replace(/\+/g, ' plus ')
    .replace(/\([^)]*\)/g, ' ')
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'company';
}
const norm = (name) => String(name).toLowerCase().replace(/\([^)]*\)/g, '').replace(/[^a-z0-9]/g, '');

function toCompanyRows(raw) {
  const seen = new Set(), used = new Set(), rows = [];
  for (const c of raw || []) {
    if (!c || !c.verified || !c.careers_url) continue;
    const key = norm(c.name);
    // duplicates: same name once punctuation is ignored, or the same careers page
    const page = String(c.final_url || c.careers_url).toLowerCase().replace(/^https?:\/\/(www\.)?/, '').replace(/[?#].*$/, '').replace(/\/+$/, '');
    if (!key || seen.has(key) || seen.has(page)) continue;
    seen.add(key); seen.add(page);
    let slug = slugify(c.name), n = 2;
    while (used.has(slug)) slug = slugify(c.name) + '-' + n++;
    used.add(slug);
    const row = {
      slug, name: c.name, careers_url: c.final_url || c.careers_url, hq: c.hq || null,
      locations: c.locations || c.cities || [], states: c.states || [], categories: c.categories || [],
      fields: c.fields || [], why: c.why || {}, founded: c.founded || null, employees: c.employees || null
    };
    for (const k of Object.keys(row)) if (row[k] == null) delete row[k];
    rows.push(row);
  }
  return rows.sort((a, b) => a.name.localeCompare(b.name));
}
module.exports = { toCompanyRows, slugify };
