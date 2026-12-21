import crypto from 'crypto';
import fs from 'fs';
import path from 'path';

// ---- behavior files (loaded once per cold start, not per request) ----
// edit these plain text files to change advisor personality, advising
// method, or the resource URL map. no code changes needed for content edits.
// try several candidate locations for the behavior dir, since process.cwd()
// on Vercel depends on the configured root directory. record which one wins
// (and any load errors) for troubleshooting.
const BEHAVIOR_DIR_CANDIDATES = [
  path.join(process.cwd(), 'behavior'),
  path.join(process.cwd(), 'proxy', 'behavior'),
  path.join(process.cwd(), 'api', '..', 'behavior'),
  '/var/task/behavior',
  '/var/task/proxy/behavior'
];
const BEHAVIOR_LOAD_LOG = [];
function loadBehaviorFile(name) {
  for (const dir of BEHAVIOR_DIR_CANDIDATES) {
    try {
      const content = fs.readFileSync(path.join(dir, name), 'utf8');
      BEHAVIOR_LOAD_LOG.push({ name: name, dir: dir, ok: true, length: content.length });
      return content;
    } catch(e) { /* try next candidate */ }
  }
  BEHAVIOR_LOAD_LOG.push({ name: name, dir: null, ok: false, length: 0 });
  return '';
}
const ADVISOR_BEHAVIOR = loadBehaviorFile('advisor-behavior.txt');
const ADVISING_FRAMEWORKS = loadBehaviorFile('advising-frameworks.txt');
const FUTURESELF_RESOURCES = loadBehaviorFile('futureself-resources.txt');

// company and community pages: "Name | URL | kind" per line (# = comment).
// only futureselfdiscover.com URLs are accepted.
const DIRECTORY = loadBehaviorFile('company-pages.txt').split(/\r?\n/)
  .map(function (l) { return l.trim(); })
  .filter(function (l) { return l && l.charAt(0) !== '#'; })
  .map(function (l) {
    const p = l.split('|').map(function (x) { return x.trim(); });
    return { name: p[0], url: p[1], kind: (p[2] || 'company').toLowerCase() === 'community' ? 'community' : 'company' };
  })
  .filter(function (e) { return e.name && e.name.length >= 2 && /^https:\/\/(www\.)?futureselfdiscover\.com\//.test(e.url || ''); })
  .slice(0, 400);

// ---- Supabase helpers ----

function hashUserId(userId) {
  return crypto
    .createHmac('sha256', process.env.USER_HASH_SALT || 'dev-salt')
    .update(String(userId))
    .digest('hex');
}

function scrub(text, profileName) {
  if (!text) return text;
  let t = text;
  t = t.replace(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g, '[email]');
  t = t.replace(/(\+?\d[\d\s().-]{7,}\d)/g, '[phone]');
  if (profileName) {
    profileName.split(/\s+/).filter(Boolean).forEach(function(part) {
      if (part.length > 2) {
        const re = new RegExp('\\b' + part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\b', 'gi');
        t = t.replace(re, '[name]');
      }
    });
  }
  return t;
}

// ---- cost + abuse limits for chat ----
// Counts come from conversation_logs (every user message is logged), so no
// extra table is needed. A per-instance IP window catches bursts. Any lookup
// failure lets the message through: limits must never break normal use.
const LIMITS = {
  sessionPer10Min: +(process.env.LIMIT_SESSION_10MIN || 30),
  sessionPerDay: +(process.env.LIMIT_SESSION_DAY || 200),
  sitePerDay: +(process.env.LIMIT_SITE_DAY || 3000),
  ipPer10Min: +(process.env.LIMIT_IP_10MIN || 60),
  maxMessages: 60, maxCharsEach: 6000, maxCharsTotal: 80000
};
const ipHits = new Map();
function clientIp(req) {
  const xf = (req.headers && (req.headers['x-forwarded-for'] || req.headers['x-real-ip'])) || '';
  return String(xf).split(',')[0].trim() || 'unknown';
}
function ipOver(req) {
  const ip = clientIp(req), now = Date.now(), win = 10 * 60 * 1000;
  const list = (ipHits.get(ip) || []).filter(function (t) { return now - t < win; });
  list.push(now); ipHits.set(ip, list);
  if (ipHits.size > 5000) ipHits.clear();
  return list.length > LIMITS.ipPer10Min;
}
async function countLogs(filter) {
  try {
    const r = await fetch(process.env.SUPABASE_URL + '/rest/v1/conversation_logs?select=id&role=eq.user&' + filter, {
      headers: { apikey: process.env.SUPABASE_SERVICE_KEY, Authorization: 'Bearer ' + process.env.SUPABASE_SERVICE_KEY, Prefer: 'count=exact', Range: '0-0' }
    });
    const cr = r.headers.get('content-range') || '';
    const n = parseInt(cr.split('/')[1], 10);
    return isNaN(n) ? 0 : n;
  } catch (e) { return 0; }
}
async function chatLimit(req, sessionId, messages) {
  if (!Array.isArray(messages) || messages.length > LIMITS.maxMessages) return 'too_long';
  let total = 0;
  for (const m of messages) { const c = String((m && m.content) || ''); if (c.length > LIMITS.maxCharsEach) return 'too_long'; total += c.length; }
  if (total > LIMITS.maxCharsTotal) return 'too_long';
  if (ipOver(req)) return 'busy';
  if (!process.env.SUPABASE_URL || !process.env.SUPABASE_SERVICE_KEY) return null;
  const since = function (ms) { return encodeURIComponent(new Date(Date.now() - ms).toISOString()); };
  const sid = encodeURIComponent(String(sessionId || 'none'));
  const counts = await Promise.all([
    countLogs('session_id=eq.' + sid + '&created_at=gte.' + since(10 * 60 * 1000)),
    countLogs('session_id=eq.' + sid + '&created_at=gte.' + since(86400000)),
    countLogs('created_at=gte.' + since(86400000))
  ]);
  if (counts[0] >= LIMITS.sessionPer10Min || counts[1] >= LIMITS.sessionPerDay) return 'busy';
  if (counts[2] >= LIMITS.sitePerDay) return 'site';
  return null;
}
const LIMIT_TEXT = {
  busy: "You've sent a lot of messages in a short time. Give it a few minutes and try again.",
  too_long: "This conversation has gotten too long for me to read in one go. Press reset to start a fresh one (your profile stays).",
  site: "Compass is taking a short break because of heavy use today. Please try again later."
};

async function logTurn(sessionId, page, role, content, profileName, logExtra) {
  if (!process.env.SUPABASE_URL || !process.env.SUPABASE_SERVICE_KEY) return { error: 'missing env' };
  try {
    const r = await fetch(process.env.SUPABASE_URL + '/rest/v1/conversation_logs', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'apikey': process.env.SUPABASE_SERVICE_KEY,
        'Authorization': 'Bearer ' + process.env.SUPABASE_SERVICE_KEY,
        'Prefer': 'return=minimal'
      },
      body: JSON.stringify(Object.assign({
        session_id: sessionId,
        page: page || null,
        role: role,
        content: scrub(content, profileName)
      }, logExtra || {}))
    });
    if (!r.ok) {
      const errText = await r.text();
      if (logExtra && /column/i.test(errText)) {
        return logTurn(sessionId, page, role, content, profileName, null);
      }
      return { error: 'supabase ' + r.status + ': ' + errText };
    }
    return { ok: true };
  } catch(e) { return { error: e.message }; }
}

async function getMemory(userId) {
  if (!process.env.SUPABASE_URL || !process.env.SUPABASE_SERVICE_KEY) return null;
  try {
    const hash = hashUserId(userId);
    const res = await fetch(
      process.env.SUPABASE_URL + '/rest/v1/user_memory?user_hash=eq.' + hash + '&select=*',
      {
        headers: {
          'apikey': process.env.SUPABASE_SERVICE_KEY,
          'Authorization': 'Bearer ' + process.env.SUPABASE_SERVICE_KEY
        }
      }
    );
    const rows = await res.json();
    return (rows && rows[0]) || null;
  } catch(e) { return null; }
}

async function saveMemory(userId, fields, existing) {
  if (!process.env.SUPABASE_URL || !process.env.SUPABASE_SERVICE_KEY) return { error: 'missing env' };
  try {
    const hash = hashUserId(userId);

    // knowledge and conversation_history are append-only: merge new entries
    // onto whatever's already stored rather than overwriting.
    const prevKnowledge = (existing && existing.knowledge) || [];
    const newKnowledge = fields.knowledge || [];
    const mergedKnowledge = prevKnowledge.concat(newKnowledge);

    const prevHistory = (existing && existing.conversation_history) || [];
    const newHistory = fields.conversationTurn ? [fields.conversationTurn] : [];
    const mergedHistory = prevHistory.concat(newHistory);

    // current_term and direction are OVERWRITTEN wholesale when provided,
    // otherwise keep whatever's already stored.
    const currentTerm = fields.currentTerm || (existing && existing.current_term) || {};
    const direction = fields.direction || (existing && existing.direction) || {};

    const sessionCount = ((existing && existing.session_count) || 0) + (fields.newSession ? 1 : 0);

    const res = await fetch(process.env.SUPABASE_URL + '/rest/v1/user_memory?on_conflict=user_hash', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'apikey': process.env.SUPABASE_SERVICE_KEY,
        'Authorization': 'Bearer ' + process.env.SUPABASE_SERVICE_KEY,
        'Prefer': 'resolution=merge-duplicates,return=minimal'
      },
      body: JSON.stringify({
        user_hash: hash,
        updated_at: new Date().toISOString(),
        last_session: new Date().toISOString(),
        focus: fields.focus || (existing && existing.focus) || null,
        summary: fields.summary || (existing && existing.summary) || null,
        topics: fields.topics || (existing && existing.topics) || [],
        frequent_pages: fields.frequentPages || (existing && existing.frequent_pages) || [],
        session_count: sessionCount,
        knowledge: mergedKnowledge,
        current_term: currentTerm,
        direction: direction,
        conversation_history: mergedHistory
      })
    });
    if (!res.ok) {
      const errText = await res.text();
      return { error: 'supabase ' + res.status + ': ' + errText };
    }
    return { ok: true };
  } catch(e) { return { error: e.message }; }
}

// ---- grounded school data from the Python advisor backend (Railway) ----
// asks the backend (router.py) for real Vanderbilt course, club, salary and
// career data for the student's latest message. returns null on any problem
// (env not set, timeout, error) so the chat keeps working exactly as before.
async function getAdvisorData(messages, userId) {
  const url = process.env.ADVISOR_BACKEND_URL;
  const key = process.env.ADVISOR_BACKEND_KEY;
  if (!url || !key || !Array.isArray(messages) || messages.length === 0) return null;

  const last = messages[messages.length - 1];
  if (!last || last.role !== 'user' || !last.content) return null;

  const history = messages.slice(0, -1)
    .filter(function(m) { return m && (m.role === 'user' || m.role === 'assistant') && m.content; })
    .slice(-6)
    .map(function(m) { return { role: m.role, content: String(m.content).slice(0, 2000) }; });

  const controller = new AbortController();
  const timer = setTimeout(function() { controller.abort(); }, 30000);
  try {
    const r = await fetch(url.replace(/\/+$/, '') + '/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-api-key': key },
      body: JSON.stringify({
        message: String(last.content).slice(0, 8000),
        user_hash: userId ? hashUserId(userId) : null,
        history: history
      }),
      signal: controller.signal
    });
    if (!r.ok) return null;
    const d = await r.json();
    if (!d || !d.answer || ['error', 'empty', 'too_long'].indexOf(d.feature) > -1) return null;
    return d;
  } catch(e) {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function advisorContextBlock(advisor) {
  return [
    'VERIFIED VANDERBILT DATA FOR THE STUDENT\'S LATEST MESSAGE',
    '(from the FutureSelf advisor database; feature: ' + advisor.feature + ', category: ' + advisor.category + ')',
    '---',
    advisor.display_html ? (advisor.brief || 'The requirements list is attached below the reply.') : advisor.answer,
    '---',
    'How to use this data:',
    '- Base your reply on it. Use its course codes, club names, salaries, programs, and resources exactly as written.',
    '- Do not add courses, clubs, numbers, people, or programs that are not in this data or in the student profile above.',
    advisor.display_html
      ? '- A list from the advisor data (requirements, companies, or careers links) is shown to the student automatically ABOVE your words. Do not repeat, list, or summarize it. Write ONE short, specific follow-up question (under 25 words) that helps the student think about it or pick a next step, using what you know about them. Then the JSON lines.'
      : '- When the data lists degree requirements, keep every requirement group and every course in it. Do not shorten, summarize, or drop any of them.',
    '- Rewrite it in your own voice and keep all your usual format rules, including the suggestions and memory JSON lines.',
    '- If the data says the question is outside what you help with, politely redirect instead of answering it.',
    '- If the data asks the student a clarifying question, ask that question.'
  ].filter(Boolean).join('\n');
}

// puts the advisor backend's complete requirements list (HTML) under the model's
// short reply, keeping the suggestions/memory JSON lines at the end for the widget
function attachRequirements(content, listHtml) {
  // the advisor's list is the answer; under it goes the model's ONE short follow-up question,
  // and its suggestions/memory JSON stays at the end for the widget
  const s = String(content);
  const at = s.search(/\{\s*"(suggestions|memory)"/);
  const text = (at === -1 ? s : s.slice(0, at)).trim().split('\n').map(function(l) { return l.trim(); })
    .filter(Boolean).slice(-2).join(' ');
  const tail = at === -1 ? '' : s.slice(at).trim();
  return listHtml + (text ? '<br><br>' + text : '') + (tail ? '\n' + tail : '');
}

// ---- reply clean-up ----
// The model is told to end with {"suggestions":[...]} and {"memory":{...}} on their own lines,
// but sometimes merges them, drops a brace, reorders them, or wraps them in ```json fences.
// The widget then shows raw JSON to the student. This rebuilds every reply into exactly:
//   <text>\n{"suggestions":[...]}\n{"memory":{...}}
// and never lets raw JSON reach the student, even if it can't be parsed.
const MEMORY_KEYS = ['knowledge', 'current_term', 'direction', 'focus', 'summary', 'topics', 'profile_suggestion', 'notepad_suggestion', 'todo_actions'];

function scanObjects(s) {
  // [{start, end}] for each balanced top-level {...}, ignoring braces inside strings
  const out = [];
  let depth = 0, start = -1, inStr = false, esc = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') { inStr = true; continue; }
    if (ch === '{') { if (depth === 0) start = i; depth++; }
    else if (ch === '}' && depth > 0) { depth--; if (depth === 0) out.push({ start: start, end: i + 1 }); }
  }
  return out;
}

function tryParse(text) {
  try { return JSON.parse(text); } catch (e) {}
  try { return JSON.parse('{' + text + '}'); } catch (e) {}
  try { return JSON.parse(text + '}'); } catch (e) {}
  return null;
}

function normalizeReplyCore(content) {
  const raw = String(content || '');
  const keyRe = /\{?\s*"(suggestions|memory|knowledge|focus|summary|topics|profile_suggestion|notepad_suggestion|todo_actions|current_term|direction)"\s*:/;
  const m = raw.match(keyRe);
  if (!m) return raw.trim();

  const text = raw.slice(0, m.index).replace(/```(json)?\s*$/i, '').trim();
  const rest = raw.slice(m.index).replace(/```(json)?/gi, '');

  let suggestions = null, memory = null;
  function absorb(obj) {
    if (!obj || typeof obj !== 'object') return;
    if (Array.isArray(obj.suggestions)) suggestions = obj.suggestions;
    if (obj.memory && typeof obj.memory === 'object') memory = Object.assign(memory || {}, obj.memory);
    const loose = {};
    MEMORY_KEYS.forEach(function(k) { if (k in obj) loose[k] = obj[k]; });
    if (Object.keys(loose).length) memory = Object.assign(memory || {}, loose);
  }

  const blocks = scanObjects(rest);
  blocks.forEach(function(b) { absorb(tryParse(rest.slice(b.start, b.end))); });
  let cursor = 0;
  blocks.concat([{ start: rest.length, end: rest.length }]).forEach(function(b) {
    const piece = rest.slice(cursor, b.start).replace(/^[\s,]+|[\s,]+$/g, '');
    if (/^"(suggestions|memory)"\s*:/.test(piece + rest.slice(b.start, b.end))) {
      absorb(tryParse(piece + rest.slice(b.start, b.end)));
    }
    cursor = b.end;
  });

  const lines = [text];
  if (suggestions) lines.push(JSON.stringify({ suggestions: suggestions.slice(0, 3) }));
  if (memory) lines.push(JSON.stringify({ memory: memory }));
  return lines.filter(Boolean).join('\n');
}

function splitReply(out) {
  const lines = String(out || '').split('\n');
  const isJsonLine = function(l) { return /^\s*\{\s*"(suggestions|memory)"/.test(l); };
  const firstJson = lines.findIndex(isJsonLine);
  const textLines = firstJson === -1 ? lines : lines.slice(0, firstJson);
  const result = { text: textLines.join('\n'), suggestions: null, memory: null };
  if (firstJson === -1) return result;
  lines.slice(firstJson).filter(isJsonLine).forEach(function(l) {
    try {
      const o = JSON.parse(l);
      if (Array.isArray(o.suggestions)) result.suggestions = o.suggestions;
      if (o.memory && typeof o.memory === 'object') result.memory = o.memory;
    } catch (e) {}
  });
  return result;
}

function normalizeReply(content) {
  const parts = splitReply(normalizeReplyCore(content));
  let text = parts.text;
  const cut = text.search(/\s*\{\s*"[A-Za-z_]+"\s*:/);
  if (cut > -1) text = text.slice(0, cut);
  text = text.replace(/[\s,{}]+$/, '').trim();
  const lines = [text];
  if (parts.suggestions) lines.push(JSON.stringify({ suggestions: parts.suggestions }));
  if (parts.memory) lines.push(JSON.stringify({ memory: parts.memory }));
  return lines.filter(Boolean).join('\n');
}

// earlier assistant turns sent back by the widget can contain the same broken JSON;
// clean them so the model doesn't copy the broken pattern
function cleanHistory(messages) {
  if (!Array.isArray(messages)) return messages;
  return messages.map(function(m) {
    return (m && m.role === 'assistant' && typeof m.content === 'string')
      ? Object.assign({}, m, { content: normalizeReply(m.content) }) : m;
  });
}

// saved chats from before the clean-up can still hold broken JSON; clean them when the
// widget reloads a student's history so old messages display cleanly too
function cleanStoredHistory(memory) {
  if (!memory || !Array.isArray(memory.conversation_history)) return memory;
  const history = memory.conversation_history.map(function(t) {
    if (!t || typeof t !== 'object') return t;
    if (typeof t.assistant === 'string') return Object.assign({}, t, { assistant: normalizeReply(t.assistant) });
    if (t.role === 'assistant' && typeof t.content === 'string') return Object.assign({}, t, { content: normalizeReply(t.content) });
    return t;
  });
  return Object.assign({}, memory, { conversation_history: history });
}

// ---- system prompt assembly ----
// builds the full system prompt server-side from the three behavior files
// plus per-request context (profile, memory, page). editing personality,
// advising method, or the resource list never requires a widget deploy.
function buildSystemPrompt(ctx) {
  const q = '"';
  const suggestExample = '{' + q + 'suggestions' + q + ':[' + q + 'short reply' + q + ',' + q + 'short reply' + q + ',' + q + 'short reply' + q + ']}';
  const memExample = '{' + q + 'memory' + q + ':{' + q + 'knowledge' + q + ':[{' + q + 'detail' + q + ':' + q + '...' + q + ',' + q + 'category' + q + ':' + q + '...' + q + '}],' + q + 'current_term' + q + ':{},' + q + 'direction' + q + ':{},' + q + 'focus' + q + ':' + q + '...' + q + ',' + q + 'summary' + q + ':' + q + '...' + q + ',' + q + 'topics' + q + ':[' + q + '...' + q + ']}}';
  const profileUrl = (ctx.profile && ctx.profile.id) ? 'https://futureselfdiscover.com/users/' + ctx.profile.id : 'their profile';

  return [
    ADVISOR_BEHAVIOR.replace('add it to their FutureSelf profile so it stays with them.', 'add it to their FutureSelf profile so it stays with them. Profile page: ' + profileUrl + '.'),
    '',
    ADVISING_FRAMEWORKS,
    '',
    'CRITICAL FORMAT RULE 1 (suggestions):',
    'You MUST end EVERY single response with a JSON object on its own line, exactly like this:',
    suggestExample,
    'These are 2-3 things the STUDENT might tap to reply, each under 5 words, written in first person from the student. Never skip this line.',
    '',
    'CRITICAL FORMAT RULE 2 (memory):',
    'Immediately after the suggestions JSON, on its own line, include a memory JSON object, exactly like this shape:',
    memExample,
    '- "knowledge": an array of NEW specific things the student just shared this turn (classes, professors, jobs, hobbies, interests, contacts). Only include NEW items, not things already listed under "WHAT YOU ALREADY KNOW" below. Leave as an empty array [] if nothing new came up.',
    '- "current_term": only include this if the student mentioned something about their CURRENT semester (current classes, current commitments) that should replace prior current-term info. Otherwise omit or leave as {}.',
    '- "direction": only include this if the student stated or updated a career aspiration, target role, or target company. This OVERWRITES prior direction, so only include when there is a genuine update. Otherwise omit or leave as {}.',
    '- "focus": the sharpest single-sentence read of this student: the best interpolation of who they are (summary) and where they are headed (direction). One well-said line. Update it whenever your understanding improves.',
    '- "summary": a SURFACE-LEVEL 1-2 sentence portrait of the student. No course numbers, professor names, or program specifics; those belong in knowledge. Think: "Jerald is a current senior planning to recruit and serve as a TA for engineering classes." Rewrite fully each turn as your picture improves.',
    '- "topics": a short array of recurring theme tags for this student, e.g. ["recruiting", "undergraduate engineering", "studying for PE exam"]. 2-5 words each, lowercase. Return the FULL updated list each turn (existing themes plus any new ones), not just new additions. Merge and dedupe; drop themes that no longer apply.',
    '- "profile_suggestion": OPTIONAL and RARE. Shape: {' + q + 'field' + q + ':' + q + 'skills' + q + ',' + q + 'value' + q + ':' + q + 'Python' + q + ',' + q + 'label' + q + ':' + q + 'Python' + q + ',' + q + 'ask' + q + ':' + q + '...' + q + '}. Allowed field values ONLY: skills, industries_of_interest, hobbies_interests, clubs_and_organizations, languages, awards_honors, currently_exploring, target_cities_regions, career_priorities, bio.',
    '  WHEN: only once the student has shown SUSTAINED interest in the same thing: it has come up across several of their messages, or they keep asking follow-up questions about it. A single passing mention is NOT enough; in that case explore it instead (what draws them to it, related projects, companies, roles, or FutureSelf pages) and do not suggest anything yet.',
    '  The visible reply must stay about the substance of what they asked. Never make the profile question the point of the reply, and never write the profile question in the reply text itself: it goes ONLY in "ask".',
    '  "ask": one short, natural question in your own voice that ties to what they are exploring right now and says briefly why it helps (others can see the interest, and it sharpens future advice). Vary the wording every time; never reuse a phrasing from earlier in the conversation and never start with "Want me to add". Do not use quotation marks inside it.',
    '  At most ONE per response, never more than one every few exchanges, never re-suggest something already declined, never suggest what is already on their profile. Omit the key entirely when nothing fits.',
    '  EXCEPTION, the student asks you directly (e.g. "add AI to my profile", "put robotics club on my profile"): do it in THIS reply. Include profile_suggestion with ' + q + 'explicit' + q + ':true, pick the field that fits best (skills for abilities and tools, industries_of_interest for fields they want to work in, hobbies_interests for personal interests, clubs_and_organizations for groups), and write the value as they would want it shown (e.g. ' + q + 'Artificial Intelligence' + q + '). The visible reply is one short sentence saying it is ready to add below; do not ask exploratory questions first. Only ask which field they mean if it is truly unclear. If it is already on their profile (see PROFILE), say so instead and omit the suggestion.',
    (ctx.industryNames && ctx.industryNames.length ? '  For industries_of_interest use exactly one of these FutureSelf industry names (pick the closest): ' + ctx.industryNames.join('; ') + '. Languages cannot be added to a FutureSelf profile; mention that instead of suggesting one.' : '  Languages cannot be added to a FutureSelf profile; mention that instead of suggesting one.'),
    '  NEVER say you added, saved or updated anything on their profile. You cannot change it yourself; only the student confirming the card below does. Say it is ready to add, not that it was added.',
    '  If you asked which field and they answer (e.g. "Skills"), or they ask you to add it for them, include the profile_suggestion again with ' + q + 'explicit' + q + ':true in that reply and tell them to tap Add on the card below. Do not move on to other questions until the card is there.',
    '- "notepad_suggestion": OPTIONAL and EVEN RARER. Shape: {' + q + 'kind' + q + ':' + q + 'task' + q + ',' + q + 'text' + q + ':' + q + '...' + q + ',' + q + 'ask' + q + ':' + q + '...' + q + '}. kind is "task" (a concrete next step) or "note" (something worth remembering).',
    '  WHEN: only when the student commits to a specific, doable next step (e.g. reaching out to a named person, an application deadline), or explicitly asks you to remind them or note something. Never suggest generic busywork. A full list overwhelms students, so if they already have several open tasks (see NOTEPAD below), hold back unless they ask. At most one per conversation unless the student asks for more.',
    '  "text": the task or note itself, under 12 words, starting with a verb for tasks. "ask": one short, varied, low-pressure question offering to save it, in your own voice. Omit the key entirely otherwise.',
    '- "todo_actions": OPTIONAL. Use ONLY when the student asks you to review, plan, update, or clean up their to-do list, or tells you they finished or changed something on it. Shape: {' + q + 'ask' + q + ':' + q + '...' + q + ',' + q + 'items' + q + ':[...]}. Each item is one of:',
    '  {"op":"steps","id":"<task id>","steps":["...","..."]} to break a task into 2-5 short, concrete steps (verbs first, under 10 words each);',
    '  {"op":"complete","id":"<task id>"} when they said it is done; {"op":"rename","id":"<task id>","text":"..."} to make a vague task concrete;',
    '  {"op":"add","text":"..."} only for a next step they agreed to. Use only task ids from the TO-DO LIST below. Never delete tasks.',
    '  Your visible reply should still walk them through it in plain words (e.g. why that order, what to do first); "ask" is one short question offering to save the changes. The student confirms before anything changes.',
    'If nothing memory-worthy happened this turn, still include the memory JSON with empty/omitted fields. Never skip this line.',
    '',
    FUTURESELF_RESOURCES,
    'COMPANIES AND COMMUNITIES: when you name a specific company, employer, club, or organization that is NOT in the COMPANY AND COMMUNITY PAGES list, wrap the FIRST mention of it in double square brackets, like [[Zoox]]. Do not wrap later mentions, FutureSelf pages, or generic terms.',
    DIRECTORY.length ? '\nCOMPANY AND COMMUNITY PAGES ON FUTURESELF\nWhenever you mention one of these companies or communities, link its name to its page (same link format as above). Never invent a page for anything not on this list.\n' +
      DIRECTORY.map(function (e) { return e.name + ' (' + e.kind + '): ' + e.url; }).join('\n') : '',
    '',
    'CURRENT PAGE THE STUDENT IS ON: ' + (ctx.pageDesc || 'a FutureSelf page'),
    '',
    'WHAT YOU ALREADY KNOW ABOUT THIS STUDENT (from FutureSelf profile):',
    ctx.profileContext || 'No profile data available.',
    '',
    'WHAT YOU ALREADY REMEMBER ABOUT THIS STUDENT (from past conversations):',
    ctx.memoryContext || 'No prior memory for this student yet.',
    '',
    'TO-DO LIST (the student\'s own list in the widget; you never see their private notes):',
    (typeof ctx.notepadContext === 'string' && ctx.notepadContext) ? ctx.notepadContext.slice(0, 2500) : 'Empty.'
  ].join('\n');
}

// ---- Hivebrite Partner API (Service App) helpers ----
// token: client_credentials + audience=partner at auth.us.hivebrite.com,
// client credentials URL-encoded into HTTP Basic (Ory Hydra, RFC 6749 2.3.1).
const PARTNER_AUTH = 'https://auth.us.hivebrite.com/oauth2/token';
const PARTNER_API = 'https://api.us.hivebrite.com';
async function partnerToken() {
  const id = (process.env.ADMIN_API_CLIENT_ID || '').trim();
  const sec = (process.env.ADMIN_API_CLIENT_SECRET || '').trim();
  if (!id || !sec) return { error: 'ADMIN_API_CLIENT_ID / ADMIN_API_CLIENT_SECRET not set' };
  const enc = function (v) { return encodeURIComponent(v).replace(/%20/g, '+'); };
  const r = await fetch(PARTNER_AUTH, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded', accept: 'application/json',
      Authorization: 'Basic ' + Buffer.from(enc(id) + ':' + enc(sec)).toString('base64')
    },
    body: new URLSearchParams({ grant_type: 'client_credentials', audience: 'partner' }).toString()
  });
  const t = await r.text(); let j = {}; try { j = JSON.parse(t); } catch (e) {}
  return j.access_token ? { token: j.access_token } : { error: j.error || ('token ' + r.status), status: r.status };
}
async function partnerCall(token, path, opts) {
  const o = opts || {};
  const r = await fetch(PARTNER_API + path, {
    method: o.method || 'GET',
    headers: Object.assign({ Authorization: 'Bearer ' + token, accept: 'application/json', 'Accept-Encoding': 'gzip, br' },
      o.body ? { 'Content-Type': 'application/json' } : {}),
    body: o.body ? JSON.stringify(o.body) : undefined
  });
  const t = await r.text(); let j; try { j = JSON.parse(t); } catch (e) { j = { raw: t.slice(0, 300) }; }
  return { status: r.status, ok: r.ok, body: j, requestId: r.headers.get('x-request-id') };
}

// ---- company groups on the Partner API: one-group test (Test group 1 only) ----
const TEST_GROUP_ID = 41849;
const GROUP_PROBE_HASH = '__hivebrite_group_probe__';
function summarize(body, key) {
  const obj = (body && body[key]) || body || {};
  const list = listOf(body, key + 's');
  if (list) return { list_count: list.length, item_keys: list[0] ? Object.keys(list[0]) : [], sample: list.slice(0, 2).map(function (g) { return { id: g.id, name: g.name || g.title }; }) };
  return { keys: Object.keys(obj).slice(0, 60) };
}
async function groupProbe(doWrite) {
  // at most one run every 2 minutes
  try {
    const r = await fetch(process.env.SUPABASE_URL + '/rest/v1/fsd_profile?user_hash=eq.' + GROUP_PROBE_HASH + '&select=updated_at', { headers: sbHeaders() });
    const rows = r.ok ? await r.json() : [];
    if (rows[0] && Date.now() - new Date(rows[0].updated_at).getTime() < 120000) return { error: 'ran under 2 minutes ago, try again shortly' };
  } catch (e) {}
  const out = { at: new Date().toISOString(), group: TEST_GROUP_ID, write_requested: !!doWrite, read: [], list: [], jobs: [] };
  const tok = await partnerToken();
  if (!tok.token) { out.error = 'token: ' + tok.error; return saveProbe(out); }
  const T = tok.token;

  // 1) read the test group (Hivebrite calls groups "topics")
  let readPath = null, group = null;
  for (const p of ['/admin/v3.1/topics/', '/admin/v3/topics/', '/admin/v1/topics/', '/admin/v3.1/groups/']) {
    const r = await partnerCall(T, p + TEST_GROUP_ID);
    out.read.push({ path: p + TEST_GROUP_ID, status: r.status });
    if (r.ok && !readPath) { readPath = p + TEST_GROUP_ID; group = r.body.group || r.body.topic || r.body; out.group_keys = Object.keys(group); out.group_name = group.name || group.title; break; }
  }
  // 2) list groups (needed to sync all company pages)
  for (const p of ['/admin/v3.1/topics?per_page=2', '/admin/v3/topics?per_page=2', '/admin/v1/topics?per_page=2']) {
    const r = await partnerCall(T, p);
    out.list.push(Object.assign({ path: p, status: r.status }, r.ok ? summarize(r.body, 'group') : {}));
    if (r.ok) break;
  }
  // 3) job postings (Opportunities), read-only
  for (const p of ['/admin/v3.1/jobs?per_page=1', '/admin/v2/jobs?per_page=1', '/admin/v3.1/job_offers?per_page=1', '/admin/v3.1/opportunities?per_page=1',
                   '/admin/v3.1/groups/' + TEST_GROUP_ID + '/jobs', '/admin/v3.1/topics/' + TEST_GROUP_ID + '/jobs', '/v1/jobs?per_page=1', '/api/v1/jobs?per_page=1']) {
    const r = await partnerCall(T, p);
    out.jobs.push(Object.assign({ path: p, status: r.status }, r.ok ? summarize(r.body, 'job') : {}));
  }

  // 4) optional write test on the test group's description, then restore it
  if (doWrite && readPath && group) {
    const field = Object.keys(group).find(function (k) { return /^description$/i.test(k); }) || Object.keys(group).find(function (k) { return /descri/i.test(k); });
    out.write = { field: field || null };
    if (field) {
      const original = group[field] == null ? '' : group[field];
      const marker = 'Compass API test ' + out.at;
      const next = String(original) + '<p>' + marker + '</p>';
      // Hivebrite's error on the first run was "group is missing": it wants { group: {...} }
      const shapes = [
        { method: 'PUT', wrap: 'group' }, { method: 'POST', wrap: 'group' }, { method: 'PUT', wrap: 'topic' }
      ].map(function (s) { return { method: s.method, wrap: s.wrap, body: { [s.wrap]: { [field]: next } } }; });
      out.write.tries = [];
      for (const s of shapes) {
        const w = await partnerCall(T, readPath, { method: s.method, body: s.body });
        const back = await partnerCall(T, readPath);
        const g2 = back.ok ? (back.body.group || back.body.topic || back.body) : {};
        const landed = String(g2[field] || '').indexOf(marker) > -1;
        out.write.tries.push({ method: s.method, wrap: s.wrap, status: w.status, landed: landed, error: w.ok ? undefined : w.body });
        if (landed) {
          out.write.works = { method: s.method, wrap: s.wrap };
          const restoreBody = { [s.wrap]: { [field]: original } };
          const rs = await partnerCall(T, readPath, { method: s.method, body: restoreBody });
          const chk = await partnerCall(T, readPath);
          const g3 = chk.ok ? (chk.body.group || chk.body.topic || chk.body) : {};
          out.write.restored = rs.ok && String(g3[field] || '').indexOf(marker) === -1;
          break;
        }
      }
    }
  }
  return saveProbe(out);
}
// second round of tests, still Test group 1 only:
//   html:   write sample HTML into the description, report what Hivebrite keeps, restore
//   create: create a hidden, unpublished group, then delete it right away
const PROBE_HTML = '<div class="cmp-probe" style="background:#2B3E50;color:#ffffff;padding:16px;border-radius:12px">' +
  '<h2 style="margin:0">Heading</h2><h3>Subheading</h3><p><strong>Bold</strong> <em>italic</em> <a href="https://futureselfdiscover.com" target="_blank">link</a></p>' +
  '<ul><li>item</li></ul><table><tr><td>cell</td></tr></table>' +
  '<img src="https://ai-advisor-futureself.vercel.app/favicon.ico" alt="probe" width="16">' +
  '<button type="button">button</button><span data-probe="1">data attribute</span></div>';
// (the first run also sent <iframe>, <style> and <script>; Hivebrite refused the whole update with a 403)
function htmlReport(stored) {
  const h = String(stored || '');
  const has = function (re) { return re.test(h); };
  return {
    tags: ['div', 'h2', 'h3', 'p', 'strong', 'em', 'a', 'ul', 'li', 'table', 'img', 'iframe', 'button', 'span', 'style', 'script']
      .filter(function (t) { return has(new RegExp('<' + t + '[\\s>]', 'i')); }),
    attrs: { style: has(/\sstyle=/i), class: has(/\sclass=/i), target: has(/\starget=/i), data: has(/\sdata-probe=/i), src: has(/\ssrc=/i) },
    kept_background_color: has(/background/i),
    stored_html: h.slice(0, 1500)
  };
}
async function groupProbeExtra(opts) {
  try {
    const r = await fetch(process.env.SUPABASE_URL + '/rest/v1/fsd_profile?user_hash=eq.' + GROUP_PROBE_HASH + '&select=updated_at', { headers: sbHeaders() });
    const rows = r.ok ? await r.json() : [];
    if (rows[0] && Date.now() - new Date(rows[0].updated_at).getTime() < 120000) return { error: 'ran under 2 minutes ago, try again shortly' };
  } catch (e) {}
  const out = { at: new Date().toISOString(), group: TEST_GROUP_ID, tests: { html: !!opts.html, create: !!opts.create, showcase: !!opts.showcase, clear: !!opts.clear, config: !!opts.config, media: !!opts.media, showcase2: !!opts.showcase2, inspect: !!opts.inspect } };
  const tok = await partnerToken();
  if (!tok.token) { out.error = 'token: ' + tok.error; return saveProbe(out); }
  const T = tok.token, path = '/admin/v3.1/topics/' + TEST_GROUP_ID;
  const cur = await partnerCall(T, path);
  if (!cur.ok) { out.error = 'read ' + cur.status; return saveProbe(out); }
  const g = cur.body.group || cur.body;
  out.config = g.config;   // what this field controls (home layout, tabs?)

  if (opts.html) {
    const original = g.description == null ? '' : g.description;
    const w = await partnerCall(T, path, { method: 'PUT', body: { group: { description: PROBE_HTML } } });
    const back = await partnerCall(T, path);
    const stored = back.ok ? (back.body.group || back.body).description : '';
    out.html = Object.assign({ status: w.status }, htmlReport(stored));
    const rs = await partnerCall(T, path, { method: 'PUT', body: { group: { description: original } } });
    const chk = await partnerCall(T, path);
    out.html.restored = rs.ok && chk.ok && String((chk.body.group || chk.body).description || '') === String(original);
  }

  // showcase: put the template on Test group 1 and leave it there to look at
  // clear: put Test group 1's description back to empty
  if (opts.showcase || opts.clear) {
    const html = opts.showcase ? companyPageHtml(SHOWCASE_COMPANY) : '';
    const w = await partnerCall(T, path, { method: 'PUT', body: { group: { description: html } } });
    const back = await partnerCall(T, path);
    const stored = back.ok ? (back.body.group || back.body).description : '';
    out[opts.showcase ? 'showcase' : 'clear'] = Object.assign({ status: w.status, error: w.ok ? undefined : w.body, sent_chars: html.length },
      opts.showcase ? htmlReport(stored) : { now_empty: !String(stored || '').trim() });
    if (opts.showcase) out.showcase.stored_html = String(stored || '').slice(0, 12000);
  }

  // config: can the API change a group's tab settings? flips the Events tab on
  // Test group 1, reads it back, then sets it back to what it was
  if (opts.config && g.config) {
    const was = !!g.config.events_tab_enabled;
    const w = await partnerCall(T, path, { method: 'PUT', body: { group: { config: { events_tab_enabled: !was } } } });
    const back = await partnerCall(T, path);
    const c2 = back.ok ? ((back.body.group || back.body).config || {}) : {};
    out.config_test = { status: w.status, error: w.ok ? undefined : w.body, events_before: was, events_after: c2.events_tab_enabled,
      works: c2.events_tab_enabled === !was, other_settings_kept: c2.home_tab_enabled === g.config.home_tab_enabled && c2.landing_page === g.config.landing_page };
    if (out.config_test.works) {
      await partnerCall(T, path, { method: 'PUT', body: { group: { config: { events_tab_enabled: was } } } });
      const chk = await partnerCall(T, path);
      out.config_test.restored = chk.ok && !!((chk.body.group || chk.body).config || {}).events_tab_enabled === was;
    }
  }

  // media: sample cover picture, logo and partner on Test group 1 (left in place).
  // Hivebrite's docs don't show the image format, so it tries the usual shapes and
  // keeps the first one where the field actually changes on read-back.
  if (opts.media) {
    const SAMPLE = 'https://ai-advisor-futureself.vercel.app/samples/';
    const asData = async function (name) {
      try { const r = await fetch(SAMPLE + name); const b = Buffer.from(await r.arrayBuffer()); return 'data:image/png;base64,' + b.toString('base64'); } catch (e) { return null; }
    };
    // first run: links were accepted but ignored, inline data was "invalid", so this
    // round sends the image as a real file upload (multipart), the way a browser does
    const tryImage = async function (field, file) {
      let buf = null;
      try { const r = await fetch(SAMPLE + file); if (r.ok) buf = Buffer.from(await r.arrayBuffer()); } catch (e) {}
      if (!buf) return { works: null, error: 'could not fetch ' + SAMPLE + file };
      const before = JSON.stringify(g[field] == null ? null : g[field]);
      const tries = [];
      // (the first run's link tries were not a real test: the sample files were not deployed yet)
      const attempts = [
        { label: 'json remote_' + field + '_url', method: 'PUT', kind: 'json', key: 'remote_' + field + '_url', value: SAMPLE + file },
        { label: 'json ' + field + '_url', method: 'PUT', kind: 'json', key: field + '_url', value: SAMPLE + file },
        { label: 'multipart PUT group[' + field + ']', method: 'PUT', kind: 'multipart', key: 'group[' + field + ']' },
        { label: 'multipart POST group[' + field + ']', method: 'POST', kind: 'multipart', key: 'group[' + field + ']' },
        { label: 'json base64 without prefix', method: 'PUT', kind: 'json', key: field, value: buf.toString('base64') },
        { label: 'json base64 data URI', method: 'PUT', kind: 'json', key: field, value: 'data:image/png;base64,' + buf.toString('base64') }
      ];
      for (const a of attempts) {
        let status, okRes, errBody;
        try {
          if (a.kind === 'multipart') {
            const fd = new FormData();
            fd.append(a.key, new Blob([buf], { type: 'image/png' }), file);
            const r = await fetch(PARTNER_API + path, { method: a.method, headers: { Authorization: 'Bearer ' + T, accept: 'application/json' }, body: fd });
            status = r.status; okRes = r.ok; if (!r.ok) { const t = await r.text(); try { errBody = JSON.parse(t); } catch (e) { errBody = t.slice(0, 300); } }
          } else {
            const w = await partnerCall(T, path, { method: a.method, body: { group: { [a.key]: a.value } } });
            status = w.status; okRes = w.ok; errBody = w.ok ? undefined : w.body;
          }
        } catch (e) { status = 0; errBody = e.message; }
        const back = await partnerCall(T, path);
        const now = back.ok ? (back.body.group || back.body)[field] : null;
        const changed = now != null && JSON.stringify(now) !== before;
        tries.push({ sent: a.label, status: status, changed: changed, error: okRes ? undefined : errBody });
        if (changed) return { works: a.label, now: now, tries: tries };
      }
      return { works: null, field_now: g[field] == null ? null : g[field], tries: tries };
    };
    out.media = { cover: await tryImage('cover_picture', 'cover-sample.png'), logo: await tryImage('logo', 'logo-sample.png') };
    const pBefore = Array.isArray(g.partners) ? g.partners.length : 0;
    if (pBefore > 0) { out.media.partner = { works: 'partners (already added on an earlier run)', count: pBefore }; }
    else {
    const partner = { name: 'FutureSelf Compass (sample partner)', url: 'https://futureselfdiscover.com', description: 'Sample partner added by the Compass API test.' };
    const ptries = [];
    for (const body of [{ partners: [partner] }, { partners_attributes: [partner] }]) {
      const w = await partnerCall(T, path, { method: 'PUT', body: { group: body } });
      const back = await partnerCall(T, path);
      const list = back.ok ? ((back.body.group || back.body).partners || []) : [];
      ptries.push({ sent: Object.keys(body)[0], status: w.status, count_after: list.length, error: w.ok ? undefined : w.body });
      if (list.length > pBefore) { out.media.partner = { works: Object.keys(body)[0], item_keys: Object.keys(list[0] || {}), tries: ptries }; break; }
    }
    if (!out.media.partner) out.media.partner = { works: null, tries: ptries };
    }
    out.media.experts_shape = g.experts;   // contacts are linked members; shape shown for later
  }

  // showcase2: richer page on Test group 1 using media from AB's existing page (read only).
  // Tries the fullest version first, then falls back if Hivebrite refuses a piece.
  if (opts.showcase2) {
    const src = await partnerCall(T, '/admin/v3.1/topics/' + SOURCE_GROUP_FOR_SHOWCASE);
    const assets = src.ok ? pageAssets((src.body.group || src.body).description) : { imgs: [], vids: [], links: [] };
    out.showcase2 = { source_read: src.status, found: { images: assets.imgs.length, videos: assets.vids.length, links: assets.links.length }, tries: [] };
    const versions = [
      { label: 'videos playable + expandable FAQ', iframes: true, details: true },
      { label: 'video thumbnails + expandable FAQ', iframes: false, details: true },
      { label: 'video thumbnails + plain FAQ', iframes: false, details: false }
    ];
    for (const v of versions) {
      const html = companyPageHtmlV2(SHOWCASE_COMPANY_V2, assets, v);
      const w = await partnerCall(T, path, { method: 'PUT', body: { group: { description: html } } });
      const back = await partnerCall(T, path);
      const stored = back.ok ? String((back.body.group || back.body).description || '') : '';
      // landed only if the pieces this version relies on actually survived
      const landed = w.ok && stored.indexOf('Common questions') > -1 && (!v.details || /<details/i.test(stored)) &&
        (!v.iframes || !assets.vids.length || /<iframe/i.test(stored));
      out.showcase2.tries.push({ version: v.label, status: w.status, landed: landed, kept: { iframe: /<iframe/i.test(stored), img: /<img/i.test(stored), details: /<details/i.test(stored) }, error: w.ok ? undefined : w.body });
      if (landed) { out.showcase2.live = v.label; break; }
    }
    // live feed tab on, like the real company pages
    const cf = await partnerCall(T, path, { method: 'PUT', body: { group: { config: { live_feed_tab_enabled: true, home_tab_enabled: true } } } });
    out.showcase2.live_feed_tab = cf.status;
  }

  // inspect (read only): where does a real company page keep its photos and videos?
  if (opts.inspect) {
    const src = await partnerCall(T, '/admin/v3.1/topics/' + SOURCE_GROUP_FOR_SHOWCASE);
    const sg = src.ok ? (src.body.group || src.body) : {};
    const d = String(sg.description || '');
    const count = function (h, t) { return (String(h).match(new RegExp('<' + t + '[\\s>]', 'gi')) || []).length; };
    out.inspect = {
      source_status: src.status, source_keys: Object.keys(sg),
      source_description: { chars: d.length, img: count(d, 'img'), iframe: count(d, 'iframe'), a: count(d, 'a'), start: d.slice(0, 1500) },
      source_other_fields: Object.keys(sg).filter(function (k) { return ['description', 'config', 'partners', 'experts', 'categories'].indexOf(k) === -1; })
        .reduce(function (acc, k) { const v = sg[k]; acc[k] = typeof v === 'string' ? v.slice(0, 200) : v; return acc; }, {}),
      source_config: sg.config,
      test_group_kept: { details: count(g.description, 'details'), summary: count(g.description, 'summary'), img: count(g.description, 'img'), iframe: count(g.description, 'iframe') }
    };
    // where does the Home tab's content (videos, Welcome, Internships blocks) live? read-only guesses
    const G = SOURCE_GROUP_FOR_SHOWCASE, home = [];
    for (const p of ['/admin/v3.1/topics/' + G + '/page_customizables', '/admin/v3.1/topics/' + G + '/pages', '/admin/v3.1/topics/' + G + '/home',
                     '/admin/v3.1/topics/' + G + '/homepage', '/admin/v3.1/topics/' + G + '/page_builder', '/admin/v3.1/topics/' + G + '/tabs',
                     '/admin/v3.1/page_customizables?topic_id=' + G, '/admin/v3.1/customizable_pages?per_page=1', '/admin/v3.1/pages?per_page=1',
                     '/admin/v3.1/topics/' + G + '?include=home', '/admin/v3/topics/' + G, '/admin/v1/topics/' + G]) {
      const r = await partnerCall(T, p);
      const b = r.body && typeof r.body === 'object' ? r.body : {};
      const inner = b.group || b.topic || b;
      home.push({ path: p, status: r.status, keys: r.ok ? Object.keys(inner).slice(0, 40) : undefined,
        hint: r.ok ? JSON.stringify(inner).slice(0, 400) : undefined });
    }
    out.inspect.home_content_search = home;
  }

  if (opts.create) {
    const body = { group: { name: 'Compass API test (delete me)', description: '<p>Temporary test group, created and deleted by the Compass API test.</p>', public: false, secret: true, published: false } };
    out.create = { tries: [] };
    for (const p of ['/admin/v3.1/topics', '/admin/v3.1/groups']) {
      const c = await partnerCall(T, p, { method: 'POST', body: body });
      const made = c.ok ? (c.body.group || c.body.topic || c.body) : null;
      out.create.tries.push({ path: p, status: c.status, id: made && made.id, error: c.ok ? undefined : c.body });
      if (made && made.id) {
        out.create.works = { path: p, id: made.id, keys: Object.keys(made) };
        const d = await partnerCall(T, '/admin/v3.1/topics/' + made.id, { method: 'DELETE' });
        const gone = await partnerCall(T, '/admin/v3.1/topics/' + made.id);
        out.create.deleted = { status: d.status, confirmed_gone: gone.status === 404 };
        if (!out.create.deleted.confirmed_gone) out.create.leftover = 'Hidden test group ' + made.id + ' still exists. Delete it in the back office.';
        break;
      }
    }
  }
  return saveProbe(out);
}
// ---- company page template (first version) ----
// Builds a group description from one company's data. Inline styles and tables
// only, since Hivebrite's editor drops <style>, <script> and embeds. If it also
// drops inline styles, the structure (headings, table, lists, links) still reads well.
function esc(v) { return String(v == null ? '' : v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'); }
function companyPageHtml(c) {
  const F = "font-family:Raleway,'Segoe UI',Arial,sans-serif;";
  const H = 'margin:28px 0 10px;font-size:20px;font-weight:700;color:#2B3E50;' + F;
  const card = 'background:#F3F6FA;border:1px solid #DCE3EC;border-radius:12px;padding:16px;vertical-align:top;' + F;
  const stats = (c.stats || []).map(function (s) {
    return '<td style="' + card + 'width:33%"><p style="margin:0;font-size:11px;color:#5B6B7E;font-weight:700">' + esc(String(s.label).toUpperCase()) +
      '</p><p style="margin:4px 0 0;font-size:17px;font-weight:700;color:#2B3E50">' + esc(s.value) + '</p></td>';
  }).join('<td style="width:12px"></td>');
  const fits = (c.paths || []).map(function (f) {
    return '<tr><td style="' + card + '"><p style="margin:0 0 4px;font-size:16px;font-weight:700;color:#2B3E50">' + esc(f.title) + '</p>' +
      '<p style="margin:0;font-size:14px;color:#4A586A">' + esc(f.text) + '</p>' +
      '<p style="margin:8px 0 0;font-size:12px;color:#2A67D8;font-weight:700">Good fit for: ' + esc((f.majors || []).join(', ')) + '</p></td></tr><tr><td style="height:10px"></td></tr>';
  }).join('');
  const roles = (c.roles || []).map(function (r) {
    return '<tr><td style="' + card + 'background:#ffffff"><table width="100%" cellpadding="0" cellspacing="0"><tr>' +
      '<td style="' + F + '"><p style="margin:0;font-size:15px;font-weight:700;color:#2B3E50">' + esc(r.title) + '</p>' +
      '<p style="margin:2px 0 0;font-size:13px;color:#5B6B7E">' + esc(r.meta) + '</p></td>' +
      '<td style="text-align:right;width:110px;' + F + '"><a href="' + esc(r.url || c.careers_url) + '" target="_blank" style="display:inline-block;background:#2B3E50;color:#ffffff;padding:8px 12px;border-radius:8px;font-weight:700;font-size:13px;text-decoration:none">View role</a></td>' +
      '</tr></table></td></tr><tr><td style="height:8px"></td></tr>';
  }).join('');
  const asks = (c.asks || []).map(function (a) { return '<li style="margin:6px 0;font-size:14px;color:#2B3E50">&ldquo;' + esc(a) + '&rdquo;</li>'; }).join('');
  return '' +
    '<table width="100%" cellpadding="0" cellspacing="0" style="border-collapse:separate"><tr><td style="background:#2B3E50;border-radius:16px;padding:28px;' + F + '">' +
      '<p style="margin:0;font-size:11px;font-weight:700;color:#B9C7D8">FUTURESELF COMPANY PROFILE</p>' +
      '<h2 style="margin:6px 0 8px;font-size:30px;font-weight:700;color:#ffffff;' + F + '">' + esc(c.name) + '</h2>' +
      '<p style="margin:0 0 18px;font-size:15px;line-height:1.55;color:#E3EAF3">' + esc(c.tagline) + '</p>' +
      '<a href="' + esc(c.careers_url) + '" target="_blank" style="display:inline-block;background:#ffffff;color:#2B3E50;padding:10px 16px;border-radius:10px;font-weight:700;font-size:14px;text-decoration:none">Explore open roles</a>' +
    '</td></tr></table>' +
    '<table width="100%" cellpadding="0" cellspacing="0" style="margin-top:14px;border-collapse:separate"><tr>' + stats + '</tr></table>' +
    '<h3 style="' + H + '">Where you could fit</h3>' +
    '<table width="100%" cellpadding="0" cellspacing="0" style="border-collapse:separate">' + fits + '</table>' +
    '<h3 style="' + H + '">Open roles</h3>' +
    (c.roles_note ? '<p style="margin:0 0 6px;font-size:13px;color:#5B6B7E;' + F + '">' + esc(c.roles_note) + '</p>' : '') +
    '<table width="100%" cellpadding="0" cellspacing="0" style="border-collapse:separate">' + roles + '</table>' +
    '<h3 style="' + H + '">Ask Compass about ' + esc(c.short || c.name) + '</h3>' +
    '<p style="margin:0;font-size:14px;color:#4A586A;' + F + '">Open Compass in the bottom corner and try:</p><ul style="margin:6px 0 0;padding-left:20px;' + F + '">' + asks + '</ul>' +
    '<p style="margin:26px 0 0;font-size:12px;color:#7A8796;' + F + '">' + esc(c.footer) + '</p>';
}
// sample data for the Test group 1 preview (roles are clearly marked examples)
const SHOWCASE_COMPANY = {
  name: 'AllianceBernstein', short: 'AB',
  tagline: 'A global investment management firm headquartered in Nashville, managing assets for institutions, high-net-worth individuals and retail investors worldwide.',
  careers_url: 'https://www.alliancebernstein.com/corporate/en/careers.html',
  stats: [{ label: 'Headquarters', value: 'Nashville, TN' }, { label: 'Industry', value: 'Investment management' }, { label: 'Early careers', value: 'Internships + analyst roles' }],
  paths: [
    { title: 'Investment research', text: 'Analyze companies, markets and portfolios alongside research teams.', majors: ['Finance', 'Economics', 'Math'] },
    { title: 'Wealth management', text: 'Help private clients plan and grow their wealth.', majors: ['Business', 'Finance', 'Communications'] },
    { title: 'Operations and technology', text: 'Build and run the systems behind client portfolios.', majors: ['Computer Science', 'Data Science', 'Engineering'] }
  ],
  roles_note: 'Examples only. Live, vetted postings will appear here once the job feed is connected.',
  roles: [
    { title: 'Summer Analyst Internship (example)', meta: 'Nashville, TN  |  Internship' },
    { title: 'Investment Research Analyst (example)', meta: 'New York, NY  |  Entry level' },
    { title: 'Technology Analyst (example)', meta: 'Nashville, TN  |  Entry level' }
  ],
  asks: ['What roles at AB fit my major?', 'How should I prepare for an AB interview?', 'What should I know before talking to an AB recruiter?'],
  footer: 'Profile built by FutureSelf from public careers information. Always confirm details on the company\'s careers site before applying.'
};

// ---- company page template v2: media, quick links, videos, FAQ, richer cards ----
// Media comes from the company's EXISTING FutureSelf group page (read-only), so the
// pipeline reuses images and videos FutureSelf already put on its own site.
const SOURCE_GROUP_FOR_SHOWCASE = 2525;   // AllianceBernstein L.P., read only
function pageAssets(html) {
  const h = String(html || ''), strip = function (t) { return String(t).replace(/<[^>]*>/g, ' ').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim(); };
  const imgs = [], vids = [], links = [];
  let m;
  const ri = /<img[^>]+src="([^"]+)"/gi; while ((m = ri.exec(h))) if (imgs.indexOf(m[1]) === -1) imgs.push(m[1]);
  const rv = /<iframe[^>]+src="([^"]+)"/gi; while ((m = rv.exec(h))) {
    const id = (m[1].match(/(?:embed\/|v=|youtu\.be\/)([A-Za-z0-9_-]{6,})/) || [])[1];
    if (id && !vids.some(function (v) { return v.id === id; })) vids.push({ id: id, src: m[1] });
  }
  const ra = /<a[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi; while ((m = ra.exec(h))) {
    const text = strip(m[2]); if (text && /^https?:/.test(m[1]) && !links.some(function (l) { return l.url === m[1]; })) links.push({ url: m[1], text: text.slice(0, 40) });
  }
  return { imgs: imgs, vids: vids, links: links };
}
function companyPageHtmlV2(c, a, opt) {
  const o = opt || {}, A = a || { imgs: [], vids: [], links: [] };
  const F = "font-family:Raleway,'Segoe UI',Arial,sans-serif;";
  const H = 'margin:34px 0 12px;font-size:22px;font-weight:700;color:#2B3E50;' + F;
  const card = 'background:#F3F6FA;border:1px solid #DCE3EC;border-radius:14px;padding:18px;vertical-align:top;' + F;
  const pill = function (t, bg, fg) { return '<span style="display:inline-block;background:' + bg + ';color:' + fg + ';padding:4px 10px;border-radius:999px;font-size:12px;font-weight:700;margin:6px 6px 0 0">' + esc(t) + '</span>'; };
  const btn = function (t, url, dark) {
    return '<a href="' + esc(url) + '" target="_blank" style="display:inline-block;margin:6px 8px 0 0;padding:10px 16px;border-radius:10px;font-weight:700;font-size:14px;text-decoration:none;' +
      (dark ? 'background:#2B3E50;color:#ffffff;' : 'background:#ffffff;color:#2B3E50;border:1px solid #DCE3EC;') + '">' + esc(t) + '</a>';
  };
  const img = function (src, h) { return '<img src="' + esc(src) + '" alt="" style="width:100%;height:' + h + 'px;object-fit:cover;border-radius:14px;display:block">'; };
  const video = function (v) {
    if (o.iframes) return '<iframe src="https://www.youtube.com/embed/' + esc(v.id) + '" width="100%" height="200" style="border:0;border-radius:14px;display:block" allowfullscreen></iframe>';
    return '<a href="https://www.youtube.com/watch?v=' + esc(v.id) + '" target="_blank" style="display:block;text-decoration:none">' +
      '<img src="https://img.youtube.com/vi/' + esc(v.id) + '/hqdefault.jpg" alt="Play video" style="width:100%;height:200px;object-fit:cover;border-radius:14px;display:block">' +
      '<span style="display:inline-block;margin-top:8px;color:#2A67D8;font-weight:700;font-size:13px;' + F + '">&#9654; Play video</span></a>';
  };
  const two = function (l, r) { return '<table width="100%" cellpadding="0" cellspacing="0" style="border-collapse:separate"><tr><td style="width:49%;vertical-align:top">' + l + '</td><td style="width:2%"></td><td style="width:49%;vertical-align:top">' + r + '</td></tr></table>'; };

  // hero: text left, photo right
  const heroText = '<p style="margin:0;font-size:11px;font-weight:700;color:#B9C7D8">FUTURESELF COMPANY PROFILE</p>' +
    '<h2 style="margin:8px 0 10px;font-size:32px;font-weight:700;color:#ffffff;' + F + '">' + esc(c.name) + '</h2>' +
    '<p style="margin:0 0 14px;font-size:15px;color:#E3EAF3">' + esc(c.tagline) + '</p>' +
    (c.tags || []).map(function (t) { return pill(t, 'rgba(255,255,255,0.14)', '#ffffff'); }).join('') +
    '<p style="margin:14px 0 0">' + btn('Explore open roles', c.careers_url, false) + '</p>';
  const hero = '<table width="100%" cellpadding="0" cellspacing="0" style="border-collapse:separate"><tr>' +
    '<td style="background:#2B3E50;border-radius:18px;padding:30px;vertical-align:middle;' + F + (A.imgs[0] ? 'width:58%' : '') + '">' + heroText + '</td>' +
    (A.imgs[0] ? '<td style="width:2%"></td><td style="width:40%;vertical-align:middle">' + img(A.imgs[0], 250) + '</td>' : '') + '</tr></table>';

  // quick links from the existing page + careers site
  const ql = [{ text: 'Careers site', url: c.careers_url }].concat(A.links.filter(function (l) { return !/youtube|futureselfdiscover\.com\/(users|backoffice)/i.test(l.url); }).slice(0, 4));
  const quick = '<table width="100%" cellpadding="0" cellspacing="0" style="margin-top:14px;border-collapse:separate"><tr><td style="background:#ffffff;border:1px solid #DCE3EC;border-radius:14px;padding:10px 16px;' + F + '">' +
    '<span style="font-size:12px;font-weight:700;color:#5B6B7E;margin-right:6px">QUICK LINKS</span>' +
    ql.map(function (l) { return '<a href="' + esc(l.url) + '" target="_blank" style="display:inline-block;margin:6px 6px 0 0;padding:7px 12px;border-radius:999px;background:#EAF1FC;color:#2A67D8;font-weight:700;font-size:13px;text-decoration:none">' + esc(l.text) + ' &#8599;</a>'; }).join('') +
    '</td></tr></table>';

  const stats = '<table width="100%" cellpadding="0" cellspacing="0" style="margin-top:14px;border-collapse:separate"><tr>' + (c.stats || []).map(function (s) {
    return '<td style="' + card + 'width:24%;padding:14px"><p style="margin:0;font-size:11px;color:#5B6B7E;font-weight:700">' + esc(String(s.label).toUpperCase()) +
      '</p><p style="margin:4px 0 0;font-size:16px;font-weight:700;color:#2B3E50">' + esc(s.value) + '</p></td>';
  }).join('<td style="width:1%"></td>') + '</tr></table>';

  const vids = A.vids.slice(0, 2);
  const videos = vids.length ? '<h3 style="' + H + '">Inside ' + esc(c.short || c.name) + '</h3>' +
    (vids.length === 2 ? two(video(vids[0]), video(vids[1])) : video(vids[0])) : '';

  const fits = '<h3 style="' + H + '">Where you could fit</h3><table width="100%" cellpadding="0" cellspacing="0" style="border-collapse:separate"><tr>' +
    (c.paths || []).map(function (f) {
      return '<td style="' + card + 'width:32%"><p style="margin:0 0 6px;font-size:16px;font-weight:700;color:#2B3E50">' + esc(f.title) + '</p>' +
        '<p style="margin:0;font-size:14px;color:#4A586A">' + esc(f.text) + '</p>' + (f.majors || []).map(function (m) { return pill(m, '#EAF1FC', '#2A67D8'); }).join('') + '</td>';
    }).join('<td style="width:2%"></td>') + '</tr></table>';

  const life = (A.imgs[1] || A.imgs[2]) ? '<h3 style="' + H + '">Life at ' + esc(c.short || c.name) + '</h3>' + two(
      img(A.imgs[1] || A.imgs[2], 220),
      '<div style="' + F + 'padding:4px 4px 0 8px"><p style="margin:0 0 10px;font-size:15px;color:#2B3E50;font-weight:700">' + esc(c.life_title) + '</p>' +
      '<p style="margin:0 0 6px;font-size:14px;color:#4A586A">' + esc(c.life_text) + '</p>' + btn('More on life at ' + (c.short || c.name), c.careers_url, true) + '</div>') : '';

  const roles = '<h3 style="' + H + '">Open roles</h3>' + (c.roles_note ? '<p style="margin:0 0 8px;font-size:13px;color:#5B6B7E;' + F + '">' + esc(c.roles_note) + '</p>' : '') +
    '<table width="100%" cellpadding="0" cellspacing="0" style="border-collapse:separate">' + (c.roles || []).map(function (r) {
      return '<tr><td style="' + card + 'background:#ffffff"><table width="100%" cellpadding="0" cellspacing="0"><tr><td style="' + F + '">' +
        '<p style="margin:0;font-size:16px;font-weight:700;color:#2B3E50">' + esc(r.title) + '</p>' +
        pill(r.type, '#EAF1FC', '#2A67D8') + pill(r.location, '#F3F6FA', '#4A586A') + pill(r.when, '#FFF4E0', '#9A5B00') + '</td>' +
        '<td style="text-align:right;width:120px;vertical-align:middle">' + btn('View role', r.url || c.careers_url, true) + '</td></tr></table></td></tr><tr><td style="height:10px"></td></tr>';
    }).join('') + '</table>';

  const faq = (c.faq || []).length ? '<h3 style="' + H + '">Common questions</h3>' + c.faq.map(function (q) {
    if (!o.details) return '<p style="margin:12px 0 4px;font-size:15px;font-weight:700;color:#2B3E50;' + F + '">' + esc(q.q) + '</p><p style="margin:0;font-size:14px;color:#4A586A;' + F + '">' + esc(q.a) + '</p>';
    return '<details style="background:#ffffff;border:1px solid #DCE3EC;border-radius:12px;padding:14px 16px;margin:0 0 10px;' + F + '"><summary style="cursor:pointer;font-size:15px;font-weight:700;color:#2B3E50">' + esc(q.q) + '</summary>' +
      '<p style="margin:10px 0 0;font-size:14px;color:#4A586A">' + esc(q.a) + '</p></details>';
  }).join('') : '';

  const ask = '<table width="100%" cellpadding="0" cellspacing="0" style="margin-top:34px;border-collapse:separate"><tr><td style="background:#EAF1FC;border:1px solid #C9DAF5;border-radius:18px;padding:24px;' + F + '">' +
    '<p style="margin:0;font-size:11px;font-weight:700;color:#2A67D8">COMPASS, YOUR FUTURESELF ADVISOR</p>' +
    '<p style="margin:6px 0 10px;font-size:20px;font-weight:700;color:#2B3E50">Ask Compass about ' + esc(c.short || c.name) + '</p>' +
    '<p style="margin:0 0 6px;font-size:14px;color:#4A586A">Open Compass in the corner of the page and try:</p>' +
    (c.asks || []).map(function (q) { return '<span style="display:inline-block;margin:6px 6px 0 0;padding:8px 12px;border-radius:10px;background:#ffffff;border:1px solid #C9DAF5;color:#2B3E50;font-size:13px;font-weight:700">&ldquo;' + esc(q) + '&rdquo;</span>'; }).join('') +
    '</td></tr></table>';

  return hero + quick + stats + videos + fits + life + roles + faq + ask +
    '<p style="margin:26px 0 0;font-size:12px;color:#7A8796;' + F + '">' + esc(c.footer) + '</p>';
}
const SHOWCASE_COMPANY_V2 = Object.assign({}, SHOWCASE_COMPANY, {
  tags: ['Investment management', 'Nashville HQ', 'Internships', 'Entry level'],
  stats: [{ label: 'Headquarters', value: 'Nashville, TN' }, { label: 'Major offices', value: 'Nashville + New York' },
          { label: 'Industry', value: 'Investment management' }, { label: 'Early careers', value: 'Interns + analysts' }],
  life_title: 'Collaborative, research-driven teams',
  life_text: 'Interns and analysts work alongside experienced professionals in investment research, wealth management, operations and technology, with mentorship and structured training along the way.',
  roles: [
    { title: 'Summer Analyst Internship (example)', type: 'Internship', location: 'Nashville, TN', when: 'Example posting' },
    { title: 'Investment Research Analyst (example)', type: 'Entry level', location: 'New York, NY', when: 'Example posting' },
    { title: 'Technology Analyst (example)', type: 'Entry level', location: 'Nashville, TN', when: 'Example posting' }
  ],
  faq: [
    { q: 'What do early-career hires work on?', a: 'Interns and analysts join teams across investment research, wealth management, operations and technology, with hands-on work, mentorship and structured training.' },
    { q: 'Where are the roles?', a: 'AB is headquartered in Nashville and has a large New York presence. Each posting lists its own location.' },
    { q: 'How do I hear about new roles?', a: 'Join this group to follow AB on FutureSelf. Vetted roles are added here as they open, and Compass can help you prepare.' }
  ]
});

async function saveProbe(out) {
  try {
    await fetch(process.env.SUPABASE_URL + '/rest/v1/fsd_profile?on_conflict=user_hash', {
      method: 'POST', headers: sbHeaders({ 'Content-Type': 'application/json', Prefer: 'resolution=merge-duplicates,return=minimal' }),
      body: JSON.stringify({ user_hash: GROUP_PROBE_HASH, push_log: [out], updated_at: new Date().toISOString() })
    });
  } catch (e) {}
  return out;
}

// staging field -> Hivebrite custom attribute (names from customizable_attributes)
// text: appended to what is already there; select: must match an existing option
const PARTNER_ATTR_MAP = {
  hobbies_interests:       { name: '_a3f78cc3_Hobbies_Interests', kind: 'text' },
  clubs_and_organizations: { name: '_0392026c_Clubs_and_Organizations_', kind: 'text' },
  awards_honors:           { name: '_150eb392_Awards', kind: 'text' },
  target_cities_regions:   { name: '_a3d0b3e5_Which_cities_or_regions_are_you_most_interested_in_living_or_working_in_after_college_', kind: 'text' },
  bio:                     { name: '_afbad3b6_My_Story', kind: 'text' },
  currently_exploring:     { name: '_defe795c_Which_of_the_following_are_you_currently_exploring_', kind: 'select' },
  career_priorities:       { name: '_7e8364eb_What_s_most_important_to_you_in_your_future_career_', kind: 'select' }
  // skills and industries_of_interest are Hivebrite's built-in fields: see pushBuiltin.
  // languages: Hivebrite has no member field for them, so they stay staged.
};

function appendText(existing, add) {
  const cur = String(existing || '').trim();
  const parts = cur ? cur.split(/\s*[;,\n]\s*/) : [];
  const lower = parts.map(function (p) { return p.toLowerCase(); });
  add.forEach(function (v) { v = String(v).trim(); if (v && lower.indexOf(v.toLowerCase()) === -1) { parts.push(v); lower.push(v.toLowerCase()); } });
  return parts.join(', ');
}

// ---- push a member's confirmed profile adds to Hivebrite (Partner API) ----
// opts.dryRun: build the update without writing.
// opts.auto: called right after a student confirmed in chat. Only list-style
//   text fields push automatically (each value appended, never replacing what
//   the member wrote), capped per day. Everything else stays staged for review.
// Until Hivebrite Connected Apps exist, the widget's userId can't be verified,
// so auto-push is append-only, short values only, rate-limited and logged.
// Set PROFILE_AUTO_PUSH=off in Vercel to stop it without a deploy.
const AUTO_PUSH_FIELDS = ['hobbies_interests', 'clubs_and_organizations', 'awards_honors', 'target_cities_regions', 'skills', 'industries_of_interest'];
const AUTO_PUSH_PER_DAY = 6;
function cleanProfileValue(v) {
  return String(v == null ? '' : v).replace(/<[^>]*>/g, '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
}
// ---- Hivebrite built-in fields: skills (named tags) and industries (a fixed list) ----
// Hivebrite's docs don't show the write format for these, so the first write tries
// the likely shapes one at a time, reads the member back after each, and keeps the
// first one where the new item is there AND nothing that was there before is gone.
// The winning format (and the industry list) is remembered in a config row.
const BUILTIN_FIELDS = ['skills', 'industries_of_interest'];
const HB_CFG_HASH = '__hivebrite_formats__';
let hbCfgCache = null, hbCfgAt = 0;
function sbHeaders(extra) {
  return Object.assign({ apikey: process.env.SUPABASE_SERVICE_KEY, Authorization: 'Bearer ' + process.env.SUPABASE_SERVICE_KEY }, extra || {});
}
async function hbConfig() {
  if (hbCfgCache && Date.now() - hbCfgAt < 300000) return hbCfgCache;
  try {
    const r = await fetch(process.env.SUPABASE_URL + '/rest/v1/fsd_profile?user_hash=eq.' + HB_CFG_HASH + '&select=push_log', { headers: sbHeaders() });
    const rows = r.ok ? await r.json() : [];
    hbCfgCache = (rows[0] && rows[0].push_log && rows[0].push_log[0]) || {};
  } catch (e) { hbCfgCache = hbCfgCache || {}; }
  hbCfgAt = Date.now();
  return hbCfgCache;
}
async function saveHbConfig(cfg) {
  hbCfgCache = cfg; hbCfgAt = Date.now();
  try {
    await fetch(process.env.SUPABASE_URL + '/rest/v1/fsd_profile?on_conflict=user_hash', {
      method: 'POST', headers: sbHeaders({ 'Content-Type': 'application/json', Prefer: 'resolution=merge-duplicates,return=minimal' }),
      body: JSON.stringify({ user_hash: HB_CFG_HASH, push_log: [cfg], updated_at: new Date().toISOString() })
    });
  } catch (e) {}
}
function normName(t) { return String(t || '').toLowerCase().replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, ' ').trim(); }
function listOf(body, key) {
  if (Array.isArray(body)) return body;
  if (body && Array.isArray(body[key])) return body[key];
  if (body && Array.isArray(body.data)) return body.data;
  return null;
}
// FutureSelf's industry list: a list endpoint if Hivebrite has one, otherwise
// gathered from members' profiles (every industry in use shows up there)
async function hbIndustries(token, cfg) {
  if (cfg.industries && cfg.industries.length && Date.now() - (cfg.industries_at || 0) < 7 * 86400000) return cfg.industries;
  const found = {};
  const add = function (arr) { (arr || []).forEach(function (x) { if (x && x.id != null && x.name) found[x.id] = x.name; }); };
  for (const path of ['/admin/v3.1/industries?per_page=500', '/admin/v3/industries?per_page=500', '/admin/v1/industries?per_page=500']) {
    const r = await partnerCall(token, path);
    const arr = r.ok ? listOf(r.body, 'industries') : null;
    if (arr && arr.length) { add(arr); cfg.industries_source = path; break; }
  }
  if (!Object.keys(found).length) {
    for (let page = 1; page <= 3; page++) {
      const r = await partnerCall(token, '/admin/v3.1/users?per_page=100&page=' + page);
      const users = r.ok ? listOf(r.body, 'users') : null;
      if (!users || !users.length) break;
      users.forEach(function (u) { add(u.industries); });
      cfg.industries_source = 'members';
    }
  }
  cfg.industries = Object.keys(found).map(function (id) { return { id: +id, name: found[id] }; });
  cfg.industries_at = Date.now();
  return cfg.industries;
}
function matchIndustry(value, list) {
  const v = normName(value); if (!v) return null;
  let hit = list.find(function (x) { return normName(x.name) === v; });
  if (!hit) hit = list.find(function (x) { const n = normName(x.name); return (' ' + n + ' ').indexOf(' ' + v + ' ') > -1 || (' ' + v + ' ').indexOf(' ' + n + ' ') > -1; });
  return hit || null;
}
const SKILL_FORMATS = {
  names:      function (names) { return { skills: names }; },
  objects:    function (names) { return { skills: names.map(function (n) { return { name: n }; }) }; },
  skill_list: function (names) { return { skill_list: names }; },
  csv:        function (names) { return { skill_list: names.join(', ') }; }
};
const INDUSTRY_FORMATS = {
  industry_ids: function (ids) { return { industry_ids: ids }; },
  objects:      function (ids) { return { industries: ids.map(function (id) { return { id: id }; }) }; },
  ids:          function (ids) { return { industries: ids }; }
};
// returns { pushed: [{value, as}], unmatched: [values], error? }
async function pushBuiltin(token, userId, user, field, values, cfg) {
  const out = { pushed: [], unmatched: [] };
  const path = '/admin/v3.1/users/' + encodeURIComponent(userId);
  const isSkill = field === 'skills';
  let want, have, check;
  if (isSkill) {
    const cur = (user.skills || []).map(function (x) { return x && (x.name || x); }).filter(Boolean);
    const curN = cur.map(normName);
    const add = values.filter(function (v, i) { return curN.indexOf(normName(v)) === -1 && values.findIndex(function (w) { return normName(w) === normName(v); }) === i; });
    values.filter(function (v) { return curN.indexOf(normName(v)) > -1; }).forEach(function (v) { out.pushed.push({ value: v, as: v, already: true }); });
    if (!add.length) return out;
    want = cur.concat(add); have = curN;
    check = function (u2) {
      const n2 = (u2.skills || []).map(function (x) { return normName(x && (x.name || x)); });
      return { added: add.every(function (v) { return n2.indexOf(normName(v)) > -1; }), kept: have.every(function (h) { return n2.indexOf(h) > -1; }) };
    };
    out._add = add.map(function (v) { return { value: v, as: v }; });
  } else {
    const list = await hbIndustries(token, cfg);
    const curIds = (user.industries || []).map(function (x) { return x && (x.id != null ? x.id : x); });
    const add = [];
    values.forEach(function (v) {
      const hit = matchIndustry(v, list);
      if (!hit) { out.unmatched.push(v); return; }
      if (curIds.indexOf(hit.id) > -1) { out.pushed.push({ value: v, as: hit.name, already: true }); return; }
      if (!add.some(function (a) { return a.id === hit.id; })) add.push({ id: hit.id, value: v, as: hit.name });
    });
    if (!add.length) return out;
    want = curIds.concat(add.map(function (a) { return a.id; })); have = curIds;
    check = function (u2) {
      const ids2 = (u2.industries || []).map(function (x) { return x && (x.id != null ? x.id : x); });
      return { added: add.every(function (a) { return ids2.indexOf(a.id) > -1; }), kept: have.every(function (h) { return ids2.indexOf(h) > -1; }) };
    };
    out._add = add.map(function (a) { return { value: a.value, as: a.as }; });
  }
  const formats = isSkill ? SKILL_FORMATS : INDUSTRY_FORMATS;
  const known = cfg[isSkill ? 'skills_format' : 'industries_format'];
  const order = known && formats[known] ? [known] : Object.keys(formats);
  const tried = [];
  for (const name of order) {
    const put = await partnerCall(token, path, { method: 'PUT', body: { user: formats[name](want) } });
    if (!put.ok) { tried.push(name + ':' + put.status); continue; }
    const back = await partnerCall(token, path);
    const u2 = back.ok ? (back.body.user || back.body) : null;
    const res = u2 ? check(u2) : { added: false, kept: true };
    tried.push(name + ':' + (res.added ? 'added' : 'ignored') + (res.kept ? '' : ',LOST'));
    if (!res.kept) { out.error = 'existing ' + field + ' changed by format ' + name + '; stopped'; break; }
    if (res.added) {
      cfg[isSkill ? 'skills_format' : 'industries_format'] = name;
      out.pushed = out.pushed.concat(out._add); out.format = name;
      break;
    }
  }
  if (!out.format && !out.error) out.error = 'no write format worked (' + tried.join(', ') + ')';
  out.tried = tried; delete out._add;
  return out;
}

async function pushProfileUpdates(userId, opts) {
  const o = opts || {};
  const sb = { apikey: process.env.SUPABASE_SERVICE_KEY, Authorization: 'Bearer ' + process.env.SUPABASE_SERVICE_KEY };
  const hash = hashUserId(userId);
  const stRes = await fetch(process.env.SUPABASE_URL + '/rest/v1/fsd_profile?user_hash=eq.' + hash + '&select=*', { headers: sb });
  const staged = (stRes.ok ? await stRes.json() : [])[0];
  if (!staged) return { step: 'push', error: 'no staging row for this user' };
  const pushLog = staged.push_log || [];
  let pending = pushLog.filter(function (e) { return !e.pushed; });
  if (o.auto) {
    const dayAgo = Date.now() - 86400000;
    const recent = pushLog.filter(function (e) { return e.pushed && e.auto && new Date(e.pushed_at).getTime() > dayAgo; }).length;
    if (recent >= AUTO_PUSH_PER_DAY) return { step: 'push', held: 'daily limit' };
    pending = pending.filter(function (e) { return AUTO_PUSH_FIELDS.indexOf(e.field) > -1; }).slice(0, AUTO_PUSH_PER_DAY - recent);
  }
  if (!pending.length) return { step: 'push', ok: true, note: 'nothing pending' };

  const tok = await partnerToken();
  if (!tok.token) return { step: 'token', error: tok.error, status: tok.status || null };
  const cur = await partnerCall(tok.token, '/admin/v3.1/users/' + encodeURIComponent(userId));
  if (!cur.ok) return { step: 'read_user', status: cur.status, error: cur.body.error || cur.body, request_id: cur.requestId };
  const user = cur.body.user || cur.body;
  const currentAttrs = {};
  (Array.isArray(user.custom_attributes) ? user.custom_attributes : []).forEach(function (c) { if (c && c.name) currentAttrs[c.name] = c.value; });

  const byAttr = {}, unmapped = [], builtinVals = {};
  pending.forEach(function (e) {
    if (BUILTIN_FIELDS.indexOf(e.field) > -1) { (builtinVals[e.field] = builtinVals[e.field] || []).push(e.value); return; }
    const m = PARTNER_ATTR_MAP[e.field];
    if (!m) { unmapped.push(e.field); return; }
    (byAttr[m.name] = byAttr[m.name] || { kind: m.kind, values: [] }).values.push(e.value);
  });
  const custom_attributes = [], preview = [];
  Object.keys(byAttr).forEach(function (name) {
    const a = byAttr[name];
    const next = a.kind === 'text' ? appendText(currentAttrs[name], a.values) : a.values[a.values.length - 1];
    custom_attributes.push({ name: name, value: next });
    preview.push({ attribute: name, kind: a.kind, current: currentAttrs[name] == null ? null : currentAttrs[name], proposed: next });
  });
  const hasBuiltin = Object.keys(builtinVals).length > 0;
  if (!custom_attributes.length && !hasBuiltin) return { step: 'push', note: 'pending items have no mapped attribute yet', unmapped_fields: unmapped };
  const payload = { user: { custom_attributes: custom_attributes } };

  if (o.dryRun) {
    return {
      step: 'push_dry_run', note: 'nothing was written. pass dryRun:false to write.',
      pending_count: pending.length, unmapped_fields: unmapped,
      current_attribute_shape: Array.isArray(user.custom_attributes) && user.custom_attributes[0] ? Object.keys(user.custom_attributes[0]) : null,
      would_PUT: PARTNER_API + '/admin/v3.1/users/' + userId, preview: preview, payload: payload, builtin_pending: builtinVals
    };
  }

  let put = null;
  if (custom_attributes.length) {
    put = await partnerCall(tok.token, '/admin/v3.1/users/' + encodeURIComponent(userId), { method: 'PUT', body: payload });
    if (!put.ok && !hasBuiltin) return { step: 'push_failed', status: put.status, response: put.body, request_id: put.requestId, payload: payload };
  }
  // skills / industries
  const cfg = hasBuiltin ? Object.assign({}, await hbConfig()) : null;
  const builtinOut = {}, pushedAs = {};
  for (const f of Object.keys(builtinVals)) {
    builtinOut[f] = await pushBuiltin(tok.token, userId, user, f, builtinVals[f], cfg);
    (builtinOut[f].pushed || []).forEach(function (x) { pushedAs[f + '|' + normName(x.value)] = x.as; });
  }
  if (cfg) await saveHbConfig(cfg);
  const nowIso = new Date().toISOString();
  const sent = new Set(pending);
  const customOk = !!(put && put.ok);
  const updatedLog = pushLog.map(function (e) {
    if (!sent.has(e)) return e;
    if (PARTNER_ATTR_MAP[e.field] && customOk) return Object.assign({}, e, { pushed: true, pushed_at: nowIso, auto: !!o.auto });
    const as = pushedAs[e.field + '|' + normName(e.value)];
    if (as) return Object.assign({}, e, { pushed: true, pushed_at: nowIso, auto: !!o.auto, pushed_as: as });
    const bo = builtinOut[e.field];
    if (bo && bo.unmatched && bo.unmatched.indexOf(e.value) > -1) return Object.assign({}, e, { note: 'no matching FutureSelf industry' });
    return e;
  });
  await fetch(process.env.SUPABASE_URL + '/rest/v1/fsd_profile?user_hash=eq.' + hash, {
    method: 'PATCH', headers: Object.assign({ 'Content-Type': 'application/json', Prefer: 'return=minimal' }, sb),
    body: JSON.stringify({ push_log: updatedLog, updated_at: nowIso })
  });
  const anyPushed = customOk || Object.keys(pushedAs).length > 0;
  return { step: anyPushed ? 'pushed' : 'push_failed', status: put ? put.status : null, written: preview, builtin: builtinOut,
           pushed_as: pushedAs, unmapped_fields: unmapped, request_id: put ? put.requestId : null };
}

// ---- admin check for debug endpoints ----
// debug output includes the full system prompt, so only callers with the
// ADMIN_KEY (body.adminKey or x-admin-key header) may use it.
function isAdminRequest(req) {
  const key = (req.body && req.body.adminKey) || req.headers['x-admin-key'];
  return !!process.env.ADMIN_KEY && key === process.env.ADMIN_KEY;
}

// ---- main handler ----

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, x-admin-key, authorization');
  res.setHeader('Access-Control-Max-Age', '86400');
  if (req.method === 'OPTIONS') return res.status(204).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  const { type, messages, userId, sessionId, page, profileName, context } = req.body;

  try {

    // ---- chat: proxy to OpenAI + log anonymously ----
    // thumbs up on a reply. Stored as a tagged assistant row so it sits next to
    // the conversation it rates (the table only allows user/assistant roles).
    if (type === 'feedback') {
      const text = String(req.body.reply || '').slice(0, 1200);
      if (!sessionId || !text) return res.status(400).json({ error: 'sessionId and reply required' });
      if (ipOver(req)) return res.status(200).json({ ok: false, limited: true });
      const r = await logTurn(sessionId, page, 'assistant', text, profileName, { feature: 'feedback', category: 'thumbs_up' });
      return res.status(200).json({ ok: !(r && r.error) });
    }

    if (type === 'chat') {
      const limited = await chatLimit(req, sessionId, messages);
      if (limited) {
        return res.status(200).json({ _limited: limited, choices: [{ message: { content: LIMIT_TEXT[limited] } }] });
      }
      // messages arrives WITHOUT a system message; the proxy builds and
      // prepends it from the behavior files + context sent by the widget.
      // backward compatible: if messages already has a system message
      // (older widget), use it as-is instead of building a new one.
      let fullMessages = cleanHistory(messages);
      const hasSystem = messages && messages.length > 0 && messages[0].role === 'system';
      if (!hasSystem && context) {
        // the industry names FutureSelf uses (learned on the first industry add; cached)
        try { const hbc = await hbConfig(); context.industryNames = (hbc.industries || []).map(function (x) { return x.name; }).slice(0, 80); } catch (e) {}
        fullMessages = [{ role: 'system', content: buildSystemPrompt(context) }].concat(cleanHistory(messages) || []);
      }

      // add verified school data from the advisor backend, if available
      const advisor = await getAdvisorData(messages, userId);
      if (advisor) {
        const block = advisorContextBlock(advisor);
        if (fullMessages && fullMessages.length && fullMessages[0].role === 'system') {
          fullMessages = [{ role: 'system', content: fullMessages[0].content + '\n\n' + block }].concat(fullMessages.slice(1));
        } else {
          fullMessages = [{ role: 'system', content: block }].concat(fullMessages || []);
        }
      }

      // admin tool: return the exact system prompt without calling OpenAI or
      // logging, to inspect what the model actually receives.
      if (req.body.debugReturnPrompt) {
        if (!isAdminRequest(req)) return res.status(403).json({ error: 'forbidden' });
        return res.status(200).json({
          _debug_system_prompt: (fullMessages && fullMessages[0] && fullMessages[0].role === 'system') ? fullMessages[0].content : buildSystemPrompt(context || {}),
          _advisor: advisor ? { feature: advisor.feature, category: advisor.category, question: advisor.question } : null,
          _built_from_context: !hasSystem && !!context
        });
      }

      // log the last user message and the assistant response anonymously.
      // the result rides along as _log so silent failures (grants, schema)
      // are visible in the Network tab during debugging.
      async function logChat(assistantContent) {
        let logResult = { skipped: 'no sessionId' };
        if (!sessionId || !messages || !messages.length) return logResult;
        const lastUser = [...messages].reverse().find(m => m.role === 'user');
        if (lastUser) logResult = await logTurn(sessionId, page, 'user', lastUser.content, profileName);
        if (assistantContent) {
          const r2 = await logTurn(sessionId, page, 'assistant', assistantContent, profileName,
            advisor ? { feature: advisor.feature || null, category: advisor.category || null } : null);
          if (r2 && r2.error) logResult = r2;
        }
        return logResult;
      }

      // ---- streamed reply: newline-delimited JSON ----
      //   {"d":"text"}            a piece of the reply as the model writes it
      //   {"done":true,"content"} the cleaned, final reply (same shape as the JSON path)
      // The widget shows the pieces as they land and swaps in the final content at the end.
      if (req.body.stream === true) {
        const upstream = await fetch('https://api.openai.com/v1/chat/completions', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Authorization': 'Bearer ' + process.env.OPENAI_API_KEY
          },
          body: JSON.stringify({ model: 'gpt-4o', messages: fullMessages, stream: true })
        });
        if (!upstream.ok || !upstream.body) {
          return res.status(200).json({
            choices: [{ message: { content: "I'm having trouble connecting right now. Try again in a moment." } }],
            _upstream_status: upstream.status
          });
        }
        res.statusCode = 200;
        res.setHeader('Content-Type', 'application/x-ndjson; charset=utf-8');
        res.setHeader('Cache-Control', 'no-cache, no-transform');
        res.setHeader('X-Accel-Buffering', 'no');
        if (typeof res.flushHeaders === 'function') res.flushHeaders();
        const send = function(o) { res.write(JSON.stringify(o) + '\n'); };

        // a requirements list replaces the model's text, so don't stream text that gets swapped out
        const showPieces = !(advisor && advisor.display_html);
        const reader = upstream.body.getReader();
        const decoder = new TextDecoder();
        let full = '', buf = '';
        for (;;) {
          const chunk = await reader.read();
          if (chunk.done) break;
          buf += decoder.decode(chunk.value, { stream: true });
          let nl;
          while ((nl = buf.indexOf('\n')) > -1) {
            const line = buf.slice(0, nl).trim();
            buf = buf.slice(nl + 1);
            if (line.indexOf('data:') !== 0) continue;
            const payload = line.slice(5).trim();
            if (!payload || payload === '[DONE]') continue;
            try {
              const j = JSON.parse(payload);
              const d = j.choices && j.choices[0] && j.choices[0].delta && j.choices[0].delta.content;
              if (d) { full += d; if (showPieces) send({ d: d }); }
            } catch (e) {}
          }
        }
        let content = normalizeReply(full || "I'm having trouble connecting right now. Try again in a moment.");
        if (advisor && advisor.display_html) content = attachRequirements(content, advisor.display_html);
        const logResult = await logChat(content);
        send({ done: true, content: content, _log: logResult,
               _advisor: advisor ? { feature: advisor.feature, category: advisor.category } : null });
        return res.end();
      }

      const response = await fetch('https://api.openai.com/v1/chat/completions', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': 'Bearer ' + process.env.OPENAI_API_KEY
        },
        body: JSON.stringify({ model: 'gpt-4o', messages: fullMessages })
      });
      const data = await response.json();
      if (data.choices && data.choices[0] && data.choices[0].message &&
          typeof data.choices[0].message.content === 'string') {
        data.choices[0].message.content = normalizeReply(data.choices[0].message.content);
      }
      if (advisor && advisor.display_html && data.choices && data.choices[0] && data.choices[0].message &&
          typeof data.choices[0].message.content === 'string') {
        data.choices[0].message.content = attachRequirements(data.choices[0].message.content, advisor.display_html);
      }

      data._log = await logChat(data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content);
      data._advisor = advisor ? { feature: advisor.feature, category: advisor.category } : null;

      return res.status(200).json(data);
    }

    // ---- organize_notes: "Orient" in the notepad. Only runs when the student
    // confirms. Groups and/or rewrites their notes; a check afterwards puts back
    // anything the model dropped, so nothing is ever lost.
    if (type === 'organize_notes') {
      const notes = String(req.body.notes || '').slice(0, 8000);
      const mode = ['group', 'rewrite', 'both'].indexOf(req.body.mode) > -1 ? req.body.mode : 'group';
      if (!notes.trim()) return res.status(200).json({ error: 'empty' });
      const how = {
        group: 'Group related lines under short headings. Keep every line\'s wording EXACTLY as written (you may only move lines and drop leading bullet symbols). Do not rephrase, merge, or shorten anything.',
        rewrite: 'Keep the original order. Rewrite each line to be clear and concise, fixing spelling and grammar, but keep every fact, name, number, date, link, and email. Do not merge separate items or drop any.',
        both: 'Group related items under short headings, and rewrite each item to be clear and concise, fixing spelling and grammar. Keep every fact, name, number, date, link, and email. Do not drop any item.'
      }[mode];
      const sys = [
        'You organize a college student\'s personal notes. ' + how,
        'Output plain text only: headings on their own line ending with a colon, items as lines starting with "- ". No markdown symbols like # or **, no commentary before or after.',
        'Never add information that is not in the notes. Never remove information. If something does not fit a group, put it under "Other:".'
      ].join('\n');
      try {
        const r = await fetch('https://api.openai.com/v1/chat/completions', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + process.env.OPENAI_API_KEY },
          body: JSON.stringify({ model: 'gpt-4o', temperature: 0.2, messages: [{ role: 'system', content: sys }, { role: 'user', content: notes }] })
        });
        const j = await r.json();
        let out = String((j.choices && j.choices[0] && j.choices[0].message && j.choices[0].message.content) || '').replace(/```[a-z]*\n?/gi, '').trim();
        if (!out) return res.status(200).json({ error: 'no output' });

        // safety net: nothing may go missing
        const norm = function (t) { return String(t).toLowerCase().replace(/^[\s\-*\u2022\d.)]+/, '').replace(/\s+/g, ' ').trim(); };
        const outNorm = out.toLowerCase().replace(/\s+/g, ' ');
        const missing = [];
        if (mode === 'group') {
          notes.split(/\r?\n/).forEach(function (l) { const n = norm(l); if (n && outNorm.indexOf(n) === -1) missing.push(l.replace(/^[\s\-*\u2022]+/, '').trim()); });
        } else {
          // names, numbers, links, emails, and dates must all survive a rewrite
          const keyRe = /(https?:\/\/\S+|[\w.+-]+@[\w-]+\.[\w.]+|\b\d[\d/:.,-]*\b|\b[A-Z][a-zA-Z]{2,}\b)/g;
          notes.split(/\r?\n/).forEach(function (l) {
            const toks = (l.match(keyRe) || []).filter(function (t) { return !/^(The|This|That|And|But|For|With|Ask|Email|Call|Meet|Look|Check|Send|Get|Find|Apply|Update|Research|Talk|Follow|Remember|Need|Make|Read|Write)$/.test(t); });
            if (toks.some(function (t) { return outNorm.indexOf(t.toLowerCase()) === -1; })) missing.push(l.replace(/^[\s\-*\u2022]+/, '').trim());
          });
        }
        if (missing.length) out += '\n\nKept from your original notes:\n' + missing.map(function (m) { return '- ' + m; }).join('\n');
        return res.status(200).json({ ok: true, notes: out, mode: mode, restored: missing.length });
      } catch (e) { return res.status(200).json({ error: e.message }); }
    }

    // ---- organize_todos: Orient for the to-do list. Every task comes back
    // exactly once (by id); in group mode the wording is never changed.
    if (type === 'organize_todos') {
      const tasks = (Array.isArray(req.body.tasks) ? req.body.tasks : []).slice(0, 60)
        .filter(function (t) { return t && typeof t.id === 'string' && typeof t.text === 'string'; })
        .map(function (t) { return { id: t.id.slice(0, 40), text: t.text.slice(0, 200) }; });
      const mode = ['group', 'rewrite', 'both'].indexOf(req.body.mode) > -1 ? req.body.mode : 'group';
      if (!tasks.length) return res.status(200).json({ error: 'empty' });
      const how = {
        group: 'Sort the tasks into 2-5 short groups (1-3 word labels) and order them sensibly within each group (deadlines and prerequisites first). Do NOT change any task text.',
        rewrite: 'Keep the order. Rewrite each task to be short, concrete, and start with a verb, keeping every name, date, number, and link. Use the group "" for all.',
        both: 'Sort into 2-5 short groups (1-3 word labels), order sensibly, and rewrite each task to be short and concrete starting with a verb, keeping every name, date, number, and link.'
      }[mode];
      try {
        const r = await fetch('https://api.openai.com/v1/chat/completions', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + process.env.OPENAI_API_KEY },
          body: JSON.stringify({ model: 'gpt-4o', temperature: 0.2, response_format: { type: 'json_object' }, messages: [
            { role: 'system', content: 'You organize a college student\'s to-do list. ' + how + ' Return JSON: {"tasks":[{"id":"...","text":"...","group":"..."}]} containing EVERY input task exactly once, by its id. Never invent or drop tasks.' },
            { role: 'user', content: JSON.stringify(tasks) }
          ] })
        });
        const j = await r.json();
        let out = []; try { out = JSON.parse(j.choices[0].message.content).tasks || []; } catch (e) {}
        const byId = {}; tasks.forEach(function (t) { byId[t.id] = t; });
        const seen = {}, result = [];
        out.forEach(function (t) {
          if (!t || !byId[t.id] || seen[t.id]) return;
          seen[t.id] = true;
          const orig = byId[t.id].text;
          let text = mode === 'group' ? orig : String(t.text || '').trim().slice(0, 200) || orig;
          if (mode !== 'group') {   // names, numbers, links, emails must survive a rewrite
            const keyRe = /(https?:\/\/\S+|[\w.+-]+@[\w-]+\.[\w.]+|\b\d[\d/:.,-]*\b|\b[A-Z][a-zA-Z]{2,}\b)/g;
            const toks = (orig.match(keyRe) || []).filter(function (k) { return !/^(The|This|That|And|But|For|With|Ask|Email|Call|Meet|Look|Check|Send|Get|Find|Apply|Update|Research|Talk|Follow|Remember|Need|Make|Read|Write|Schedule|Finish|Review|Prepare|Draft|Submit|Book|Practice)$/.test(k); });
            if (toks.some(function (k) { return text.toLowerCase().indexOf(k.toLowerCase()) === -1; })) text = orig;
          }
          result.push({ id: t.id, text: text, group: mode === 'rewrite' ? '' : String(t.group || '').trim().slice(0, 30) });
        });
        let restored = 0;
        tasks.forEach(function (t) { if (!seen[t.id]) { result.push({ id: t.id, text: t.text, group: mode === 'rewrite' ? '' : 'Other' }); restored++; } });
        return res.status(200).json({ ok: true, tasks: result, mode: mode, restored: restored });
      } catch (e) { return res.status(200).json({ error: e.message }); }
    }

    // ---- directory: public list of company/community pages for auto-linking ----
    if (type === 'directory') {
      res.setHeader('Cache-Control', 'public, max-age=300');
      return res.status(200).json({ entries: DIRECTORY });
    }

    // ---- memory: get per-user memory (identified, server-side only) ----
    if (type === 'get_memory') {
      if (!userId) return res.status(400).json({ error: 'userId required' });
      const memory = await getMemory(userId);
      return res.status(200).json({ memory: cleanStoredHistory(memory) });
    }

    // ---- memory: save per-user memory ----
    if (type === 'save_memory') {
      if (!userId) return res.status(400).json({ error: 'userId required' });
      const existing = await getMemory(userId);
      const result = await saveMemory(userId, req.body, existing);
      return res.status(200).json(result);
    }

    // ---- memory: delete per-user memory (student-initiated full reset) ----
    if (type === 'delete_memory') {
      if (!userId) return res.status(400).json({ error: 'userId required' });
      try {
        const hash = hashUserId(userId);
        const del = await fetch(process.env.SUPABASE_URL + '/rest/v1/user_memory?user_hash=eq.' + hash, {
          method: 'DELETE',
          headers: {
            'apikey': process.env.SUPABASE_SERVICE_KEY,
            'Authorization': 'Bearer ' + process.env.SUPABASE_SERVICE_KEY
          }
        });
        if (!del.ok) {
          const errText = await del.text();
          return res.status(200).json({ error: 'supabase ' + del.status + ': ' + errText });
        }
        return res.status(200).json({ ok: true });
      } catch(e) { return res.status(200).json({ error: e.message }); }
    }

    // ---- profile: consent-confirmed write to fsd_profile staging ----
    if (type === 'save_profile') {
      const field = req.body.field;
      const value = cleanProfileValue(req.body.value);
      if (!userId) return res.status(400).json({ error: 'userId required' });
      if (!/^\d{1,12}$/.test(String(userId))) return res.status(400).json({ error: 'invalid userId' });
      if (!value || value.length > (field === 'bio' ? 600 : 80)) return res.status(400).json({ error: 'invalid value' });
      const ARRAY_FIELDS = ['skills','industries_of_interest','hobbies_interests','clubs_and_organizations','languages','awards_honors','target_cities_regions'];
      const TEXT_FIELDS = ['currently_exploring','career_priorities','bio'];
      if (!field || value === undefined || (ARRAY_FIELDS.indexOf(field) === -1 && TEXT_FIELDS.indexOf(field) === -1)) {
        return res.status(400).json({ error: 'invalid field' });
      }
      try {
        const hash = hashUserId(userId);

        // fetch existing staging row, if any
        const getRes = await fetch(
          process.env.SUPABASE_URL + '/rest/v1/fsd_profile?user_hash=eq.' + hash + '&select=*',
          { headers: {
              'apikey': process.env.SUPABASE_SERVICE_KEY,
              'Authorization': 'Bearer ' + process.env.SUPABASE_SERVICE_KEY } }
        );
        const rows = getRes.ok ? await getRes.json() : [];
        const existing = rows[0] || {};

        const body = {
          user_hash: hash,
          updated_at: new Date().toISOString()
        };
        if (ARRAY_FIELDS.indexOf(field) > -1) {
          const arr = existing[field] || [];
          if (arr.indexOf(value) === -1) arr.push(value); // append, dedupe
          body[field] = arr;
        } else {
          body[field] = value; // text fields overwrite
        }
        const log = existing.push_log || [];
        const entry = { field: field, value: value, confirmed_at: new Date().toISOString(), pushed: false };
        // Skills, industries and languages are Hivebrite's built-in fields and aren't mapped
        // yet. The first time one is added, record (server-side only, into this staging row)
        // how Hivebrite stores them on this member, so they can be wired up without an
        // admin call. Nothing here goes back to the browser.
        if (['skills', 'industries_of_interest', 'languages'].indexOf(field) > -1 && process.env.ADMIN_API_CLIENT_ID &&
            !log.some(function (e) { return e && e.hb_probe; })) {
          try {
            const tok = await partnerToken();
            if (tok.token) {
              const cur = await partnerCall(tok.token, '/admin/v3.1/users/' + encodeURIComponent(userId));
              const u = cur.ok ? (cur.body.user || cur.body) : null;
              const related = {};
              if (u) Object.keys(u).forEach(function (k) { if (/skill|industr|language|expertise|interest|tag/i.test(k)) related[k] = u[k]; });
              entry.hb_probe = { at: new Date().toISOString(), status: cur.status, top_level_keys: u ? Object.keys(u) : null, related_fields: related,
                                 error: cur.ok ? undefined : cur.body };
            } else entry.hb_probe = { at: new Date().toISOString(), token_error: tok.error || 'no token' };
          } catch (e) { entry.hb_probe = { at: new Date().toISOString(), error: e.message }; }
        }
        log.push(entry);
        body.push_log = log;

        const up = await fetch(process.env.SUPABASE_URL + '/rest/v1/fsd_profile?on_conflict=user_hash', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'apikey': process.env.SUPABASE_SERVICE_KEY,
            'Authorization': 'Bearer ' + process.env.SUPABASE_SERVICE_KEY,
            'Prefer': 'resolution=merge-duplicates,return=minimal'
          },
          body: JSON.stringify(body)
        });
        if (!up.ok) {
          const errText = await up.text();
          return res.status(200).json({ error: 'supabase ' + up.status + ': ' + errText });
        }
        // the student confirmed it, so it goes on their profile now (see pushProfileUpdates)
        let pushed = false, push = null;
        if (process.env.ADMIN_API_CLIENT_ID && process.env.PROFILE_AUTO_PUSH !== 'off' && AUTO_PUSH_FIELDS.indexOf(field) > -1) {
          try {
            push = await pushProfileUpdates(userId, { auto: true });
            const as = push.pushed_as && push.pushed_as[field + '|' + normName(value)];
            pushed = BUILTIN_FIELDS.indexOf(field) > -1 ? !!as : push.step === 'pushed';
            if (as && normName(as) !== normName(value)) push.as = as;
          } catch (e) { push = { error: e.message }; }
        }
        const unmatched = !!(push && push.builtin && push.builtin[field] && (push.builtin[field].unmatched || []).indexOf(value) > -1);
        return res.status(200).json({ ok: true, pushed: pushed, pushed_as: push && push.as ? push.as : undefined, unmatched: unmatched || undefined,
          push_step: push ? (push.step || null) : 'staged', held: push && push.held ? push.held : undefined });
      } catch(e) { return res.status(200).json({ error: e.message }); }
    }

    // ---- push_profile on the Partner API (admin-only, dry run by default) ----
    // reads the staging row, reads the member's current profile, builds the
    // update. Nothing is written unless dryRun:false is passed explicitly.
    // admin-only, read-only: how Hivebrite stores built-in fields (skills, industries,
    // languages) on this user, so profile adds for those fields can be wired up
    if (type === 'profile_shape' && process.env.ADMIN_API_CLIENT_ID) {
      if (!isAdminRequest(req)) return res.status(403).json({ error: 'forbidden' });
      if (!userId) return res.status(400).json({ error: 'userId required' });
      const tok = await partnerToken();
      if (!tok.token) return res.status(200).json({ step: 'token', error: tok.error });
      const cur = await partnerCall(tok.token, '/admin/v3.1/users/' + encodeURIComponent(userId));
      if (!cur.ok) return res.status(200).json({ step: 'read_user', status: cur.status, error: cur.body });
      const u = cur.body.user || cur.body;
      const pick = {};
      Object.keys(u).forEach(function (k) { if (/skill|industr|language|interest|expertise|tag/i.test(k)) pick[k] = u[k]; });
      return res.status(200).json({ top_level_keys: Object.keys(u), related_fields: pick });
    }

    // ---- group_probe: can the Partner API read and write company groups? ----
    // Hard-locked to "Test group 1" (41849), so it can never touch a real company
    // page. Read-only by default; { write: true } also adds a marker line to the
    // test group's description, reads it back, then puts the original back.
    // Results are saved to Supabase (fsd_profile, user_hash __hivebrite_group_probe__).
    if (type === 'group_probe' && process.env.ADMIN_API_CLIENT_ID) {
      try {
        const ex = { html: req.body.html === true, create: req.body.create === true, showcase: req.body.showcase === true, clear: req.body.clear === true, config: req.body.config === true, media: req.body.media === true, showcase2: req.body.showcase2 === true, inspect: req.body.inspect === true };
        if (ex.html || ex.create || ex.showcase || ex.clear || ex.config || ex.media || ex.showcase2 || ex.inspect) return res.status(200).json(await groupProbeExtra(ex));
        return res.status(200).json(await groupProbe(req.body.write === true));
      }
      catch (e) { return res.status(200).json({ error: e.message }); }
    }

    if (type === 'push_profile' && process.env.ADMIN_API_CLIENT_ID) {
      if (!isAdminRequest(req)) return res.status(403).json({ error: 'forbidden' });
      if (!userId) return res.status(400).json({ error: 'userId required' });
      return res.status(200).json(await pushProfileUpdates(userId, { dryRun: req.body.dryRun !== false }));
    }

    // ---- Hivebrite Partner API (Service App) -------------------------------
    // =====================================================================
    // LOG DIGEST SYSTEM (Design A: human-in-the-loop)
    // ---------------------------------------------------------------------
    // generate_digest : (cron, weekly) reads conversation_logs, summarizes
    //   via the model, writes a pending suggestion row to log_digests.
    // list_digests    : (admin) returns digests for the review page.
    // apply_digest    : (admin) takes the human-EDITED behavior text and
    //   commits it to the repo via the GitHub API, marks the digest applied.
    //
    // security: list_digests and apply_digest require the ADMIN_KEY. the
    // public widget never sends it, so the open proxy URL cannot trigger a
    // commit or read digests. generate_digest requires either the ADMIN_KEY
    // or the Vercel cron secret, so it cannot be triggered anonymously.
    // =====================================================================

    // ---- generate_digest: summarize recent logs into a pending suggestion ----
    if (type === 'generate_digest') {
      // auth: allow if admin key matches, OR if the Vercel cron secret header
      // is present (Vercel sets Authorization: Bearer <CRON_SECRET> on cron
      // invocations when CRON_SECRET is configured).
      const adminKey = req.body.adminKey || req.headers['x-admin-key'];
      const cronAuth = req.headers['authorization'];
      const isAdmin = process.env.ADMIN_KEY && adminKey === process.env.ADMIN_KEY;
      const isCron = process.env.CRON_SECRET && cronAuth === ('Bearer ' + process.env.CRON_SECRET);
      if (!isAdmin && !isCron) {
        return res.status(403).json({ error: 'forbidden: admin key or cron secret required' });
      }
      if (!process.env.SUPABASE_URL || !process.env.SUPABASE_SERVICE_KEY) {
        return res.status(200).json({ error: 'missing supabase env' });
      }

      // window: default last 7 days, overridable for manual runs
      const days = req.body.days || 7;
      const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();

      // pull recent logs (user turns are the signal for "what students ask")
      const logsRes = await fetch(
        process.env.SUPABASE_URL + '/rest/v1/conversation_logs' +
          '?created_at=gte.' + since +
          '&select=role,content,page,created_at' +
          '&order=created_at.desc&limit=1000',
        { headers: {
            'apikey': process.env.SUPABASE_SERVICE_KEY,
            'Authorization': 'Bearer ' + process.env.SUPABASE_SERVICE_KEY } }
      );
      const logs = logsRes.ok ? await logsRes.json() : [];
      const userTurns = logs.filter(function(l) { return l.role === 'user'; });

      // if there's essentially no data, write a low-signal digest and stop.
      // this is expected at current traffic; the machine still runs.
      if (userTurns.length < 3) {
        const emptyRow = {
          created_at: new Date().toISOString(),
          window_days: days,
          user_turn_count: userTurns.length,
          status: 'pending',
          summary: 'Not enough activity this period (' + userTurns.length +
            ' student messages) to surface reliable patterns.',
          suggestion: 'No changes recommended. Let more traffic accumulate.',
          proposed_edit: null,
          target_file: null
        };
        await fetch(process.env.SUPABASE_URL + '/rest/v1/log_digests', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'apikey': process.env.SUPABASE_SERVICE_KEY,
            'Authorization': 'Bearer ' + process.env.SUPABASE_SERVICE_KEY,
            'Prefer': 'return=minimal'
          },
          body: JSON.stringify(emptyRow)
        });
        return res.status(200).json({ step: 'generate_digest', ok: true, low_data: true, user_turns: userTurns.length });
      }

      // build a compact, PII-free corpus for the model. logs are already
      // scrubbed at write time, but truncate hard and cap count as defense.
      const corpus = userTurns.slice(0, 300).map(function(l) {
        return '- ' + String(l.content || '').slice(0, 200);
      }).join('\n');

      const digestSystem =
        'You analyze anonymized student questions sent to a college career advising assistant. ' +
        'Identify the 3-5 most common themes or needs, and note any timely pattern (e.g. a spike in a topic). ' +
        'Then, IF AND ONLY IF the data clearly supports it, propose ONE concrete adjustment to the advisor. ' +
        'Be conservative: if the data is thin or mixed, say no change is warranted. ' +
        'Never invent patterns that are not in the data. ' +
        'Respond ONLY with JSON, no prose, no markdown, exactly this shape: ' +
        '{"summary":"2-3 sentences on what students asked about","suggestion":"a recommendation TO THE HUMAN reviewer, phrased as a question they can accept or reject","proposed_edit":"optional: a short snippet of advisor-behavior guidance to consider adding, or null"}';

      const digestRes = await fetch('https://api.openai.com/v1/chat/completions', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': 'Bearer ' + process.env.OPENAI_API_KEY
        },
        body: JSON.stringify({
          model: 'gpt-4o',
          messages: [
            { role: 'system', content: digestSystem },
            { role: 'user', content: 'Student questions from the last ' + days + ' days:\n\n' + corpus }
          ]
        })
      });
      const digestData = await digestRes.json();
      let parsed = { summary: '', suggestion: '', proposed_edit: null };
      try {
        const raw = digestData.choices[0].message.content.replace(/```json|```/g, '').trim();
        parsed = JSON.parse(raw);
      } catch(e) {
        parsed = { summary: 'Model returned unparseable output; review manually.', suggestion: 'None', proposed_edit: null };
      }

      const row = {
        created_at: new Date().toISOString(),
        window_days: days,
        user_turn_count: userTurns.length,
        status: 'pending',
        summary: parsed.summary || '',
        suggestion: parsed.suggestion || '',
        proposed_edit: parsed.proposed_edit || null,
        target_file: 'proxy/behavior/advisor-behavior.txt'
      };
      const ins = await fetch(process.env.SUPABASE_URL + '/rest/v1/log_digests', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'apikey': process.env.SUPABASE_SERVICE_KEY,
          'Authorization': 'Bearer ' + process.env.SUPABASE_SERVICE_KEY,
          'Prefer': 'return=minimal'
        },
        body: JSON.stringify(row)
      });
      if (!ins.ok) {
        const t = await ins.text();
        return res.status(200).json({ step: 'generate_digest', error: 'supabase ' + ins.status + ': ' + t });
      }

      // notify: only email when there's a real suggestion worth a human's time,
      // and only if email is configured. failures here never break the digest.
      let emailResult = { skipped: 'not configured' };
      const hasSuggestion = parsed.suggestion && parsed.suggestion.trim() &&
        parsed.suggestion.trim().toLowerCase() !== 'none';
      if (hasSuggestion && process.env.RESEND_API_KEY && process.env.DIGEST_NOTIFY_EMAILS) {
        const recipients = process.env.DIGEST_NOTIFY_EMAILS.split(',')
          .map(function(s){ return s.trim(); }).filter(Boolean);
        const reviewUrl = process.env.DIGEST_REVIEW_URL || 'https://ai-advisor-futureself.vercel.app/digest-review.html';
        const fromAddr = process.env.DIGEST_FROM_EMAIL || 'FutureSelf Advisor <onboarding@resend.dev>';
        // plain-text body; keep it short. no student data, just the summary.
        const textBody =
          'A new advisor digest is ready for review.\n\n' +
          'Summary: ' + (parsed.summary || '') + '\n\n' +
          'Suggestion: ' + parsed.suggestion + '\n\n' +
          'Review, edit, or dismiss it here:\n' + reviewUrl + '\n\n' +
          '(' + userTurns.length + ' student messages over the last ' + days + ' days.)';
        try {
          const mailRes = await fetch('https://api.resend.com/emails', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'Authorization': 'Bearer ' + process.env.RESEND_API_KEY
            },
            body: JSON.stringify({
              from: fromAddr,
              to: recipients,
              subject: 'Advisor digest ready for review',
              text: textBody
            })
          });
          emailResult = mailRes.ok ? { ok: true, to: recipients.length }
            : { error: 'resend ' + mailRes.status + ': ' + (await mailRes.text()).slice(0, 200) };
        } catch(e) { emailResult = { error: e.message }; }
      } else if (!hasSuggestion) {
        emailResult = { skipped: 'no actionable suggestion' };
      }

      return res.status(200).json({ step: 'generate_digest', ok: true, user_turns: userTurns.length, email: emailResult });
    }

    // ---- list_digests: admin-only, feeds the review page ----
    if (type === 'list_digests') {
      const adminKey = req.body.adminKey || req.headers['x-admin-key'];
      if (!process.env.ADMIN_KEY || adminKey !== process.env.ADMIN_KEY) {
        return res.status(403).json({ error: 'forbidden' });
      }
      const statusFilter = req.body.status ? '&status=eq.' + encodeURIComponent(req.body.status) : '';
      const listRes = await fetch(
        process.env.SUPABASE_URL + '/rest/v1/log_digests?select=*' + statusFilter +
          '&order=created_at.desc&limit=50',
        { headers: {
            'apikey': process.env.SUPABASE_SERVICE_KEY,
            'Authorization': 'Bearer ' + process.env.SUPABASE_SERVICE_KEY } }
      );
      const digests = listRes.ok ? await listRes.json() : [];
      return res.status(200).json({ digests: digests });
    }

    // ---- get_file: admin-only, read current file contents from the repo ----
    // used by the review page to pre-fill the edit box with the FULL current
    // file, so an approve never accidentally replaces the file with a snippet.
    if (type === 'get_file') {
      const adminKey = req.body.adminKey || req.headers['x-admin-key'];
      if (!process.env.ADMIN_KEY || adminKey !== process.env.ADMIN_KEY) {
        return res.status(403).json({ error: 'forbidden' });
      }
      if (!process.env.GITHUB_TOKEN) {
        return res.status(200).json({ error: 'GITHUB_TOKEN not configured' });
      }
      const targetFile = req.body.targetFile || 'proxy/behavior/advisor-behavior.txt';
      const repo = process.env.GITHUB_REPO || 'futureselfdiscover/ai-advisor-futureself';
      const branch = process.env.GITHUB_BRANCH || 'main';
      const ghHeaders = {
        'Authorization': 'Bearer ' + process.env.GITHUB_TOKEN,
        'Accept': 'application/vnd.github+json',
        'User-Agent': 'futureself-advisor-digest',
        'X-GitHub-Api-Version': '2022-11-28'
      };
      const r = await fetch(
        'https://api.github.com/repos/' + repo + '/contents/' + targetFile + '?ref=' + branch,
        { headers: ghHeaders }
      );
      if (r.status !== 200) {
        const t = await r.text();
        return res.status(200).json({ error: 'github ' + r.status + ': ' + t.slice(0, 200) });
      }
      const meta = await r.json();
      const content = Buffer.from(meta.content || '', 'base64').toString('utf8');
      return res.status(200).json({ content: content, sha: meta.sha, targetFile: targetFile });
    }

    // ---- apply_digest: admin-only, commits human-edited text to the repo ----
    // this is the ONLY endpoint that writes to GitHub. it never uses the
    // model's raw suggestion; it commits exactly the text the human approved.
    if (type === 'apply_digest') {
      const adminKey = req.body.adminKey || req.headers['x-admin-key'];
      if (!process.env.ADMIN_KEY || adminKey !== process.env.ADMIN_KEY) {
        return res.status(403).json({ error: 'forbidden' });
      }
      if (!process.env.GITHUB_TOKEN) {
        return res.status(200).json({ error: 'GITHUB_TOKEN not configured' });
      }

      const digestId = req.body.digestId;
      const newContent = req.body.newContent;      // full new file contents, human-approved
      const targetFile = req.body.targetFile || 'proxy/behavior/advisor-behavior.txt';
      const repo = process.env.GITHUB_REPO || 'futureselfdiscover/ai-advisor-futureself';
      const branch = process.env.GITHUB_BRANCH || 'main';
      if (!newContent || typeof newContent !== 'string') {
        return res.status(400).json({ error: 'newContent (full file text) required' });
      }

      const ghHeaders = {
        'Authorization': 'Bearer ' + process.env.GITHUB_TOKEN,
        'Accept': 'application/vnd.github+json',
        'User-Agent': 'futureself-advisor-digest',
        'X-GitHub-Api-Version': '2022-11-28'
      };
      const contentsUrl = 'https://api.github.com/repos/' + repo + '/contents/' + targetFile;

      // 1. get the current file SHA (required to update an existing file)
      const getFile = await fetch(contentsUrl + '?ref=' + branch, { headers: ghHeaders });
      if (getFile.status !== 200) {
        const t = await getFile.text();
        return res.status(200).json({ step: 'github_get', status: getFile.status, error: t.slice(0, 300) });
      }
      const fileMeta = await getFile.json();

      // 2. PUT the new contents (base64) with that SHA
      const putBody = {
        message: 'chore(advisor): apply reviewed digest suggestion' +
          (digestId ? ' (#' + digestId + ')' : ''),
        content: Buffer.from(newContent, 'utf8').toString('base64'),
        sha: fileMeta.sha,
        branch: branch
      };
      const putFile = await fetch(contentsUrl, {
        method: 'PUT', headers: ghHeaders, body: JSON.stringify(putBody)
      });
      const putResult = await putFile.json();
      if (putFile.status < 200 || putFile.status >= 300) {
        return res.status(200).json({ step: 'github_put', status: putFile.status, error: putResult });
      }

      // 3. mark the digest applied (best-effort)
      if (digestId && process.env.SUPABASE_URL) {
        await fetch(process.env.SUPABASE_URL + '/rest/v1/log_digests?id=eq.' + digestId, {
          method: 'PATCH',
          headers: {
            'Content-Type': 'application/json',
            'apikey': process.env.SUPABASE_SERVICE_KEY,
            'Authorization': 'Bearer ' + process.env.SUPABASE_SERVICE_KEY,
            'Prefer': 'return=minimal'
          },
          body: JSON.stringify({ status: 'applied', applied_at: new Date().toISOString() })
        });
      }

      return res.status(200).json({
        step: 'apply_digest', ok: true,
        commit: putResult.commit && putResult.commit.html_url
      });
    }

    // ---- dismiss_digest: admin-only, mark a suggestion rejected ----
    if (type === 'dismiss_digest') {
      const adminKey = req.body.adminKey || req.headers['x-admin-key'];
      if (!process.env.ADMIN_KEY || adminKey !== process.env.ADMIN_KEY) {
        return res.status(403).json({ error: 'forbidden' });
      }
      if (!req.body.digestId) return res.status(400).json({ error: 'digestId required' });
      await fetch(process.env.SUPABASE_URL + '/rest/v1/log_digests?id=eq.' + req.body.digestId, {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          'apikey': process.env.SUPABASE_SERVICE_KEY,
          'Authorization': 'Bearer ' + process.env.SUPABASE_SERVICE_KEY,
          'Prefer': 'return=minimal'
        },
        body: JSON.stringify({ status: 'dismissed', dismissed_at: new Date().toISOString() })
      });
      return res.status(200).json({ step: 'dismiss_digest', ok: true });
    }

    return res.status(400).json({ error: 'Invalid request type' });

  } catch(err) {
    return res.status(500).json({ error: err.message });
  }
}
