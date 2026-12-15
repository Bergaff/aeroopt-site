/**
 * AeroOpt License Server — Cloudflare Worker
 * ===========================================
 *
 * Единственный источник истины по лицензиям — D1 (база Cloudflare).
 * Публичного licenses.json больше НЕТ: ключи не лежат в открытом Git,
 * десктоп-приложение ходит сюда по HTTPS.
 *
 * Endpoints (все POST, JSON):
 *   POST /v1/activate        — активация ключа на машине (привязка HWID)
 *   POST /v1/heartbeat       — периодическая проверка (раз в ~30 дней)
 *   POST /v1/deactivate      — отвязка машины (из приложения или кабинета)
 *   POST /v1/run_token       — короткоживущий токен на запуск расчёта
 *   POST /v1/check_update    — последняя версия приложения
 *   POST /v1/account_info    — read-only данные для личного кабинета
 *   POST /v1/stripe_webhook  — Stripe: оплата → ключ автоматически в БД
 *   GET  /v1/admin/list      — список лицензий            (X-Admin-Token)
 *   GET  /v1/admin/inspect   — детали по ключу            (X-Admin-Token)
 *   POST /v1/admin/issue     — выдать ключ                (X-Admin-Token)
 *   POST /v1/admin/revoke    — отозвать ключ              (X-Admin-Token)
 *   POST /v1/admin/restore   — снять отзыв                (X-Admin-Token)
 *   POST /v1/admin/set_note  — примечание                 (X-Admin-Token)
 *   GET  /healthz            — пинг
 *
 * POST /v1/trial, GET /v1/plans, GET и POST /v1/admin/dashboard.
 * Ed25519 по каноническому JSON. На период миграции старых клиентов
 * можно оставить LICENSE_HMAC_KEY. Закрытый ключ Ed25519 хранится в Worker.
 *
 * Схема БД — schema.sql (новая база) и migrate_2026.sql (боевая база).
 */

import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

import { Buffer } from 'node:buffer';

// =====================================================================
// Константы
// =====================================================================

// Срок подписки по продуктам (для покупок и trial). null = бессрочно.
const PRODUCTS = {
    personal_monthly: { default_machines: 2, months: 1, cents: 500,
        features: ['basic', 'sweep', 'optimization'] },
    personal_annual: { default_machines: 2, months: 12, cents: 4900,
        features: ['basic', 'sweep', 'optimization'] },
    personal: { default_machines: 2, duration_days: null, cents: 9900,
               features: ['basic', 'sweep', 'optimization'] },
    pro:      { default_machines: 3, duration_days: null, cents: 29900,
               features: ['basic', 'sweep', 'optimization', 'rans', 'gpu'] },
    edu:      { default_machines: 1, duration_days: null,
               features: ['basic', 'sweep', 'optimization', 'rans'] },
    trial:    { default_machines: 1, duration_days: 14,
               features: ['basic', 'sweep', 'optimization', 'rans', 'gpu'] },
};

const GRACE_DAYS = 7;          // дни после истечения, когда приложение ещё работает
const OFFLINE_DAYS = 60;       // столько дней разрешено работать без сети
const RUN_TOKEN_TTL = 300;     // 5 минут

const DAY = 86400;

// CORS: приложение (AeroOpt.exe) шлёт запросы без Origin — для него
// проверки нет. Браузерные запросы (админка/кабинет) — со списком доменов.
const ALLOWED_ORIGINS = [
    'https://aeroopt.app',
    'https://www.aeroopt.app',
    'https://bergaff.github.io',
    'https://aeroopt-site.pages.dev',
    'https://arena-01a07108-su2-app.aeroopt-site.pages.dev',
    'http://localhost:8000',
    'http://localhost:8080',
    'http://localhost:8788',
    'http://127.0.0.1:8000',
    'http://127.0.0.1:8080',
    'http://127.0.0.1:8788',
];

function corsHeadersFor(request) {
    const origin = request.headers.get('Origin') || '';
    const allowed = ALLOWED_ORIGINS.includes(origin);
    return {
        ...(allowed ? { 'Access-Control-Allow-Origin': origin } : {}),
        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type, X-AeroOpt-Client, X-Admin-Token',
        'Access-Control-Max-Age': '86400',
        'Vary': 'Origin',
    };
}

// =====================================================================
// Ответы
// =====================================================================

const json = (data, status = 200, extraHeaders = {}) =>
    new Response(JSON.stringify(data), {
        status,
        headers: {
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': 'no-store',
            ...extraHeaders,
        },
    });

const err = (code, message, status = 400) =>
    json({ ok: false, code, message, server_ts: Math.floor(Date.now() / 1000) }, status);

const ok = (data) =>
    json({ ok: true, server_ts: Math.floor(Date.now() / 1000), ...data });

// =====================================================================
// Криптография
// =====================================================================

// Канонический JSON: ключи объектов отсортированы, без пробелов,
// массивы в исходном порядке. Только такие типы: null/bool/число/строка/
// массив/объект — ровно то, что кладётся в подпись.
function canonical(v) {
    if (v === null || typeof v !== 'object') return JSON.stringify(v);
    if (Array.isArray(v)) return '[' + v.map(canonical).join(',') + ']';
    const keys = Object.keys(v).sort();
    return '{' + keys.map((k) => JSON.stringify(k) + ':' + canonical(v[k])).join(',') + '}';
}

function hmacHex(secret, msg) {
    return createHmac('sha256', String(secret || '')).update(msg, 'utf8').digest('hex');
}

// Поля, которые подписываются в ответе активации/heartbeat.
// ВАЖНО: тот же белый список и та же сортировка — в license_checker.py.
const SIGNED_FIELDS = [
    'status', 'license_key', 'hwid', 'product', 'plan',
    'expires_at', 'grace_until', 'offline_until',
    'hwid_count', 'hwid_max', 'features', 'token', 'server_ts',
];

async function signLicensePayload(extra, sign) {
    const payload = { server_ts: Math.floor(Date.now() / 1000) };
    for (const f of SIGNED_FIELDS) {
        if (extra[f] !== undefined) payload[f] = extra[f];
    }
    const signature = await sign(payload);
    return { payload, signature };
}

async function sha256Hex(s) {
    const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
    return Array.from(new Uint8Array(buf))
        .map((b) => b.toString(16).padStart(2, '0')).join('');
}

function genLicenseKey() {
    const blocks = 4;
    const blockLen = 4;
    const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // без 0/O/1/I
    let out = 'AERO';
    const rnd = randomBytes(blocks * blockLen);
    for (let b = 0; b < blocks; b++) {
        out += '-';
        for (let i = 0; i < blockLen; i++) out += chars[rnd[b * blockLen + i] % chars.length];
    }
    return out;
}

function toUnix(v) {
    if (v == null || v === '') return null;
    if (typeof v === 'number' && Number.isFinite(v)) {
        return v > 1e12 ? Math.floor(v / 1000) : Math.floor(v);
    }
    const str = String(v).trim();
    if (/^\d+$/.test(str)) {
        const n = parseInt(str, 10);
        return n > 1e12 ? Math.floor(n / 1000) : n;
    }
    const t = Date.parse(str.includes('T') ? str : str.replace(' ', 'T') + 'Z');
    return Number.isFinite(t) ? Math.floor(t / 1000) : null;
}

function featuresForPlan(plan) {
    return (PRODUCTS[plan] || PRODUCTS.personal).features;
}

// Статус лицензии по сроку: active | grace | expired
function licenseTimeStatus(expiresAt, now, plan) {
    if (!expiresAt) return 'active'; // бессрочная
    if (expiresAt > now) return 'active';
    if (plan !== 'trial' && expiresAt + GRACE_DAYS * DAY > now) return 'grace';
    return 'expired';
}

// =====================================================================
// D1 helpers (совместимы со старой и новой схемой activations)
// =====================================================================

// SQLite retains the original NOT NULL and CHECK constraints after ALTER TABLE.
// Keep writes inside the caller's D1 batch, including the payment/device guard.
let licenseSchema;
function insertLicense(env, {key, plan, machines, email=null, expires, note=null}, guard='', args=[]) {
    const {columns, constrained} = licenseSchema;
    const base = PRODUCTS[plan].months ? 'personal' : plan;
    const fields = {
        license_key:key, plan:constrained ? base : plan, billing_plan:plan,
        max_machines:machines, customer_email:email, email:email ?? '',
        expires_at:expires, features:JSON.stringify(PRODUCTS[plan].features), note:note ?? ''
    };
    if (columns.has('issued_at')) fields.issued_at = Math.floor(Date.now()/1000);
    if (columns.has('product')) fields.product = base;
    if (columns.has('max_hwid_count')) fields.max_hwid_count = machines;
    const names = Object.keys(fields);
    return env.DB.prepare(`INSERT INTO licenses (${names.join(',')},created_at,updated_at)
        SELECT ${names.map(()=>'?').join(',')},datetime('now'),datetime('now') ${guard}`)
        .bind(...Object.values(fields), ...args);
}

function issueError(error) {
    // Do not expose SQL, customer data, or keys in admin messages.
    const msg = String(error.message);
    const column = /NOT NULL constraint failed: licenses\.([a-z0-9_]+)/i.exec(msg);
    if (column) return err('db_required', 'D1 требует поле licenses.'+column[1], 500);
    if (/CHECK constraint/i.test(msg)) return err('db_check','D1 отклонила данные по условию CHECK. Проверьте схему licenses.',500);
    if (/UNIQUE constraint/i.test(msg)) return err('db_unique','D1 требует уникальное значение. Проверьте список лицензий.',409);
    const code = /\b(SQLITE_[A-Z_]+|D1_[A-Z_]+)\b/.exec(msg)?.[1] || 'DB_ERROR';
    return err('db_error', 'Ошибка записи лицензии в D1 ('+code+'). Проверьте журнал Worker.',500);
}

async function getLicense(env, key) {
    // Каноническая схема: plan / max_machines. Поля product / max_hwid_count
    // оставлены в JS-нормализаторах (licensePlan/licenseMaxMachines) на случай
    // совсем старых баз, но в SQL их не запрашиваем — D1 падает на
    // несуществующих колонках.
    return env.DB.prepare(
        'SELECT license_key, COALESCE(billing_plan,plan) AS plan, max_machines, customer_email, email, note, ' +
        'expires_at, revoked_at, revoked_reason, created_at, features ' +
        'FROM licenses WHERE license_key = ?'
    ).bind(key).first();
}

function licenseMaxMachines(row) {
    return row.max_machines ?? row.max_hwid_count ?? 2;
}
function licensePlan(row) {
    return row.plan || row.product || 'personal';
}
function licenseExpires(row) {
    return toUnix(row.expires_at);
}
function licenseFeatures(row) {
    if (row.features) {
        try {
            const f = JSON.parse(row.features);
            if (Array.isArray(f) && f.length) return f;
        } catch { /* битый JSON — дефолт по плану */ }
    }
    return featuresForPlan(licensePlan(row));
}

// Активные привязки (revoked_at в новой схеме, is_active=0 в старой).
async function getActiveActivations(env, key) {
    const r = await env.DB.prepare(
        'SELECT hwid, hostname, os, app_version, first_seen, last_seen ' +
        'FROM activations WHERE license_key = ? AND revoked_at IS NULL AND is_active = 1 ' +
        'ORDER BY last_seen DESC'
    ).bind(key).all();
    return r.results;
}

async function getActivation(env, key, hwid) {
    const row = await env.DB.prepare(
        'SELECT hwid, hostname, os, app_version, first_seen, last_seen, last_token, ' +
        'is_active, revoked_at FROM activations WHERE license_key = ? AND hwid = ?'
    ).bind(key, hwid).first();
    if (!row) return null;
    return { ...row, active: !row.revoked_at && row.is_active !== 0 };
}

async function deactivateActivation(env, key, hwid) {
    const now = Math.floor(Date.now() / 1000);
    try {
        const r = await env.DB.prepare(
            "UPDATE activations SET revoked_at = datetime('now'), is_active = 0, last_seen = ? " +
            'WHERE license_key = ? AND hwid = ? AND revoked_at IS NULL'
        ).bind(now, key, hwid).run();
        return r.meta.changes > 0;
    } catch {
        const r = await env.DB.prepare(
            'UPDATE activations SET is_active = 0, last_seen = ? ' +
            'WHERE license_key = ? AND hwid = ? AND is_active = 1'
        ).bind(now, key, hwid).run();
        return r.meta.changes > 0;
    }
}

// =====================================================================
// Клиентские эндпоинты
// =====================================================================

/**
 * POST /v1/activate
 * body: { license_key, hwid, hostname, os, app_version }
 * → { status, token, product, expires_at, grace_until, hwid_count, hwid_max, features, signature }
 */
async function handleActivate(req, env) {
    const body = await req.json().catch(() => null);
    if (!body) return err('bad_request', 'JSON body required');
    const { license_key, hwid, hostname, os, app_version } = body;
    if (!license_key || !hwid) return err('bad_request', 'license_key and hwid required');
    if (typeof hwid !== 'string' || hwid.length < 16 || hwid.length > 256) {
        return err('bad_request', 'hwid has invalid format');
    }
    const key = String(license_key).trim().toUpperCase();
    const now = Math.floor(Date.now() / 1000);

    const license = await getLicense(env, key);
    if (!license) return err('invalid_key', 'License key not found', 404);
    if (license.revoked_at) {
        return err('revoked', 'License revoked. Contact support@aeroopt.app', 403);
    }

    const expiresAt = licenseExpires(license);
    const timeStatus = licenseTimeStatus(expiresAt, now, licensePlan(license));
    if (timeStatus === 'expired') {
        return err('expired', 'License expired. Renew at https://aeroopt.app', 403);
    }

    const plan = licensePlan(license);
    if (plan==='trial') {
        const bound = await env.DB.prepare('SELECT device FROM trials WHERE license_key=?').bind(key).first();
        if (bound && bound.device !== await sha256Hex(hwid)) return err('trial_device','Trial bound to device',403);
    }
    const maxMachines = licenseMaxMachines(license);
    const features = licenseFeatures(license);

    // D1 batch is one transaction. Recheck capacity inside each write,
    // including reactivation of a previously released device.
    const token = randomBytes(32).toString('hex');
    const capacity = `EXISTS (SELECT 1 FROM licenses l
        WHERE l.license_key = ? AND l.revoked_at IS NULL AND
        (SELECT COUNT(*) FROM activations a WHERE a.license_key = l.license_key
         AND a.is_active = 1 AND a.revoked_at IS NULL) < l.max_machines)`;
    const [updated, inserted, count] = await env.DB.batch([
        env.DB.prepare(`UPDATE activations SET last_seen=?, last_token=?, last_token_ts=?,
            hostname=COALESCE(?,hostname), os=COALESCE(?,os), app_version=COALESCE(?,app_version),
            revoked_at=NULL, is_active=1
            WHERE license_key=? AND hwid=? AND
            ((is_active=1 AND revoked_at IS NULL AND EXISTS
               (SELECT 1 FROM licenses WHERE license_key=? AND revoked_at IS NULL))
             OR ${capacity})`).bind(now, token, now, hostname || null, os || null,
                app_version || null, key, hwid, key, key),
        env.DB.prepare(`INSERT INTO activations
            (license_key, hwid, hostname, os, app_version, first_seen, last_seen,
             last_token, last_token_ts, is_active)
            SELECT ?,?,?,?,?,?,?,?,?,1 WHERE ${capacity}
            AND NOT EXISTS (SELECT 1 FROM activations WHERE license_key=? AND hwid=?)`)
            .bind(key, hwid, hostname || null, os || null, app_version || null,
                  now, now, token, now, key, key, hwid),
        env.DB.prepare(`SELECT COUNT(*) AS n FROM activations
            WHERE license_key=? AND is_active=1 AND revoked_at IS NULL`).bind(key),
    ]);
    if (!(updated.meta.changes || inserted.meta.changes)) {
        const current = await getLicense(env, key);
        if (!current || current.revoked_at) return err('revoked', 'License revoked', 403);
        return err('hwid_limit',
            `Max ${maxMachines} machines. Deactivate old machine at https://aeroopt.app/account`, 403);
    }

    await logHeartbeat(env, key, hwid, app_version);

    const { payload, signature } = await signLicensePayload({
        status: timeStatus,
        license_key: key,
        hwid,
        product: plan,
        plan,
        expires_at: expiresAt,
        grace_until: expiresAt ? expiresAt + (licensePlan(license) === 'trial' ? 0 : GRACE_DAYS * DAY) : null,
        offline_until: now + OFFLINE_DAYS * DAY,
        hwid_count: count.results[0].n,
        hwid_max: maxMachines,
        features,
        token,
    }, env.sign);

    return ok({ ...payload, signature });
}

/**
 * POST /v1/heartbeat
 * body: { license_key, hwid, token?, app_version? }
 * → тот же формат, что и activate (новый token + статус)
 */
async function handleHeartbeat(req, env) {
    const body = await req.json().catch(() => null);
    if (!body) return err('bad_request', 'JSON body required');
    const { license_key, hwid, token, app_version } = body;
    if (!license_key || !hwid) return err('bad_request', 'license_key and hwid required');
    const key = String(license_key).trim().toUpperCase();
    const now = Math.floor(Date.now() / 1000);

    const license = await getLicense(env, key);
    if (!license) return err('invalid_key', 'License key not found', 404);
    if (license.revoked_at) {
        return err('revoked', 'License revoked. Contact support@aeroopt.app', 403);
    }

    const activation = await getActivation(env, key, hwid);
    if (!activation) {
        return err('not_bound', 'This machine is not activated. Activate first.', 404);
    }
    if (!activation.active) {
        return err('deactivated', 'This machine was deactivated', 403);
    }

    // Older desktop clients omit the token on startup.
    if (token && token !== activation.last_token) {
        return err('bad_token', 'Invalid token', 403);
    }

    const expiresAt = licenseExpires(license);
    const timeStatus = licenseTimeStatus(expiresAt, now, licensePlan(license));
    if (timeStatus === 'expired') {
        return err('expired', 'License expired. Renew at https://aeroopt.app', 403);
    }

    const newToken = randomBytes(32).toString('hex');
    const update = await env.DB.prepare(`UPDATE activations SET last_seen=?, last_token=?,
        last_token_ts=?, app_version=COALESCE(?,app_version)
        WHERE license_key=? AND hwid=? AND is_active=1 AND revoked_at IS NULL
          AND last_token IS ? AND EXISTS
          (SELECT 1 FROM licenses WHERE license_key=? AND revoked_at IS NULL)`)
        .bind(now, newToken, now, app_version || null, key, hwid, activation.last_token, key).run();
    if (!update.meta.changes) return err('bad_token', 'Activation changed. Refresh license.', 403);

    await logHeartbeat(env, key, hwid, app_version);

    const active = await getActiveActivations(env, key);
    const { payload, signature } = await signLicensePayload({
        status: timeStatus,
        license_key: key,
        hwid,
        product: licensePlan(license),
        plan: licensePlan(license),
        expires_at: expiresAt,
        grace_until: expiresAt ? expiresAt + (licensePlan(license) === 'trial' ? 0 : GRACE_DAYS * DAY) : null,
        offline_until: now + OFFLINE_DAYS * DAY,
        hwid_count: active.length,
        hwid_max: licenseMaxMachines(license),
        features: licenseFeatures(license),
        token: newToken,
    }, env.sign);

    return ok({ ...payload, signature });
}

async function logHeartbeat(env, key, hwid, appVersion) {
    await env.DB.prepare(
        'INSERT INTO heartbeats (license_key, hwid, ts, runs_count, app_version) ' +
        'VALUES (?, ?, ?, 0, ?)'
    ).bind(key, hwid, Math.floor(Date.now() / 1000), appVersion || null)
     .run().catch(() => { /* таблица может отсутствовать — не критично */ });
}

/**
 * POST /v1/deactivate
 * body: { license_key, hwid, token? }
 * Отвязка машины: вызывается и из приложения (меню «Отвязать»),
 * и из личного кабинета на сайте (там токена нет — это ок,
 * связка license_key+hwid и есть секрет владельца).
 */
async function handleDeactivate(req, env) {
    const body = await req.json().catch(() => null);
    if (!body) return err('bad_request', 'JSON body required');
    const { license_key, hwid, token } = body;
    if (!license_key || !hwid) return err('bad_request', 'license_key and hwid required');
    const key = String(license_key).trim().toUpperCase();

    const done = await deactivateActivation(env, key, hwid);
    if (!done) return err('not_found', 'No active binding for this machine', 404);

    if (token) {
        const tokenHash = await sha256Hex(token);
        await env.DB.prepare(
            'INSERT OR IGNORE INTO revoked_tokens (token_hash, license_key, revoked_at) ' +
            'VALUES (?, ?, ?)'
        ).bind(tokenHash, key, Math.floor(Date.now() / 1000)).run().catch(() => {});
    }
    const payload = {deactivated: true, license_key: key, hwid, server_ts: Math.floor(Date.now()/1000)};
    return ok({...payload, signature: await env.sign(payload)});
}

/**
 * POST /v1/run_token
 * body: { license_key, hwid, token }
 * Короткоживущий токен на запуск расчёта (TTL 5 минут).
 */
async function handleRunToken(req, env) {
    const body = await req.json().catch(() => null);
    if (!body) return err('bad_request', 'JSON body required');
    const { license_key, hwid, token } = body;
    if (!license_key || !hwid || !token) {
        return err('bad_request', 'license_key, hwid, token required');
    }
    const key = String(license_key).trim().toUpperCase();
    const now = Math.floor(Date.now() / 1000);

    const license = await getLicense(env, key);
    if (!license) return err('invalid_key', 'License key not found', 404);
    if (license.revoked_at) return err('revoked', 'License revoked', 403);
    const expiresAt = licenseExpires(license);
    if (licenseTimeStatus(expiresAt, now, licensePlan(license)) === 'expired') {
        return err('expired', 'License expired', 403);
    }

    const activation = await getActivation(env, key, hwid);
    if (!activation || !activation.active) {
        return err('not_active', 'Activation not found or deactivated', 403);
    }
    let tokenOk = false;
    try {
        tokenOk = typeof token === 'string' && /^[a-f0-9]{64}$/.test(token) && activation.last_token &&
            timingSafeEqual(Buffer.from(activation.last_token, 'hex'),
                            Buffer.from(token, 'hex'));
    } catch { tokenOk = false; }
    if (!tokenOk) return err('bad_token', 'Invalid token', 403);

    const seen = await env.DB.prepare(`UPDATE activations SET last_seen=?
        WHERE license_key=? AND hwid=? AND is_active=1 AND revoked_at IS NULL AND last_token=?
        AND EXISTS (SELECT 1 FROM licenses WHERE license_key=? AND revoked_at IS NULL)`)
        .bind(now,key,hwid,token,key).run();
    if (!seen.meta.changes) return err('not_active','Check activation',403);
    const runToken = randomBytes(24).toString('hex');
    const payload = {
        run_token: runToken,
        ttl_seconds: RUN_TOKEN_TTL,
        license_key: key,
        hwid,
        server_ts: now,
    };
    const signature = await env.sign(payload);
    return ok({ ...payload, signature });
}

/**
 * POST /v1/check_update
 */
async function handleCheckUpdate(req) {
    const body = await req.json().catch(() => {});
    const current = body?.current_version || '0.0.0';
    return ok({
        current_version: current,
        latest_version: '4.1.0',
        force_update: false,
        changelog: [
            '4.1.0: активация лицензии через сервер Cloudflare (ключи больше не публикуются)',
            '4.1.0: гибридный CPU+GPU режим',
            '4.1.0: плоскость симметрии (ускорение ~1.8x)',
            '4.1.0: RANS SST (Menter k-omega)',
            '4.1.0: mesh partition для многоядерных расчётов',
        ],
    });
}

/**
 * POST /v1/account_info — личный кабинет (достаточно знать license_key)
 */
async function handleAccountInfo(req, env) {
    const body = await req.json().catch(() => null);
    if (!body?.license_key) return err('bad_request', 'license_key required');
    const key = String(body.license_key).trim().toUpperCase();

    const license = await getLicense(env, key);
    if (!license) return err('not_found', 'License not found', 404);

    const activations = await getActiveActivations(env, key);
    const heartbeats = await env.DB.prepare(
        'SELECT ts, app_version FROM heartbeats WHERE license_key = ? ' +
        'ORDER BY ts DESC LIMIT 50'
    ).bind(key).all().catch(() => ({ results: [] }));

    return ok({
        license: {
            key: license.license_key,
            email: license.customer_email || license.email || '',
            product: licensePlan(license),
            expires_at: licenseExpires(license),
            hwid_max: licenseMaxMachines(license),
            revoked: !!license.revoked_at,
            note: '',
            features: licenseFeatures(license),
        },
        activations: activations.map((a) => ({
            hwid: a.hwid,
            hostname: a.hostname || '',
            os: a.os || '',
            app_version: a.app_version || '',
            first_seen: toUnix(a.first_seen) ?? a.first_seen,
            last_seen: toUnix(a.last_seen) ?? a.last_seen,
            is_active: true,
        })),
        heartbeats: (heartbeats.results || []).map((h) => ({
            ts: toUnix(h.ts) ?? h.ts,
            app_version: h.app_version,
            runs_count: 0,
        })),
    });
}

// =====================================================================
// Stripe: оплата → автоматическая выдача ключа в D1
// =====================================================================

/**
 * POST /v1/stripe_webhook
 *
 * Настройка в Stripe Dashboard:
 *   Developers → Webhooks → Add endpoint:
 *     URL:           https://<воркер>.workers.dev/v1/stripe_webhook
 *     Events: checkout.session.completed, checkout.session.async_payment_succeeded
 *   На Checkout Session укажите metadata.product = personal, pro, personal_monthly или personal_annual.
 * Секрет подписи (whsec_...) → wrangler secret put STRIPE_WEBHOOK_SECRET
 */
async function handleStripeWebhook(req, env) {
    const sigHeader = req.headers.get('stripe-signature');
    if (!sigHeader) return err('bad_sig', 'Missing stripe-signature', 400);
    const bodyText = await req.text();

    const webhookSecret = env.STRIPE_WEBHOOK_SECRET;
    if (!webhookSecret) {
        return err('misconfigured', 'STRIPE_WEBHOOK_SECRET not set', 500);
    }

    let eventTs = null;
    const signatures = [];
    for (const part of sigHeader.split(',')) {
        const [k, v] = part.trim().split('=');
        if (k === 't') eventTs = v;
        if (k === 'v1' && /^[a-f0-9]{64}$/i.test(v)) signatures.push(v);
    }
    if (!/^\d+$/.test(eventTs) || !signatures.length) return err('bad_sig', 'Invalid stripe-signature', 400);

    const expected = createHmac('sha256', webhookSecret)
        .update(`${eventTs}.${bodyText}`, 'utf8').digest('hex');
    const sigOk = signatures.some(sig =>
        timingSafeEqual(Buffer.from(expected, 'hex'), Buffer.from(sig, 'hex')));
    if (!sigOk) return err('bad_sig', 'Stripe signature verification failed', 400);

    const age = Math.floor(Date.now() / 1000) - parseInt(eventTs, 10);
    if (age > 300 || age < -300) return err('stale', 'Webhook timestamp too old', 400);

    let event;
    try { event = JSON.parse(bodyText); } catch {
        return err('bad_json', 'Cannot parse Stripe payload', 400);
    }

    if (!event?.id || !event.type) return err('bad_request', 'Missing event identity');
    const session = event.data?.object;
    const checkout = ['checkout.session.completed', 'checkout.session.async_payment_succeeded']
        .includes(event.type);
    const now = Math.floor(Date.now() / 1000);
    if (event.type==='invoice.paid' && session) return subscriptionInvoice(event,env,now);
    if (checkout && session?.mode==='subscription') return ok({ignored:true});
    const record = env.DB.prepare(`INSERT INTO stripe_events
        (event_id,event_type,payload,processed_at,license_key) VALUES (?,?,?,?,?)
        ON CONFLICT(event_id) DO NOTHING`);
    // Store only the identifiers required for reconciliation.
    const summary = JSON.stringify({object_id: session?.id, payment_status: session?.payment_status});
    if (!checkout || session?.payment_status !== 'paid') {
        await record.bind(event.id, event.type, summary, now, null).run();
        return ok({ignored: true});
    }
    const email = session.customer_details?.email || session.customer_email;
    const plan = String(session.metadata?.product || session.metadata?.plan || '').toLowerCase();
    if (!session.id || !email || !Object.hasOwn(PRODUCTS, plan)) {
        return err('bad_request', 'Check checkout session, email and product');
    }
    const spec = PRODUCTS[plan];
    const key = genLicenseKey();
    if (!spec.cents || session.currency !== 'usd' || session.amount_total !== spec.cents ||
        session.mode !== 'payment') return err('bad_request', 'Check price and payment mode');
    const expires = planEnd(spec, now);
    const entry = (await catalog(env)).find(p=>p.plan===plan);
    if (!entry.enabled && !await env.DB.prepare('SELECT 1 FROM stripe_orders WHERE session_id=?').bind(session.id).first())
        return err('disabled','Check catalog',503);
    const note = 'stripe:' + session.id;
    const mail = Boolean(env.RESEND_API_KEY && env.RESEND_FROM);
    // Deduplicate by Checkout Session as well as event. A legacy issuance
    // may only have its old event or the stripe: note on the license.
    const [, issued, , state] = await env.DB.batch([
        env.DB.prepare(`INSERT INTO stripe_orders(session_id,event_id,license_key,mail_pending)
            SELECT ?,?,?,? WHERE NOT EXISTS (SELECT 1 FROM stripe_events WHERE event_id=?)
              AND NOT EXISTS (SELECT 1 FROM licenses WHERE note=?)
            ON CONFLICT DO NOTHING`).bind(session.id, event.id, key, mail ? 1 : 0, event.id, note),
        insertLicense(env, {key,plan,machines:entry.machines,email,expires,note},
            'WHERE EXISTS (SELECT 1 FROM stripe_orders WHERE session_id=? AND license_key=?)',[session.id,key]),
        env.DB.prepare(`INSERT INTO stripe_events(event_id,event_type,payload,processed_at,license_key)
            VALUES (?,?,?,?,(SELECT license_key FROM stripe_orders WHERE session_id=?))
            ON CONFLICT(event_id) DO NOTHING`).bind(event.id, event.type, summary, now, session.id),
        env.DB.prepare(`SELECT l.license_key, l.customer_email, COALESCE(l.billing_plan,l.plan) AS plan, l.max_machines, o.mail_pending
            FROM stripe_orders o JOIN licenses l ON l.license_key=o.license_key
            WHERE o.session_id=? AND l.revoked_at IS NULL`).bind(session.id),
        env.DB.prepare('INSERT OR IGNORE INTO receipts SELECT ?, license_key, ?, ? FROM stripe_orders WHERE session_id=?')
            .bind('checkout/'+session.id,session.amount_total,event.created || now,session.id),
    ]);
    const order = state.results[0];
    if (order?.mail_pending) {
        if (!mail) return err('mail_unavailable', 'Check mail configuration', 503);
        const response = await sendLicenseEmail(env, order.customer_email, order.license_key,
            order.plan, order.max_machines, 'checkout/' + session.id);
        if (!response.ok) return err('mail_unavailable', 'Retry delivery', 503);
        await env.DB.prepare('UPDATE stripe_orders SET mail_pending=0 WHERE session_id=?')
            .bind(session.id).run();
    }
    return ok(issued.meta.changes ? {processed: true} : {duplicate: true});
}

async function sendLicenseEmail(env, to, key, product, machines, idempotencyKey) {
    const productName = { personal_monthly: 'Personal Monthly', personal_annual: 'Personal Annual', personal: 'Personal Lifetime', pro: 'Pro Lifetime', edu: 'Student', trial: 'Trial' }[product] || product;
    return fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: {
            'Authorization': `Bearer ${env.RESEND_API_KEY}`,
            ...(idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {}),
            'Content-Type': 'application/json',
        },
        body: JSON.stringify({
            from: env.RESEND_FROM,
            to,
            subject: 'Ваш лицензионный ключ AeroOpt',
            text:
`Здравствуйте!

Спасибо за покупку AeroOpt (${productName}).

Ваш лицензионный ключ:

    ${key}

Как активировать:
1. Установите AeroOpt: https://aeroopt.app/#download
2. Запустите программу
3. Меню «Лицензия» → «Активировать ключ»
4. Введите ключ выше

Ключ привязывается к компьютеру (Hardware ID).
Доступно машин: ${machines}.
Перенести на другой компьютер: меню «Лицензия» → «Отвязать эту машину»,
или личный кабинет: https://aeroopt.app/account

Вопросы: support@aeroopt.app

С уважением,
Команда AeroOpt
`,
        }),
    });
}

// =====================================================================
// Admin
// =====================================================================

async function adminCheck(req, env) {
    const token = (req.headers.get('X-Admin-Token') || '').trim();
    if (!token) return { ok: false, error: err('no_admin_token', 'Missing X-Admin-Token', 401) };
    const expected = String(env.ADMIN_TOKEN || '').trim();
    if (!expected) return { ok: false, error: err('misconfigured', 'ADMIN_TOKEN not set', 500) };
    const a = Buffer.from(token, 'utf8');
    const b = Buffer.from(expected, 'utf8');
    if (a.length !== b.length) return { ok: false, error: err('bad_admin_token', 'Invalid admin token', 401) };
    let valid = false;
    try { valid = timingSafeEqual(a, b); } catch { valid = false; }
    if (!valid) return { ok: false, error: err('bad_admin_token', 'Invalid admin token', 401) };
    return { ok: true };
}

async function adminLog(env, action, licenseKey, ip, payload) {
    await env.DB.prepare(
        'INSERT INTO admin_audit_log (action, license_key, admin_ip, payload, ts) ' +
        'VALUES (?, ?, ?, ?, ?)'
    ).bind(action, licenseKey || null, ip || null,
           JSON.stringify(payload || {}), Math.floor(Date.now() / 1000))
     .run().catch((e) => console.error('adminLog failed:', e));
}

/**
 * POST /v1/admin/issue
 * body: { email, product, max_machines?, expires_in_days?, note? }
 * Это и есть «самостоятельная генерация ключей» на сайте —
 * ключ сразу попадает в D1, нигде в Git не светится.
 */
async function handleAdminIssue(req, env) {
    const auth = await adminCheck(req, env);
    if (!auth.ok) return auth.error;
    const body = await req.json().catch(() => null);
    if (!body) return err('bad_request', 'JSON body required');
    const { email, product, max_machines, expires_in_days, note } = body;
    if (!email || !product) return err('bad_request', 'email and product required');
    const plan = String(product).toLowerCase();
    const spec = Object.hasOwn(PRODUCTS, plan) && PRODUCTS[plan];
    if (!spec) return err('bad_product', `Unknown product: ${product}`);

    const ip = req.headers.get('CF-Connecting-IP') || '0.0.0.0';
    const licenseKey = genLicenseKey();
    const entry = (await catalog(env)).find(p=>p.plan===plan);
    if (!entry.enabled) return err('disabled','Plan disabled',403);
    const machines = max_machines ?? entry.machines;
    if (plan==='trial' && (machines!==1 || (expires_in_days!=null && expires_in_days!==14)))
        return err('bad_request','Trial is 14 days for one device');
    if (!Number.isSafeInteger(machines) || machines < 1 ||
        (expires_in_days != null && (!Number.isSafeInteger(expires_in_days) ||
         expires_in_days < 0 || expires_in_days > 2900000))) {
        return err('bad_request', 'Invalid machine count or duration');
    }
    if (spec.months && expires_in_days != null) return err('bad_request', 'Fixed calendar term');
    const now = Math.floor(Date.now() / 1000);
    const expiresAt = planEnd(spec, now, expires_in_days);
    try {
        await insertLicense(env, {key:licenseKey,plan,machines,email,expires:expiresAt,note}).run();
    } catch (e) {
        return issueError(e);
    }

    await adminLog(env, 'issue', licenseKey, ip,
        { email, product: plan, max_machines: machines, expires_at: expiresAt, note });

    let emailStatus = 'not_configured';
    if (env.RESEND_API_KEY && env.RESEND_FROM) {
        try {
            const r = await sendLicenseEmail(env, email, licenseKey, plan, machines);
            emailStatus = r.ok ? 'sent' : `failed: HTTP ${r.status}`;
        } catch (e) {
            emailStatus = `error: ${e.message}`;
        }
        await adminLog(env, 'send_email', licenseKey, ip, { to: email, status: emailStatus });
    }

    return ok({
        license_key: licenseKey,
        email,
        product: plan,
        max_machines: machines,
        max_hwid_count: machines,
        expires_at: expiresAt,
        features: spec.features,
        note: note || null,
        email_status: emailStatus,
    });
}

// Calendar anniversary in UTC, clamped to the last day of the target month.
export function planEnd(spec, now, days = spec.duration_days) {
    if (!spec.months) return days ? now + days * DAY : null;
    const date = new Date(now * 1000);
    const day = date.getUTCDate();
    date.setUTCMonth(date.getUTCMonth() + spec.months + 1, 0);
    date.setUTCDate(Math.min(day, date.getUTCDate()));
    return date.getTime() / 1000;
}

async function handleAdminRenew(req, env) {
    const auth = await adminCheck(req, env);
    if (!auth.ok) return auth.error;
    const body = await req.json().catch(() => null);
    const key = String(body?.license_key || '').trim().toUpperCase();
    if (!key || !Number.isSafeInteger(body.expected_expiry)) return err('bad_request', 'Key and expiry required');
    const row = await getLicense(env, key);
    const spec = row && PRODUCTS[licensePlan(row)];
    if (!spec?.months || row.revoked_at || !licenseExpires(row)) return err('bad_product', 'Cannot renew this key');
    if (await env.DB.prepare("SELECT 1 FROM stripe_orders WHERE license_key=? AND session_id LIKE 'subscription/%'").bind(key).first())
        return err('automatic','Managed by Stripe');
    const old = body.expected_expiry;
    if (old !== licenseExpires(row)) return err('conflict', 'Refresh license list', 409);
    const next = planEnd(spec, Math.max(old, Math.floor(Date.now()/1000)));
    const result = await env.DB.prepare(
        "UPDATE licenses SET expires_at=?, updated_at=datetime('now') WHERE license_key=? AND revoked_at IS NULL AND expires_at=?"
    ).bind(next, key, old).run();
    if (!result.meta.changes) return err('conflict', 'Refresh license list', 409);
    await adminLog(env, 'renew', key, req.headers.get('CF-Connecting-IP') || '0.0.0.0',
        {previous: old, expires_at: next});
    return ok({expires_at: next});
}

async function handleAdminRevoke(req, env) {
    const auth = await adminCheck(req, env);
    if (!auth.ok) return auth.error;
    const body = await req.json().catch(() => null);
    if (!body?.license_key) return err('bad_request', 'license_key required');
    const key = String(body.license_key).trim().toUpperCase();
    const reason = body.reason || null;
    const ip = req.headers.get('CF-Connecting-IP') || '0.0.0.0';

    const [result] = await env.DB.batch([
        env.DB.prepare(`UPDATE licenses SET revoked_at=datetime('now'), revoked_reason=?,
            updated_at=datetime('now') WHERE license_key=? AND revoked_at IS NULL`).bind(reason, key),
        env.DB.prepare(`UPDATE activations SET revoked_at=datetime('now'), is_active=0
            WHERE license_key=? AND revoked_at IS NULL`).bind(key),
    ]);
    if (!result.meta.changes) return err('not_found', 'License not found or already revoked', 404);
    await adminLog(env, 'revoke', key, ip, { reason });
    return ok({ revoked_at: new Date().toISOString(), reason });
}

async function handleAdminRestore(req, env) {
    const auth = await adminCheck(req, env);
    if (!auth.ok) return auth.error;
    const body = await req.json().catch(() => null);
    if (!body?.license_key) return err('bad_request', 'license_key required');
    const key = String(body.license_key).trim().toUpperCase();
    const ip = req.headers.get('CF-Connecting-IP') || '0.0.0.0';
    const result = await env.DB.prepare(
        "UPDATE licenses SET revoked_at = NULL, revoked_reason = NULL, " +
        "updated_at = datetime('now') WHERE license_key = ? AND revoked_at IS NOT NULL"
    ).bind(key).run();
    if (result.meta.changes === 0) return err('not_revoked', 'License is not revoked', 400);
    await adminLog(env, 'restore', key, ip, {});
    return ok({ license_key: key });
}

async function handleAdminSetNote(req, env) {
    const auth = await adminCheck(req, env);
    if (!auth.ok) return auth.error;
    const body = await req.json().catch(() => null);
    if (!body?.license_key) return err('bad_request', 'license_key required');
    const key = String(body.license_key).trim().toUpperCase();
    const ip = req.headers.get('CF-Connecting-IP') || '0.0.0.0';
    const result = await env.DB.prepare(
        "UPDATE licenses SET note = ?, updated_at = datetime('now') WHERE license_key = ?"
    ).bind(body.note || null, key).run();
    if (result.meta.changes === 0) return err('not_found', 'License key not found', 404);
    await adminLog(env, 'set_note', key, ip, { note: body.note || null });
    return ok({ license_key: key, note: body.note || null });
}

async function handleAdminList(req, env) {
    const auth = await adminCheck(req, env);
    if (!auth.ok) return auth.error;
    const url = new URL(req.url);
    const product = url.searchParams.get('product');
    const activeOnly = url.searchParams.get('active_only') === '1';
    const limit = Math.max(1, Math.min(parseInt(url.searchParams.get('limit'), 10) || 100, 500));
    const offset = parseInt(url.searchParams.get('offset') || '0', 10) || 0;

    let sql =
        'SELECT license_key, COALESCE(billing_plan,plan) AS plan, max_machines, customer_email, ' +
        'email, note, revoked_at, revoked_reason, expires_at, features, created_at, ' +
        "EXISTS(SELECT 1 FROM stripe_orders o WHERE o.license_key=licenses.license_key AND o.session_id LIKE 'subscription/%') AS automatic, " +
        '(SELECT COUNT(*) FROM activations a WHERE a.license_key=licenses.license_key ' +
        'AND a.revoked_at IS NULL AND a.is_active=1) AS active_machines FROM licenses WHERE 1=1';
    const args = [];
    if (product) { sql += ' AND COALESCE(billing_plan,plan) = ?'; args.push(product); }
    if (activeOnly) sql += ' AND revoked_at IS NULL';
    // created_at может быть NULL у старых ключей — подстраховываемся сортировкой
    // по rowid (порядок вставки) при этом NULL'ах.
    sql += ' ORDER BY COALESCE(created_at, \'\') DESC, rowid DESC LIMIT ? OFFSET ?';
    args.push(limit, offset);

    try {
        const rows = await env.DB.prepare(sql).bind(...args).all();
        const list = [];
        for (const r of rows.results || []) {
            list.push({
                license_key: r.license_key,
                email: r.customer_email || r.email || '',
                product: licensePlan(r),
                issued_at: toUnix(r.created_at),
                expires_at: toUnix(r.expires_at),
                max_machines: licenseMaxMachines(r),
                note: r.note,
                revoked_at: r.revoked_at,
                revoked_reason: r.revoked_reason,
                automatic: !!r.automatic,
                active_machines: r.active_machines,
                features: licenseFeatures(r),
                is_active: !r.revoked_at,
            });
        }
        return ok({ licenses: list, total: list.length, limit, offset });
    } catch (e) {
        return err('db_error', 'Request failed. Please retry.', 500);
    }
}

async function handleAdminInspect(req, env) {
    const auth = await adminCheck(req, env);
    if (!auth.ok) return auth.error;
    const url = new URL(req.url);
    const key = url.searchParams.get('license_key');
    if (!key) return err('bad_request', 'license_key query param required');
    const norm = String(key).trim().toUpperCase();

    const row = await getLicense(env, norm);
    if (!row) return err('not_found', 'License not found', 404);

    const activations = await env.DB.prepare(
        'SELECT hwid, hostname, os, app_version, first_seen, last_seen, revoked_at, is_active ' +
        'FROM activations WHERE license_key = ? ORDER BY last_seen DESC'
    ).bind(norm).all().catch(() => ({ results: [] }));
    const heartbeats = await env.DB.prepare(
        'SELECT ts, app_version FROM heartbeats WHERE license_key = ? ORDER BY ts DESC LIMIT 100'
    ).bind(norm).all().catch(() => ({ results: [] }));
    const audit = await env.DB.prepare(
        'SELECT action, admin_ip, payload, ts FROM admin_audit_log ' +
        'WHERE license_key = ? ORDER BY ts DESC LIMIT 50'
    ).bind(norm).all().catch(() => ({ results: [] }));

    return ok({
        license: {
            key: row.license_key,
            product: licensePlan(row),
            email: row.customer_email || row.email || '',
            max_machines: licenseMaxMachines(row),
            expires_at: licenseExpires(row),
            features: licenseFeatures(row),
            note: row.note || '',
            revoked_at: row.revoked_at,
            revoked_reason: row.revoked_reason,
            created_at: toUnix(row.created_at),
        },
        activations: (activations.results || []).map((a) => ({
            ...a,
            first_seen: toUnix(a.first_seen) ?? a.first_seen,
            last_seen: toUnix(a.last_seen) ?? a.last_seen,
            is_active: !a.revoked_at && a.is_active !== 0,
        })),
        heartbeats: heartbeats.results,
        audit: audit.results,
    });
}

// =====================================================================
// Самозалечивающаяся миграция схемы
// =====================================================================
// Боевые базы создавались в разное время и могут не иметь части колонок
// (например, activations.hostname / first_seen / last_seen,
// licenses.expires_at / features). Чтобы не требовать ручных ALTER в
// D1 Console, воркер при первом запросе сам доставляет недостающее.
// При временной ошибке следующий запрос повторит инициализацию.

async function ensureSchema(env) {
    if (globalThis.__SCHEMA_OK__) return;
    const DB = env.DB;
    // 1) Создаём таблицы, если их нет вовсе (свежая база).
    //    Для существующих таблиц IF NOT EXISTS — no-op.
    await DB.prepare(`
        CREATE TABLE IF NOT EXISTS licenses (
            license_key     TEXT    PRIMARY KEY,
            plan            TEXT    NOT NULL DEFAULT 'personal',
            max_machines    INTEGER NOT NULL DEFAULT 2,
            customer_email  TEXT,
            email           TEXT,
            note            TEXT,
            expires_at      INTEGER,
            features        TEXT,
            revoked_at      TEXT,
            revoked_reason  TEXT,
            created_at      TEXT    NOT NULL DEFAULT (datetime('now')),
            updated_at      TEXT    NOT NULL DEFAULT (datetime('now'))
        )`).run();

    await DB.prepare(`
        CREATE TABLE IF NOT EXISTS activations (
            id              INTEGER PRIMARY KEY AUTOINCREMENT,
            license_key     TEXT    NOT NULL,
            hwid            TEXT    NOT NULL,
            hostname        TEXT,
            os              TEXT,
            app_version     TEXT,
            first_seen      INTEGER NOT NULL,
            last_seen       INTEGER NOT NULL,
            last_token      TEXT,
            last_token_ts   INTEGER,
            is_active       INTEGER NOT NULL DEFAULT 1,
            revoked_at      TEXT
        )`).run();

    await DB.prepare(`
        CREATE TABLE IF NOT EXISTS heartbeats (
            id              INTEGER PRIMARY KEY AUTOINCREMENT,
            license_key     TEXT NOT NULL,
            hwid            TEXT NOT NULL,
            ts              INTEGER NOT NULL,
            runs_count      INTEGER NOT NULL DEFAULT 0,
            app_version     TEXT
        )`).run();

    await DB.prepare(`
        CREATE TABLE IF NOT EXISTS stripe_events (
            id              INTEGER PRIMARY KEY AUTOINCREMENT,
            event_id        TEXT NOT NULL UNIQUE,
            event_type      TEXT NOT NULL,
            payload         TEXT NOT NULL,
            processed_at    INTEGER NOT NULL,
            license_key     TEXT
        )`).run();

    await DB.prepare(`
        CREATE TABLE IF NOT EXISTS revoked_tokens (
            token_hash      TEXT PRIMARY KEY,
            license_key     TEXT NOT NULL,
            revoked_at      INTEGER NOT NULL
        )`).run();

    await DB.prepare(`
        CREATE TABLE IF NOT EXISTS admin_audit_log (
            id              INTEGER PRIMARY KEY AUTOINCREMENT,
            action          TEXT NOT NULL,
            license_key     TEXT,
            admin_ip        TEXT,
            payload         TEXT,
            ts              INTEGER NOT NULL
        )`).run();

    // 2) Доставляем недостающие колонки в СТАРЫЕ таблицы.
    const addColumns = async (table, cols) => {
        const info = await DB.prepare(`PRAGMA table_info(${table})`).all();
        const present = new Set(info.results.map(col => col.name));
        for (const [name, decl] of cols) {
            if (present.has(name)) continue;
            try {
                await DB.prepare(
                    `ALTER TABLE ${table} ADD COLUMN ${name} ${decl}`
                ).run();
            } catch (e) {
                // Another isolate can add this column between PRAGMA and ALTER.
                if (!/duplicate column name/i.test(e.message)) throw e;
            }
        }
    };
    const original = await DB.prepare('PRAGMA table_info(licenses)').all();
    const ddl = await DB.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='licenses'").first();
    licenseSchema = {
        columns: new Set(original.results.map(c=>c.name)),
        constrained: /\bCHECK\s*\([^)]*\bplan\b/i.test(ddl?.sql || '')
    };
    await addColumns('licenses', [
        ['billing_plan', 'TEXT'],
        ['plan', "TEXT NOT NULL DEFAULT 'personal'"],
        ['max_machines', 'INTEGER NOT NULL DEFAULT 2'],
        ['customer_email', 'TEXT'],
        ['email', 'TEXT'],
        ['note', 'TEXT'],
        ['expires_at', 'INTEGER'],
        ['features', 'TEXT'],
        ['revoked_at', 'TEXT'],
        ['revoked_reason', 'TEXT'],
        // Добавляем как обычные nullable-TEXT: SQLite при ALTER капризничает
        // к неконстантным/NOT NULL дефолтам на существующих строках.
        // Новые записи ставят datetime('now') явно в INSERT; старые строки
        // получают NULL, а toUnix() и сортировка это переживают.
        ['created_at', 'TEXT'],
        ['updated_at', 'TEXT'],
    ]);
    await addColumns('activations', [
        ['hostname', 'TEXT'],
        ['os', 'TEXT'],
        ['app_version', 'TEXT'],
        ['first_seen', 'INTEGER'],
        ['last_seen', 'INTEGER'],
        ['last_token', 'TEXT'],
        ['last_token_ts', 'INTEGER'],
        ['is_active', 'INTEGER NOT NULL DEFAULT 1'],
        ['revoked_at', 'TEXT'],
    ]);

    // 3) Индексы (может не хватать в старой базе).
    await DB.prepare(
        'CREATE INDEX IF NOT EXISTS idx_activations_key ON activations(license_key)'
    ).run().catch(() => {});
    // Уникальный индекс создаём только если нет дублей — иначе пропускаем.
    try {
        await DB.prepare(
            'CREATE UNIQUE INDEX IF NOT EXISTS uq_activations_key_hwid ' +
            'ON activations(license_key, hwid)'
        ).run();
    } catch { /* уже есть дубли (license_key,hwid) — не критично */ }

    await DB.prepare(`CREATE TABLE IF NOT EXISTS stripe_orders (
        session_id TEXT PRIMARY KEY,
        event_id TEXT NOT NULL UNIQUE,
        license_key TEXT NOT NULL UNIQUE,
        mail_pending INTEGER NOT NULL DEFAULT 0
    )`).run();
    await billingSchema(DB);
    globalThis.__SCHEMA_OK__ = true;
}

// =====================================================================
// Роутер
// =====================================================================

async function billingSchema(db) {
    for (const sql of [
        'catalog(plan TEXT PRIMARY KEY, machines INTEGER, enabled INTEGER)',
        'trials(device TEXT PRIMARY KEY, license_key TEXT UNIQUE)',
        'receipts(ref TEXT PRIMARY KEY, license_key TEXT, cents INTEGER, paid_at INTEGER)',
        'reminders(license_key TEXT, expiry INTEGER, days INTEGER, PRIMARY KEY(license_key,expiry,days))'
    ]) await db.prepare('CREATE TABLE IF NOT EXISTS '+sql).run();
}

async function catalog(env) {
    const rows = (await env.DB.prepare('SELECT * FROM catalog').all()).results;
    return Object.entries(PRODUCTS).map(([plan,spec]) => {
        const row = rows.find(r => r.plan === plan);
        return {plan, machines:row?.machines ?? spec.default_machines,
            enabled:row?.enabled !== 0, cents:spec.cents || 0};
    });
}

async function dashboard(req, env) {
    const auth = await adminCheck(req, env);
    if (!auth.ok) return auth.error;
    if (req.method === 'POST') {
        const body = await req.json().catch(()=>null);
        if (!body || !Object.hasOwn(PRODUCTS,body.plan) || typeof body.enabled !== 'boolean'
            || !Number.isInteger(body.machines) || body.machines<1 || body.machines>10
            || (body.plan==='trial' && body.machines!==1)) return err('bad_request','Invalid plan');
        await env.DB.prepare('INSERT OR REPLACE INTO catalog VALUES(?,?,?)')
            .bind(body.plan,body.machines,Number(body.enabled)).run();
        await adminLog(env,'catalog',null,req.headers.get('CF-Connecting-IP'),
            {plan:body.plan, machines:body.machines, enabled:body.enabled});
    }
    const since = Math.floor(Date.now()/1000)-30*DAY;
    const users = await env.DB.prepare(`SELECT count(DISTINCT l.license_key) AS active_keys,
        count(DISTINCT NULLIF(lower(trim(coalesce(l.customer_email,l.email))),'')) AS users
        FROM licenses l JOIN activations a ON a.license_key=l.license_key
        WHERE l.revoked_at IS NULL AND a.is_active=1 AND a.revoked_at IS NULL AND a.last_seen>=?`)
        .bind(since).first();
    const revenue = await env.DB.prepare(`SELECT coalesce(sum(cents),0) AS total,
        coalesce(sum(CASE WHEN paid_at>=? THEN cents ELSE 0 END),0) AS recent FROM receipts`)
        .bind(since).first();
    return ok({plans:await catalog(env), ...users, ...revenue});
}

async function trial(req, env) {
    const body = await req.json().catch(()=>null);
    if (typeof body?.hwid !== 'string' || body.hwid.length<16 || body.hwid.length>256)
        return err('bad_request','Invalid device');
    const device = await sha256Hex(body.hwid);
    const key = genLicenseKey();
    const now = Math.floor(Date.now()/1000);
    if (!(await catalog(env)).find(p=>p.plan==='trial').enabled)
        return err('disabled','Trial unavailable',403);
    await env.DB.batch([
        env.DB.prepare('INSERT OR IGNORE INTO trials VALUES(?,?)').bind(device,key),
        insertLicense(env, {key,plan:'trial',machines:1,expires:now+14*DAY},
            'WHERE EXISTS (SELECT 1 FROM trials WHERE device=? AND license_key=?)',[device,key])
    ]);
    const row = await env.DB.prepare('SELECT license_key FROM trials WHERE device=?').bind(device).first();
    return handleActivate(new Request(req.url,{method:'POST',
        body:JSON.stringify({...body,license_key:row.license_key})}), env);
}

async function reminders(env) {
    await ensureSchema(env);
    if (!env.RESEND_API_KEY || !env.RESEND_FROM) return 0;
    const now = Math.floor(Date.now()/1000);
    let count = 0;
    for (const days of [1,3,7]) {
        const rows = await env.DB.prepare(`SELECT license_key,expires_at,coalesce(nullif(customer_email,''),email) AS recipient
            FROM licenses l WHERE revoked_at IS NULL AND expires_at>? AND expires_at<=?
            AND coalesce(nullif(customer_email,''),email) LIKE '%@%'
            AND NOT EXISTS(SELECT 1 FROM reminders r WHERE r.license_key=l.license_key
                AND r.expiry=l.expires_at AND days=?) ORDER BY expires_at LIMIT 12`)
            .bind(now+(days-1)*DAY,now+days*DAY,days).all();
        for (const row of rows.results) {
            const id = await sha256Hex([row.license_key,row.expires_at,days].join('/'));
            try {
                const response = await fetch('https://api.resend.com/emails',{
                    method:'POST', headers:{Authorization:'Bearer '+env.RESEND_API_KEY,
                        'Content-Type':'application/json','Idempotency-Key':'expiry/'+id},
                    body:JSON.stringify({from:env.RESEND_FROM,to:row.recipient,
                        subject:'AeroOpt · до конца периода осталось '+days+' дн.',
                        text:'Срок ключа …'+row.license_key.slice(-4)+' до '+new Date(row.expires_at*1000).toISOString()+
                            '. Проверьте подписку. При автопродлении повторно платить вручную не нужно.'})});
                if (!response.ok) continue;
                await env.DB.prepare('INSERT OR IGNORE INTO reminders VALUES(?,?,?)')
                    .bind(row.license_key,row.expires_at,days).run();
                count++;
            } catch { console.warn('Reminder pending'); }
        }
    }
    return count;
}

// Only the paid invoice advances access. The subscription identifies the key,
// the invoice identifies the receipt, and an older period cannot shorten access.
async function subscriptionInvoice(event, env, now) {
    const invoice = event.data.object;
    const sub = invoice.parent?.subscription_details?.subscription || invoice.subscription;
    const line = invoice.lines?.data?.[0];
    const price = line?.pricing?.price_details?.price || line?.price?.id;
    const end = line?.period?.end;
    const spec = PRODUCTS.personal_monthly;
    if (!env.STRIPE_MONTHLY_PRICE || price!==env.STRIPE_MONTHLY_PRICE) return ok({ignored:true});
    if (invoice.status!=='paid' || !invoice.customer_email || !invoice.id || !sub ||
        invoice.amount_paid!==spec.cents || invoice.currency!=='usd' || invoice.lines.data.length!==1 ||
        invoice.lines.has_more || !Number.isSafeInteger(end) || !Number.isSafeInteger(line.period.start) ||
        end-line.period.start<27*DAY || end-line.period.start>32*DAY ||
        !['subscription_create','subscription_cycle'].includes(invoice.billing_reason))
        return err('bad_invoice','Check paid monthly invoice');
    const db = env.DB;
    const key = genLicenseKey();
    const plan = (await catalog(env)).find(p=>p.plan==='personal_monthly');
    const orderId = 'subscription/'+sub;
    const existing = await db.prepare('SELECT license_key FROM stripe_orders WHERE session_id=?').bind(orderId).first();
    if (!existing && (!plan.enabled || !env.RESEND_API_KEY || !env.RESEND_FROM))
        return err('unavailable','Check issuance and email settings',503);
    const [, , , receipt, state] = await db.batch([
        db.prepare('INSERT OR IGNORE INTO stripe_orders VALUES(?,?,?,1)').bind(orderId,event.id,key),
        insertLicense(env, {key,plan:'personal_monthly',machines:plan.machines,email:invoice.customer_email,expires:end},
            'WHERE EXISTS (SELECT 1 FROM stripe_orders WHERE session_id=? AND license_key=?)',[orderId,key]),
        db.prepare(`UPDATE licenses SET expires_at=max(expires_at,?),updated_at=datetime('now')
            WHERE license_key=(SELECT license_key FROM stripe_orders WHERE session_id=?) AND revoked_at IS NULL`)
            .bind(end,orderId),
        db.prepare('INSERT OR IGNORE INTO receipts SELECT ?,license_key,?,? FROM stripe_orders WHERE session_id=?')
            .bind('invoice/'+invoice.id,invoice.amount_paid,invoice.status_transitions?.paid_at || now,orderId),
        db.prepare(`SELECT l.*,o.mail_pending FROM stripe_orders o JOIN licenses l USING(license_key)
            WHERE session_id=?`).bind(orderId)
    ]);
    const order = state.results[0];
    if (order?.mail_pending && !order.revoked_at) {
        const sent = await sendLicenseEmail(env,order.customer_email,order.license_key,order.billing_plan || order.plan,order.max_machines,orderId);
        if (!sent.ok) return err('mail_unavailable','Retry delivery',503);
        await db.prepare('UPDATE stripe_orders SET mail_pending=0 WHERE session_id=?').bind(orderId).run();
    }
    return ok(receipt.meta.changes ? {processed:true} : {duplicate:true});
}

async function signer(req,env) {
    if (req.headers.get('X-AeroOpt-Signature')==='Ed25519' || !env.LICENSE_HMAC_KEY?.trim()) {
        if (!env.ED25519_PRIVATE_KEY) return null;
        const key = await crypto.subtle.importKey('jwk',JSON.parse(env.ED25519_PRIVATE_KEY),
            {name:'Ed25519'},false,['sign']);
        return async payload => Buffer.from(await crypto.subtle.sign('Ed25519',key,
            new TextEncoder().encode(canonical(payload)))).toString('base64');
    }
    return payload => hmacHex(env.LICENSE_HMAC_KEY,canonical(payload));
}

export default {
    async scheduled(event,env) { await reminders(env); },
    async fetch(req, env, ctx) {
        const response = await dispatch(req, env);
        for (const [name, value] of Object.entries(corsHeadersFor(req))) {
            response.headers.set(name, value);
        }
        return response;
    },
};

async function dispatch(req, env) {

    if (req.method === 'OPTIONS') {
        return new Response(null, { status: 204, headers: corsHeadersFor(req) });
    }

    const url = new URL(req.url);
    const path = url.pathname;

    try {
        if (path === '/') {
            return ok({
                service: 'AeroOpt License Server',
                status: 'ok',
                version: env.APP_VERSION || '4.1.0',
                health: '/healthz',
                endpoints: [
                    'POST /v1/activate',
                    'POST /v1/heartbeat',
                    'POST /v1/deactivate',
                    'POST /v1/run_token',
                    'POST /v1/check_update',
                    'POST /v1/account_info',
                ],
            });
        }
        if (path === '/v1/public_key' && req.method === 'GET') {
            if (!env.ED25519_PRIVATE_KEY) return err('misconfigured','Ed25519 not configured',503);
            const jwk = JSON.parse(env.ED25519_PRIVATE_KEY);
            if (jwk.kty !== 'OKP' || jwk.crv !== 'Ed25519' || !/^[A-Za-z0-9_-]{43}$/.test(jwk.x))
                return err('misconfigured','Invalid Ed25519 key',503);
            const sign = await signer(req,{ED25519_PRIVATE_KEY:env.ED25519_PRIVATE_KEY});
            const payload = {algorithm:'Ed25519', public_key:Buffer.from(jwk.x,'base64url').toString('base64')};
            return ok({...payload,signature:await sign(payload)});
        }
        if (path === '/healthz') {
            return ok({ status: 'ok', version: env.APP_VERSION || '4.1.0' });
        }

        if (['/v1/trial','/v1/activate','/v1/heartbeat','/v1/run_token','/v1/deactivate'].includes(path)) {
            const sign = await signer(req,env);
            if (sign) env = {...env,sign};
            else return err('misconfigured', 'License signing is unavailable', 503);
        }
        // Ленивая миграция схемы под текущую базу (один раз на изолят).
        await ensureSchema(env);

        if (path==='/v1/admin/dashboard' && ['GET','POST'].includes(req.method)) return dashboard(req,env);
        if (path==='/v1/plans' && req.method==='GET') {
            const plans = await catalog(env);
            return ok({plans, subscription:env.ED25519_PRIVATE_KEY && env.STRIPE_WEBHOOK_SECRET && plans.find(p=>p.plan==='personal_monthly').enabled &&
                env.STRIPE_MONTHLY_PRICE && env.RESEND_API_KEY && env.RESEND_FROM &&
                /^https:\/\/buy\.stripe\.com\//.test(env.MONTHLY_LINK) ? env.MONTHLY_LINK : null,
                portal:/^https:\/\/billing\.stripe\.com\//.test(env.BILLING_PORTAL) ? env.BILLING_PORTAL : null});
        }
        if (req.method === 'POST') {
            if (path==='/v1/trial') return await trial(req,env);
            switch (path) {
                case '/v1/activate':       return await handleActivate(req, env);
                case '/v1/heartbeat':      return await handleHeartbeat(req, env);
                case '/v1/deactivate':     return await handleDeactivate(req, env);
                case '/v1/run_token':      return await handleRunToken(req, env);
                case '/v1/check_update':   return await handleCheckUpdate(req, env);
                case '/v1/account_info':   return await handleAccountInfo(req, env);
                case '/v1/stripe_webhook': return await handleStripeWebhook(req, env);
                case '/v1/admin/renew':    return await handleAdminRenew(req, env);
                case '/v1/admin/issue':    return await handleAdminIssue(req, env);
                case '/v1/admin/revoke':   return await handleAdminRevoke(req, env);
                case '/v1/admin/restore':  return await handleAdminRestore(req, env);
                case '/v1/admin/set_note': return await handleAdminSetNote(req, env);
            }
        }
        if (req.method === 'GET') {
            switch (path) {
                case '/v1/admin/list':    return await handleAdminList(req, env);
                case '/v1/admin/inspect': return await handleAdminInspect(req, env);
            }
        }

        return err('not_found', `No route for ${req.method} ${path}`, 404);
    } catch (e) {
        console.error('[worker] request failed', e.name);
        return err('server_error', 'Request failed. Please retry.', 500);
    }
}
