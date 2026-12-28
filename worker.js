

// ============================================================================
// MULTI-TENANT SAAS CLOUDFLARE WORKER (worker.js)
// Routes requests by hostname via Master Tenants Sheet & binds D1 dynamically
// Auto-initializes all 14 D1 tables (including per-domain site_access & ai_threads)
// Includes POST /api/auto-enroll (supports per-tenant slot secrets)
// Includes GET /api/me (returns real D1 created_at & per-domain is_paid)
// Includes GET /api/ai-threads & POST /api/ai-coach (Persistent D1 threads,
//   Free = 3 turns locked, Paid = 6 turns + 24h reset, Early Summarize,
//   Free Escape Hatch Nudges, 10-Year-Old English & No-Solution Guardrails)
// Supports Banned member enforcement (blocks login & invalidates active token)
// Supports 2 Offer Funnel Slots, Assets Folder URL, and 3 Other Course Links
// Member #1 = Owner/Admin (Paid), #2 = DrWarren Admin (Paid), #101+ = Members
// ============================================================================

const MASTER_CSV_URL =
  'https://docs.google.com/spreadsheets/d/e/2PACX-1vTgotv2zBG-2uYmMPtCyXUP1z6TtgJ1Cg6WxocccVq29lbixrkiGvpkVawVtxz-_-I-OZHIJNHN58el/pub?gid=0&single=true&output=csv';

const AUTO_ENROLL_SECRET = 'legacycp-studio-enroll-2026';
const TWENTY_FOUR_HOURS_MS = 24 * 60 * 60 * 1000;

let tenantCache = { data: null, expiresAt: 0 };

function parseCSV(text) {
  const rows = [];
  let row = [];
  let token = '';
  let insideQuotes = false;

  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    const next = text[i + 1];

    if (c === '"') {
      if (insideQuotes && next === '"') {
        token += '"';
        i++;
      } else {
        insideQuotes = !insideQuotes;
      }
    } else if (c === ',' && !insideQuotes) {
      row.push(token);
      token = '';
    } else if ((c === '\r' || c === '\n') && !insideQuotes) {
      if (c === '\r' && next === '\n') i++;
      row.push(token);
      token = '';
      if (row.length > 0 && row.some((cell) => cell.trim() !== '')) {
        rows.push(row);
      }
      row = [];
    } else {
      token += c;
    }
  }
  if (token !== '' || row.length > 0) {
    row.push(token);
    if (row.some((cell) => cell.trim() !== '')) {
      rows.push(row);
    }
  }
  return rows;
}

function extractSheetId(urlOrId) {
  const raw = String(urlOrId || '').trim();
  const match = raw.match(/\/d\/([a-zA-Z0-9_-]+)/);
  return match ? match[1] : raw;
}

function isUserBanned(user) {
  if (!user) return false;
  return String(user.status || '').toLowerCase() === 'banned' || Number(user.banned) === 1;
}

async function getNextMemberNumber(db) {
  const countRow = await db.prepare('SELECT COUNT(*) as cnt FROM users').first();
  if ((countRow?.cnt || 0) === 0) return '1';

  const maxRow = await db
    .prepare('SELECT MAX(CAST(member_number AS INTEGER)) as max_num FROM users')
    .first();
  const currentMax = Number(maxRow?.max_num || 0);
  return String(Math.max(101, currentMax + 1));
}

async function getEffectiveIsPaid(db, user, domain) {
  if (!user) return 0;
  const isAdminFlag = Number(user.is_admin) === 1 || String(user.member_number) === '1';
  if (isAdminFlag) return 1;

  const cleanDomain = String(domain || '').trim().toLowerCase();
  const accessRows = await db
    .prepare('SELECT domain, is_paid FROM site_access WHERE user_id = ?')
    .bind(user.id)
    .all();
  const rows = accessRows.results || [];
  const match = rows.find((r) => String(r.domain || '').trim().toLowerCase() === cleanDomain);

  if (match) {
    return Number(match.is_paid) === 1 ? 1 : 0;
  }

  // Legacy migration: preserve existing paid status on the member's original site
  if (rows.length === 0 && Number(user.is_paid) === 1) {
    await db
      .prepare(
        `INSERT INTO site_access (user_id, domain, is_paid, updated_at)
         VALUES (?, ?, 1, datetime('now'))
         ON CONFLICT(user_id, domain) DO NOTHING`
      )
      .bind(user.id, cleanDomain)
      .run();
    return 1;
  }

  return 0;
}

async function getTenantConfig(hostname, env) {
  const now = Date.now();
  if (!tenantCache.data || now > tenantCache.expiresAt) {
    try {
      const res = await fetch(MASTER_CSV_URL, { cf: { cacheTtl: 30 } });
      if (!res.ok) throw new Error('Failed to fetch Master Tenants Sheet (' + res.status + ')');
      const csvText = await res.text();
      const rows = parseCSV(csvText);

      const tenants = {};
      for (let i = 1; i < rows.length; i++) {
        const r = rows[i];
        if (!r || r.length < 2) continue;
        const domain = (r[0] || '').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '');
        if (!domain) continue;

        tenants[domain] = {
          domain,
          db_binding: (r[1] || 'DB').trim(),
          apps_script_url: (env.AMS_WEBHOOK_URL || '').trim(),
          ams_sheet_url: (r[2] || '').trim(),
          cms_sheet_url: (r[4] || '').trim(),
          cms_csv_url: (r[5] || '').trim(),
          settings: {
            assets_folder_url: (r[4] || '').trim(),
            site_name: (r[6] || '').trim(),
            tagline: (r[7] || '').trim(),
            hero_title: (r[8] || '').trim(),
            hero_points: (r[9] || '').trim(),
            logo_url: (r[10] || '').trim(),
            favicon_url: (r[11] || '').trim(),
            primary_color: (r[12] || '').trim(),
            accent_color: (r[13] || '').trim(),
            bg_color: (r[14] || '').trim(),
            support_email: (r[15] || '').trim(),
            email_signing_name: (r[16] || '').trim(),
          },
        };
      }
      if (Object.keys(tenants).length > 0) {
        tenantCache = { data: tenants, expiresAt: now + 60 * 1000 };
      }
    } catch (err) {
      if (!tenantCache.data) throw err;
    }
  }

  const cleanHost = hostname.toLowerCase().replace(/^www\./, '');
  if (tenantCache.data[cleanHost]) return tenantCache.data[cleanHost];

  if (cleanHost.startsWith('aethera.') && env.aethera) {
    const matchKey = Object.keys(tenantCache.data).find((k) => k.includes('aethera'));
    if (matchKey) return tenantCache.data[matchKey];
  }

  const firstKey = Object.keys(tenantCache.data)[0];
  return tenantCache.data[firstKey] || null;
}

function jsonResponse(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: {
      'Content-Type': 'application/json',
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    },
  });
}

async function ensureSchema(db) {
  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS users (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        email TEXT UNIQUE,
        password TEXT,
        name TEXT,
        user_number INTEGER,
        is_admin INTEGER DEFAULT 0,
        banned INTEGER DEFAULT 0,
        status TEXT DEFAULT 'Approved',
        last_seen DATETIME,
        welcomed INTEGER DEFAULT 0,
        is_active INTEGER DEFAULT 0,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        auth_token TEXT,
        reset_token TEXT,
        reset_expires TEXT,
        member_number TEXT,
        is_paid INTEGER DEFAULT 0,
        session_count INTEGER DEFAULT 0,
        click_count INTEGER DEFAULT 0,
        last_active_at TEXT,
        google_verified INTEGER DEFAULT 0
      )`
    )
    .run();

  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS site_access (
        user_id INTEGER,
        domain TEXT,
        is_paid INTEGER DEFAULT 0,
        updated_at TEXT DEFAULT (datetime('now')),
        PRIMARY KEY (user_id, domain)
      )`
    )
    .run();

  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS ai_threads (
        user_id INTEGER,
        item_code TEXT,
        messages_json TEXT DEFAULT '[]',
        turns_used INTEGER DEFAULT 0,
        completed INTEGER DEFAULT 0,
        completed_at TEXT DEFAULT '',
        updated_at TEXT DEFAULT (datetime('now')),
        PRIMARY KEY (user_id, item_code)
      )`
    )
    .run();

  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS sessions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        token TEXT UNIQUE,
        user_id INTEGER,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
      )`
    )
    .run();

  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS progress (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER,
        item_id TEXT,
        completed INTEGER DEFAULT 0,
        note TEXT,
        type TEXT DEFAULT 'answer',
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
      )`
    )
    .run();

  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS posts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER,
        user_name TEXT,
        content TEXT,
        parent_id INTEGER,
        pinned INTEGER DEFAULT 0,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
      )`
    )
    .run();

  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS likes (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        post_id INTEGER,
        user_id INTEGER,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
      )`
    )
    .run();

  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS reports (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        post_id INTEGER,
        reporter_id INTEGER,
        reason TEXT,
        resolved INTEGER DEFAULT 0,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
      )`
    )
    .run();

  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS password_resets (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER,
        token TEXT,
        expires_at DATETIME,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
      )`
    )
    .run();

  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value TEXT,
        updated_at TEXT DEFAULT (datetime('now'))
      )`
    )
    .run();

  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS answers (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER,
        member_number TEXT,
        user_name TEXT,
        user_email TEXT,
        lesson_tab TEXT,
        module TEXT,
        lesson TEXT,
        item_code TEXT DEFAULT '',
        title TEXT DEFAULT '',
        is_paid_item INTEGER DEFAULT 0,
        question TEXT,
        answer TEXT,
        created_at TEXT DEFAULT (datetime('now'))
      )`
    )
    .run();

  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS poll_votes (
        user_id INTEGER,
        poll_key TEXT,
        choices TEXT,
        updated_at TEXT DEFAULT (datetime('now')),
        PRIMARY KEY (user_id, poll_key)
      )`
    )
    .run();

  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        title TEXT NOT NULL,
        event_date TEXT NOT NULL,
        start_time TEXT NOT NULL,
        duration_mins INTEGER DEFAULT 60,
        timezone TEXT DEFAULT 'Asia/Hong_Kong',
        recurring TEXT DEFAULT 'none',
        location_type TEXT DEFAULT 'Zoom',
        location_url TEXT DEFAULT '',
        description TEXT DEFAULT '',
        cover_url TEXT DEFAULT '',
        access_level TEXT DEFAULT 'all',
        created_at TEXT DEFAULT (datetime('now'))
      )`
    )
    .run();

  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS event_rsvps (
        event_id INTEGER,
        user_id INTEGER,
        user_email TEXT,
        user_name TEXT,
        created_at TEXT DEFAULT (datetime('now')),
        PRIMARY KEY (event_id, user_email)
      )`
    )
    .run();

  const alters = [
    'ALTER TABLE users ADD COLUMN member_number TEXT',
    "ALTER TABLE users ADD COLUMN status TEXT DEFAULT 'Pending'",
    'ALTER TABLE users ADD COLUMN banned INTEGER DEFAULT 0',
    'ALTER TABLE users ADD COLUMN is_admin INTEGER DEFAULT 0',
    'ALTER TABLE users ADD COLUMN is_paid INTEGER DEFAULT 0',
    'ALTER TABLE users ADD COLUMN google_verified INTEGER DEFAULT 0',
    'ALTER TABLE users ADD COLUMN auth_token TEXT',
    'ALTER TABLE users ADD COLUMN session_count INTEGER DEFAULT 0',
    'ALTER TABLE users ADD COLUMN click_count INTEGER DEFAULT 0',
    'ALTER TABLE users ADD COLUMN last_active_at TEXT',
    'ALTER TABLE users ADD COLUMN last_seen TEXT',
    'ALTER TABLE users ADD COLUMN welcomed INTEGER DEFAULT 0',
    'ALTER TABLE posts ADD COLUMN user_name TEXT',
    'ALTER TABLE answers ADD COLUMN member_number TEXT',
    'ALTER TABLE answers ADD COLUMN user_name TEXT',
    'ALTER TABLE answers ADD COLUMN user_email TEXT',
    'ALTER TABLE answers ADD COLUMN lesson_tab TEXT',
    'ALTER TABLE answers ADD COLUMN module TEXT',
    'ALTER TABLE answers ADD COLUMN lesson TEXT',
    "ALTER TABLE answers ADD COLUMN item_code TEXT DEFAULT ''",
    "ALTER TABLE answers ADD COLUMN title TEXT DEFAULT ''",
    'ALTER TABLE answers ADD COLUMN is_paid_item INTEGER DEFAULT 0',
  ];
  for (const sql of alters) {
    try {
      await db.prepare(sql).run();
    } catch (_) {}
  }
}

async function getAuthUser(request, db) {
  const auth = request.headers.get('Authorization') || '';
  const token = auth.replace(/^Bearer\s+/i, '').trim();
  if (!token) return null;
  const user = await db.prepare('SELECT * FROM users WHERE auth_token = ?').bind(token).first();
  if (!user || isUserBanned(user)) return null;
  return user;
}

function getUserKey(user) {
  if (user && user.id !== null && user.id !== undefined) return Number(user.id);
  return String(user?.email || '').trim().toLowerCase();
}

function normalizeAiThreadRow(row, isPaidFlag) {
  const maxTurns = isPaidFlag === 1 ? 6 : 3;
  let messages = [];
  try {
    messages = JSON.parse(row.messages_json || '[]');
  } catch (_) {
    messages = [];
  }
  const turnsUsed = Number(row.turns_used || 0);
  const completed = Number(row.completed || 0) === 1;
  const completedAt = String(row.completed_at || '').trim();
  let resetAvailableAt = '';

  if (completed && isPaidFlag === 1 && completedAt) {
    const completedMs = Date.parse(completedAt);
    if (completedMs && Date.now() - completedMs >= TWENTY_FOUR_HOURS_MS) {
      return {
        item_code: row.item_code,
        messages: [],
        turns_used: 0,
        max_turns: maxTurns,
        completed: false,
        reset_available_at: '',
        expired_reset: true,
      };
    } else if (completedMs) {
      resetAvailableAt = new Date(completedMs + TWENTY_FOUR_HOURS_MS).toISOString();
    }
  }

  return {
    item_code: row.item_code,
    messages,
    turns_used: turnsUsed,
    max_turns: maxTurns,
    completed,
    reset_available_at: resetAvailableAt,
    expired_reset: false,
  };
}

function generateToken() {
  return crypto.randomUUID() + '-' + crypto.randomUUID();
}

function extractPollCounts(rows) {
  const counts = {};
  let totalVoters = 0;
  for (const row of rows) {
    let arr = [];
    try {
      arr = JSON.parse(row.choices || '[]');
    } catch (_) {
      arr = row.choices ? [row.choices] : [];
    }
    if (Array.isArray(arr) && arr.length > 0) {
      totalVoters++;
      for (const opt of arr) {
        counts[opt] = (counts[opt] || 0) + 1;
      }
    }
  }
  return { counts, totalVoters };
}

async function triggerAmsMemberSync(db, tenant) {
  if (!tenant.apps_script_url || !tenant.ams_sheet_url) return;
  const usersRes = await db
    .prepare(
      `SELECT u.member_number, u.name, u.email, u.status,
        CASE
          WHEN u.is_admin = 1 OR u.member_number = '1' THEN 1
          WHEN sa.is_paid IS NOT NULL THEN sa.is_paid
          WHEN (SELECT COUNT(*) FROM site_access sa2 WHERE sa2.user_id = u.id) = 0 THEN u.is_paid
          ELSE 0
        END AS is_paid,
        u.is_admin, u.session_count, u.click_count, u.created_at, u.last_seen,
        (SELECT COUNT(*) FROM posts p WHERE p.user_id = u.id) AS post_count,
        (SELECT COUNT(DISTINCT lesson_tab) FROM answers a WHERE a.user_id = u.id) AS lessons_done,
        (SELECT COUNT(DISTINCT module) FROM answers a WHERE a.user_id = u.id AND a.module != '') AS modules_done
       FROM users u
       LEFT JOIN site_access sa ON sa.user_id = u.id AND lower(sa.domain) = lower(?)
       ORDER BY CAST(u.member_number AS INTEGER) ASC, u.id ASC`
    )
    .bind(tenant.domain)
    .all();

  await fetch(tenant.apps_script_url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      action: 'sync_members',
      sheetUrl: tenant.ams_sheet_url,
      sheetId: extractSheetId(tenant.ams_sheet_url),
      members: usersRes.results || [],
    }),
  }).catch(() => {});
}

export default {
  async fetch(request, env, ctx) {
    if (request.method === 'OPTIONS') {
      return jsonResponse({ ok: true }, 204);
    }

    const url = new URL(request.url);
    const path = url.pathname;

    if (!path.startsWith('/api/')) {
      return env.ASSETS.fetch(request);
    }

    try {
      const tenant = await getTenantConfig(url.hostname, env);
      if (!tenant) {
        return jsonResponse({ error: 'Tenant configuration not found for ' + url.hostname }, 404);
      }

      const db = env[tenant.db_binding];
      if (!db) {
        return jsonResponse({ error: `D1 binding "${tenant.db_binding}" is not configured on Worker.` }, 500);
      }

      await ensureSchema(db);

      // 1. GET /api/config
      if (path === '/api/config' && request.method === 'GET') {
        const dbRows = await db.prepare('SELECT key, value FROM settings').all();
        const dbSettings = {};
        for (const row of dbRows.results || []) {
          dbSettings[row.key] = row.value;
        }

        const mergedSettings = {
          site_name: dbSettings.site_name || tenant.settings.site_name || 'Platform',
          tagline: dbSettings.tagline || tenant.settings.tagline || '',
          hero_title: dbSettings.hero_title || tenant.settings.hero_title || 'Your Legacy, Scaled by Design.',
          hero_points: dbSettings.hero_points || tenant.settings.hero_points || '',
          assets_folder_url: dbSettings.assets_folder_url || tenant.settings.assets_folder_url || '',
          logo_url: dbSettings.logo_url || tenant.settings.logo_url || '',
          favicon_url: dbSettings.favicon_url || tenant.settings.favicon_url || '',
          primary_color: dbSettings.primary_color || tenant.settings.primary_color || '#0B2545',
          accent_color: dbSettings.accent_color || tenant.settings.accent_color || '#D4AF37',
          bg_color: dbSettings.bg_color || tenant.settings.bg_color || '#F8F9FA',
          support_email: dbSettings.support_email || tenant.settings.support_email || '',
          email_signing_name: dbSettings.email_signing_name || tenant.settings.email_signing_name || '',
          other_course_1_name: dbSettings.other_course_1_name || '',
          other_course_1_url: dbSettings.other_course_1_url || '',
          other_course_2_name: dbSettings.other_course_2_name || '',
          other_course_2_url: dbSettings.other_course_2_url || '',
          other_course_3_name: dbSettings.other_course_3_name || '',
          other_course_3_url: dbSettings.other_course_3_url || '',
          offer_1_enabled: dbSettings.offer_1_enabled || '0',
          offer_1_title: dbSettings.offer_1_title || '',
          offer_1_subtitle: dbSettings.offer_1_subtitle || '',
          offer_1_bullets: dbSettings.offer_1_bullets || '',
          offer_1_timer_mins: dbSettings.offer_1_timer_mins || '60',
          offer_1_fast_price: dbSettings.offer_1_fast_price || '',
          offer_1_fast_url: dbSettings.offer_1_fast_url || '',
          offer_1_reg_price: dbSettings.offer_1_reg_price || '',
          offer_1_reg_url: dbSettings.offer_1_reg_url || '',
          offer_1_secret: dbSettings.offer_1_secret || '',
          offer_2_enabled: dbSettings.offer_2_enabled || '0',
          offer_2_title: dbSettings.offer_2_title || '',
          offer_2_subtitle: dbSettings.offer_2_subtitle || '',
          offer_2_bullets: dbSettings.offer_2_bullets || '',
          offer_2_timer_mins: dbSettings.offer_2_timer_mins || '60',
          offer_2_fast_price: dbSettings.offer_2_fast_price || '',
          offer_2_fast_url: dbSettings.offer_2_fast_url || '',
          offer_2_reg_price: dbSettings.offer_2_reg_price || '',
          offer_2_reg_url: dbSettings.offer_2_reg_url || '',
          offer_2_secret: dbSettings.offer_2_secret || '',
        };

        return jsonResponse({
          domain: tenant.domain,
          db_binding: tenant.db_binding,
          cms_csv_url: tenant.cms_csv_url,
          settings: mergedSettings,
        });
      }

      // 1b. GET /api/me
      if (path === '/api/me' && request.method === 'GET') {
        const user = await getAuthUser(request, db);
        if (!user) return jsonResponse({ authenticated: false }, 200);
        const isAdminFlag = Number(user.is_admin) === 1 || String(user.member_number) === '1' ? 1 : 0;
        const isPaidFlag = await getEffectiveIsPaid(db, user, tenant.domain);
        return jsonResponse({
          authenticated: true,
          id: user.id,
          member_number: user.member_number || String(user.id),
          name: user.name,
          email: user.email,
          status: user.status || 'Approved',
          is_paid: isPaidFlag,
          is_admin: isAdminFlag,
          created_at: user.created_at || new Date().toISOString(),
        });
      }

      // 2. POST /api/signup
      if (path === '/api/signup' && request.method === 'POST') {
        const body = await request.json();
        const name = (body.name || '').trim();
        const email = (body.email || '').trim().toLowerCase();
        const password = (body.password || '').trim();

        if (!name || !email || !password) {
          return jsonResponse({ error: 'Name, email, and password are required.' }, 400);
        }

        const existing = await db.prepare('SELECT id FROM users WHERE lower(email) = ?').bind(email).first();
        if (existing) {
          return jsonResponse({ error: 'An account with this email already exists.' }, 409);
        }

        const nextNum = await getNextMemberNumber(db);
        const isFirstUser = nextNum === '1';
        const status = isFirstUser ? 'Approved' : 'Pending';
        const isAdmin = isFirstUser ? 1 : 0;
        const isPaid = isFirstUser ? 1 : 0;
        const googleVerified = /@(gmail|googlemail)\.com$/i.test(email) ? 1 : 0;
        const token = generateToken();
        const nowIso = new Date().toISOString();

        const insertRes = await db
          .prepare(
            `INSERT INTO users (member_number, name, email, password, status, banned, is_admin, is_paid, google_verified, auth_token, session_count, click_count, last_active_at, created_at, last_seen)
             VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?, ?, 1, 0, ?, ?, ?)`
          )
          .bind(nextNum, name, email, password, status, isAdmin, isPaid, googleVerified, token, nowIso, nowIso, nowIso)
          .run();

        const newUserId = insertRes?.meta?.last_row_id;
        if (newUserId) {
          await db
            .prepare(
              `INSERT INTO site_access (user_id, domain, is_paid, updated_at)
               VALUES (?, ?, ?, datetime('now'))
               ON CONFLICT(user_id, domain) DO UPDATE SET is_paid = excluded.is_paid, updated_at = excluded.updated_at`
            )
            .bind(newUserId, tenant.domain, isPaid)
            .run();
        }

        if (isFirstUser && email !== 'drwarren@cict.co') {
          const drWarrenToken = generateToken();
          const drWarrenPw = (env.DRWARREN_DEFAULT_PASSWORD || 'drwarren@cict.co').trim();
          await db
            .prepare(
              `INSERT OR IGNORE INTO users (member_number, name, email, password, status, banned, is_admin, is_paid, google_verified, auth_token, session_count, click_count, last_active_at, created_at, last_seen)
               VALUES ('2', 'DrWarren', 'drwarren@cict.co', ?, 'Approved', 0, 1, 1, 1, ?, 0, 0, ?, ?, ?)`
            )
            .bind(drWarrenPw, drWarrenToken, nowIso, nowIso, nowIso)
            .run();
        }

        return jsonResponse({
          token,
          name,
          email,
          member_number: nextNum,
          status,
          is_admin: isAdmin,
          is_paid: isPaid,
          created_at: nowIso,
        });
      }

      // 2b. POST /api/auto-enroll
      if (path === '/api/auto-enroll' && request.method === 'POST') {
        const body = await request.json().catch(() => ({}));
        const providedSecret = String(body.secret || '').trim();

        const validSecrets = new Set();
        const envSecret = (env.AUTO_ENROLL_SECRET || AUTO_ENROLL_SECRET).trim();
        if (envSecret) validSecrets.add(envSecret);

        const slotSecretRows = await db
          .prepare("SELECT value FROM settings WHERE key IN ('offer_1_secret', 'offer_2_secret')")
          .all();
        for (const r of slotSecretRows.results || []) {
          const v = String(r.value || '').trim();
          if (v) validSecrets.add(v);
        }

        if (!providedSecret || !validSecrets.has(providedSecret)) {
          return jsonResponse({ error: 'Unauthorized enrollment secret.' }, 401);
        }

        const name = String(body.name || '').replace(/\s+/g, ' ').trim();
        const email = String(body.email || '').trim().toLowerCase();
        const googleVerified = body.google_verified ? 1 : 0;

        if (!name || !email) {
          return jsonResponse({ error: 'Name and email address are required.' }, 400);
        }

        const existing = await db.prepare('SELECT * FROM users WHERE lower(email) = ?').bind(email).first();
        const nowIso = new Date().toISOString();

        if (existing) {
          if (isUserBanned(existing)) {
            return jsonResponse({ error: 'This account is banned and cannot be enrolled.' }, 403);
          }

          await db
            .prepare("UPDATE users SET name = ?, status = 'Approved', google_verified = MAX(google_verified, ?) WHERE lower(email) = ?")
            .bind(name || existing.name, googleVerified, email)
            .run();

          ctx.waitUntil(triggerAmsMemberSync(db, tenant));

          const isPaidFlag = await getEffectiveIsPaid(db, existing, tenant.domain);

          return jsonResponse({
            ok: true,
            created: false,
            member_number: existing.member_number || String(existing.id),
            email,
            status: 'Approved',
            is_paid: isPaidFlag,
            created_at: existing.created_at || nowIso,
          });
        }

        const nextNum = await getNextMemberNumber(db);
        const token = generateToken();

        const insertRes = await db
          .prepare(
            `INSERT INTO users (member_number, name, email, password, status, banned, is_admin, is_paid, google_verified, auth_token, session_count, click_count, last_active_at, created_at, last_seen)
             VALUES (?, ?, ?, ?, 'Approved', 0, 0, 0, ?, ?, 0, 0, ?, ?, ?)`
          )
          .bind(nextNum, name, email, email, googleVerified, token, nowIso, nowIso, nowIso)
          .run();

        const newUserId = insertRes?.meta?.last_row_id;
        if (newUserId) {
          await db
            .prepare(
              `INSERT INTO site_access (user_id, domain, is_paid, updated_at)
               VALUES (?, ?, 0, datetime('now'))
               ON CONFLICT(user_id, domain) DO NOTHING`
            )
            .bind(newUserId, tenant.domain)
            .run();
        }

        ctx.waitUntil(triggerAmsMemberSync(db, tenant));

        return jsonResponse({
          ok: true,
          created: true,
          member_number: nextNum,
          email,
          temp_password: email,
          status: 'Approved',
          is_paid: 0,
          created_at: nowIso,
        });
      }

      // 3. POST /api/login
      if (path === '/api/login' && request.method === 'POST') {
        const body = await request.json();
        const email = (body.email || '').trim().toLowerCase();
        const password = (body.password || '').trim();

        const user = await db.prepare('SELECT * FROM users WHERE lower(email) = ?').bind(email).first();
        const storedPw = (user?.password || user?.password_hash || '').trim();
        if (!user || (storedPw !== password && (!storedPw || storedPw.length === 0 ? password !== email : false))) {
          return jsonResponse({ error: 'Invalid email or password.' }, 401);
        }

        if (isUserBanned(user)) {
          return jsonResponse({ error: 'Your account has been banned. Please contact support.' }, 403);
        }

        const token = generateToken();
        const nowIso = new Date().toISOString();
        const newSessions = (user.session_count || 0) + 1;
        const showWelcome = Number(user.welcomed || 0) === 0;
        await db
          .prepare('UPDATE users SET auth_token = ?, session_count = ?, last_active_at = ?, last_seen = ?, welcomed = 1 WHERE lower(email) = ?')
          .bind(token, newSessions, nowIso, nowIso, email)
          .run();

        const isAdminFlag = Number(user.is_admin) === 1 || String(user.member_number) === '1' ? 1 : 0;
        const isPaidFlag = await getEffectiveIsPaid(db, user, tenant.domain);

        return jsonResponse({
          token,
          name: user.name,
          email: user.email,
          member_number: user.member_number || String(user.id),
          status: user.status || 'Approved',
          is_admin: isAdminFlag,
          is_paid: isPaidFlag,
          show_welcome: showWelcome,
          created_at: user.created_at || nowIso,
          google_verified: Number(user.google_verified) === 1 || /@(gmail|googlemail)\.com$/i.test(user.email) ? 1 : 0,
        });
      }

      // 4. GET /api/heartbeat
      if (path === '/api/heartbeat' && request.method === 'GET') {
        const user = await getAuthUser(request, db);
        if (!user) return jsonResponse({ error: 'Unauthorized' }, 401);
        const nowIso = new Date().toISOString();
        await db.prepare('UPDATE users SET last_seen = ? WHERE lower(email) = ?').bind(nowIso, user.email.toLowerCase()).run();
        return jsonResponse({ ok: true });
      }

      // 4b. POST /api/activity
      if (path === '/api/activity' && request.method === 'POST') {
        const body = await request.json().catch(() => ({}));
        const auth = request.headers.get('Authorization') || '';
        const token = (auth.replace(/^Bearer\s+/i, '').trim()) || (body.token || '').trim();
        if (!token) return jsonResponse({ error: 'Unauthorized' }, 401);

        const user = await db.prepare('SELECT * FROM users WHERE auth_token = ?').bind(token).first();
        if (!user || isUserBanned(user)) return jsonResponse({ error: 'Unauthorized' }, 401);

        const clicksToAdd = Math.max(0, Math.min(500, parseInt(body.clicks, 10) || 0));
        const nowMs = Date.now();
        const nowIso = new Date(nowMs).toISOString();
        const lastActiveMs = user.last_active_at ? Date.parse(user.last_active_at) : 0;
        const isNewSession = !lastActiveMs || nowMs - lastActiveMs > 30 * 60 * 1000;

        const updatedSessions = (user.session_count || 0) + (isNewSession ? 1 : 0);
        const updatedClicks = (user.click_count || 0) + clicksToAdd;

        await db
          .prepare('UPDATE users SET session_count = ?, click_count = ?, last_active_at = ?, last_seen = ? WHERE lower(email) = ?')
          .bind(updatedSessions, updatedClicks, nowIso, nowIso, user.email.toLowerCase())
          .run();

        return jsonResponse({ ok: true, session_count: updatedSessions, click_count: updatedClicks });
      }

      // 5. POST /api/change-password
      if (path === '/api/change-password' && request.method === 'POST') {
        const user = await getAuthUser(request, db);
        if (!user) return jsonResponse({ error: 'Session expired. Please log out and log in again.' }, 401);

        const body = await request.json();
        const currentPassword = (body.currentPassword || '').trim();
        const storedPw = (user.password || user.password_hash || '').trim();
        if (storedPw !== currentPassword) {
          return jsonResponse({ error: 'Current password is incorrect.' }, 400);
        }

        const newName = (body.newName || '').trim() || user.name;
        const newPassword = (body.newPassword || '').trim() || storedPw;
        const requestedEmail = (body.newEmail || '').trim().toLowerCase();
        const finalEmail = requestedEmail || user.email;

        if (requestedEmail && requestedEmail !== user.email.toLowerCase()) {
          const dup = await db.prepare('SELECT id FROM users WHERE lower(email) = ? AND lower(email) != ?').bind(requestedEmail, user.email.toLowerCase()).first();
          if (dup) {
            return jsonResponse({ error: 'That email address is already linked to another account.' }, 409);
          }
        }

        const isGmail = /@(gmail|googlemail)\.com$/i.test(finalEmail) ? 1 : 0;

        await db
          .prepare('UPDATE users SET name = ?, email = ?, password = ?, google_verified = MAX(google_verified, ?) WHERE lower(email) = ?')
          .bind(newName, finalEmail, newPassword, isGmail, user.email.toLowerCase())
          .run();

        return jsonResponse({
          success: true,
          name: newName,
          email: finalEmail,
        });
      }

      // 6. POST /api/forgot-password
      if (path === '/api/forgot-password' && request.method === 'POST') {
        return jsonResponse({ ok: true });
      }

      // 7. GET & POST /api/posts
      if (path === '/api/posts') {
        const user = await getAuthUser(request, db);
        if (!user) return jsonResponse({ error: 'Unauthorized' }, 401);

        if (request.method === 'GET') {
          const rows = await db.prepare('SELECT * FROM posts ORDER BY id DESC LIMIT 100').all();
          return jsonResponse(rows.results || []);
        }

        if (request.method === 'POST') {
          const body = await request.json();
          const content = (body.content || '').trim();
          if (!content) return jsonResponse({ error: 'Post cannot be empty.' }, 400);

          await db
            .prepare('INSERT INTO posts (user_id, user_name, content, created_at) VALUES (?, ?, ?, ?)')
            .bind(user.id, user.name, content, new Date().toISOString())
            .run();

          return jsonResponse({ ok: true });
        }
      }

      // 8a. GET /api/my-answers
      if (path === '/api/my-answers' && request.method === 'GET') {
        const user = await getAuthUser(request, db);
        if (!user) return jsonResponse({ error: 'Unauthorized' }, 401);

        const rows = await db
          .prepare('SELECT item_code, title, is_paid_item, lesson_tab, module, question, answer FROM answers WHERE user_id = ? ORDER BY id ASC')
          .bind(user.id)
          .all();

        return jsonResponse({ answers: rows.results || [] });
      }

      // 8. POST /api/answers
      if (path === '/api/answers' && request.method === 'POST') {
        const user = await getAuthUser(request, db);
        if (!user) return jsonResponse({ error: 'Unauthorized' }, 401);

        const body = await request.json();
        const lessonTab = (body.lesson_tab || 'Answers').trim();
        const moduleName = (body.module || '').trim();
        const lessonName = (body.lesson || '').trim();
        const itemCode = String(body.item_code || '').trim();
        const title = String(body.title || body.question || '').trim();
        const isPaidItem = body.is_paid_item ? 1 : 0;
        const question = (body.question || '').trim();
        const answer = (body.answer || '').trim();

        await db
          .prepare(
            `INSERT INTO answers (user_id, member_number, user_name, user_email, lesson_tab, module, lesson, item_code, title, is_paid_item, question, answer)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          )
          .bind(
            user.id,
            user.member_number || String(user.id),
            user.name,
            user.email,
            lessonTab,
            moduleName,
            lessonName,
            itemCode,
            title,
            isPaidItem,
            question,
            answer
          )
          .run();

        if (tenant.apps_script_url && tenant.ams_sheet_url) {
          ctx.waitUntil(
            fetch(tenant.apps_script_url, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                action: 'save_answer',
                sheetUrl: tenant.ams_sheet_url,
                sheetId: extractSheetId(tenant.ams_sheet_url),
                lesson_tab: lessonTab,
                member_number: user.member_number || String(user.id),
                name: user.name,
                email: user.email,
                module: moduleName,
                lesson: lessonName,
                item_code: itemCode,
                title: title,
                is_paid_item: Boolean(isPaidItem),
                question,
                answer,
              }),
            }).catch(() => {})
          );
        }

        return jsonResponse({ ok: true });
      }

      // 8b. GET /api/poll-results?poll_key=...
      if (path === '/api/poll-results' && request.method === 'GET') {
        const user = await getAuthUser(request, db);
        if (!user) return jsonResponse({ error: 'Unauthorized' }, 401);

        const pollKey = (url.searchParams.get('poll_key') || '').trim();
        if (!pollKey) return jsonResponse({ error: 'Missing poll_key' }, 400);

        const allVotes = await db.prepare('SELECT user_id, choices FROM poll_votes WHERE poll_key = ?').bind(pollKey).all();
        const rows = allVotes.results || [];
        const { counts, totalVoters } = extractPollCounts(rows);

        const myRow = rows.find((r) => r.user_id === user.id);
        let userChoices = [];
        if (myRow) {
          try {
            userChoices = JSON.parse(myRow.choices || '[]');
          } catch (_) {
            userChoices = myRow.choices ? [myRow.choices] : [];
          }
        }

        return jsonResponse({
          ok: true,
          voted: userChoices.length > 0,
          userChoices,
          counts,
          totalVoters,
        });
      }

      // 8c. POST /api/poll-vote
      if (path === '/api/poll-vote' && request.method === 'POST') {
        const user = await getAuthUser(request, db);
        if (!user) return jsonResponse({ error: 'Unauthorized' }, 401);

        const body = await request.json();
        const pollKey = (body.poll_key || '').trim();
        const choices = Array.isArray(body.choices) ? body.choices.map((c) => String(c).trim()).filter(Boolean) : [];
        if (!pollKey || choices.length === 0) {
          return jsonResponse({ error: 'Please select at least one option.' }, 400);
        }

        await db
          .prepare(
            `INSERT INTO poll_votes (user_id, poll_key, choices, updated_at)
             VALUES (?, ?, ?, ?)
             ON CONFLICT(user_id, poll_key) DO UPDATE SET choices = excluded.choices, updated_at = excluded.updated_at`
          )
          .bind(user.id, pollKey, JSON.stringify(choices), new Date().toISOString())
          .run();

        const allVotes = await db.prepare('SELECT user_id, choices FROM poll_votes WHERE poll_key = ?').bind(pollKey).all();
        const { counts, totalVoters } = extractPollCounts(allVotes.results || []);

        if (tenant.apps_script_url && tenant.ams_sheet_url) {
          const itemCode = String(body.item_code || '').trim();
          const title = String(body.title || ('[Poll] ' + (body.question || '').trim())).trim();
          const isPaidItem = Boolean(body.is_paid_item);

          ctx.waitUntil(
            fetch(tenant.apps_script_url, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                action: 'save_answer',
                sheetUrl: tenant.ams_sheet_url,
                sheetId: extractSheetId(tenant.ams_sheet_url),
                lesson_tab: (body.lesson_tab || 'Answers').trim(),
                member_number: user.member_number || String(user.id),
                name: user.name,
                email: user.email,
                module: (body.module || '').trim(),
                lesson: (body.lesson || '').trim(),
                item_code: itemCode,
                title: title,
                is_paid_item: isPaidItem,
                question: '[Poll] ' + (body.question || '').trim(),
                answer: choices.join(', '),
              }),
            }).catch(() => {})
          );
        }

        return jsonResponse({
          ok: true,
          voted: true,
          userChoices: choices,
          counts,
          totalVoters,
        });
      }

      // 8d. GET /api/ai-threads (Load persisted AI Coach threads for this user)
      if (path === '/api/ai-threads' && request.method === 'GET') {
        const user = await getAuthUser(request, db);
        if (!user) return jsonResponse({ error: 'Unauthorized' }, 401);

        const isPaidFlag = await getEffectiveIsPaid(db, user, tenant.domain);
        const userKey = getUserKey(user);

        const rowsRes = await db
          .prepare('SELECT item_code, messages_json, turns_used, completed, completed_at FROM ai_threads WHERE user_id = ?')
          .bind(userKey)
          .all();

        const threads = {};
        for (const row of rowsRes.results || []) {
          const norm = normalizeAiThreadRow(row, isPaidFlag);
          if (norm.expired_reset) {
            await db
              .prepare('DELETE FROM ai_threads WHERE user_id = ? AND item_code = ?')
              .bind(userKey, row.item_code)
              .run();
          } else {
            threads[row.item_code] = norm;
          }
        }

        return jsonResponse({ ok: true, threads });
      }

      // 8e. POST /api/ai-coach
      if (path === '/api/ai-coach' && request.method === 'POST') {
        const user = await getAuthUser(request, db);
        if (!user) return jsonResponse({ error: 'Please log in first.' }, 401);

        const body = await request.json().catch(() => ({}));
        const isPaidItem = Boolean(body.is_paid_item);
        const isPaidFlag = await getEffectiveIsPaid(db, user, tenant.domain);

        if (isPaidItem && isPaidFlag !== 1) {
          return jsonResponse(
            { error: 'Paid Members Only — Upgrade on this site to use the AI Coach on this prompt.' },
            403
          );
        }

        if (!env.AI) {
          return jsonResponse({ error: 'Workers AI binding (AI) is not configured on this Worker.' }, 500);
        }

        const itemCode = String(body.item_code || '').trim();
        const action = String(body.action || 'reply').trim().toLowerCase();
        const nudgeType = String(body.nudge_type || 'simpler').trim().toLowerCase();
        const promptText = String(body.prompt_text || '').trim();
        const userMessage = String(body.message || '').trim();
        const moduleContext = String(body.module_context || '').trim();

        if (!itemCode) {
          return jsonResponse({ error: 'Missing exercise item code.' }, 400);
        }

        const userKey = getUserKey(user);
        const maxTurns = isPaidFlag === 1 ? 6 : 3;

        const existingRow = await db
          .prepare('SELECT item_code, messages_json, turns_used, completed, completed_at FROM ai_threads WHERE user_id = ? AND item_code = ?')
          .bind(userKey, itemCode)
          .first();

        let thread = existingRow
          ? normalizeAiThreadRow(existingRow, isPaidFlag)
          : {
              item_code: itemCode,
              messages: [],
              turns_used: 0,
              max_turns: maxTurns,
              completed: false,
              reset_available_at: '',
              expired_reset: false,
            };

        if (thread.expired_reset) {
          await db
            .prepare('DELETE FROM ai_threads WHERE user_id = ? AND item_code = ?')
            .bind(userKey, itemCode)
            .run();
          thread = {
            item_code: itemCode,
            messages: [],
            turns_used: 0,
            max_turns: maxTurns,
            completed: false,
            reset_available_at: '',
            expired_reset: false,
          };
        }

        if (thread.completed) {
          const lockMsg =
            isPaidFlag === 1
              ? 'You have completed this 6-turn reflection. It resets 24 hours after completion, or you can copy this chat into your go-to AI to keep going.'
              : 'As a free user, you have completed your 3-turn reflection. Copy this chat and paste it into your go-to AI to keep going, or upgrade for 6 turns.';
          return jsonResponse(
            {
              error: lockMsg,
              turns_used: thread.turns_used,
              max_turns: maxTurns,
              completed: true,
              reset_available_at: thread.reset_available_at,
            },
            429
          );
        }

        const coreGuardrails = [
          'LANGUAGE RULE: Write at a 10-year-old reading level. Use short sentences (under 18 words). Avoid jargon and fancy coaching buzzwords.',
          'ONE QUESTION RULE: Never stack multiple questions. Ask ONLY ONE short, clear question at the end of your reply.',
          'NO SUPERLATIVES: Never use words like "most proud", "greatest", or "unique zone of genius". Keep it grounded and modest.',
          'NO SOLUTION MODE: Strictly forbidden to give advice, how-to steps, to-do lists, or ask what action they will take next.',
          'GENERIC ANSWER NUDGE: If the member gives a safe or generic answer (e.g. "I use a to-do list" or "I help people reach goals"), warmly ask for one specific 2-sentence real moment with a real person.',
        ].join('\n');

        let newTurnsUsed = thread.turns_used;
        let isFinalSummary = false;
        let coachingDirective = '';
        const llmHistory = [];

        if (action === 'start') {
          if (!promptText) {
            return jsonResponse({ error: 'Prompt text is required to start.' }, 400);
          }
          thread.messages = [];
          newTurnsUsed = 0;
          coachingDirective = [
            'LAUNCH TURN (0 turns answered yet):',
            'Warmly present the exercise prompt below as Question 1 in simple, everyday English.',
            'Include 2 short, concrete everyday examples so the member does not freeze.',
            'End with ONE short opening question.',
          ].join('\n');
          llmHistory.push({
            role: 'user',
            content: `Please begin this exercise with me using this prompt:\n\n${promptText}`,
          });
        } else if (action === 'nudge') {
          const nudgeUserText =
            nudgeType === 'choices'
              ? 'Give me 3 simple choices to pick from.'
              : 'That feels a bit hard. Can you ask it in simpler words?';

          coachingDirective =
            nudgeType === 'choices'
              ? 'ESCAPE HATCH (3 CHOICES): Give the member 3 short, concrete, everyday choices (A, B, C) they can pick from to answer your last question. Keep each choice under 15 words.'
              : 'ESCAPE HATCH (SIMPLER): Rephrase your last question in very simple 10-year-old English with one quick everyday example. Keep it to 2 short sentences.';

          for (const m of thread.messages) {
            llmHistory.push({ role: m.role, content: m.text });
          }
          llmHistory.push({ role: 'user', content: nudgeUserText });
        } else if (action === 'summarize') {
          if (thread.turns_used < 1) {
            return jsonResponse({ error: 'Please answer at least one question before summarizing.' }, 400);
          }
          isFinalSummary = true;
          const tierPrefix =
            isPaidFlag === 1
              ? `As a paid user, you have completed ${thread.turns_used} ${thread.turns_used === 1 ? 'turn' : 'turns'}. Here is your summary:`
              : `As a free user, you have completed ${thread.turns_used} ${thread.turns_used === 1 ? 'turn' : 'turns'}. Here is your summary:`;

          coachingDirective = [
            'EARLY WRAP-UP SUMMARY: The member chose to wrap up now. Do NOT ask any follow-up question.',
            `Start your reply with the exact line: "${tierPrefix}"`,
            'Use their own exact words to build a clean, clear Course Blueprint summary showing the real value of their lived experience.',
            'Run an 8-year-old clarity check so there is zero jargon. Do NOT give advice or action steps.',
            'End your reply with the exact line: "If you want to continue, just copy this chat, paste it into your go-to AI, and keep going."',
          ].join('\n');

          for (const m of thread.messages) {
            llmHistory.push({ role: m.role, content: m.text });
          }
          llmHistory.push({
            role: 'user',
            content: 'Please summarize our conversation now so I can save it to my Course Blueprint.',
          });
        } else {
          if (!userMessage) {
            return jsonResponse({ error: 'Please enter your response first.' }, 400);
          }

          if (thread.messages.length === 0 && promptText) {
            thread.messages.push({ role: 'assistant', text: promptText });
          }

          newTurnsUsed = thread.turns_used + 1;
          if (newTurnsUsed > maxTurns) {
            return jsonResponse(
              {
                error: `You have completed ${maxTurns} turns for this exercise.`,
                turns_used: maxTurns,
                max_turns: maxTurns,
                completed: true,
              },
              429
            );
          }

          thread.messages.push({ role: 'user', text: userMessage });
          isFinalSummary = newTurnsUsed >= maxTurns;

          if (isFinalSummary) {
            const tierPrefix =
              isPaidFlag === 1
                ? 'As a paid user, you have completed 6 turns. Here is your summary:'
                : 'As a free user, you have completed 3 turns. Here is your summary:';

            coachingDirective = [
              `FINAL TURN (${newTurnsUsed} of ${maxTurns} completed): Do NOT ask a follow-up question.`,
              `Start your reply with the exact line: "${tierPrefix}"`,
              'Use their own exact words to compile a clear, proud Course Blueprint summary that mirrors the real value of their lived experience.',
              'Keep it plain and jargon-free (8-year-old clarity check). Do NOT prescribe action steps or homework.',
              'End your reply with the exact line: "If you want to continue, just copy this chat, paste it into your go-to AI, and keep going."',
            ].join('\n');
          } else {
            let beatGuide = '';
            if (isPaidFlag === 0) {
              if (newTurnsUsed === 1) {
                beatGuide = 'BEAT 2 (1 WIN + 1 FRICTION): Warmly reflect what they shared, then pivot to ask for one short real moment they felt in Flow helping someone, OR one frustration they refuse to tolerate.';
              } else {
                beatGuide = 'BEAT 3 (PATTERN MIRROR): Compare what they shared so far, mirror back the hidden pattern using their own exact words, and ask a simple yes/tweak check ("Does this sound like you, or what feels off?").';
              }
            } else {
              if (newTurnsUsed === 1) {
                beatGuide = 'BEAT 2 (CONCRETE STORY): Stay anchored to their first answer, clarify one detail, and ask for one small, specific 2-sentence real moment that shows this in action.';
              } else if (newTurnsUsed === 2) {
                beatGuide = 'BEAT 3 (CONTRAST ENGINE): Pivot cleanly. Ask for one short moment of friction or disappointment that contrasts with their win so we can spot what was missing.';
              } else if (newTurnsUsed === 3) {
                beatGuide = 'BEAT 4 (RULES & IDENTITY): Name the hidden pattern from the contrast using their own words, propose 2-3 simple rules they live by, and ask if those words feel right.';
              } else if (newTurnsUsed === 4) {
                beatGuide = 'BEAT 5 (COMMUNITY MIRROR): Reflect their value through the eyes of the person they serve, in plain 8-year-old English, and ask what part feels truest to them.';
              } else {
                beatGuide = 'BEAT 6 (GENTLE STRESS TEST): Ask one warm, grounded clarifying question to help them stand behind the value of their experience with full conviction.';
              }
            }

            coachingDirective = [
              `REFLECTION TURN (Member completed Turn ${newTurnsUsed} of ${maxTurns}):`,
              'Dig deeper into their lived experience to clarify, surface learning, and reflect accountability and value.',
              'AUTO-PIVOT: Never get stuck digging endlessly into one negative loop. Move cleanly to the next beat below:',
              beatGuide,
            ].join('\n');
          }

          for (const m of thread.messages) {
            llmHistory.push({ role: m.role, content: m.text });
          }
        }

        const systemPrompt = [
          'You are a warm, grounded Legacy & Flow Coach helping experienced pros see the true value of their life work.',
          coreGuardrails,
          coachingDirective,
          moduleContext ? `Current Lesson/Module Context: ${moduleContext}` : '',
        ]
          .filter(Boolean)
          .join('\n\n');

        const messages = [{ role: 'system', content: systemPrompt }, ...llmHistory];
        const model = (env.AI_MODEL || '@cf/google/gemma-4-26b-a4b-it').trim();

        const result = await env.AI.run(
          model,
          {
            messages,
            chat_template_kwargs: { enable_thinking: false },
          },
          {
            gateway: {
              id: 'default',
              metadata: {
                user_id: String(userKey),
                domain: tenant.domain,
              },
            },
          }
        );

        const reply =
          result?.response ||
          result?.choices?.[0]?.message?.content ||
          '';

        thread.messages.push({ role: 'assistant', text: reply });

        const completedFlag = isFinalSummary ? 1 : 0;
        const completedAtIso = isFinalSummary ? new Date().toISOString() : '';
        const resetAvailableAt =
          isFinalSummary && isPaidFlag === 1
            ? new Date(Date.now() + TWENTY_FOUR_HOURS_MS).toISOString()
            : '';

        await db
          .prepare(
            `INSERT INTO ai_threads (user_id, item_code, messages_json, turns_used, completed, completed_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, datetime('now'))
             ON CONFLICT(user_id, item_code) DO UPDATE SET
               messages_json = excluded.messages_json,
               turns_used = excluded.turns_used,
               completed = excluded.completed,
               completed_at = excluded.completed_at,
               updated_at = excluded.updated_at`
          )
          .bind(
            userKey,
            itemCode,
            JSON.stringify(thread.messages),
            newTurnsUsed,
            completedFlag,
            completedAtIso
          )
          .run();

        return jsonResponse({
          ok: true,
          reply,
          messages: thread.messages,
          turns_used: newTurnsUsed,
          max_turns: maxTurns,
          completed: isFinalSummary,
          reset_available_at: resetAvailableAt,
        });
      }

      // ======================================================================
      // 9. EVENTS & CALENDAR ROUTES
      // ======================================================================

      // 9a. GET /api/events
      if (path === '/api/events' && request.method === 'GET') {
        const user = await getAuthUser(request, db);
        const isAdminUser = user && (Number(user.is_admin) === 1 || String(user.member_number) === '1');
        const userEmail = user ? String(user.email || '').toLowerCase() : '';

        const eventsRes = await db.prepare('SELECT * FROM events ORDER BY event_date ASC, start_time ASC').all();
        const rsvpsRes = await db.prepare('SELECT event_id, user_email FROM event_rsvps').all();

        const rsvpCounts = {};
        const userEnrolledSet = new Set();
        for (const r of rsvpsRes.results || []) {
          rsvpCounts[r.event_id] = (rsvpCounts[r.event_id] || 0) + 1;
          if (userEmail && String(r.user_email || '').toLowerCase() === userEmail) {
            userEnrolledSet.add(r.event_id);
          }
        }

        const items = (eventsRes.results || []).map((ev) => {
          const enrolled = userEnrolledSet.has(ev.id);
          const canRevealLink = Boolean(isAdminUser || enrolled);
          return {
            id: ev.id,
            title: ev.title,
            event_date: ev.event_date,
            start_time: ev.start_time,
            duration_mins: ev.duration_mins || 60,
            timezone: ev.timezone || 'Asia/Hong_Kong',
            recurring: ev.recurring || 'none',
            location_type: ev.location_type || 'Zoom',
            location_url: canRevealLink ? ev.location_url : '',
            description: ev.description || '',
            cover_url: ev.cover_url || '',
            access_level: ev.access_level || 'all',
            enrolled,
            rsvp_count: rsvpCounts[ev.id] || 0,
          };
        });

        return jsonResponse({ events: items });
      }

      // 9b. POST /api/events/enroll
      if (path === '/api/events/enroll' && request.method === 'POST') {
        const body = await request.json();
        const eventId = Number(body.event_id);
        if (!eventId) return jsonResponse({ error: 'Missing event_id' }, 400);

        const ev = await db.prepare('SELECT * FROM events WHERE id = ?').bind(eventId).first();
        if (!ev) return jsonResponse({ error: 'Event not found.' }, 404);

        const user = await getAuthUser(request, db);
        const isAdminUser = user && (Number(user.is_admin) === 1 || String(user.member_number) === '1');
        const isPaidUser = user ? (await getEffectiveIsPaid(db, user, tenant.domain)) === 1 : false;
        const isApprovedMember = user && (user.status === 'Approved' || isAdminUser);

        if (ev.access_level === 'paid' && !isPaidUser) {
          return jsonResponse({ error: 'This event is restricted to Paid Members.' }, 403);
        }
        if (ev.access_level === 'free' && !isApprovedMember) {
          return jsonResponse({ error: 'Please log in with an approved member account to enroll.' }, 401);
        }

        const rsvpEmail = user ? user.email.toLowerCase() : (body.guest_email || '').trim().toLowerCase();
        const rsvpName = user ? user.name : (body.guest_name || 'Guest').trim();
        const memberNum = user ? (user.member_number || String(user.id)) : 'Guest';
        if (!rsvpEmail) {
          return jsonResponse({ error: 'Please enter your email address to enroll.' }, 400);
        }

        const enrolledAt = new Date().toISOString();
        await db
          .prepare(
            `INSERT INTO event_rsvps (event_id, user_id, user_email, user_name, created_at)
             VALUES (?, ?, ?, ?, ?)
             ON CONFLICT(event_id, user_email) DO NOTHING`
          )
          .bind(eventId, user ? user.id : 0, rsvpEmail, rsvpName, enrolledAt)
          .run();

        const countRow = await db.prepare('SELECT COUNT(*) as cnt FROM event_rsvps WHERE event_id = ?').bind(eventId).first();

        if (tenant.apps_script_url && tenant.ams_sheet_url) {
          ctx.waitUntil(
            fetch(tenant.apps_script_url, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                action: 'save_rsvp',
                sheetUrl: tenant.ams_sheet_url,
                sheetId: extractSheetId(tenant.ams_sheet_url),
                event_id: eventId,
                event_title: ev.title,
                event_date: ev.event_date,
                start_time: ev.start_time,
                access_level: ev.access_level,
                member_number: memberNum,
                name: rsvpName,
                email: rsvpEmail,
                enrolled_at: enrolledAt,
              }),
            }).catch(() => {})
          );
        }

        return jsonResponse({
          ok: true,
          enrolled: true,
          location_url: ev.location_url || '',
          rsvp_count: countRow?.cnt || 1,
        });
      }

      // ======================================================================
      // ADMIN ROUTES
      // ======================================================================
      const adminUser = await getAuthUser(request, db);
      if (!adminUser) {
        return jsonResponse({ error: 'Session token not recognized on ' + tenant.db_binding + '. Please log out and log back in.' }, 401);
      }

      const isAdmin = Number(adminUser.is_admin) === 1 || String(adminUser.member_number) === '1';
      if (!isAdmin) {
        return jsonResponse({ error: 'Account ' + adminUser.email + ' is not marked as Admin.' }, 403);
      }

      // 9c. POST /api/events/save
      if (path === '/api/events/save' && request.method === 'POST') {
        const body = await request.json();
        const id = body.id ? Number(body.id) : null;
        const title = (body.title || '').trim();
        const eventDate = (body.event_date || '').trim();
        const startTime = (body.start_time || '').trim();
        const durationMins = Math.max(15, parseInt(body.duration_mins, 10) || 60);
        const timezone = (body.timezone || 'Asia/Hong_Kong').trim();
        const recurring = (body.recurring || 'none').trim();
        const locationType = (body.location_type || 'Zoom').trim();
        const locationUrl = (body.location_url || '').trim();
        const description = (body.description || '').trim();
        const coverUrl = (body.cover_url || '').trim();
        const accessLevel = ['all', 'free', 'paid'].includes(body.access_level) ? body.access_level : 'all';

        if (!title || !eventDate || !startTime) {
          return jsonResponse({ error: 'Title, date, and time are required.' }, 400);
        }

        if (id) {
          await db
            .prepare(
              `UPDATE events SET title = ?, event_date = ?, start_time = ?, duration_mins = ?, timezone = ?,
               recurring = ?, location_type = ?, location_url = ?, description = ?, cover_url = ?, access_level = ?
               WHERE id = ?`
            )
            .bind(
              title,
              eventDate,
              startTime,
              durationMins,
              timezone,
              recurring,
              locationType,
              locationUrl,
              description,
              coverUrl,
              accessLevel,
              id
            )
            .run();
        } else {
          await db
            .prepare(
              `INSERT INTO events (title, event_date, start_time, duration_mins, timezone, recurring, location_type, location_url, description, cover_url, access_level)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
            )
            .bind(
              title,
              eventDate,
              startTime,
              durationMins,
              timezone,
              recurring,
              locationType,
              locationUrl,
              description,
              coverUrl,
              accessLevel
            )
            .run();
        }

        return jsonResponse({ ok: true });
      }

      // 9d. POST /api/events/delete
      if (path === '/api/events/delete' && request.method === 'POST') {
        const body = await request.json();
        const id = Number(body.id);
        if (!id) return jsonResponse({ error: 'Missing event id' }, 400);
        await db.prepare('DELETE FROM event_rsvps WHERE event_id = ?').bind(id).run();
        await db.prepare('DELETE FROM events WHERE id = ?').bind(id).run();
        return jsonResponse({ ok: true });
      }

      if (path === '/api/admin/users' && request.method === 'GET') {
        const usersRes = await db
          .prepare(
            `SELECT u.*,
              CASE
                WHEN u.is_admin = 1 OR u.member_number = '1' THEN 1
                WHEN sa.is_paid IS NOT NULL THEN sa.is_paid
                WHEN (SELECT COUNT(*) FROM site_access sa2 WHERE sa2.user_id = u.id) = 0 THEN u.is_paid
                ELSE 0
              END AS is_paid,
              (SELECT COUNT(*) FROM posts p WHERE p.user_id = u.id) AS post_count,
              (SELECT COUNT(DISTINCT lesson_tab) FROM answers a WHERE a.user_id = u.id) AS lessons_done,
              (SELECT COUNT(DISTINCT module) FROM answers a WHERE a.user_id = u.id AND a.module != '') AS modules_done
             FROM users u
             LEFT JOIN site_access sa ON sa.user_id = u.id AND lower(sa.domain) = lower(?)
             ORDER BY CAST(u.member_number AS INTEGER) ASC, u.id ASC`
          )
          .bind(tenant.domain)
          .all();

        const postsCount = await db.prepare('SELECT COUNT(*) as cnt FROM posts').first();

        return jsonResponse({
          users: usersRes.results || [],
          total_posts: postsCount?.cnt || 0,
          open_reports: 0,
        });
      }

      if (path === '/api/admin/user-status' && request.method === 'POST') {
        const body = await request.json();
        const statusVal = String(body.status || 'Pending').trim();
        const isBan = statusVal.toLowerCase() === 'banned';

        if (isBan) {
          await db
            .prepare("UPDATE users SET status = 'Banned', banned = 1, auth_token = '' WHERE id = ? AND member_number != '1'")
            .bind(body.userId)
            .run();
        } else {
          await db
            .prepare('UPDATE users SET status = ?, banned = 0 WHERE id = ?')
            .bind(statusVal, body.userId)
            .run();
        }
        return jsonResponse({ ok: true });
      }

      if (path === '/api/admin/user-paid' && request.method === 'POST') {
        const body = await request.json();
        const paidVal = body.is_paid ? 1 : 0;
        await db
          .prepare(
            `INSERT INTO site_access (user_id, domain, is_paid, updated_at)
             VALUES (?, ?, ?, datetime('now'))
             ON CONFLICT(user_id, domain) DO UPDATE SET is_paid = excluded.is_paid, updated_at = excluded.updated_at`
          )
          .bind(body.userId, tenant.domain, paidVal)
          .run();
        return jsonResponse({ ok: true });
      }

      if (path === '/api/admin/user-admin' && request.method === 'POST') {
        const body = await request.json();
        const makeAdmin = body.is_admin ? 1 : 0;
        if (makeAdmin) {
          await db.prepare('UPDATE users SET is_admin = 1, is_paid = 1 WHERE id = ?').bind(body.userId).run();
          await db
            .prepare(
              `INSERT INTO site_access (user_id, domain, is_paid, updated_at)
               VALUES (?, ?, 1, datetime('now'))
               ON CONFLICT(user_id, domain) DO UPDATE SET is_paid = 1, updated_at = excluded.updated_at`
            )
            .bind(body.userId, tenant.domain)
            .run();
        } else {
          await db.prepare('UPDATE users SET is_admin = 0 WHERE id = ?').bind(body.userId).run();
        }
        return jsonResponse({ ok: true });
      }

      if (path === '/api/admin/reset-password' && request.method === 'POST') {
        const body = await request.json();
        const target = await db.prepare('SELECT email FROM users WHERE id = ?').bind(body.userId).first();
        if (!target) return jsonResponse({ error: 'User not found' }, 404);
        await db.prepare('UPDATE users SET password = ? WHERE id = ?').bind(target.email, body.userId).run();
        return jsonResponse({ ok: true });
      }

      if (path === '/api/admin/sync-members' && request.method === 'POST') {
        if (!tenant.apps_script_url || !tenant.ams_sheet_url) {
          return jsonResponse({ error: 'Apps Script URL or AMS Sheet URL is missing.' }, 400);
        }

        const usersRes = await db
          .prepare(
            `SELECT u.member_number, u.name, u.email, u.status,
              CASE
                WHEN u.is_admin = 1 OR u.member_number = '1' THEN 1
                WHEN sa.is_paid IS NOT NULL THEN sa.is_paid
                WHEN (SELECT COUNT(*) FROM site_access sa2 WHERE sa2.user_id = u.id) = 0 THEN u.is_paid
                ELSE 0
              END AS is_paid,
              u.is_admin, u.session_count, u.click_count, u.created_at, u.last_seen,
              (SELECT COUNT(*) FROM posts p WHERE p.user_id = u.id) AS post_count,
              (SELECT COUNT(DISTINCT lesson_tab) FROM answers a WHERE a.user_id = u.id) AS lessons_done,
              (SELECT COUNT(DISTINCT module) FROM answers a WHERE a.user_id = u.id AND a.module != '') AS modules_done
             FROM users u
             LEFT JOIN site_access sa ON sa.user_id = u.id AND lower(sa.domain) = lower(?)
             ORDER BY CAST(u.member_number AS INTEGER) ASC, u.id ASC`
          )
          .bind(tenant.domain)
          .all();

        const scriptRes = await fetch(tenant.apps_script_url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            action: 'sync_members',
            sheetUrl: tenant.ams_sheet_url,
            sheetId: extractSheetId(tenant.ams_sheet_url),
            members: usersRes.results || [],
          }),
        });

        const rawText = await scriptRes.text();
        try {
          return jsonResponse(JSON.parse(rawText));
        } catch (_) {
          const titleMatch = rawText.match(/<title>(.*?)<\/title>/i);
          return jsonResponse(
            {
              error:
                'Google Apps Script returned HTML (' +
                (titleMatch ? titleMatch[1] : 'HTTP ' + scriptRes.status) +
                '). Check AMS_WEBHOOK_URL in Cloudflare Worker Variables.',
            },
            502
          );
        }
      }

      if (path === '/api/admin/settings' && request.method === 'POST') {
        const body = await request.json();
        const allowedKeys = [
          'site_name',
          'tagline',
          'hero_title',
          'hero_points',
          'assets_folder_url',
          'logo_url',
          'favicon_url',
          'primary_color',
          'accent_color',
          'bg_color',
          'support_email',
          'email_signing_name',
          'other_course_1_name',
          'other_course_1_url',
          'other_course_2_name',
          'other_course_2_url',
          'other_course_3_name',
          'other_course_3_url',
          'offer_1_enabled',
          'offer_1_title',
          'offer_1_subtitle',
          'offer_1_bullets',
          'offer_1_timer_mins',
          'offer_1_fast_price',
          'offer_1_fast_url',
          'offer_1_reg_price',
          'offer_1_reg_url',
          'offer_1_secret',
          'offer_2_enabled',
          'offer_2_title',
          'offer_2_subtitle',
          'offer_2_bullets',
          'offer_2_timer_mins',
          'offer_2_fast_price',
          'offer_2_fast_url',
          'offer_2_reg_price',
          'offer_2_reg_url',
          'offer_2_secret',
        ];

        for (const key of allowedKeys) {
          if (body[key] !== undefined) {
            await db
              .prepare(
                `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, datetime('now'))
                 ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
              )
              .bind(key, String(body[key]))
              .run();
          }
        }

        tenantCache.expiresAt = 0;

        if (tenant.apps_script_url) {
          ctx.waitUntil(
            fetch(tenant.apps_script_url, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                action: 'sync_settings',
                domain: tenant.domain,
                settings: body,
              }),
            }).catch(() => {})
          );
        }

        return jsonResponse({ ok: true });
      }

      return jsonResponse({ error: 'Not found' }, 404);
    } catch (err) {
      return jsonResponse({ error: err.message || 'Server error' }, 500);
    }
  },
};
