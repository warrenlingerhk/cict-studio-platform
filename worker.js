

// ============================================================================
// MULTI-TENANT SAAS CLOUDFLARE WORKER (worker.js)
// Routes requests by hostname via Master Tenants Sheet & binds D1 dynamically
// Includes per-domain site_access table for multi-course shared member logins
// Includes POST /api/auto-enroll (supports per-tenant slot secrets)
// Includes GET /api/me (returns real D1 created_at for server-verified timers)
// Supports 2 Offer Funnel Slots, Assets Folder URL, and 3 Other Course Links
// Member #1 = Owner/Admin (Paid), #2 = Reserved Admin (Paid), #101+ = Members
// ============================================================================

const MASTER_CSV_URL =
  'https://docs.google.com/spreadsheets/d/e/2PACX-1vTgotv2zBG-2uYmMPtCyXUP1z6TtgJ1Cg6WxocccVq29lbixrkiGvpkVawVtxz-_-I-OZHIJNHN58el/pub?gid=0&single=true&output=csv';

const AUTO_ENROLL_SECRET = 'legacycp-studio-enroll-2026';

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

  const accessRows = await db
    .prepare('SELECT domain, is_paid FROM site_access WHERE user_id = ?')
    .bind(user.id)
    .all();
  const rows = accessRows.results || [];
  const match = rows.find((r) => String(r.domain || '').toLowerCase() === String(domain || '').toLowerCase());

  if (match) {
    return Number(match.is_paid) === 1 ? 1 : 0;
  }

  // Legacy migration: if user has no site_access rows yet and was already paid, preserve access on this site
  if (rows.length === 0 && Number(user.is_paid) === 1) {
    await db
      .prepare(
        `INSERT INTO site_access (user_id, domain, is_paid, updated_at)
         VALUES (?, ?, 1, datetime('now'))
         ON CONFLICT(user_id, domain) DO NOTHING`
      )
      .bind(user.id, domain)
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
      `CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value TEXT,
        updated_at TEXT DEFAULT (datetime('now'))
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
    'ALTER TABLE users ADD COLUMN is_admin INTEGER DEFAULT 0',
    'ALTER TABLE users ADD COLUMN is_paid INTEGER DEFAULT 0',
    'ALTER TABLE users ADD COLUMN google_verified INTEGER DEFAULT 0',
    'ALTER TABLE users ADD COLUMN auth_token TEXT',
    'ALTER TABLE users ADD COLUMN session_count INTEGER DEFAULT 0',
    'ALTER TABLE users ADD COLUMN click_count INTEGER DEFAULT 0',
    'ALTER TABLE users ADD COLUMN last_active_at TEXT',
    'ALTER TABLE users ADD COLUMN last_seen TEXT',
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
  return await db.prepare('SELECT * FROM users WHERE auth_token = ?').bind(token).first();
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
       LEFT JOIN site_access sa ON sa.user_id = u.id AND sa.domain = ?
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

      // 1. GET /api/config (Includes Assets Folder URL, Other Course Links, & Offer Funnel Slots)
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
          // Other Course Links (up to 3 additional courses, 4 total)
          other_course_1_name: dbSettings.other_course_1_name || '',
          other_course_1_url: dbSettings.other_course_1_url || '',
          other_course_2_name: dbSettings.other_course_2_name || '',
          other_course_2_url: dbSettings.other_course_2_url || '',
          other_course_3_name: dbSettings.other_course_3_name || '',
          other_course_3_url: dbSettings.other_course_3_url || '',
          // Offer Slot 1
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
          // Offer Slot 2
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

      // 1b. GET /api/me (Returns authenticated member profile + per-domain is_paid)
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
