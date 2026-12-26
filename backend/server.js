const express      = require("express");
const { execFile } = require("child_process");
const net          = require("net");
const http         = require("http");
const https        = require("https");
const fs           = require("fs");
const path         = require("path");
const crypto       = require("crypto");
const dns          = require("dns").promises;
const mysql        = require("mysql2/promise");
const bcrypt       = require("bcryptjs");
const session      = require("express-session");
const nodemailer   = require("nodemailer");
const helmet       = require("helmet");
const { rateLimit } = require("express-rate-limit");
const pino         = require("pino");
const pinoHttp     = require("pino-http");
// Requests that pass an undici `dispatcher` must use undici's OWN fetch. The
// global fetch on Node 22/24 bundles undici 6/7, which rejects an Agent from
// this undici 8 package ("invalid onRequestStart method"). It only worked on
// Node 26, whose bundled undici happens to match (T-1349).
const { Agent: UndiciAgent, fetch: undiciFetch } = require("undici");
const { OAuth2Client } = require("google-auth-library");
const { buildStatusRss, groupMaintenanceRows } = require("./public-status");
const { hideAddresses, serializePublicGroup, serializePublicIncident, serializePublicServers } = require("./public-status-serializer");

const app  = express();

// -- Structured logger (pino) ------------------------------------------------
// JSON logs in production (easy to ship to Loki / Datadog / CloudWatch),
// colorised pretty-printed lines in development. LOG_LEVEL env overrides.
const logger = pino(
  process.env.NODE_ENV === "production"
    ? { level: process.env.LOG_LEVEL || "info" }
    : {
        level: process.env.LOG_LEVEL || "info",
        transport: {
          target: "pino-pretty",
          options: { colorize: true, translateTime: "SYS:HH:MM:ss", ignore: "pid,hostname" }
        }
      }
);

// Trust the first reverse-proxy hop (Caddy/nginx). Required for correct
// req.ip (rate limiting) and req.secure (HTTPS-aware session cookies).
app.set("trust proxy", 1);

// HTTP request logging. Noisy health/SSE endpoints are skipped so logs
// stay useful; everything else gets method, path, status, latency.
app.use(pinoHttp({
  logger,
  autoLogging: {
    ignore: (req) =>
      req.url === "/healthz" ||
      req.url === "/api/events" ||
      req.url === "/api/log-events" ||
      req.url.startsWith("/api/badge/")
  },
  customLogLevel: (req, res, err) => {
    if (err || res.statusCode >= 500) return "error";
    if (res.statusCode >= 400) return "warn";
    return "info";
  },
  serializers: {
    req: (req) => ({ method: req.method, url: req.url, ip: req.remoteAddress }),
    res: (res) => ({ status: res.statusCode })
  }
}));

// Security headers — all Helmet defaults active plus an explicit CSP.
// 'unsafe-inline' is required for script/style because the EJS templates
// embed large inline blocks; a nonce-based refactor is tracked for a future
// release. The policy still blocks the most impactful attack vectors:
//   • default-src 'self'  — unexplained external resource loads blocked
//   • object-src 'none'   — no Flash/plugin execution
//   • base-uri 'self'     — base-tag injection prevented
//   • frame-ancestors 'none' — clickjacking prevented (stronger than X-Frame-Options)
//   • form-action 'self' + Turnstile — forms can't exfiltrate to third parties
// External origins are explicitly listed so any new CDN dependency is visible.
app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      defaultSrc:      ["'self'"],
      scriptSrc:       ["'self'", "'unsafe-inline'",
                        "https://challenges.cloudflare.com",  // Turnstile CAPTCHA
                        "https://unpkg.com"],                  // MapLibre GL JS
      // Helmet's default CSP adds `script-src-attr 'none'`, which blocks every
      // inline event-handler attribute (onclick="..."). The admin, status and
      // login views are built on those handlers, so the whole UI becomes
      // unclickable if this is left at the default. Explicitly allow them.
      scriptSrcAttr:   ["'unsafe-inline'"],
      styleSrc:        ["'self'", "'unsafe-inline'",
                        "https://fonts.googleapis.com",        // Google Fonts CSS
                        "https://unpkg.com"],                  // MapLibre GL CSS
      fontSrc:         ["'self'", "https://fonts.gstatic.com"],
      imgSrc:          ["'self'", "data:", "blob:", "https:"], // logo data URIs, map tiles
      connectSrc:      ["'self'",
                        "https://basemaps.cartocdn.com",       // MapLibre tile server
                        "https://api.mapbox.com",              // Mapbox token validation
                        "https://events.mapbox.com"],          // Mapbox telemetry
      workerSrc:       ["blob:"],                              // MapLibre GL web worker
      frameSrc:        ["https://challenges.cloudflare.com"], // Turnstile iframe
      objectSrc:       ["'none'"],
      baseUri:         ["'self'"],
      formAction:      ["'self'", "https://challenges.cloudflare.com"],
      frameAncestors:  ["'none'"],
    },
  },
  crossOriginEmbedderPolicy: false,  // would block Cloudflare Turnstile script
  crossOriginResourcePolicy: { policy: "cross-origin" }  // allow badge SVGs to be embedded
}));

// Rate limiters — brute-force defense on auth endpoints.
// Keyed on req.ip (correct thanks to trust proxy above).
const loginLimiter = rateLimit({
  windowMs:        15 * 60 * 1000,
  max:             10,
  standardHeaders: true,
  legacyHeaders:   false,
  message:         { error: "Too many login attempts — try again in 15 minutes." }
});
const setupLimiter = rateLimit({
  windowMs:        60 * 60 * 1000,
  max:             3,
  standardHeaders: true,
  legacyHeaders:   false,
  message:         { error: "Too many setup attempts." }
});
// General API rate limiter — applied to all /api/* routes to prevent abuse.
const apiLimiter = rateLimit({
  windowMs:        15 * 60 * 1000,
  max:             500,
  standardHeaders: true,
  legacyHeaders:   false,
  message:         { error: "Too many requests — slow down and try again shortly." }
});
// Page / public route limiter — covers non-API routes that still hit the DB.
const pageLimiter = rateLimit({
  windowMs:        15 * 60 * 1000,
  max:             300,
  standardHeaders: true,
  legacyHeaders:   false,
  message:         "Too many requests — slow down."
});
const healthLimiter = rateLimit({
  windowMs:        60 * 1000,
  max:             240,
  standardHeaders: true,
  legacyHeaders:   false,
  message:         { error: "Too many health checks — slow down." }
});

const { version: APP_VERSION } = require("./package.json");
const APP_OWNER     = process.env.APP_OWNER         || "Richard Applegate";
const APP_CONTACT   = process.env.APP_CONTACT_EMAIL || "admin@richardapplegate.io";
const APP_HOME_URL  = process.env.APP_HOME_URL      || "/";
const EXTERNAL_URL  = (process.env.EXTERNAL_URL || "").replace(/\/+$/, "");  // optional fallback when no custom_domain
const GITHUB_REPO   = "X4Applegate/status-server";

// Google OAuth — configured via Admin → Settings (stored in DB)
const GOOGLE_CALLBACK_URL = process.env.GOOGLE_CALLBACK_URL || `${EXTERNAL_URL}/auth/google/callback`;
let googleOAuthConfig = { enabled: false, client_id: "", client_secret: "" };
let googleOAuth = null;

function rebuildGoogleOAuthClient() {
  googleOAuth = (googleOAuthConfig.enabled && googleOAuthConfig.client_id && googleOAuthConfig.client_secret)
    ? new OAuth2Client(googleOAuthConfig.client_id, googleOAuthConfig.client_secret, GOOGLE_CALLBACK_URL)
    : null;
}

async function loadGoogleOAuthFromDb() {
  if (!db) return;
  try {
    const [rows] = await db.query("SELECT key_name, value FROM status_settings WHERE key_name LIKE 'google_oauth_%'");
    const m = {};
    rows.forEach(r => { m[r.key_name] = r.value; });
    googleOAuthConfig = {
      enabled:       m.google_oauth_enabled === "true",
      client_id:     m.google_oauth_client_id     || "",
      client_secret: m.google_oauth_client_secret || ""
    };
    rebuildGoogleOAuthClient();
  } catch(e) { /* settings table may not exist yet */ }
}
const PORT          = process.env.PORT              || 3000;
const CONFIG_PATH   = process.env.CONFIG_PATH    || "/config/servers.json";
const CHECK_INTERVAL= parseInt(process.env.CHECK_INTERVAL || "30000");
const LOG_MAX       = 500;

// -- DB config (from env) ------------------------------------------------------
const DB_HOST = process.env.DB_HOST     || "mariadb";
const DB_PORT = parseInt(process.env.DB_PORT || "3306");
const DB_USER = process.env.DB_USER     || "root";
const DB_PASS = process.env.DB_PASSWORD || "";
const DB_NAME = process.env.DB_NAME     || "status_monitor";

const SESSION_SECRET = process.env.SESSION_SECRET || "change-this-secret-in-production";
const IS_PROD        = process.env.NODE_ENV === "production";

// -- Config validation (fail fast on broken prod deploys) --------------------
(function validateEnv() {
  const warnings = [], errors = [];
  if (SESSION_SECRET === "change-this-secret-in-production") {
    (IS_PROD ? errors : warnings).push(
      "SESSION_SECRET is still the default — set a unique random value (48+ chars) in docker-compose.yml"
    );
  } else if (SESSION_SECRET.length < 32) {
    warnings.push("SESSION_SECRET is shorter than 32 characters; 48+ random chars recommended");
  }
  if (IS_PROD && !process.env.DB_PASSWORD) {
    errors.push("DB_PASSWORD must be set in production");
  }
  warnings.forEach(w => console.warn(`[warn] config: ${w}`));
  if (errors.length) {
    errors.forEach(e => console.error(`[error] config: ${e}`));
    console.error("Refusing to start with invalid configuration.");
    process.exit(1);
  }
})();

// -- Alert quiet hours ---------------------------------------------------------
// When configured, downward alerts are suppressed between quietStart and quietEnd
// (local server hours, 0–23). Recovery alerts always fire regardless.
let alertQuietStart = -1; // -1 = disabled
let alertQuietEnd   = -1;

function isInQuietHours() {
  if (alertQuietStart < 0 || alertQuietEnd < 0) return false;
  const h = new Date().getHours();
  return alertQuietStart > alertQuietEnd
    ? (h >= alertQuietStart || h < alertQuietEnd)   // overnight span e.g. 22→7
    : (h >= alertQuietStart && h < alertQuietEnd);  // same-day span e.g. 9→17
}

async function loadAlertQuietHoursFromDb() {
  if (!db) return;
  try {
    const [rows] = await db.query(
      "SELECT key_name, value FROM status_settings WHERE key_name IN ('alert_quiet_start','alert_quiet_end')"
    );
    const m = {};
    rows.forEach(r => { m[r.key_name] = r.value; });
    alertQuietStart = m.alert_quiet_start != null ? parseInt(m.alert_quiet_start) : -1;
    alertQuietEnd   = m.alert_quiet_end   != null ? parseInt(m.alert_quiet_end)   : -1;
    if (!Number.isInteger(alertQuietStart) || alertQuietStart < 0 || alertQuietStart > 23) alertQuietStart = -1;
    if (!Number.isInteger(alertQuietEnd)   || alertQuietEnd   < 0 || alertQuietEnd   > 23) alertQuietEnd   = -1;
  } catch(e) { /* settings table may not exist yet */ }
}

// -- SMTP config (for email webhook notifications) ----------------------------
// Loaded from DB settings table (web UI); env vars are fallback for first-run setups.
let smtpConfig = {
  host:   process.env.SMTP_HOST   || "",
  port:   parseInt(process.env.SMTP_PORT || "587"),
  user:   process.env.SMTP_USER   || "",
  pass:   process.env.SMTP_PASS   || "",
  from:   process.env.SMTP_FROM   || process.env.SMTP_USER || "",
  secure: (process.env.SMTP_SECURE || "false") === "true"
};
let smtpTransport = null;

function rebuildSmtpTransport() {
  if (smtpConfig.host) {
    smtpTransport = nodemailer.createTransport({
      host: smtpConfig.host,
      port: smtpConfig.port,
      secure: smtpConfig.secure,
      auth: smtpConfig.user ? { user: smtpConfig.user, pass: smtpConfig.pass } : undefined
    });
  } else {
    smtpTransport = null;
  }
}
rebuildSmtpTransport();

async function loadSmtpFromDb() {
  if (!db) return;
  try {
    const [rows] = await db.query("SELECT key_name, value FROM status_settings WHERE key_name LIKE 'smtp_%'");
    if (!rows.length) return;
    const m = {};
    rows.forEach(r => { m[r.key_name] = r.value; });
    if (m.smtp_host) {
      smtpConfig = {
        host:   m.smtp_host || "",
        port:   parseInt(m.smtp_port || "587"),
        user:   m.smtp_user || "",
        pass:   m.smtp_pass || "",
        from:   m.smtp_from || m.smtp_user || "",
        secure: m.smtp_secure === "true"
      };
      rebuildSmtpTransport();
    }
  } catch(e) { /* settings table may not exist yet */ }
}

// -- Cloudflare Turnstile (login bot/spam protection) -------------------------
// Loaded from DB settings table. Admin enters their own Cloudflare Site Key +
// Secret Key in the settings tab; we verify login submissions against Cloudflare.
let turnstileConfig = { enabled: false, site_key: "", secret_key: "" };

async function loadTurnstileFromDb() {
  if (!db) return;
  try {
    const [rows] = await db.query("SELECT key_name, value FROM status_settings WHERE key_name LIKE 'turnstile_%'");
    const m = {};
    rows.forEach(r => { m[r.key_name] = r.value; });
    turnstileConfig = {
      enabled:    m.turnstile_enabled === "true",
      site_key:   m.turnstile_site_key   || "",
      secret_key: m.turnstile_secret_key || ""
    };
  } catch(e) { /* settings table may not exist yet */ }
}

// -- Mapbox (map tiles for authenticated users only) --------------------------
// Token is served only to logged-in users via /api/mapbox-token. The public
// /dashboard/<slug> pages never see it.
let mapboxConfig = { token: "" };

async function loadMapboxFromDb() {
  if (!db) return;
  try {
    const [rows] = await db.query("SELECT value FROM status_settings WHERE key_name='mapbox_token'");
    mapboxConfig = { token: (rows[0] && rows[0].value) || "" };
  } catch(e) { /* settings table may not exist yet */ }
}

// -- Weekly uptime report -----------------------------------------------------
// Persists admin preferences in status_settings. The scheduler checks hourly
// and fires once per ISO week on Monday ≥09:00 UTC.
let weeklyReportConfig = { enabled: false, recipients: [], lastSentAt: null };

async function loadWeeklyReportFromDb() {
  if (!db) return;
  try {
    const [rows] = await db.query("SELECT key_name, value FROM status_settings WHERE key_name LIKE 'weekly_report_%'");
    const m = {};
    rows.forEach(r => { m[r.key_name] = r.value; });
    weeklyReportConfig = {
      enabled:    m.weekly_report_enabled === "true",
      recipients: (m.weekly_report_recipients || "").split(/[\s,;]+/).map(s => s.trim()).filter(Boolean),
      lastSentAt: m.weekly_report_last_sent_at || null
    };
  } catch(e) { /* settings table may not exist yet */ }
}

async function verifyTurnstile(token, remoteIp) {
  if (!turnstileConfig.enabled) return { ok: true };
  if (!turnstileConfig.secret_key) return { ok: false, error: "Turnstile is enabled but not configured" };
  if (!token) return { ok: false, error: "Captcha verification required" };
  try {
    const params = new URLSearchParams();
    params.append("secret", turnstileConfig.secret_key);
    params.append("response", token);
    if (remoteIp) params.append("remoteip", remoteIp);
    const r = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body:   params.toString(),
      signal: AbortSignal.timeout(8000)
    });
    const data = await r.json();
    if (data.success) return { ok: true };
    return { ok: false, error: "Captcha verification failed" };
  } catch(e) {
    return { ok: false, error: "Captcha verification unreachable" };
  }
}

// -- Global safety net ---------------------------------------------------------
// Catch any unhandled promise rejection or exception so one bug can't kill the poll
// loop. We log and keep running — much better UX than a crash-restart loop.
process.on("unhandledRejection", (reason) => {
  logger.error({ err: reason }, "unhandledRejection");
});
process.on("uncaughtException", (err) => {
  logger.error({ err }, "uncaughtException");
});

// -- State ---------------------------------------------------------------------
let db;
let serverStatus = {};
// Property names that would reach Object.prototype when a user-supplied id is
// used as a key on plain-object maps such as serverStatus. Ids that hit this
// list are dropped before they can touch the map (CodeQL js/prototype-polluting-assignment).
const UNSAFE_OBJECT_KEYS = new Set(["__proto__", "constructor", "prototype"]);
function isSafeObjectKey(key) { return typeof key === "string" && !UNSAFE_OBJECT_KEYS.has(key); }
let sseClients   = [];
let logClients   = [];
// Ids of groups with public_enabled=1, refreshed by loadConfig(); see canReadGroup().
let publicGroupIds = new Set();
// Alert debounce: hold DOWN alerts for 5 min; cancel if server recovers first
const pendingDownAlerts = new Map(); // serverId → { timer, evt }
const sentDownAlerts    = new Set(); // serverIds whose down-alert was actually fired
// Maintenance window cache: serverId → array of { id, title, start_time, end_time, notes }
// Refreshed every 60s and after any CRUD write. Checking a Set/Map is cheap enough to do
// on every runChecks() call.
let maintenanceCache = new Map();
let serverConfig = [];
let uptimeHistorySeedInFlight = false;
let eventLog     = [];
// Liveness marker for /health — updated at the end of each pollAll() pass.
let lastPollAt   = 0;
const startedAt  = Date.now();

// Returns true if the given serverId is currently inside an active maintenance window.
function isUnderMaintenance(serverId) {
  const windows = maintenanceCache.get(String(serverId));
  if (!windows || !windows.length) return false;
  const now = Date.now();
  return windows.some(w => {
    const s = new Date(w.start_time).getTime();
    const e = new Date(w.end_time).getTime();
    return now >= s && now <= e;
  });
}

async function refreshMaintenanceCache() {
  try {
    // Only pull windows that haven't ended yet — past windows are historical, we keep them
    // in the DB for audit but don't need them in the hot-path cache.
    const [rows] = await db.query(
      "SELECT id, server_id, title, notes, start_time, end_time FROM status_maintenance_windows WHERE end_time >= NOW()"
    );
    const next = new Map();
    for (const r of rows) {
      const key = String(r.server_id);
      if (!next.has(key)) next.set(key, []);
      next.get(key).push(r);
    }
    maintenanceCache = next;
  } catch (e) {
    // Don't crash the monitor loop just because the cache refresh failed
    console.error("[maint] cache refresh failed:", e.message);
  }
}

// -- View engine ---------------------------------------------------------------
app.set("view engine", "ejs");
app.set("views", path.join(__dirname, "views"));
app.use("/assets", express.static(path.join(__dirname, "public"), { index: false }));
// Inject configurable vars into every EJS template automatically
app.use((req, res, next) => {
  res.locals.APP_OWNER    = APP_OWNER;
  res.locals.APP_CONTACT  = APP_CONTACT;
  res.locals.APP_HOME_URL = APP_HOME_URL;
  next();
});

// -- Middleware ----------------------------------------------------------------
// 1 MB limit lets group logo data URLs (max 256KB after our validation) fit comfortably
app.use(express.json({ limit: "1mb" }));

// Ensure all /api routes return JSON and are never cached
app.use("/api", (req, res, next) => {
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  next();
});
// Persist sessions in MariaDB so restarts/redeploys don't log everyone out.
// Creates a `sessions` table automatically on first connect (createDatabaseTable: true).
// Uses its own small connection (connectionLimit: 2) separate from the main pool
// so session reads/writes never queue behind heavy monitoring queries.
const MySQLStore  = require("express-mysql-session")(session);
const sessionStore = new MySQLStore({
  host:                    DB_HOST,
  port:                    DB_PORT,
  user:                    DB_USER,
  password:                DB_PASS,
  database:                DB_NAME,
  checkExpirationInterval: 15 * 60 * 1000,  // prune expired rows every 15 min
  expiration:              24 * 60 * 60 * 1000, // match cookie maxAge
  connectionLimit:         2,
  endConnectionOnClose:    true
});
app.use(session({ // codeql[js/missing-token-validation] - CSRF mitigated via Cloudflare Turnstile on auth forms + sameSite=lax session cookie
  secret: SESSION_SECRET,
  resave: false,
  saveUninitialized: false,
  store: sessionStore,
  cookie: {
    secure:   "auto",       // Secure flag set automatically when req is HTTPS (via X-Forwarded-Proto)
    httpOnly: true,
    sameSite: "lax",
    maxAge:   24 * 60 * 60 * 1000 // 24h
  }
}));

// -- Session revalidation ------------------------------------------------------
// The session holds a copy of the user's role taken at login. Re-check it
// against status_users on every request that carries a session userId, so a
// demotion, promotion, deletion or password reset applies on the next request
// instead of when the 24h cookie expires. Lookups go through a per-user cache
// (TTL 5 s; the DB may be remote) that this process clears whenever it updates
// or deletes a user, so its own changes are visible immediately. Changes made
// by another process or directly in the DB take effect within the TTL.
const SESSION_USER_TTL_MS = 5000;
const sessionUserCache    = new Map(); // userId -> { at, user }  (user null = deleted)
const sessionUserInflight = new Map(); // userId -> { gen, promise }  (dedupes concurrent lookups)
const sessionUserGen      = new Map(); // userId -> invalidation counter
let   sessionUserFailLogAt = 0;

// Short digest of the stored bcrypt hash. Kept in the session (as `pwv`) so a
// password change invalidates every session created with the old password.
function passwordFingerprint(hash) {
  return crypto.createHash("sha256").update(String(hash || "")).digest("base64url").slice(0, 16);
}

function invalidateSessionUser(userId) {
  const id = Number(userId);
  sessionUserCache.delete(id);
  sessionUserInflight.delete(id);
  sessionUserGen.set(id, (sessionUserGen.get(id) || 0) + 1);
}

function loadSessionUser(userId) {
  const id = Number(userId);
  const hit = sessionUserCache.get(id);
  if (hit && Date.now() - hit.at < SESSION_USER_TTL_MS) return Promise.resolve(hit.user);
  const pending = sessionUserInflight.get(id);
  if (pending) return pending.promise;
  const gen = sessionUserGen.get(id) || 0;
  const entry = { gen, promise: null };
  entry.promise = (async () => {
    try {
      const [rows] = await db.query("SELECT username, role, password_hash FROM status_users WHERE id=?", [id]);
      const user = rows.length
        ? { username: rows[0].username, role: rows[0].role, pwv: passwordFingerprint(rows[0].password_hash) }
        : null;
      // Don't cache a result that an invalidation raced past while the query ran.
      if ((sessionUserGen.get(id) || 0) === gen) sessionUserCache.set(id, { at: Date.now(), user });
      return user;
    } finally {
      if (sessionUserInflight.get(id) === entry) sessionUserInflight.delete(id);
    }
  })();
  sessionUserInflight.set(id, entry);
  return entry.promise;
}

app.use(async function revalidateSessionUser(req, res, next) {
  const s = req.session;
  if (!s || !s.userId) return next();
  let user;
  try {
    if (!db) throw new Error("database not initialised");
    user = await loadSessionUser(s.userId);
  } catch (err) {
    // DB unavailable: keep the session exactly as it is (its last known role)
    // rather than logging everyone out on a blip. This never grants more than
    // the session already had. Logged at most once a minute.
    if (Date.now() - sessionUserFailLogAt > 60000) {
      sessionUserFailLogAt = Date.now();
      addLog({ level:"warn", server:"auth", message:`Session revalidation skipped (DB lookup failed): ${err.message}` });
    }
    return next();
  }
  if (!user || (s.pwv && s.pwv !== user.pwv)) {
    // User deleted or password changed since this session was created: log
    // the session out. regenerate() destroys it in the store and leaves an
    // empty session, so the request continues as anonymous (401 / redirect).
    return s.regenerate(err => {
      if (err && req.session) {
        delete req.session.userId; delete req.session.role;
        delete req.session.username; delete req.session.pwv;
      }
      next();
    });
  }
  if (!s.pwv) s.pwv = user.pwv;  // sessions created before this check existed
  if (s.role !== user.role) s.role = user.role;
  if (s.username !== user.username) s.username = user.username;
  next();
});

// Apply general rate limiting to all /api/* routes.
app.use("/api/", apiLimiter);

// -- Health endpoint ---------------------------------------------------------
// Unauthenticated probe for load balancers / uptime monitors. Returns 200 when
// DB is reachable and the poll loop has run within the last 2 minutes, else 503.
// Pass ?strict=1 to additionally require serverConfig.length > 0 (useful to keep
// a replica out of rotation until it has fully loaded its config).
// Response is tiny JSON and never cached.
app.get("/health", healthLimiter, async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  const strict = req.query.strict === "1" || req.query.strict === "true";
  const body = {
    ok:          true,
    version:     require("./package.json").version,
    uptime_s:    Math.floor((Date.now() - startedAt) / 1000),
    db:          "unknown",
    last_poll_s: lastPollAt ? Math.floor((Date.now() - lastPollAt) / 1000) : null,
    servers:     Array.isArray(serverConfig) ? serverConfig.length : 0
  };
  // DB probe — 2s timeout so a hung DB never blocks the health check
  try {
    const probe = db
      ? await Promise.race([
          db.query("SELECT 1"),
          new Promise((_, r) => setTimeout(() => r(new Error("db timeout")), 2000))
        ]).then(() => true).catch(() => false)
      : false;
    body.db = probe ? "ok" : "down";
    if (!probe) body.ok = false;
  } catch(e) { body.db = "down"; body.ok = false; }
  // Poll-loop staleness: up to 2 poll intervals (default 30s each = 60s) plus slack
  if (body.last_poll_s !== null && body.last_poll_s > 120) {
    body.ok = false;
    body.reason = "poll_loop_stalled";
  }
  if (strict && body.servers === 0) {
    body.ok = false;
    body.reason = body.reason || "no_servers_loaded";
  }
  res.status(body.ok ? 200 : 503).json(body);
});

// -- Shared validation helpers -----------------------------------------------

/**
 * Linear-time email sanity check (bounded quantifiers prevent ReDoS).
 * Not a full RFC-5321 parser — just keeps obviously invalid values out of the DB.
 */
function isValidEmail(s) {
  if (typeof s !== "string" || s.length > 320) return false;
  return /^[^\s@]{1,64}@[^\s@]{1,253}\.[^\s@]{1,63}$/.test(s);
}

// Human-readable duration string — "2m 14s", "1h 05m", "3d 4h". Used in incident
// update messages ("restored after 2m 14s") and on the public incident page.
function fmtDuration(seconds) {
  const s = Math.max(0, Math.round(Number(seconds) || 0));
  if (s < 60)    return `${s}s`;
  if (s < 3600)  return `${Math.floor(s/60)}m ${s%60}s`;
  if (s < 86400) {
    const h = Math.floor(s/3600), m = Math.floor((s%3600)/60);
    return `${h}h ${String(m).padStart(2,"0")}m`;
  }
  const d = Math.floor(s/86400), h = Math.floor((s%86400)/3600);
  return `${d}d ${h}h`;
}

// Address ranges a CONTROLLER may never resolve to (T-1349). The old checks
// matched only 127.0.0.1 exactly, so 127.0.0.2, ::ffff:7f00:1, 100.64/10 and
// most of 0/8 passed. net.BlockList also matches IPv4-mapped IPv6 forms
// (::ffff:a.b.c.d / ::ffff:xxxx:xxxx) against the IPv4 rules.
const CONTROLLER_BLOCKLIST = new net.BlockList();
for (const [a, p] of [["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8],
                      ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.168.0.0", 16],
                      ["192.88.99.0", 24], ["198.18.0.0", 15], ["224.0.0.0", 4], ["240.0.0.0", 4]]) {
  CONTROLLER_BLOCKLIST.addSubnet(a, p, "ipv4");
}
// 2002::/16 (6to4) and 2001::/32 (Teredo) can embed an IPv4 address.
for (const [a, p] of [["::", 127], ["fc00::", 7], ["fe80::", 10], ["ff00::", 8], ["64:ff9b::", 96],
                      ["2002::", 16], ["2001::", 32]]) {
  CONTROLLER_BLOCKLIST.addSubnet(a, p, "ipv6");
}
// Cloud instance-metadata ranges. Blocked for EVERY outbound request (monitor
// HTTP checks and webhooks too), unlike private/LAN ranges, which monitors must
// be able to reach.
const METADATA_BLOCKLIST = new net.BlockList();
METADATA_BLOCKLIST.addSubnet("169.254.0.0", 16, "ipv4");
METADATA_BLOCKLIST.addSubnet("fd00:ec2::", 32, "ipv6");
METADATA_BLOCKLIST.addAddress("100.100.100.200", "ipv4");   // Alibaba Cloud

function ipInList(list, address) {
  const a = String(address || "").toLowerCase().replace(/^\[|\]$/g, "");
  const fam = net.isIP(a);
  if (!fam) return false;
  return list.check(a, fam === 4 ? "ipv4" : "ipv6");
}

function isPrivateOrLocalIp(host) {
  return ipInList(CONTROLLER_BLOCKLIST, host);
}

// A dns.lookup replacement for outbound sockets that refuses blocked addresses
// AT CONNECT TIME. Checking a hostname once and then letting the HTTP client
// resolve it again leaves a DNS-rebinding window: a short-TTL record can answer
// public for the check and internal for the connection. Passing this as the
// socket's `lookup` makes the address that is checked the one that is used.
// Handles both call shapes net.connect uses (with and without `all: true`).
function guardedLookup(isBlocked, label) {
  return (hostname, options, callback) => {
    if (typeof options === "function") { callback = options; options = {}; }
    if (typeof options === "number") options = { family: options };
    require("dns").lookup(hostname, { ...options, all: true }, (err, addrs) => {
      if (err) return callback(err);
      const bad = (addrs || []).find(a => isBlocked(a.address));
      if (bad || !addrs || !addrs.length) {
        const e = new Error(`${label}: ${hostname} resolves to a blocked address`);
        e.code = "EADDRBLOCKED";
        return callback(e);
      }
      if (options.all) return callback(null, addrs);
      callback(null, addrs[0].address, addrs[0].family);
    });
  };
}
const controllerLookup = guardedLookup(isPrivateOrLocalIp, "controller");
const metadataLookup   = guardedLookup(a => ipInList(METADATA_BLOCKLIST, a), "metadata");

async function assertAllowedControllerHost(hostname) {
  const host = String(hostname || "").toLowerCase();
  if (!host) throw new Error("Invalid hostname in controller URL");
  if (host === "localhost" || host.endsWith(".localhost")) {
    throw new Error("Controller hostname is not allowed");
  }

  const allowlist = String(process.env.OMADA_CONTROLLER_HOST_ALLOWLIST || "")
    .split(",")
    .map(s => s.trim().toLowerCase())
    .filter(Boolean);
  if (allowlist.length > 0) {
    const ok = allowlist.some(entry => host === entry || host.endsWith(`.${entry}`));
    if (!ok) throw new Error("Controller hostname not in allow-list");
  }

  if (isPrivateOrLocalIp(host)) throw new Error("Controller IP is not allowed");

  try {
    const records = await dns.lookup(host, { all: true });
    if (!records || records.length === 0) throw new Error("No DNS records found");
    for (const rec of records) {
      if (rec && rec.address && isPrivateOrLocalIp(rec.address)) {
        throw new Error("Controller resolves to a private/local address");
      }
    }
  } catch (e) {
    if (e && e.message && e.message.includes("private/local")) throw e;
    throw new Error("Controller hostname could not be validated");
  }
}

/**
 * Parse, validate, and reconstruct a controller base URL from its components only.
 * Accepts only http/https. Returns a clean origin string (protocol + host + port)
 * built from parsed fields — never from the raw input — so downstream fetch() calls
 * receive a value that cannot carry attacker-controlled path/query segments.
 */
async function sanitizeBaseUrl(rawUrl) {
  let parsed;
  try { parsed = new URL(rawUrl); } catch { throw new Error("Invalid controller URL"); }
  // Only http/https allowed — pick protocol from a fixed allow-list
  const proto = parsed.protocol === "https:" ? "https:" : parsed.protocol === "http:" ? "http:" : null;
  if (!proto) throw new Error("Controller URL must use http:// or https://");

  const rawHost = (parsed.hostname || "").toLowerCase();
  if (!rawHost) throw new Error("Invalid hostname in controller URL");
  if (rawHost === "localhost") throw new Error("Controller URL hostname is not allowed");

  // Reject private/local IP literals (any form the URL parser normalises to,
  // including IPv4-mapped IPv6) to prevent SSRF into internal networks.
  if (isPrivateOrLocalIp(rawHost)) {
    throw new Error("Controller URL points to a disallowed private/local address");
  }
  const isIpv4 = /^(?:\d{1,3}\.){3}\d{1,3}$/.test(rawHost);
  if (isIpv4) {
    const oct = rawHost.split(".").map(n => parseInt(n, 10));
    const valid = oct.length === 4 && oct.every(n => Number.isInteger(n) && n >= 0 && n <= 255);
    if (!valid) throw new Error("Invalid IPv4 hostname in controller URL");
    const [a, b] = oct;
    if (
      a === 127 ||                 // loopback
      a === 10 ||                  // private
      (a === 172 && b >= 16 && b <= 31) || // private
      (a === 192 && b === 168) ||  // private
      (a === 169 && b === 254) ||  // link-local
      a === 0                      // invalid/current network
    ) {
      throw new Error("Controller URL points to a disallowed private/local address");
    }
  }

  // Basic IPv6 local-range checks (URL.hostname is de-bracketed).
  if (rawHost.includes(":")) {
    if (rawHost === "::1" || rawHost.startsWith("fe80:") || rawHost.startsWith("fc") || rawHost.startsWith("fd")) {
      throw new Error("Controller URL points to a disallowed private/local address");
    }
  }

  // Whitelist-filter each DNS label to [a-zA-Z0-9-] — explicit character-class
  // replacement that CodeQL's taint analysis recognises as breaking the SSRF taint chain.
  const hostname = parsed.hostname
    .split(".")
    .map(label => label.replace(/[^a-zA-Z0-9\-]/g, ""))
    .filter(Boolean)
    .join(".");
  if (!hostname) throw new Error("Invalid hostname in controller URL");
  await assertAllowedControllerHost(hostname);
  // Coerce port to a plain integer so no string taint carries through
  const port = parsed.port ? `:${parseInt(parsed.port, 10)}` : "";
  return `${proto}//${hostname}${port}`;
}

// Cloud instance-metadata endpoints. These are never a legitimate monitor or
// webhook target, but they are the classic SSRF prize (IAM credentials, etc.).
// We block them by host without touching private/LAN ranges, because monitoring
// internal hosts (10.x, 192.168.x, LTE probe IPs, Omada controllers) is exactly
// what this app is for. Kept deliberately narrow so we never break real checks.
const BLOCKED_METADATA_HOSTS = new Set([
  "169.254.169.254",        // AWS / GCP / Azure / OpenStack IMDS
  "169.254.170.2",          // AWS ECS task metadata
  "fd00:ec2::254",          // AWS IMDS over IPv6
  "metadata.google.internal",
  "metadata",
]);

/**
 * Reconstruct a full URL (origin + path + query) from parsed components only.
 * Breaks the CodeQL taint chain so user-supplied input never flows directly
 * into an outgoing request. Path segments are encoded to prevent traversal.
 */
function sanitizeRequestUrl(rawUrl) {
  let parsed;
  try { parsed = new URL(rawUrl); } catch { throw new Error("Invalid URL"); }
  if (!["http:", "https:"].includes(parsed.protocol)) {
    throw new Error("URL must use http:// or https://");
  }
  // unwrap [ipv6] and drop a trailing dot ("metadata.google.internal." is the
  // same name and used to slip past the set lookup).
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
  if (BLOCKED_METADATA_HOSTS.has(host) || ipInList(METADATA_BLOCKLIST, host)) {
    throw new Error("Refusing to request cloud-metadata endpoint");
  }
  const port = parsed.port ? `:${parsed.port}` : "";
  const origin = `${parsed.protocol}//${parsed.hostname}${port}`;
  // Re-encode each path segment to neutralise any traversal sequences ("../")
  const safePath = parsed.pathname
    .split("/")
    .map(seg => encodeURIComponent(decodeURIComponent(seg)))
    .join("/");
  const safeSearch = parsed.search; // query string kept as-is; already encoded by URL parser
  return `${origin}${safePath}${safeSearch}`;
}

/**
 * Sanitize a value used as a single URL path segment (e.g. a location ID).
 * Allows only characters that appear in Square / API IDs — alphanumeric, hyphen,
 * underscore. Rejects anything that could be used for path traversal.
 */
function sanitizePathSegment(value) {
  const str = String(value || "").trim();
  if (!/^[A-Za-z0-9_\-]+$/.test(str)) throw new Error(`Invalid path segment: "${str}"`);
  return str;
}

function sanitizeControllerPath(rawPath) {
  const str = String(rawPath || "");
  if (!str.startsWith("/")) throw new Error("Invalid controller API path");
  const [pathOnly, queryString] = str.split("?");
  const safePath = pathOnly
    .split("/")
    .map(seg => seg.replace(/[^A-Za-z0-9\-_.:@!$&'()*+,;=~]/g, ""))
    .join("/");
  const safeQuery = queryString
    ? "?" + queryString.replace(/[^A-Za-z0-9\-_.~=&%]/g, "")
    : "";
  return `${safePath}${safeQuery}`;
}

async function buildControllerUrl(rawBaseUrl, rawPath) {
  const safeBase = await sanitizeBaseUrl(rawBaseUrl);
  const baseUrl = new URL(safeBase);
  const requestUrl = new URL("http://example.invalid/");
  requestUrl.protocol = baseUrl.protocol;
  requestUrl.hostname = baseUrl.hostname;
  requestUrl.port = baseUrl.port;

  const [pathOnly, queryString] = sanitizeControllerPath(rawPath).split("?");
  requestUrl.pathname = pathOnly;
  requestUrl.search = queryString ? `?${queryString}` : "";

  return requestUrl;
}

/**
 * Sanitize a hostname or IP used in a shell command (ping) or TCP connection.
 * Allows only characters valid in DNS names and IPv4/IPv6 literals.
 */
function sanitizeHost(raw) {
  const str = String(raw || "").trim();
  if (!/^[A-Za-z0-9.\-:\[\]]+$/.test(str) || str.length > 253) {
    throw new Error(`Invalid host: "${str}"`);
  }
  // No real hostname or IP literal starts with "-". Allowing one let a monitor's
  // host be read by ping as an OPTION (e.g. "-c99999999"), turning a check into a
  // process that never exits.
  if (str.startsWith("-")) throw new Error(`Invalid host: "${str}"`);
  return str;
}

// -- Health check (Docker HEALTHCHECK / reverse proxy probe) -----------------
// Lightweight liveness+DB ping. Returns 200 when the DB pool responds to
// SELECT 1, 503 otherwise. No auth. No session. Not logged to the system log.
app.get("/healthz", pageLimiter, async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  try {
    if (!db) return res.status(503).json({ ok: false, db: "not-initialized" });
    // Short probe so an unresponsive pool reports 503 within the Docker
    // HEALTHCHECK timeout instead of hanging the check.
    await withDbTimeout(db.query("SELECT 1"), "SELECT 1 /* healthz */", 5000);
    res.json({
      ok:      true,
      version: APP_VERSION,
      uptime:  Math.floor(process.uptime()),
      db:      "ok",
      db_query_timeouts:  dbQueryTimeouts,
      db_pool_recreations: dbPoolRecreations
    });
  } catch (e) {
    res.status(503).json({ ok: false, db: "down" });
  }
});

// Auth middleware � protects admin routes
function requireAuth(req, res, next) {
  if (req.session && req.session.userId) return next();
  res.status(401).json({ error: "Unauthorized" });
}

// For HTML page routes — redirect to /login instead of returning JSON 401
function requireAuthPage(req, res, next) {
  if (req.session && req.session.userId) return next();
  res.redirect("/login");
}

// Admin-only middleware
function requireAdmin(req, res, next) {
  if (req.session && req.session.userId && req.session.role === "admin") return next();
  if (req.session && req.session.userId) return res.status(403).json({ error: "Forbidden — admin only" });
  res.status(401).json({ error: "Unauthorized" });
}

// Manager-or-admin — elevated write access without full admin privileges.
// Managers can manage servers, groups, webhooks, incidents, and maintenance,
// but cannot access users, settings, audit log, or API keys.
function requireManager(req, res, next) {
  const role = req.session && req.session.role;
  if (req.session && req.session.userId && (role === "admin" || role === "manager")) return next();
  if (req.session && req.session.userId) return res.status(403).json({ error: "Forbidden — manager or admin only" });
  res.status(401).json({ error: "Unauthorized" });
}

// -- Event log ---------------------------------------------------------------
// Dual-purpose: drives the admin UI live log stream (in-memory ring buffer +
// SSE fanout) and also emits structured JSON via pino for container logs /
// log aggregators.
function addLog(entry) {
  const record = { id: Date.now() + Math.random(), ts: new Date().toISOString(), ...entry };
  eventLog.push(record);
  if (eventLog.length > LOG_MAX) eventLog.shift();
  const payload = JSON.stringify(record);
  logClients = logClients.filter(r => !r.writableEnded);
  logClients.forEach(r => r.write(`data: ${payload}\n\n`));
  const level = entry.level === "error" ? "error" : entry.level === "warn" ? "warn" : "info";
  logger[level]({ server: entry.server || undefined }, entry.message);
}

// -- Audit log -----------------------------------------------------------------
// Fire-and-forget structured record of significant user actions. Never throws
// — if the DB write fails we log a warning but don't interrupt the request.
async function addAuditLog({ userId, username, action, resourceType, resourceId, resourceName, detail, ip }) {
  try {
    if (!db) return;
    await db.query(
      `INSERT INTO status_audit_log
         (user_id, username, action, resource_type, resource_id, resource_name, detail, ip)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [userId || null, username || null, action,
       resourceType || null, resourceId != null ? String(resourceId) : null,
       resourceName || null, detail || null, ip || null]
    );
  } catch(e) {
    logger.warn({ err: e.message }, "audit log write failed");
  }
}

// -- Database pool -------------------------------------------------------------
// Every query is capped at DB_QUERY_TIMEOUT_MS so a slow or black-holed
// statement fails fast instead of pinning a pool connection forever (and, with
// no timeout, every later request queued behind it forever too). MariaDB is
// also told to kill statements server-side after the same interval so the
// connection actually comes back to the pool.
const DB_QUERY_TIMEOUT_MS = Math.max(5000, parseInt(process.env.DB_QUERY_TIMEOUT_MS) || 60 * 1000);
const DB_STATEMENT_CAP_S  = Math.max(30, parseInt(process.env.DB_STATEMENT_CAP_S) || 300);
const DB_POOL_SIZE        = Math.max(2, parseInt(process.env.DB_POOL_SIZE) || 10);
let dbQueryTimeouts = 0;

function withDbTimeout(promise, sql, ms = DB_QUERY_TIMEOUT_MS) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      dbQueryTimeouts += 1;
      const err = new Error(`DB query timed out after ${ms}ms`);
      err.code = "DB_QUERY_TIMEOUT";
      err.sql  = String((sql && sql.sql) || sql || "").replace(/\s+/g, " ").slice(0, 160);
      reject(err);
    }, ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function createDbPool() {
  const pool = mysql.createPool({
    host: DB_HOST, port: DB_PORT,
    user: DB_USER, password: DB_PASS,
    database: DB_NAME,
    waitForConnections: true,
    connectionLimit: DB_POOL_SIZE,
    timezone: "local",
    connectTimeout: 10 * 1000,
    enableKeepAlive: true,
    keepAliveInitialDelay: 10 * 1000
  });
  // Server-side statement cap: MariaDB syntax first, MySQL 5.7+/8 fallback.
  // Both are best-effort — an unsupported variable just leaves the client-side
  // timeout in charge.
  const secs = DB_STATEMENT_CAP_S;
  (pool.pool || pool).on("connection", (conn) => {
    conn.query(`SET SESSION max_statement_time=${secs}`, (err) => {
      if (err) conn.query(`SET SESSION MAX_EXECUTION_TIME=${secs * 1000}`, () => {});
    });
  });
  const rawQuery   = pool.query.bind(pool);
  const rawExecute = pool.execute.bind(pool);
  pool.query   = (sql, ...rest) => withDbTimeout(rawQuery(sql, ...rest), sql);
  pool.execute = (sql, ...rest) => withDbTimeout(rawExecute(sql, ...rest), sql);
  return pool;
}

// Watchdog: a cheap probe every 30s. If the pool cannot answer SELECT 1 three
// times in a row (every connection wedged behind stuck statements, or sockets
// black-holed by a network blip), swap in a fresh pool so the app recovers
// without a container restart. The old pool is drained in the background.
const DB_WATCHDOG_INTERVAL_MS = 30 * 1000;
const DB_WATCHDOG_PROBE_MS    = 10 * 1000;
const DB_WATCHDOG_MAX_FAILURES = 3;
let dbWatchdogFailures = 0;
let dbPoolRecreations  = 0;
async function dbWatchdog() {
  if (!db) return;
  try {
    await withDbTimeout(db.query("SELECT 1"), "SELECT 1 /* watchdog */", DB_WATCHDOG_PROBE_MS);
    dbWatchdogFailures = 0;
  } catch (e) {
    dbWatchdogFailures += 1;
    addLog({ level:"warn", server:"system", message:`DB watchdog probe failed (${dbWatchdogFailures}/${DB_WATCHDOG_MAX_FAILURES}): ${e.message}` });
    if (dbWatchdogFailures >= DB_WATCHDOG_MAX_FAILURES) recreateDbPool("watchdog");
  }
}
function recreateDbPool(reason) {
  const old = db;
  db = createDbPool();
  dbWatchdogFailures = 0;
  dbPoolRecreations += 1;
  addLog({ level:"error", server:"system", message:`DB pool unresponsive — replaced it (${reason}); ${dbQueryTimeouts} query timeout(s) so far` });
  if (!old) return;
  old.end().catch(() => {});
  // end() waits politely for every connection; a black-holed socket never
  // answers, so force the stragglers closed after a grace period.
  setTimeout(() => {
    try { ((old.pool || old)._allConnections.toArray() || []).forEach(c => { try { c.destroy(); } catch(_) {} }); } catch(_) {}
  }, 5000).unref();
}

// -- Database setup ------------------------------------------------------------
async function initDB() {
  // Retry loop � MariaDB may not be ready immediately on first boot
  for (let attempt = 1; attempt <= 10; attempt++) {
    try {
      db = createDbPool();
      await db.query("SELECT 1"); // test connection
      addLog({ level:"info", server:"system", message:`Database connected (${DB_HOST}:${DB_PORT}/${DB_NAME})` });
      break;
    } catch(err) {
      addLog({ level:"warn", server:"system", message:`DB connect attempt ${attempt}/10 failed: ${err.message}` });
      if (attempt === 10) throw err;
      await new Promise(r => setTimeout(r, 3000));
    }
  }

  // Create tables
  await db.query(`
    CREATE TABLE IF NOT EXISTS status_users (
      id            INT AUTO_INCREMENT PRIMARY KEY,
      username      VARCHAR(100) UNIQUE NOT NULL,
      password_hash VARCHAR(255) DEFAULT NULL,
      role          ENUM('admin','manager','viewer') NOT NULL DEFAULT 'viewer',
      first_name    VARCHAR(100) DEFAULT NULL,
      last_name     VARCHAR(100) DEFAULT NULL,
      email         VARCHAR(255) DEFAULT NULL,
      google_id     VARCHAR(100) DEFAULT NULL,
      created_at    TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);

  // Add/upgrade role column for upgrading from older versions
  try {
    await db.query("ALTER TABLE status_users ADD COLUMN role ENUM('admin','manager','viewer') NOT NULL DEFAULT 'viewer'");
  } catch(e) { /* column already exists — modify in-place to include manager */ }
  try {
    await db.query("ALTER TABLE status_users MODIFY COLUMN role ENUM('admin','manager','viewer') NOT NULL DEFAULT 'viewer'");
  } catch(e) { /* ignore */ }
  try {
    await db.query("ALTER TABLE status_users ADD COLUMN first_name VARCHAR(100) DEFAULT NULL");
  } catch(e) { /* column already exists */ }
  try {
    await db.query("ALTER TABLE status_users ADD COLUMN last_name VARCHAR(100) DEFAULT NULL");
  } catch(e) { /* column already exists */ }
  try {
    await db.query("ALTER TABLE status_users ADD COLUMN email VARCHAR(255) DEFAULT NULL");
  } catch(e) { /* column already exists */ }
  try {
    await db.query("ALTER TABLE status_users ADD COLUMN google_id VARCHAR(100) DEFAULT NULL");
  } catch(e) { /* column already exists */ }
  try {
    await db.query("ALTER TABLE status_users MODIFY COLUMN password_hash VARCHAR(255) DEFAULT NULL");
  } catch(e) { /* already nullable */ }

  await db.query(`
    CREATE TABLE IF NOT EXISTS status_servers (
      id                VARCHAR(150) PRIMARY KEY,
      name              VARCHAR(255) NOT NULL,
      host              VARCHAR(255) NOT NULL,
      description       TEXT,
      category          VARCHAR(100) DEFAULT NULL,
      sub_category      VARCHAR(100) DEFAULT NULL,
      tags              JSON,
      checks            JSON,
      sort_order        INT DEFAULT 0,
      poll_interval_sec INT NOT NULL DEFAULT 30,
      failure_threshold INT NOT NULL DEFAULT 1,
      created_at        TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at        TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
    )
  `);
  try {
    await db.query("ALTER TABLE status_servers ADD COLUMN poll_interval_sec INT NOT NULL DEFAULT 30");
  } catch(e) { /* column already exists */ }
  try {
    await db.query("ALTER TABLE status_servers ADD COLUMN category VARCHAR(100) DEFAULT NULL");
  } catch(e) { /* column already exists */ }
  try {
    await db.query("ALTER TABLE status_servers ADD COLUMN sub_category VARCHAR(100) DEFAULT NULL");
  } catch(e) { /* column already exists */ }
  try {
    await db.query("ALTER TABLE status_servers ADD COLUMN failure_threshold INT NOT NULL DEFAULT 1");
  } catch(e) { /* column already exists */ }
  // Runbook: free-form markdown that on-call can read on the detail panel when a
  // server is down. Kept as TEXT (up to ~64KB) — long enough for multi-step playbooks,
  // short enough to keep the single-row payload cheap.
  try {
    await db.query("ALTER TABLE status_servers ADD COLUMN runbook TEXT DEFAULT NULL");
  } catch(e) { /* column already exists */ }
  try {
    await db.query("ALTER TABLE status_servers ADD COLUMN sla_target DECIMAL(5,2) DEFAULT NULL");
  } catch(e) { /* column already exists */ }
  try {
    await db.query("ALTER TABLE status_servers ADD COLUMN enabled TINYINT(1) NOT NULL DEFAULT 1");
  } catch(e) { /* column already exists */ }

  await db.query(`
    CREATE TABLE IF NOT EXISTS status_history (
      id          BIGINT AUTO_INCREMENT PRIMARY KEY,
      server_id   VARCHAR(150) NOT NULL,
      check_type  VARCHAR(50)  NOT NULL,
      ok          TINYINT(1)   NOT NULL,
      response_ms INT          DEFAULT NULL,
      detail      VARCHAR(255) DEFAULT NULL,
      checked_at  TIMESTAMP    DEFAULT CURRENT_TIMESTAMP,
      INDEX idx_server_time (server_id, checked_at)
    )
  `);

  // Per-server, per-day check counters maintained by recordHistory. The 30-day
  // uptime figure is read from here (a few hundred tiny rows) instead of
  // aggregating millions of status_history rows on demand.
  await db.query(`
    CREATE TABLE IF NOT EXISTS status_uptime_daily (
      server_id VARCHAR(150) NOT NULL,
      day       DATE         NOT NULL,
      total     INT          NOT NULL DEFAULT 0,
      up        INT          NOT NULL DEFAULT 0,
      PRIMARY KEY (server_id, day),
      INDEX idx_day (day)
    )
  `);

  await db.query(`
    CREATE TABLE IF NOT EXISTS status_incidents (
      id          BIGINT AUTO_INCREMENT PRIMARY KEY,
      server_id   VARCHAR(150) NOT NULL,
      server_name VARCHAR(255) NOT NULL,
      started_at  TIMESTAMP NOT NULL,
      ended_at    TIMESTAMP NULL DEFAULT NULL,
      duration_s  INT       NULL DEFAULT NULL,
      cause       VARCHAR(255) DEFAULT NULL,
      INDEX idx_server (server_id)
    )
  `);

  // Additive incident columns for the public incident page:
  //   title  — optional custom headline (falls back to server_name + cause)
  //   status — investigating → identified → monitoring → resolved
  //   impact — minor / major / critical
  //   public — 1 = show on public incident page, 0 = hidden
  // All default to sensible values so existing auto-detected incidents keep working.
  try { await db.query("ALTER TABLE status_incidents ADD COLUMN title VARCHAR(200) DEFAULT NULL"); } catch(e) {}
  try { await db.query("ALTER TABLE status_incidents ADD COLUMN status ENUM('investigating','identified','monitoring','resolved') NOT NULL DEFAULT 'investigating'"); } catch(e) {}
  try { await db.query("ALTER TABLE status_incidents ADD COLUMN impact ENUM('minor','major','critical') NOT NULL DEFAULT 'minor'"); } catch(e) {}
  try { await db.query("ALTER TABLE status_incidents ADD COLUMN public TINYINT(1) NOT NULL DEFAULT 1"); } catch(e) {}

  // Dashboard banners — persistent announcement bars shown at the top of the
  // public dashboard. group_id NULL means global (shows on every dashboard);
  // a numeric group_id scopes the banner to one group. Time window (starts_at /
  // ends_at) is optional; NULL endpoints mean "always" on that side. dismissible
  // controls whether visitors can hide it for their session.
  await db.query(`
    CREATE TABLE IF NOT EXISTS status_banners (
      id           INT AUTO_INCREMENT PRIMARY KEY,
      group_id     INT NULL,
      title        VARCHAR(200) DEFAULT NULL,
      message      TEXT NOT NULL,
      severity     ENUM('info','warning','critical','success') NOT NULL DEFAULT 'info',
      link_url     VARCHAR(500) DEFAULT NULL,
      link_text    VARCHAR(100) DEFAULT NULL,
      active       TINYINT(1) NOT NULL DEFAULT 1,
      dismissible  TINYINT(1) NOT NULL DEFAULT 1,
      starts_at    DATETIME NULL DEFAULT NULL,
      ends_at      DATETIME NULL DEFAULT NULL,
      created_by   INT NULL,
      created_at   TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      INDEX idx_group (group_id),
      INDEX idx_active (active, starts_at, ends_at)
    )
  `);

  // Timeline of operator-authored updates for an incident.
  // Each status transition (investigating → identified, etc.) appends one row.
  // The message field supports plain text / minimal markdown — rendered escaped on the public page.
  await db.query(`
    CREATE TABLE IF NOT EXISTS status_incident_updates (
      id           BIGINT AUTO_INCREMENT PRIMARY KEY,
      incident_id  BIGINT NOT NULL,
      status       ENUM('investigating','identified','monitoring','resolved') NOT NULL,
      message      TEXT NOT NULL,
      created_by   INT NULL,
      created_at   TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      INDEX idx_incident (incident_id, created_at)
    )
  `);

  // Maintenance windows: planned downtime that suppresses alerts.
  // One row per server per window — if you want a multi-server window, create N rows.
  await db.query(`
    CREATE TABLE IF NOT EXISTS status_maintenance_windows (
      id           INT AUTO_INCREMENT PRIMARY KEY,
      server_id    VARCHAR(150) NOT NULL,
      title        VARCHAR(200) NOT NULL,
      notes        TEXT,
      start_time   DATETIME NOT NULL,
      end_time     DATETIME NOT NULL,
      created_by   INT NULL,
      created_at   TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      INDEX idx_server (server_id),
      INDEX idx_window (start_time, end_time)
    )
  `);

  // Many-to-many: a server can belong to multiple dashboards (groups)
  await db.query(`
    CREATE TABLE IF NOT EXISTS status_server_group_map (
      server_id  VARCHAR(150) NOT NULL,
      group_id   INT          NOT NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (server_id, group_id),
      INDEX idx_server (server_id),
      INDEX idx_group (group_id)
    )
  `);

  // One-time data migration: if the new map table is empty but servers have legacy group_id values,
  // back-fill the map from the old column. After this, the column is a fossil — we only read the map.
  try {
    const [mapCount] = await db.query("SELECT COUNT(*) AS cnt FROM status_server_group_map");
    if (mapCount[0].cnt === 0) {
      const [legacy] = await db.query("SELECT id, group_id FROM status_servers WHERE group_id IS NOT NULL");
      if (legacy.length > 0) {
        const values = legacy.map(r => [r.id, r.group_id]);
        await db.query("INSERT INTO status_server_group_map (server_id, group_id) VALUES ?", [values]);
        addLog({ level:"info", server:"system", message:`Migrated ${legacy.length} server→group assignments into the new many-to-many map` });
      }
    }
  } catch(e) {
    addLog({ level:"warn", server:"system", message:`server→group migration skipped: ${e.message}` });
  }

  // Per-user dashboard access — viewers only see servers in groups they're explicitly granted
  await db.query(`
    CREATE TABLE IF NOT EXISTS status_user_groups (
      user_id    INT NOT NULL,
      group_id   INT NOT NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (user_id, group_id),
      INDEX idx_user (user_id),
      INDEX idx_group (group_id)
    )
  `);

  await db.query(`
    CREATE TABLE IF NOT EXISTS status_omada_controllers (
      id            INT AUTO_INCREMENT PRIMARY KEY,
      name          VARCHAR(150) NOT NULL,
      base_url      VARCHAR(255) NOT NULL,
      client_id     VARCHAR(255) NOT NULL,
      client_secret VARCHAR(255) NOT NULL,
      omadac_id     VARCHAR(64)  DEFAULT NULL,
      verify_tls    TINYINT(1)   NOT NULL DEFAULT 1,
      mode          VARCHAR(16)  NOT NULL DEFAULT 'standard',
      group_id      INT          DEFAULT NULL,
      last_error    TEXT         DEFAULT NULL,
      created_at    TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);
  // Upgrade-safe: add group_id column for installs that pre-date per-group ownership
  try {
    await db.query("ALTER TABLE status_omada_controllers ADD COLUMN group_id INT DEFAULT NULL");
  } catch(e) { /* column already exists */ }

  // Many-to-many: Omada controller ↔ groups (replaces the single group_id column)
  await db.query(`
    CREATE TABLE IF NOT EXISTS status_omada_controller_groups (
      controller_id INT NOT NULL,
      group_id      INT NOT NULL,
      PRIMARY KEY (controller_id, group_id),
      INDEX idx_ctrl  (controller_id),
      INDEX idx_group (group_id)
    )
  `);
  // One-time migration: seed the map table from the legacy group_id column
  try {
    const [legacy] = await db.query("SELECT id, group_id FROM status_omada_controllers WHERE group_id IS NOT NULL");
    if (legacy.length) {
      const vals = legacy.map(r => [r.id, r.group_id]);
      await db.query("INSERT IGNORE INTO status_omada_controller_groups (controller_id, group_id) VALUES ?", [vals]);
    }
  } catch(e) { /* already migrated */ }

  // Add mode column on existing installs
  try {
    await db.query("ALTER TABLE status_omada_controllers ADD COLUMN mode VARCHAR(16) NOT NULL DEFAULT 'standard'");
  } catch(e) { /* column already exists, ignore */ }


  await db.query(`
    CREATE TABLE IF NOT EXISTS status_unifi_controllers (
      id         INT AUTO_INCREMENT PRIMARY KEY,
      name       VARCHAR(150) NOT NULL,
      base_url   VARCHAR(255) NOT NULL,
      username   VARCHAR(255) DEFAULT NULL,
      password   VARCHAR(255) DEFAULT NULL,
      api_key    VARCHAR(512) DEFAULT NULL,
      verify_tls TINYINT(1)   NOT NULL DEFAULT 1,
      group_id   INT          DEFAULT NULL,
      last_error TEXT         DEFAULT NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);
  await db.query(`
    CREATE TABLE IF NOT EXISTS status_unifi_controller_groups (
      controller_id INT NOT NULL,
      group_id      INT NOT NULL,
      PRIMARY KEY (controller_id, group_id),
      INDEX idx_ctrl  (controller_id),
      INDEX idx_group (group_id)
    )
  `);

  await db.query(`
    CREATE TABLE IF NOT EXISTS status_square_accounts (
      id             INT AUTO_INCREMENT PRIMARY KEY,
      name           VARCHAR(150) NOT NULL,
      application_id VARCHAR(255) DEFAULT '',
      access_token   VARCHAR(255) NOT NULL,
      environment    VARCHAR(16)  NOT NULL DEFAULT 'production',
      created_by     INT DEFAULT NULL,
      created_at     TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);
  try {
    await db.query("ALTER TABLE status_square_accounts ADD COLUMN application_id VARCHAR(255) DEFAULT ''");
  } catch(e) { /* column already exists */ }
  try {
    await db.query("ALTER TABLE status_square_accounts ADD COLUMN created_by INT DEFAULT NULL");
  } catch(e) { /* column already exists */ }

  await db.query(`
    CREATE TABLE IF NOT EXISTS status_groups (
      id            INT AUTO_INCREMENT PRIMARY KEY,
      slug          VARCHAR(64)  UNIQUE NOT NULL,
      name          VARCHAR(150) NOT NULL,
      description   VARCHAR(255) DEFAULT '',
      logo_text     VARCHAR(8)   DEFAULT '',
      logo_image    MEDIUMTEXT   DEFAULT NULL,
      accent_color  VARCHAR(16)  DEFAULT '#2a7fff',
      bg_color      VARCHAR(16)  DEFAULT NULL,
      default_theme VARCHAR(8)   NOT NULL DEFAULT 'dark',
      custom_domain VARCHAR(255) DEFAULT NULL,
      created_at    TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);
  try {
    await db.query("ALTER TABLE status_groups ADD COLUMN custom_domain VARCHAR(255) DEFAULT NULL");
  } catch(e) { /* column already exists */ }
  try {
    await db.query("CREATE UNIQUE INDEX idx_custom_domain ON status_groups (custom_domain)");
  } catch(e) { /* index already exists */ }

  // Upgrade-safe: add columns for installs created before these features
  try {
    await db.query("ALTER TABLE status_groups ADD COLUMN logo_image MEDIUMTEXT DEFAULT NULL");
  } catch(e) { /* column already exists */ }
  try {
    await db.query("ALTER TABLE status_groups ADD COLUMN default_theme VARCHAR(8) NOT NULL DEFAULT 'dark'");
  } catch(e) { /* column already exists */ }
  try {
    await db.query("ALTER TABLE status_groups ADD COLUMN bg_color VARCHAR(16) DEFAULT NULL");
  } catch(e) { /* column already exists */ }
  // Per-dashboard logo size (in pixels, applied to the topbar-icon square). 42 = current default.
  try {
    await db.query("ALTER TABLE status_groups ADD COLUMN logo_size INT NOT NULL DEFAULT 42");
  } catch(e) { /* column already exists */ }
  try {
    await db.query("ALTER TABLE status_groups ADD COLUMN privacy_text MEDIUMTEXT DEFAULT NULL");
  } catch(e) { /* column already exists */ }
  try {
    await db.query("ALTER TABLE status_groups ADD COLUMN terms_text MEDIUMTEXT DEFAULT NULL");
  } catch(e) { /* column already exists */ }

  // Beta: public status page toggle per group
  try {
    await db.query("ALTER TABLE status_groups ADD COLUMN public_enabled TINYINT(1) NOT NULL DEFAULT 0");
  } catch(e) { /* column already exists */ }
  try {
    await db.query("ALTER TABLE status_groups ADD COLUMN custom_css MEDIUMTEXT DEFAULT NULL");
  } catch(e) { /* column already exists */ }
  try {
    await db.query("ALTER TABLE status_groups ADD COLUMN hero_title VARCHAR(200) DEFAULT NULL");
  } catch(e) { /* column already exists */ }
  try {
    await db.query("ALTER TABLE status_groups ADD COLUMN kicker_text VARCHAR(100) DEFAULT NULL");
  } catch(e) { /* column already exists */ }
  try {
    await db.query("ALTER TABLE status_groups ADD COLUMN layout ENUM('default','minimal','grid') NOT NULL DEFAULT 'default'");
  } catch(e) { /* column already exists */ }

  // Many-to-many: Square accounts can be assigned to multiple groups, and viewers assigned
  // to any of those groups can see/use the account in their server checks.
  // Must be created after status_groups: on a fresh database the FK below fails
  // with errno 150 if the referenced table does not exist yet.
  await db.query(`
    CREATE TABLE IF NOT EXISTS status_square_account_groups (
      account_id INT NOT NULL,
      group_id   INT NOT NULL,
      PRIMARY KEY (account_id, group_id),
      FOREIGN KEY (account_id) REFERENCES status_square_accounts(id) ON DELETE CASCADE,
      FOREIGN KEY (group_id)   REFERENCES status_groups(id)          ON DELETE CASCADE
    )
  `);

  // Beta: email subscriptions — allow public visitors to opt in to down/recovery alerts
  await db.query(`
    CREATE TABLE IF NOT EXISTS status_email_subscriptions (
      id                INT AUTO_INCREMENT PRIMARY KEY,
      email             VARCHAR(255) NOT NULL,
      group_id          INT NOT NULL,
      notify_down       TINYINT(1) NOT NULL DEFAULT 1,
      notify_recovery   TINYINT(1) NOT NULL DEFAULT 1,
      unsubscribe_token VARCHAR(64) NOT NULL,
      confirmed         TINYINT(1) NOT NULL DEFAULT 1,
      created_at        TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      UNIQUE KEY uq_email_group (email, group_id),
      FOREIGN KEY (group_id) REFERENCES status_groups(id) ON DELETE CASCADE
    )
  `);

  // Add group_id column to status_servers if upgrading from older version
  try {
    await db.query("ALTER TABLE status_servers ADD COLUMN group_id INT NULL");
  } catch(e) { /* column already exists, ignore */ }

  await db.query(`
    CREATE TABLE IF NOT EXISTS status_webhooks (
      id               INT AUTO_INCREMENT PRIMARY KEY,
      name             VARCHAR(150) NOT NULL,
      url              TEXT         NOT NULL,
      enabled          TINYINT(1)   NOT NULL DEFAULT 1,
      fire_on_down     TINYINT(1)   NOT NULL DEFAULT 1,
      fire_on_recovery TINYINT(1)   NOT NULL DEFAULT 1,
      format           ENUM('auto','generic','discord','slack','email') NOT NULL DEFAULT 'auto',
      group_id         INT          DEFAULT NULL,
      created_at       TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);
  // Upgrade-safe: add group_id column so per-group ownership works on existing installs
  try {
    await db.query("ALTER TABLE status_webhooks ADD COLUMN group_id INT DEFAULT NULL");
  } catch(e) { /* column already exists */ }
  // Upgrade-safe: extend format enum as new integrations are added
  try {
    await db.query("ALTER TABLE status_webhooks MODIFY COLUMN format ENUM('auto','generic','discord','slack','email','teams','telegram','pushover','ntfy') NOT NULL DEFAULT 'auto'");
  } catch(e) { /* already updated */ }

  // Beta: DB-backed server pins — persists across devices when logged in
  await db.query(`
    CREATE TABLE IF NOT EXISTS status_pinned_servers (
      user_id   INT NOT NULL,
      server_id VARCHAR(64) NOT NULL,
      pinned_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (user_id, server_id),
      FOREIGN KEY (user_id) REFERENCES status_users(id) ON DELETE CASCADE
    )
  `);

  // Settings table — key-value store for app-wide config (SMTP, etc.)
  await db.query(`
    CREATE TABLE IF NOT EXISTS status_settings (
      key_name   VARCHAR(64) PRIMARY KEY,
      value      TEXT,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
    )
  `);

  await db.query(`
    CREATE TABLE IF NOT EXISTS status_audit_log (
      id           BIGINT AUTO_INCREMENT PRIMARY KEY,
      ts           DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
      user_id      INT,
      username     VARCHAR(128),
      action       VARCHAR(64)  NOT NULL,
      resource_type VARCHAR(64),
      resource_id  VARCHAR(128),
      resource_name VARCHAR(255),
      detail       TEXT,
      ip           VARCHAR(64),
      INDEX idx_audit_ts     (ts),
      INDEX idx_audit_user   (user_id),
      INDEX idx_audit_action (action)
    )
  `);

  await db.query(`
    CREATE TABLE IF NOT EXISTS status_api_keys (
      id           INT AUTO_INCREMENT PRIMARY KEY,
      name         VARCHAR(150) NOT NULL,
      key_hash     VARCHAR(64)  NOT NULL UNIQUE,
      key_prefix   VARCHAR(12)  NOT NULL,
      scope        VARCHAR(20)  NOT NULL DEFAULT 'read',
      last_used_at TIMESTAMP    NULL DEFAULT NULL,
      created_by   INT          NOT NULL,
      created_at   TIMESTAMP    DEFAULT CURRENT_TIMESTAMP
    )
  `);

  await db.query(`
    CREATE TABLE IF NOT EXISTS status_invite_tokens (
      id         INT AUTO_INCREMENT PRIMARY KEY,
      token      VARCHAR(64) NOT NULL UNIQUE,
      role       ENUM('manager','viewer') NOT NULL DEFAULT 'viewer',
      note       VARCHAR(200) DEFAULT NULL,
      created_by INT NOT NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      expires_at TIMESTAMP NOT NULL,
      used_at    TIMESTAMP NULL DEFAULT NULL,
      used_by    INT NULL DEFAULT NULL,
      INDEX idx_token (token),
      INDEX idx_expires (expires_at)
    )
  `);

  // Beta: geographic coordinates for map view
  try {
    await db.query("ALTER TABLE status_servers ADD COLUMN lat DECIMAL(10,7) DEFAULT NULL");
  } catch(e) { /* column already exists */ }
  try {
    await db.query("ALTER TABLE status_servers ADD COLUMN lng DECIMAL(10,7) DEFAULT NULL");
  } catch(e) { /* column already exists */ }
  try {
    await db.query("ALTER TABLE status_servers ADD COLUMN location_address VARCHAR(500) DEFAULT NULL");
  } catch(e) { /* column already exists */ }

  // Load SMTP config from DB (overrides env vars if set)
  await loadSmtpFromDb();
  await loadTurnstileFromDb();
  await loadGoogleOAuthFromDb();
  await loadMapboxFromDb();
  await loadWeeklyReportFromDb();
  await loadAlertQuietHoursFromDb();

  // No longer auto-creates admin — first user signs up via /login

  // Migrate servers.json ? DB if DB is empty
  const [rows] = await db.query("SELECT COUNT(*) as cnt FROM status_servers");
  if (rows[0].cnt === 0) {
    try {
      const raw = fs.readFileSync(CONFIG_PATH, "utf8");
      const imported = JSON.parse(raw);
      for (const s of imported) {
        await db.query(
          "INSERT IGNORE INTO status_servers (id, name, host, description, tags, checks) VALUES (?,?,?,?,?,?)",
          [s.id, s.name, s.host, s.description||"", JSON.stringify(s.tags||[]), JSON.stringify(s.checks||[])]
        );
      }
      addLog({ level:"info", server:"system", message:`Migrated ${imported.length} server(s) from servers.json to database` });
    } catch(e) {
      addLog({ level:"warn", server:"system", message:`No servers.json to migrate: ${e.message}` });
    }
  }
}

// Return the set of group ids this server currently belongs to (many-to-many)
async function getServerGroupIds(serverId) {
  const [rows] = await db.query(
     "SELECT group_id FROM status_server_group_map WHERE server_id=?",
     [serverId]
  );
  return rows.map(r => r.group_id);
}

// Close any in-flight incidents belonging to a monitor that is being deleted.
//
// The normal resolve path (recordHistory / autoResolveIncidents) is driven by a
// SUCCESSFUL check from the monitor. A deleted monitor is never polled again, so
// it can never produce one — leaving the incident stuck in 'investigating'
// forever. It then keeps showing on the public page and in the weekly report as
// an open outage for a service that no longer exists.
//
// Incidents are deliberately KEPT (not deleted) so the historical record of a
// real outage survives the monitor; they are just resolved and annotated.
// Returns the number of incidents closed.
async function closeIncidentsForDeletedServer(serverId, serverName) {
  if (!db) return 0;
  const [open] = await db.query(
    "SELECT id FROM status_incidents WHERE server_id=? AND ended_at IS NULL",
    [serverId]
  );
  let closed = 0;
  for (const inc of open) {
    // ended_at and duration_s are computed by the DATABASE (NOW() /
    // TIMESTAMPDIFF) rather than from a JS Date. started_at may have been
    // written DB-side, and binding a JS Date through a `timezone: "local"` pool
    // shifts it by the local UTC offset — which can store an ended_at BEFORE
    // started_at and a nonsense duration. Letting the DB do the arithmetic
    // keeps both values in one clock.
    //
    // The `ended_at IS NULL` predicate also claims the incident: the poller may
    // be resolving it concurrently, and only the writer that actually closes it
    // appends the update.
    const [upd] = await db.query(
      `UPDATE status_incidents
          SET status='resolved',
              ended_at=NOW(),
              duration_s=GREATEST(0, TIMESTAMPDIFF(SECOND, started_at, NOW()))
        WHERE id=? AND ended_at IS NULL`,
      [inc.id]
    );
    if (!upd.affectedRows) continue;
    closed += 1;
    const [[row]] = await db.query("SELECT duration_s FROM status_incidents WHERE id=?", [inc.id]);
    const durationS = row ? Number(row.duration_s || 0) : 0;
    await db.query(
      "INSERT INTO status_incident_updates (incident_id, status, message, created_at) VALUES (?,?,?,NOW())",
      [inc.id, "resolved", `Monitor removed — this incident was closed automatically because the monitor for ${serverName || serverId} no longer exists. Open for ${fmtDuration(durationS)} before removal.`]
    );
  }
  if (closed) {
    addLog({ level:"info", server:"admin", message:`Closed ${closed} open incident(s) for removed monitor: ${serverName || serverId}` });
  }
  return closed;
}

// Atomically replace the set of groups a server belongs to with the given list.
// Empty/null clears the server out of all groups.
async function setServerGroupIds(serverId, groupIds) {
  await db.query("DELETE FROM status_server_group_map WHERE server_id=?", [serverId]);
  if (Array.isArray(groupIds) && groupIds.length) {
    const values = groupIds
      .map(g => parseInt(g))
      .filter(Number.isFinite)
      .map(g => [serverId, g]);
    if (values.length) {
      await db.query("INSERT INTO status_server_group_map (server_id, group_id) VALUES ?", [values]);
    }
  }
}

// -- Config loader (from DB) ---------------------------------------------------
async function loadConfig() {
  try {
    const [rows] = await db.query("SELECT * FROM status_servers ORDER BY sort_order, created_at");
    // Load all (server_id, group_id) pairs in one query and bucket them
    const [mapRows] = await db.query("SELECT server_id, group_id FROM status_server_group_map");
    const groupsByServer = {};
    for (const m of mapRows) {
      (groupsByServer[m.server_id] ||= []).push(m.group_id);
    }
    // Snapshot for the anonymous-visibility checks (see canReadGroup below).
    const [publicRows] = await db.query("SELECT id FROM status_groups WHERE public_enabled=1");
    publicGroupIds = new Set(publicRows.map(g => Number(g.id)));
    serverConfig = rows.map(r => ({
      id:                r.id,
      name:              r.name,
      host:              r.host,
      description:       r.description || "",
      category:          r.category || "",
      sub_category:      r.sub_category || "",
      runbook:           r.runbook || "",
      poll_interval_sec: r.poll_interval_sec || 30,
      failure_threshold: Math.max(1, Math.min(10, r.failure_threshold || 1)),
      group_ids:         groupsByServer[r.id] || [],
      tags:              typeof r.tags   === "string" ? JSON.parse(r.tags)   : (r.tags   || []),
      checks:            typeof r.checks === "string" ? JSON.parse(r.checks) : (r.checks || []),
      lat:     r.lat != null ? parseFloat(r.lat) : null,
      lng:     r.lng != null ? parseFloat(r.lng) : null,
      enabled: r.enabled !== 0,
    }));

    serverConfig.forEach(s => {
      if (!serverStatus[s.id]) {
        serverStatus[s.id] = { id:s.id, name:s.name, host:s.host, description:s.description, category:s.category, sub_category:s.sub_category, runbook:s.runbook||"", group_ids:s.group_ids, tags:s.tags, checks:[], overall:"pending", lastChecked:null, uptimeHistory:[], flapping:false, enabled:s.enabled, lat:s.lat||null, lng:s.lng||null };
      } else {
        // Keep group_ids + runbook + enabled in sync on existing entries
        serverStatus[s.id].group_ids = s.group_ids;
        serverStatus[s.id].runbook   = s.runbook || "";
        serverStatus[s.id].enabled   = s.enabled;
      }
    });

    // Remove stale status entries for deleted servers
    const ids = new Set(serverConfig.map(s => s.id));
    Object.keys(serverStatus).forEach(id => { if (!ids.has(id)) delete serverStatus[id]; });

    // Seed uptime history in the background so a large recent-history scan can't
    // block the dashboard or health endpoints from binding during startup.
    const needsHistory = serverConfig.filter(s => !serverStatus[s.id] || !serverStatus[s.id].uptimeHistory || !serverStatus[s.id].uptimeHistory.length);
    if (needsHistory.length && !uptimeHistorySeedInFlight) {
      uptimeHistorySeedInFlight = true;
      const serverIds = needsHistory.map(s => s.id);
      Promise.resolve().then(async () => {
        try {
          const [histRows] = await db.query(
            `SELECT server_id, MIN(ok) AS ok, checked_at
             FROM status_history
             WHERE checked_at >= DATE_SUB(NOW(), INTERVAL 2 DAY)
               AND server_id IN (?)
             GROUP BY server_id, checked_at
             ORDER BY checked_at DESC`,
            [serverIds]
          );
          const histByServer = {};
          for (const r of histRows) {
            (histByServer[r.server_id] ||= []).push(!!r.ok);
          }
          for (const sid of Object.keys(histByServer)) {
            histByServer[sid] = histByServer[sid].reverse().slice(-90);
          }
          for (const sid of serverIds) {
            if (serverStatus[sid] && histByServer[sid]) {
              serverStatus[sid].uptimeHistory = histByServer[sid];
            }
          }
        } catch(e) {
          addLog({ level:"warn", server:"system", message:`uptime history seed skipped: ${e.message}` });
        } finally {
          uptimeHistorySeedInFlight = false;
        }
      });
    }

  } catch(err) {
    addLog({ level:"error", server:"system", message:`loadConfig failed: ${err.message}` });
  }
}

// -- Check functions -----------------------------------------------------------
function pingCheck(host) {
  return new Promise(resolve => {
    let safeHost;
    try { safeHost = sanitizeHost(host); } catch(e) {
      return resolve({ type:"ping", ok:false, detail:`Invalid host: ${e.message}` });
    }
    // execFile, not exec: no shell parses the host, "--" ends option parsing, and
    // a hard timeout guarantees the child is reaped even if ping hangs.
    execFile("ping", ["-c", "2", "-W", "2", "--", safeHost], { timeout: 10000 }, (err, stdout) => {
      if (err) return resolve({ type:"ping", ok:false, detail:"No response" });
      const match = stdout.match(/rtt[^=]+=\s*([\d.]+)\/([\d.]+)/);
      // Keep one decimal for sub-ms pings so we don't store 0
      const raw = match ? parseFloat(match[2]) : null;
      const ms  = raw !== null ? (raw < 1 ? Math.round(raw * 10) / 10 : Math.round(raw)) : null;
      resolve({ type:"ping", ok:true, response_ms: ms, detail: ms !== null ? `${ms}ms` : "ok" });
    });
  });
}

function formatUptime(seconds) {
  if (!seconds || seconds < 0) return null;
  const d = Math.floor(seconds / 86400);
  const h = Math.floor((seconds % 86400) / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  if (d > 0) return `${d}d ${h}h`;
  if (h > 0) return `${h}h ${m}m`;
  return `${m}m`;
}

// Parse Omada uptime — can be a number (seconds or ms) or a string like "11day(s) 21h 57m 13s"
function parseOmadaUptime(val) {
  if (val == null) return null;
  if (typeof val === "number") return val > 1e9 ? Math.round(val / 1000) : val;
  if (typeof val === "string") {
    const d = parseInt(val.match(/(\d+)\s*day/i)?.[1] || 0);
    const h = parseInt(val.match(/(\d+)h/i)?.[1] || 0);
    const m = parseInt(val.match(/(\d+)m/i)?.[1] || 0);
    const total = d * 86400 + h * 3600 + m * 60;
    return total > 0 ? total : null;
  }
  return null;
}

function tcpCheck(host, port, timeout=3000) {
  return new Promise(resolve => {
    const socket = new net.Socket();
    let done = false;
    const t0 = Date.now();
    const finish = (ok, detail, ms=null) => { if(done)return; done=true; socket.destroy(); resolve({type:"tcp",port,ok,response_ms:ms,detail}); };
    socket.setTimeout(timeout);
    socket.on("connect", () => finish(true,  `port ${port} open`, Date.now()-t0));
    socket.on("timeout", () => finish(false, `port ${port} timeout`));
    socket.on("error",   () => finish(false, `port ${port} refused`));
    socket.connect(port, host);
  });
}

// HTTPS agent that disables session caching + keep-alive. Without this, Node reuses
// Counts up↔down alternations in the tail of a boolean history array.
// Used by pollAll() to detect rapid flapping before triggering alerts.
function countFlips(history, window) {
  const w = history.slice(-window);
  let n = 0;
  for (let i = 1; i < w.length; i++) if (w[i] !== w[i - 1]) n++;
  return n;
}

// the TLS session on subsequent polls and getPeerCertificate() returns an empty {} —
// so cert expiry info only shows up on the very first poll and never again.
const httpsNoCacheAgent = new https.Agent({ maxCachedSessions: 0, keepAlive: false });

function httpCheck(url, expectedStatus=200, timeout=5000, showCert=true, contains="", notContains="") {
  return new Promise(settle => {
    // Every exit goes through resolve(), which also cancels the hard deadline.
    let hardDeadline = null;
    const resolve = v => { if (hardDeadline) clearTimeout(hardDeadline); settle(v); };
    // Guard against missing/malformed URLs and case-insensitive protocol detection —
    // "Https://example.com" (capital H) used to slip through startsWith("https") and crash
    // because the http module rejects https:// URLs.
    if (typeof url !== "string" || !url.trim()) {
      return resolve({ type:"http", url, ok:false, detail:"missing URL" });
    }
    let parsedUrl;
    try {
      parsedUrl = new URL(url);
    } catch(e) {
      return resolve({ type:"http", url, ok:false, detail:`invalid URL: ${e.message}` });
    }
    const isHttps = parsedUrl.protocol === "https:";
    if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
      return resolve({ type:"http", url, ok:false, detail:`unsupported protocol: ${parsedUrl.protocol}` });
    }
    // Reconstruct from parsed components only — breaks taint chain so no raw user
    // input flows into the outgoing request (SSRF / path-traversal hardening).
    let safeUrl;
    try { safeUrl = sanitizeRequestUrl(url); } catch(e) {
      return resolve({ type:"http", url, ok:false, detail:`invalid URL: ${e.message}` });
    }
    const lib = isHttps ? https : http;
    // Use the no-cache agent for HTTPS so each poll triggers a fresh TLS handshake
    // (required for getPeerCertificate() to return actual cert data every time).
    // lookup: refuse cloud-metadata addresses at connect time (T-1349); a name
    // that resolves to 169.254.169.254 used to pass sanitizeRequestUrl().
    const reqOpts = { timeout, lookup: metadataLookup };
    if (isHttps) reqOpts.agent = httpsNoCacheAgent;
    const t0 = Date.now();
    // Only read the body when a keyword match is actually configured — keeps the
    // hot path identical for users who don't use content matching.
    const wantsBody = !!(contains || notContains);
    // Cap body buffering at 1 MB so a misbehaving upstream can't balloon memory.
    const MAX_BODY = 1024 * 1024;
    const req = lib.get(safeUrl, reqOpts, res => {
      const response_ms = Date.now() - t0;
      const statusOk = res.statusCode === expectedStatus;
      const result = { type:"http", url, ok: statusOk, response_ms, detail:`HTTP ${res.statusCode}` };
      // Attach TLS certificate info (for HTTPS only, and only when the check has cert
      // tracking enabled). Used by the detail view to show "SSL expires in N days" and
      // warn when <14 days.
      if (showCert && isHttps && res.socket && typeof res.socket.getPeerCertificate === "function") {
        try {
          const cert = res.socket.getPeerCertificate();
          if (cert && cert.valid_to) {
            const expiry = new Date(cert.valid_to);
            const days   = Math.round((expiry.getTime() - Date.now()) / 86400000);
            result.cert = {
              expires_at: expiry.toISOString(),
              days_left:  days,
              subject:    cert.subject && (cert.subject.CN || cert.subject.O) || null,
              issuer:     cert.issuer  && (cert.issuer.O  || cert.issuer.CN) || null
            };
            // Flip to warning or error if the cert is expiring/expired
            if (days < 0) {
              result.ok = false;
              result.detail = `HTTP ${res.statusCode} · SSL EXPIRED ${-days}d ago`;
            } else if (days < 14) {
              result.detail = `HTTP ${res.statusCode} · SSL expires in ${days}d`;
            }
          }
        } catch(e) { logger.warn({ url, err: e.message }, "httpCheck cert parse error"); }
      }
      if (!wantsBody) {
        resolve(result);
        // Drain so a keep-alive socket can be reused, but never forever: an
        // endless body would otherwise hold the socket after the check returned.
        res.resume();
        const drainCap = setTimeout(() => res.destroy(), 10_000);
        drainCap.unref?.();
        res.on("close", () => clearTimeout(drainCap));
        return;
      }
      // Body-matching path: buffer up to MAX_BODY bytes, then match.
      // At the cap the response is destroyed and matched as-is. It used to keep
      // reading and discarding, so an upstream that never stopped sending held the
      // socket open forever: the socket timeout only fires on silence.
      let size = 0;
      const chunks = [];
      let matched = false;
      const match = () => {
        if (matched) return;
        matched = true;
        const body = Buffer.concat(chunks).toString("utf8", 0, Math.min(size, MAX_BODY));
        const hasContains    = contains    ? body.includes(contains)    : true;
        const hasNotContains = notContains ? !body.includes(notContains) : true;
        if (!hasContains) {
          result.ok = false;
          result.detail = `HTTP ${res.statusCode} · missing "${contains.slice(0,40)}"`;
        } else if (!hasNotContains) {
          result.ok = false;
          result.detail = `HTTP ${res.statusCode} · forbidden "${notContains.slice(0,40)}"`;
        } else if (statusOk && (contains || notContains)) {
          // Preserve cert-warning detail if already set, otherwise annotate match.
          if (result.detail === `HTTP ${res.statusCode}`) {
            result.detail = `HTTP ${res.statusCode} · content OK`;
          }
        }
        resolve(result);
      };
      res.on("data", chunk => {
        if (matched) return;
        size += chunk.length;
        chunks.push(chunk);
        if (size >= MAX_BODY) { match(); res.destroy(); }
      });
      res.on("end", match);
      res.on("error", e => resolve({ type:"http", url, ok:false, detail:`body read: ${e.message}` }));
    });
    // `timeout` above is an idle timeout. A slow drip of bytes never trips it, so
    // the whole check also has a hard deadline.
    hardDeadline = setTimeout(() => {
      req.destroy();
      settle({ type:"http", url, ok:false, detail:"timeout (deadline)" });
    }, (Number(timeout) || 5000) + 10_000);
    hardDeadline.unref?.();
    req.on("error",   e  => resolve({ type:"http", url, ok:false, detail:e.message }));
    req.on("timeout", () => { req.destroy(); resolve({ type:"http", url, ok:false, detail:"timeout" }); });
  });
}

function udpCheck(host, port, timeout=3000) {
  const p = parseInt(port);
  if (!p || p < 1 || p > 65535) {
    return Promise.resolve({ type:"udp", port, ok:false, detail:"invalid port" });
  }
  return new Promise(resolve => {
    const dgram = require("dgram");
    const socket = dgram.createSocket("udp4");
    let done = false;
    let timer;
    const finish = (ok, detail) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { socket.close(); } catch(_) {}
      resolve({ type:"udp", port:p, ok, detail });
    };
    socket.on("message", () => finish(true, `UDP :${p} reachable`));
    socket.on("error", err => {
      if (err.code === "ECONNREFUSED") finish(true, `UDP :${p} reachable (ICMP)`);
      else finish(false, `UDP :${p} ${err.code}`);
    });
    timer = setTimeout(() => finish(false, `UDP :${p} no response`), timeout);
    socket.bind(() => {
      const probe = Buffer.alloc(4);
      socket.send(probe, 0, probe.length, p, host, err => {
        if (err) finish(false, `UDP :${p} send failed`);
      });
    });
  });
}

// Resolve a DNS record and optionally compare against an expected value.
// Returns the standard { type, ok, detail } shape. Supports A, AAAA, CNAME, MX, TXT, NS.
function dnsCheck(hostname, recordType = "A", expected = "", timeout = 5000) {
  const dns = require("dns").promises;
  const type = (recordType || "A").toUpperCase();
  const resolvers = {
    A:     (h) => dns.resolve4(h),
    AAAA:  (h) => dns.resolve6(h),
    CNAME: (h) => dns.resolveCname(h),
    MX:    (h) => dns.resolveMx(h).then(rs => rs.map(r => `${r.priority} ${r.exchange}`)),
    TXT:   (h) => dns.resolveTxt(h).then(rs => rs.map(parts => parts.join(""))),
    NS:    (h) => dns.resolveNs(h),
  };
  const resolver = resolvers[type];
  if (!resolver) return Promise.resolve({ type:"dns", ok:false, detail:`Unknown record type: ${type}` });
  if (!hostname)  return Promise.resolve({ type:"dns", ok:false, detail:"Missing hostname" });

  const t0 = Date.now();
  return Promise.race([
    resolver(String(hostname).trim())
      .then(values => {
        const response_ms = Date.now() - t0;
        if (!values || !values.length) {
          return { type:"dns", ok:false, detail:`${type} ${hostname}: no records` };
        }
        // If the admin specified an expected value, it must match any of the returned records
        if (expected && expected.trim()) {
          const exp = expected.trim();
          const match = values.some(v => String(v).includes(exp));
          if (!match) {
            return { type:"dns", ok:false, detail:`${type} ${hostname} = ${values.join(", ")} (wanted ${exp})` };
          }
        }
        return { type:"dns", ok:true, response_ms, detail:`${type} ${hostname} → ${values.slice(0, 3).join(", ")}${values.length>3?"…":""}` };
      })
      .catch(err => ({ type:"dns", ok:false, detail:`${type} ${hostname}: ${err.code || err.message}` })),
    new Promise(resolve => setTimeout(
      () => resolve({ type:"dns", ok:false, detail:`${type} ${hostname}: timeout` }),
      timeout
    ))
  ]);
}

// -- Omada Open API client -----------------------------------------------------
const omadaTokens = {}; // { controllerId: { accessToken, expiresAt, refreshAt } }

// An Omada API failure can mean two very different things:
//   - the monitored DEVICE is down       -> a real outage
//   - we could not READ the controller   -> a monitoring-plane fault
// Conflating them opened N device incidents for one unreadable controller. T-0487:
// six Joe monitors "failed" and recovered in the SAME SECOND, three times
// (2026-10-26, 2026-10-28, 2026-11-06), inflating the uptime deficit in the weekly
// report and training everyone to ignore AP alerts. OmadaPlaneError marks the second
// kind so the check layer reports controller health instead of inventing an outage.
//
// The controller -- not our cached expiry -- is the authority on token validity.
// These are the shapes it uses to reject a token. It answers an expired token with
// an errorCode body rather than HTTP 401, which is how the bursts actually presented.
const OMADA_EXPIRED_TOKEN_RE =
  /access token has expired|re-?initiate the refreshToken|invalid access token|\baccess token\b.*\b(expired|invalid)\b|(?:^|[\s:(\[])unauthorized(?:$|[\s:,.)\]])|\bHTTP 401\b|-?4411[12]\b/i;

class OmadaPlaneError extends Error {
  constructor(message, kind) {
    super(message);
    this.name       = "OmadaPlaneError";
    this.omadaPlane = true;           // duck-typed so it survives any re-wrapping
    this.kind       = kind || "api";  // "auth" | "http" | "timeout" | "api"
  }
}

// True when an error means "we could not read the controller", not "the device is down".
// Structural check first, then message, so an error re-thrown as a plain Error (e.g.
// through omadaListDevices' variant loop) is still classified correctly.
function isOmadaPlaneError(e) {
  if (!e) return false;
  if (e.omadaPlane === true) return true;
  const m = String(e.message || e);
  return OMADA_EXPIRED_TOKEN_RE.test(m)
      || /\bHTTP\s+(4\d\d|5\d\d)\b/i.test(m)
      // Error-code-shaped tokens only. A bare /certificate/ or /self.signed/ would also
      // match a DEVICE NAME ("Certificate-Office-AP"), silently reclassifying that
      // device's real outage as indeterminate and dropping it from alerting entirely.
      || /aborted due to timeout|operation was aborted|\bETIMEDOUT\b|\bECONNREFUSED\b|\bECONNRESET\b|\bEAI_AGAIN\b|\bENOTFOUND\b|socket hang up|fetch failed/i.test(m)
      || /\bself[- ]signed certificate\b|\bDEPTH_ZERO_SELF_SIGNED_CERT\b|\bERR_TLS|\bCERT_HAS_EXPIRED\b|\bUNABLE_TO_VERIFY_LEAF_SIGNATURE\b|certificate has expired|unable to get local issuer certificate/i.test(m)
      || /invalid JSON response/i.test(m);
}

// Drop a cached token so the next call is forced to re-authenticate.
function omadaInvalidateToken(controllerId) {
  delete omadaTokens[controllerId];
}

// Per-controller authentication backoff.
//
// The retry in omadaAuthedGet() is bounded at one re-auth per call, but calls compose:
// omadaLteCheck() runs 9 discovery probes and omadaListDevices() up to 3 MSP variants,
// each with its own retry. Against a controller rejecting every token that is ~26
// client_credentials POSTs per poll, replaying the real client_secret -- enough to trip
// rate limiting or an IPS in front of the controller, and one more capture opportunity
// per POST for a verify_tls=0 controller. While auth is known-failing, short-circuit
// instead of re-POSTing; the indeterminate classification makes that safe, because a
// backoff produces ok:null rather than a false device outage.
const _omadaAuthBackoff = {}; // controllerId -> { until, fails, lastMsg }
const OMADA_AUTH_BACKOFF_MAX_MS = 5 * 60_000;

function omadaNoteAuthFailure(controllerId, msg) {
  if (controllerId == null) return;
  const key = String(controllerId);
  const prev = _omadaAuthBackoff[key];
  const fails = (prev ? prev.fails : 0) + 1;
  // 2s, 4s, 8s ... capped at 5 min.
  const delay = Math.min(OMADA_AUTH_BACKOFF_MAX_MS, Math.pow(2, Math.min(fails, 8)) * 1000);
  _omadaAuthBackoff[key] = { until: Date.now() + delay, fails, lastMsg: msg };
}

function omadaClearAuthBackoff(controllerId) {
  if (controllerId == null) return;
  delete _omadaAuthBackoff[String(controllerId)];
}

// Returns the active backoff entry, or null when authentication may be attempted.
function omadaAuthBackoffActive(controllerId) {
  if (controllerId == null) return null;
  const key = String(controllerId);
  const bo = _omadaAuthBackoff[key];
  if (!bo) return null;
  if (bo.until <= Date.now()) { delete _omadaAuthBackoff[key]; return null; }
  return bo;
}

// Turn a thrown Omada error into a check result. A monitoring-plane failure is reported
// as INDETERMINATE (ok:null) rather than a device outage: we did not learn anything about
// the device, so claiming it is down is a fabrication. Only a successful controller read
// that reports the device offline may mark a monitor down.
//
// Indeterminate results are excluded from overall status, the uptime rollup and incident
// open/close, and instead raise one controller-health warning for the controller.
function omadaCheckFailure(type, e, controllerId) {
  const msg = e && e.message ? e.message : String(e);
  if (!isOmadaPlaneError(e)) {
    // A genuine device-level failure (e.g. "not found in site", "no gateway in site").
    return { type, ok:false, detail: msg };
  }
  const kind = e && e.kind ? e.kind : "api";
  omadaNoteControllerUnreadable(controllerId, msg, kind);
  return {
    type,
    ok: null,
    indeterminate: true,
    plane: "omada",
    planeKind: kind,
    controllerId: controllerId != null ? controllerId : null,
    detail: `Controller unreadable (${kind}) - device state unknown: ${msg}`
  };
}

// One warning per controller per unreadable window, not one per monitor per poll.
// Six monitors on one controller previously produced six "outages"; they now produce a
// single controller-health warning that names the real fault.
const _omadaUnreadable = {}; // controllerId -> { since, lastMsg, loggedAt, alerted }
const OMADA_UNREADABLE_RELOG_MS = 10 * 60_000;

// Operator alert for an unreadable controller (T-0741). Before this the fault reached
// only the admin-only log buffer and status_omada_controllers.last_error. When every
// check on a monitor is indeterminate pollAll() holds the last status, so a site-wide
// power or WAN loss that takes out the device AND its controller left the monitor
// reading "up" while nobody was told. One alert per unreadable window, scoped to the
// controller (see fireControllerHealthAlert), closes that gap.
//
// The alert waits until the window has been open this long. A controller that fails
// one probe and answers the next opens and closes a window inside a single poll, and
// alerting on that would send an unreadable/readable pair per blip -- the same reason
// monitors carry a failure_threshold. Notes keep arriving every poll while the
// controller stays unreadable (an auth backoff throws a plane error too), so the first
// note past the threshold sends it.
const OMADA_UNREADABLE_ALERT_AFTER_MS = 2 * 60_000;

// Controller-supplied text is untrusted: it reaches the log stream, the admin UI and
// status_omada_controllers.last_error. Strip control characters and angle brackets and
// bound the length at ingress, so no downstream sink has to be the only line of defence
// and a hostile controller cannot post an unbounded string into a TEXT column.
function omadaSanitizeControllerText(msg) {
  return String(msg == null ? "" : msg).replace(/[\x00-\x1f\x7f<>]/g, " ").trim().slice(0, 300);
}

function omadaNoteControllerUnreadable(controllerId, rawMsg, kind) {
  if (controllerId == null) return;
  const msg = omadaSanitizeControllerText(rawMsg);
  const key = String(controllerId);
  const now = Date.now();
  const prev = _omadaUnreadable[key];
  let wroteNew = false;
  if (!prev) {
    _omadaUnreadable[key] = { since: now, lastMsg: msg, loggedAt: now, alerted: false };
    wroteNew = true;
    addLog({ level:"error", server:"omada", check:"CONTROLLER",
      message:`Omada controller ${key} unreadable (${kind}): ${msg} - monitors on this controller are INDETERMINATE, not down` });
  } else if (prev.lastMsg !== msg || now - prev.loggedAt >= OMADA_UNREADABLE_RELOG_MS) {
    prev.lastMsg = msg; prev.loggedAt = now;
    wroteNew = true;
    const mins = Math.round((now - prev.since) / 60000);
    addLog({ level:"error", server:"omada", check:"CONTROLLER",
      message:`Omada controller ${key} still unreadable after ${mins} min (${kind}): ${msg}` });
  }
  const win = _omadaUnreadable[key];
  if (!win.alerted && now - win.since >= OMADA_UNREADABLE_ALERT_AFTER_MS) {
    // Claim synchronously: every monitor on this controller notes the fault in the
    // same poll, concurrently, and only one of them may send. If the alert was not
    // sent (all affected monitors are in maintenance) release the claim, so a window
    // that outlasts the maintenance still alerts once it ends.
    win.alerted = true;
    fireControllerHealthAlert(controllerId, { state:"unreadable", kind, since: win.since, now })
      .then(sent => { if (sent === false && _omadaUnreadable[key] === win) win.alerted = false; })
      .catch(() => {});
  }
  // Write only when the message actually changed. Previously this ran on EVERY failure,
  // which is up to 24 writes per poll through the LTE probe loop, and it clobbered a
  // value the admin UI had just written on save/test. The guard makes one unreadable
  // window one write, and the WHERE clause stops us overwriting an identical value.
  if (wroteNew && typeof db !== "undefined" && db && db.query) {
    db.query(
      "UPDATE status_omada_controllers SET last_error=? WHERE id=? AND (last_error IS NULL OR last_error <> ?)",
      [msg, controllerId, msg]
    ).catch(() => {});
  }
}

// Forget all cached monitoring-plane state for a controller. Called on delete so a
// removed controller cannot leave a permanent unreadable-warning entry behind.
function omadaForgetController(controllerId) {
  if (controllerId == null) return;
  // Note the key types: _omadaUnreadable and _omadaAuthBackoff are keyed by String(),
  // _deviceVariantById by the raw id. Deleting with the wrong type silently no-ops.
  delete _omadaUnreadable[String(controllerId)];
  delete _omadaAuthBackoff[String(controllerId)];
  delete _deviceVariantById[controllerId];
  delete omadaTokens[controllerId];
}

// Called after any successful controller read so the warning state closes.
function omadaNoteControllerReadable(controllerId) {
  if (controllerId == null) return;
  const key = String(controllerId);
  const prev = _omadaUnreadable[key];
  if (!prev) return;
  delete _omadaUnreadable[key];
  const now = Date.now();
  const mins = Math.round((now - prev.since) / 60000);
  addLog({ level:"info", server:"omada", check:"CONTROLLER",
    message:`Omada controller ${key} readable again after ${mins} min - monitor states are authoritative again` });
  // Pair the recovery with the alert: a window too short to alert stays silent here too.
  if (prev.alerted) {
    fireControllerHealthAlert(controllerId, { state:"readable", since: prev.since, now }).catch(() => {});
  }
  if (typeof db !== "undefined" && db && db.query) {
    db.query("UPDATE status_omada_controllers SET last_error=NULL WHERE id=?", [controllerId]).catch(() => {});
  }
}

// TLS verification is only skipped when it was EXPLICITLY turned off (false / 0 /
// "0"). A NULL or missing value -- a restored dump, a manual INSERT -- used to be
// falsy and therefore failed OPEN to rejectUnauthorized:false; it now fails closed.
function tlsVerifyDisabled(verifyTls) {
  return verifyTls === false || verifyTls === 0 || verifyTls === "0";
}

// One permissive agent per process (T-0742). Each call used to construct a fresh
// UndiciAgent that was never closed, so every poll of a verify_tls=0 controller
// leaked a connection pool. The agent holds no per-controller state -- only the
// TLS setting -- so sharing it is safe. Verifying controllers never touch it: they
// get `undefined`, i.e. undici's default verifying dispatcher. Never widen this to
// one agent shared across both modes.
//
// Both controller agents resolve through controllerLookup (T-1349), so the
// address a controller connection actually uses is checked, not just the one
// sanitizeBaseUrl() saw. Two agents, one per TLS mode, never one shared by both.
const _controllerAgents = {};
function controllerAgent(insecure) {
  const key = insecure ? "insecure" : "verify";
  if (!_controllerAgents[key]) {
    _controllerAgents[key] = new UndiciAgent({
      connect: insecure ? { rejectUnauthorized: false, lookup: controllerLookup } : { lookup: controllerLookup },
    });
  }
  return _controllerAgents[key];
}
function insecureTlsAgent() { return controllerAgent(true); }

// Outbound requests to controllers and webhooks never follow redirects
// (`redirect: "manual"`, a 3xx is then an ordinary non-ok response). sanitizeBaseUrl()
// and sanitizeRequestUrl() only vet the FIRST URL; a followed redirect could land on
// an internal or metadata address, and fetch re-sends a POST body (Omada
// client_secret, UniFi password) on a 307/308. T-1349.

// Returns the undici dispatcher for a controller: TLS verification skipped only
// when explicitly disabled for self-signed controller certs.
function omadaDispatcher(verifyTls) {
  return controllerAgent(tlsVerifyDisabled(verifyTls));
}

// Hit /api/info on a controller to discover its omadacId. No auth required.
async function omadaGetInfo(baseUrl, verifyTls) {
  const safeBase = await sanitizeBaseUrl(baseUrl);
  const url = `${safeBase}/api/info`;
  const r = await undiciFetch(url, { redirect: "manual", dispatcher: omadaDispatcher(verifyTls), signal: AbortSignal.timeout(8000) });
  if (!r.ok) throw new Error(`/api/info HTTP ${r.status}`);
  const data = await r.json();
  if (data.errorCode !== 0) throw new Error(data.msg || "info error");
  return data.result; // { omadacId, controllerVer, ... }
}

// Renew once a token is this far through its lifetime instead of waiting for it to be
// nearly expired. The old margin was a flat 30s, so a 2h token was reused until its last
// half-minute and any clock skew against the controller put us on the wrong side of
// expiry. Proactive renewal alone does NOT fix early server-side invalidation -- the
// retry path in omadaAuthedGet() does that -- but it removes the skew window.
const OMADA_TOKEN_REFRESH_RATIO = 0.75;
const OMADA_TOKEN_MIN_MARGIN_MS = 60_000;

// Get a (cached) access token for a controller. Re-auths if missing, past the proactive
// refresh point, or near expiry. `force` skips the cache entirely -- used by the retry
// path after the controller has told us the cached token is dead.
async function omadaGetToken(controller, force = false) {
  const cached = omadaTokens[controller.id];
  if (!force && cached && cached.refreshAt > Date.now()) return cached.accessToken;
  // Authentication is known to be failing for this controller: fail fast instead of
  // replaying the client_secret once per probe. A still-valid cached token above is
  // unaffected -- only a NEW authentication is suppressed.
  const backoff = omadaAuthBackoffActive(controller.id);
  if (backoff) {
    throw new OmadaPlaneError(
      `auth backoff active for ${Math.ceil((backoff.until - Date.now()) / 1000)}s after ${backoff.fails} failure(s): ${backoff.lastMsg}`,
      "auth"
    );
  }
  if (!controller.omadac_id) throw new Error("omadacId not set on controller");
  const safeBase = await sanitizeBaseUrl(controller.base_url);
  const url = `${safeBase}/openapi/authorize/token?grant_type=client_credentials`;
  const body = JSON.stringify({
    omadacId:      controller.omadac_id,
    client_id:     controller.client_id,
    client_secret: controller.client_secret
  });
  let r;
  try {
    r = await undiciFetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body, redirect: "manual", dispatcher: omadaDispatcher(controller.verify_tls), signal: AbortSignal.timeout(8000)
    });
  } catch(e) {
    // Could not even reach the controller to authenticate — a monitoring-plane
    // fault, not a statement about any monitored device.
    throw new OmadaPlaneError(`token request: ${e.message}`, "timeout");
  }
  if (r.status >= 300 && r.status < 400) {
    // Redirects are not followed (T-1349). This is a wrong base_url, not bad
    // credentials, so it must not start the auth backoff.
    throw new OmadaPlaneError(`token HTTP ${r.status}: controller redirected - fix the base URL`, "http");
  }
  if (!r.ok) { omadaNoteAuthFailure(controller.id, `token HTTP ${r.status}`); throw new OmadaPlaneError(`token HTTP ${r.status}`, "auth"); }
  const data = await r.json();
  if (data.errorCode !== 0) { const am = omadaSanitizeControllerText(data.msg || "auth error"); omadaNoteAuthFailure(controller.id, am); throw new OmadaPlaneError(am, "auth"); }
  const accessToken = data.result?.accessToken;
  const expiresIn   = data.result?.expiresIn || 7200;
  if (!accessToken) { omadaNoteAuthFailure(controller.id, "no accessToken in response"); throw new OmadaPlaneError("no accessToken in response", "auth"); }
  const lifetimeMs = expiresIn * 1000;
  // Refresh at 75% of the lifetime, and always at least a minute before our own expiry.
  // Floor the margin at half the lifetime rather than a flat minute: for expiresIn <= 60
  // a flat 60s margin makes refreshAt == now, so the cache is defeated and EVERY call
  // re-authenticates -- doubling request volume and meaning the "cached token" the retry
  // is meant to replace was never cached at all.
  const refreshAt  = Date.now() + Math.max(
    0,
    Math.min(lifetimeMs * OMADA_TOKEN_REFRESH_RATIO,
             Math.max(lifetimeMs - OMADA_TOKEN_MIN_MARGIN_MS, lifetimeMs * 0.5))
  );
  omadaTokens[controller.id] = { accessToken, expiresAt: Date.now() + lifetimeMs, refreshAt };
  omadaClearAuthBackoff(controller.id);   // authentication works again
  return accessToken;
}

// Shared authed GET with exactly one forced re-auth retry, used by both the standard and
// MSP clients so recovery behaviour cannot drift between them.
//
// Before this, each client called omadaGetToken() once and threw on any error. When the
// controller invalidated a token earlier than our cached expiry, the cache still looked
// valid, so every later poll resent the dead token until our own timer lapsed -- which is
// why six monitors sharing one cache entry recovered at the identical second, and why the
// stall ran 30 min in October but 114 min in November (it lasts for whatever remained of
// the cached lifetime). Now the controller's rejection clears the cache immediately.
async function omadaAuthedGet(controller, url, path, label) {
  const tag = label ? `${label} ${path}` : path;
  for (let attempt = 0; attempt < 2; attempt++) {
    const token = await omadaGetToken(controller, attempt > 0);
    let r;
    try {
      r = await undiciFetch(url, {
        headers:    { Authorization: `AccessToken=${token}` },
        redirect:   "manual",
        dispatcher: omadaDispatcher(controller.verify_tls),
        signal:     AbortSignal.timeout(8000)
      });
    } catch(e) {
      // Transport-level failure (timeout, DNS, refused, TLS). The controller is
      // unreachable, which says nothing about the monitored device.
      throw new OmadaPlaneError(`${tag}: ${e.message}`, "timeout");
    }

    if (r.status === 401 || r.status === 403) {
      if (attempt === 0) {
        omadaInvalidateToken(controller.id);
        addLog({ level:"warn", server:"omada", message:`${tag}: HTTP ${r.status} - token rejected, re-authenticating and retrying once` });
        continue;
      }
      throw new OmadaPlaneError(`${tag} HTTP ${r.status} after re-auth`, "auth");
    }
    if (!r.ok) throw new OmadaPlaneError(`${tag} HTTP ${r.status}`, "http");

    let data;
    try { data = await r.json(); }
    catch(e) { throw new OmadaPlaneError(`${tag}: invalid JSON response: ${e.message}`, "api"); }

    if (data.errorCode !== 0) {
      const msg = data.msg || `${tag} error`;
      // The controller rejects a token with HTTP 200 + an errorCode body, which is how
      // the T-0487 bursts presented. Match the body, not just the status.
      if (OMADA_EXPIRED_TOKEN_RE.test(msg) || OMADA_EXPIRED_TOKEN_RE.test(String(data.errorCode))) {
        if (attempt === 0) {
          omadaInvalidateToken(controller.id);
          addLog({ level:"warn", server:"omada", message:`${tag}: ${msg} - token rejected, re-authenticating and retrying once` });
          continue;
        }
        throw new OmadaPlaneError(`${msg} (after re-auth)`, "auth");
      }
      // A non-auth API error is still a controller read failure, not a device state.
      throw new OmadaPlaneError(msg, "api");
    }
    omadaNoteControllerReadable(controller.id);
    return data.result;
  }
  throw new OmadaPlaneError(`${tag}: exhausted re-auth retry`, "auth");
}

// Authenticated GET to /openapi/v1/{omadacId}<path>  (standard mode)
async function omadaApiGet(controller, path) {
  const safeBase  = await sanitizeBaseUrl(controller.base_url);
  const safeId    = sanitizePathSegment(controller.omadac_id);
  // Sanitize each path segment to prevent traversal; preserve query string as-is
  const [pathOnly, queryString] = path.split("?");
  const safePath  = pathOnly.split("/").map(seg => seg.replace(/[^A-Za-z0-9\-_.:@!$&'()*+,;=~]/g, "")).join("/");
  const url   = `${safeBase}/openapi/v1/${safeId}${safePath}${queryString ? "?" + queryString : ""}`;
  return await omadaAuthedGet(controller, url, path);
}

// Authenticated GET to /openapi/v1/msp/{mspId}<path>  (MSP mode — different URL shape)
// mspId is the same value as omadacId in practice; if your controller exposes a separate
// mspId, we'll switch to that field, but for now they're equal.
async function omadaMspApiGet(controller, path) {
  const safeBase = await sanitizeBaseUrl(controller.base_url);
  const mspId    = sanitizePathSegment(controller.omadac_id);
  // Sanitize each path segment to prevent traversal; preserve query string as-is
  const [pathOnly, queryString] = path.split("?");
  const safePath = pathOnly.split("/").map(seg => seg.replace(/[^A-Za-z0-9\-_.:@!$&'()*+,;=~]/g, "")).join("/");
  const url   = `${safeBase}/openapi/v1/msp/${mspId}${safePath}${queryString ? "?" + queryString : ""}`;
  return await omadaAuthedGet(controller, url, path, "MSP");
}

// Detect MSP vs standard mode by probing the actual MSP path documented for v6:
//   GET /openapi/v1/msp/{mspId}/sites
// Returns "msp" if it works, "standard" if the standard /sites works, otherwise gives up.
async function detectOmadaMode(controller) {
  try {
    await omadaMspApiGet(controller, "/sites?pageSize=1&page=1");
    addLog({ level:"info", server:"omada", message:`Mode detect: MSP /openapi/v1/msp/${controller.omadac_id}/sites SUCCESS for controller ${controller.id}` });
    return "msp";
  } catch(e) {
    addLog({ level:"info", server:"omada", message:`Mode detect: MSP probe → ${e.message}` });
  }
  try {
    await omadaApiGet(controller, "/sites?pageSize=1&page=1");
    addLog({ level:"info", server:"omada", message:`Mode detect: standard /sites SUCCESS for controller ${controller.id}` });
    return "standard";
  } catch(e) {
    addLog({ level:"warn", server:"omada", message:`Mode detect: standard /sites ALSO failed: ${e.message}` });
    return "standard";
  }
}

// List sites — MSP returns a flat list across all customers (each site object
// already carries its customer info via customerId / customerName fields).
async function omadaListSites(controller) {
  if (controller.mode === "msp") {
    const result = await omadaMspApiGet(controller, "/sites?pageSize=100&page=1");
    const sites  = Array.isArray(result) ? result : (result.data || []);
    return sites.map(s => ({
      siteId:       s.siteId || s.id,
      name:         s.name || s.siteName || s.siteId || s.id,
      customerId:   s.customerId || s.customer_id || null,
      customerName: s.customerName || s.customer_name || ""
    }));
  }
  // Standard mode
  const result = await omadaApiGet(controller, "/sites?pageSize=100&page=1");
  return Array.isArray(result) ? result : (result.data || []);
}

// Fetch all "known devices" across the MSP (flat list, all customers, all sites)
// and filter to just the ones for the requested site.
//
// IMPORTANT: the /devices/known-devices endpoint does NOT return siteId per device —
// only siteName and customerName. So we filter by NAME, using the site_name and
// customer_name fields stored on the check at pick time.
async function omadaMspKnownDevices(controller, siteId, siteName, customerName) {
  const result = await omadaMspApiGet(controller, `/devices/known-devices?pageSize=500&page=1`);
  const all =
    Array.isArray(result)            ? result :
    Array.isArray(result?.data)      ? result.data :
    Array.isArray(result?.devices)   ? result.devices :
    Array.isArray(result?.list)      ? result.list :
    Array.isArray(result?.knownDevices) ? result.knownDevices :
    [];

  return all.filter(d => {
    // Prefer name match (this is what the API actually returns)
    if (siteName && d.siteName === siteName) {
      if (customerName) return d.customerName === customerName;
      return true;
    }
    // Fallback: if some firmware DOES return siteId, match it
    const sid = d.siteId || d.site_id || (d.site && (d.site.siteId || d.site.id));
    return sid && sid === siteId;
  });
}

// Cache the working device-list path per controller so we don't probe on every poll
const _deviceVariantById = {}; // controllerId -> variant key

async function omadaListDevices(controller, siteId, customerId, siteName, customerName) {
  if (controller.mode !== "msp") {
    const result = await omadaApiGet(controller, `/sites/${siteId}/devices?pageSize=100&page=1`);
    return Array.isArray(result) ? result : (result.data || []);
  }

  // MSP mode — try the cached working variant first, otherwise probe candidates in order.
  // "msp-known-devices" is the documented path (flat list, filter by siteName client-side).
  const candidates = [
    { key: "msp-known-devices", fn: () => omadaMspKnownDevices(controller, siteId, siteName, customerName) },
    { key: "msp-sites",         fn: () => omadaMspApiGet(controller, `/sites/${siteId}/devices?pageSize=100&page=1`) },
    { key: "standard-sites",    fn: () => omadaApiGet(controller,    `/sites/${siteId}/devices?pageSize=100&page=1`) },
  ];
  const cachedKey = _deviceVariantById[controller.id];
  if (cachedKey) {
    const cached = candidates.find(c => c.key === cachedKey);
    if (cached) {
      try {
        const result = await cached.fn();
        return Array.isArray(result) ? result : (result.data || []);
      } catch(e) {
        addLog({ level:"warn", server:"omada", message:`MSP device path ${cachedKey} stopped working: ${e.message}` });
        delete _deviceVariantById[controller.id];
      }
    }
  }
  let lastErr;
  for (const c of candidates) {
    try {
      const result = await c.fn();
      _deviceVariantById[controller.id] = c.key;
      addLog({ level:"info", server:"omada", message:`MSP device path: using ${c.key} for controller ${controller.id}` });
      return Array.isArray(result) ? result : (result.data || []);
    } catch(e) {
      lastErr = e;
      addLog({ level:"info", server:"omada", message:`MSP device path ${c.key} → ${e.message}` });
    }
  }
  // Preserve the plane classification: this only runs when no device path could be
  // read, which is a controller-read failure, not a device state. A plain Error here
  // would be classified as a device outage and reinstate the T-0487 false outage.
  throw lastErr || new OmadaPlaneError("All MSP device path variants failed", "api");
}

// Tracks which controllers we've already logged a "device shape diagnostic" for,
// so we don't spam logs every 30 seconds.
const _omadaShapeLogged = new Set();

// Look up a controller from DB and check its gateway in a given site.
// Returns the same shape as other check functions: { type, ok, detail }
async function omadaGatewayCheck(controllerId, siteId, customerId, siteName, customerName, host) {
  try {
    const [rows] = await db.query("SELECT * FROM status_omada_controllers WHERE id=?", [controllerId]);
    if (!rows.length) return { type:"omada_gateway", ok:false, detail:"controller not found" };
    const ctrl = rows[0];
    // For MSP checks created BEFORE site_name was tracked, we don't have the names on
    // the check. Resolve them on the fly by listing sites and matching by siteId.
    if (ctrl.mode === "msp" && !siteName) {
      try {
        const sites = await omadaListSites(ctrl);
        const match = sites.find(s => (s.siteId || s.id) === siteId);
        if (match) { siteName = match.name; customerName = match.customerName; }
      } catch(e) { /* fall through, the check will report an error */ }
    }
    const apiStart = Date.now();
    const devices = await omadaListDevices(ctrl, siteId, customerId, siteName, customerName);
    const apiResponseMs = Date.now() - apiStart;

    // Match gateway by several heuristics — type/deviceType strings, numeric type,
    // and model name (Omada gateway hardware all starts with "ER").
    const isGateway = (d) => {
      const t  = (d.type || d.deviceType || "").toString().toLowerCase();
      const m  = (d.model || d.modelName || d.product || "").toString().toUpperCase();
      const dn = (d.deviceName || "").toString().toLowerCase();
      return t === "gateway"
          || t.includes("gateway")
          || t.includes("router")
          || dn.includes("gateway")
          || /^ER\d/.test(m)        // ER605, ER7206, ER7212PC, ER8411…
          || d.type === 0;
    };
    const gateway = devices.find(isGateway);

    if (!gateway) {
      // First time we hit this on a given controller, log the device shape so we can debug
      const tag = `${controllerId}:${siteId}`;
      if (!_omadaShapeLogged.has(tag)) {
        _omadaShapeLogged.add(tag);
        if (devices.length === 0) {
          addLog({ level:"warn", server:"omada", message:`Site ${siteId}: 0 devices returned (siteId filter may be wrong — check /devices/known-devices response shape)` });
        } else {
          const sample = devices.slice(0, 3).map(d => JSON.stringify({
            name: d.name, mac: d.mac, type: d.type, deviceType: d.deviceType,
            model: d.model || d.modelName || d.product, status: d.status,
            siteId: d.siteId || d.site_id
          })).join(" | ");
          addLog({ level:"warn", server:"omada", message:`Site ${siteId}: ${devices.length} devices found but no gateway. First 3: ${sample}` });
        }
      }
      return { type:"omada_gateway", ok:false, detail: devices.length ? `no gateway among ${devices.length} devices` : "no devices in site" };
    }

    // Omada device.status: 1 = Connected (Wired), 11 = Connected (Wireless), 0 = Disconnected
    let omadaOk = gateway.status === 1 || gateway.status === 11;
    const name  = gateway.name || gateway.deviceName || "Gateway";
    const model = gateway.model || gateway.modelName || gateway.product || null;
    const uptimeSec = parseOmadaUptime(gateway.uptimeLong ?? gateway.uptime ?? null);
    const uptimeStr = uptimeSec ? ` · up ${formatUptime(uptimeSec)}` : "";
    const modelStr  = model ? `${model} ` : "";
    const wanIp     = gateway.publicIp || null;
    const wanStr    = wanIp ? ` · WAN ${wanIp}` : "";

    // Use the Omada controller API response time as the meaningful latency metric.
    // (Pinging the gateway's LAN IP doesn't work — those private IPs aren't routable
    // from outside the customer's network.)
    const ok = omadaOk;
    const detail = ok
      ? `${modelStr}connected${uptimeStr}${wanStr}`
      : `${name} offline (status ${gateway.status})`;

    return { type:"omada_gateway", ok, detail, response_ms: apiResponseMs };
  } catch(e) {
    return omadaCheckFailure("omada_gateway", e, controllerId);
  }
}

const _lteShapeLogged = new Set();
async function omadaDeviceCheck(controllerId, siteId, customerId, siteName, customerName, deviceMac, deviceName) {
  try {
    const [rows] = await db.query("SELECT * FROM status_omada_controllers WHERE id=?", [controllerId]);
    if (!rows.length) return { type:"omada_device", ok:false, detail:"controller not found" };
    const ctrl = rows[0];
    const apiStart = Date.now();
    const devices = await omadaListDevices(ctrl, siteId, customerId, siteName, customerName);
    const apiResponseMs = Date.now() - apiStart;

    const device = devices.find(d => (d.mac || "").toLowerCase() === (deviceMac || "").toLowerCase());
    if (!device) {
      return { type:"omada_device", ok:false, detail:`${deviceName || deviceMac} not found in site` };
    }

    const ok    = device.status === 1 || device.status === 11;
    const model = device.model || device.modelName || device.product || null;
    const uptimeSec  = parseOmadaUptime(device.uptimeLong ?? device.uptime ?? null);
    const uptimeStr  = uptimeSec ? ` · up ${formatUptime(uptimeSec)}` : "";
    const modelStr   = model ? `${model} ` : "";
    const clientNum  = device.clientNum ?? device.clients ?? device.numClient ?? device.numClients ?? null;
    const clientStr  = clientNum != null ? ` · ${clientNum} client${clientNum === 1 ? "" : "s"}` : "";
    const detail = ok
      ? `${modelStr}connected${uptimeStr}${clientStr}`
      : `${deviceName || model || "Device"} offline (status ${device.status})`;

    return { type:"omada_device", ok, detail, response_ms: apiResponseMs };
  } catch(e) {
    return omadaCheckFailure("omada_device", e, controllerId);
  }
}

async function omadaLteCheck(controllerId, siteId, customerId, siteName, customerName, lteProbeIp) {
  try {
    const [rows] = await db.query("SELECT * FROM status_omada_controllers WHERE id=?", [controllerId]);
    if (!rows.length) return { type:"omada_lte", ok:false, detail:"controller not found" };
    const ctrl = rows[0];

    // Step 1: find the gateway device using the same robust logic as omadaGatewayCheck
    const devices = await omadaListDevices(ctrl, siteId, customerId, siteName, customerName);
    const isGw = (d) => {
      const t  = (d.type || d.deviceType || "").toString().toLowerCase();
      const m  = (d.model || d.modelName || d.product || "").toString().toUpperCase();
      const dn = (d.deviceName || "").toString().toLowerCase();
      return t==="gateway" || t.includes("gateway") || t.includes("router")
          || dn.includes("gateway") || /^ER\d/.test(m) || d.type===0;
    };
    const gwDevice = devices.find(isGw);
    if (!gwDevice) return { type:"omada_lte", ok:false, detail:"no gateway found in site" };

    // Step 2: try multiple endpoint + auth-mode combos to find one with cellular/WAN data.
    const mac = gwDevice.mac;
    let gw = gwDevice; // fallback: use device-list object
    const probes = [
      // path                                         authFn
      [`/sites/${siteId}/gateways/${mac}`,            omadaMspApiGet],
      [`/sites/${siteId}/gateways/${mac}`,            omadaApiGet],
      [`/sites/${siteId}/gateways?pageSize=10&page=1`,omadaMspApiGet],
      [`/sites/${siteId}/gateways?pageSize=10&page=1`,omadaApiGet],
      [`/sites/${siteId}/devices/${mac}`,             omadaMspApiGet],
      [`/sites/${siteId}/devices/${mac}`,             omadaApiGet],
      [`/sites/${siteId}/gateways/${mac}/portStats`,  omadaMspApiGet],
      [`/sites/${siteId}/gateways/${mac}/portStats`,  omadaApiGet],
    ];
    const lteKey = `lte:${controllerId}:${siteId}`;
    const logOnce = !_lteShapeLogged.has(lteKey);
    for (const [path, fn] of probes) {
      try {
        const r = await fn(ctrl, path);
        const obj = Array.isArray(r) ? (r.find(g => g.mac === mac) || r[0]) : (r.data ? (Array.isArray(r.data) ? (r.data.find(g=>g.mac===mac)||r.data[0]) : r.data) : r);
        if (logOnce) addLog({ level:"info", server:"omada", message:`LTE probe ${path}: keys=${obj?Object.keys(obj).join(","):"null"}` });
        if (obj && (obj.wanPortStatus || obj.wanPorts || obj.portStatus || obj.cellularInfo || obj.lteInfo || obj.fourGInfo)) {
          gw = obj;
          break;
        }
        if (obj && obj.mac === mac) gw = obj;
      } catch(e) {
        if (logOnce) addLog({ level:"info", server:"omada", message:`LTE probe ${path}: ${e.message}` });
        // These 8 probes exist to discover which path a given firmware exposes, so a
        // per-path failure is expected and swallowed. But if the CONTROLLER itself is
        // unreadable, every remaining probe will fail the same way, and each one carries
        // its own re-auth retry -- up to 16 token POSTs per poll against a controller
        // that is already rejecting us. Stop at the first plane fault and let the caller
        // report it as indeterminate.
        //
        // Only auth and transport faults mean "the controller is unreadable". An HTTP
        // 404/400 on one probe path just means this firmware doesn't expose that path:
        // omadaListDevices() above already read the controller successfully. Aborting
        // on those made the whole LTE check indeterminate whenever the FIRST path was
        // missing (Cafe Calaveras, controller 4 MSP: /gateways/{mac} -> 404, T-1355).
        if (isOmadaPlaneError(e) && (e.kind === "auth" || e.kind === "timeout")) throw e;
      }
    }

    // Log final gateway object shape once
    if (logOnce) {
      _lteShapeLogged.add(lteKey);
      addLog({ level:"info", server:"omada", message:`LTE final shape (${gw.model||gw.mac}): ${JSON.stringify(gw)}` });
    }

    // Hunt for a cellular/4G WAN port across multiple possible field names
    const wanPorts = gw.wanPortStatus || gw.wanStatus || gw.portStatus || gw.wanPorts || [];
    const isCellular = p => {
      const n = (p.portName || p.name || p.type || "").toString().toLowerCase();
      const m = (p.medium || p.portType || p.linkType || "").toString().toLowerCase();
      return n.includes("cell") || n.includes("lte") || n.includes("4g") || n.includes("3g")
          || m.includes("cell") || m.includes("lte") || m.includes("4g") || m.includes("3g")
          || n.includes("wan2") && (m.includes("modem") || m.includes("usb"));
    };

    const cell = Array.isArray(wanPorts) ? wanPorts.find(isCellular) : null;

    // Also check top-level cellular fields (some firmware puts them directly on the gw object)
    const topLteField = gw.cellularInfo || gw.lteInfo || gw.fourGInfo || null;

    if (!cell && !topLteField) {
      // API doesn't expose cellular data on this controller firmware.
      // If a probe_ip is configured on the check, ping it directly as a proxy for LTE health.
      // Otherwise fall back to: gateway is up → LTE hardware is powered on → report ok.
      if (lteProbeIp) {
        const p = await pingCheck(lteProbeIp);
        return { type:"omada_lte", ok:p.ok, response_ms:p.response_ms,
          detail: p.ok ? `LTE reachable · ${lteProbeIp}${p.response_ms!=null?" · "+p.response_ms+"ms":""}` : `LTE unreachable · ${lteProbeIp}` };
      }
      const gwUp = gwDevice.status === 1 || gwDevice.status === 11;
      return { type:"omada_lte", ok:gwUp,
        detail: gwUp ? "LTE backup ready · gateway up (cellular API unavailable)" : "gateway down" };
    }

    const src = cell || topLteField;
    const connected = src.online ?? src.connected ?? src.internetState === 1 ?? false;
    const netType   = src.networkType || src.connectType || src.signalType || "LTE";
    const signal    = src.signalLevel ?? src.rssi ?? src.rsrp ?? null;
    const signalStr = signal != null ? ` · ${signal}dBm` : "";
    const carrier   = src.isp || src.carrier || src.operatorName || null;
    const carrierStr= carrier ? ` · ${carrier}` : "";
    const wanIp     = src.ip || src.wanIp || null;
    const ipStr     = wanIp ? ` · ${wanIp}` : "";

    // "Standby" means the link is up but not the active WAN — still healthy
    const standby = !connected && (src.mode === "backup" || src.wanMode === "backup" || src.standby === true);
    const ok = connected || standby;
    const stateStr = connected ? "connected" : standby ? "standby" : "disconnected";

    const detail = `${netType} ${stateStr}${signalStr}${carrierStr}${ipStr}`;
    return { type:"omada_lte", ok, detail };
  } catch(e) {
    return omadaCheckFailure("omada_lte", e, controllerId);
  }
}


// -- UniFi Network Application -------------------------------------------------
const unifiSessions = {}; // { controllerId: { cookies, expiresAt } }

function unifiDispatcher(verifyTls) {
  return controllerAgent(tlsVerifyDisabled(verifyTls));
}

async function unifiGetHeaders(controller) {
  if (controller.api_key) {
    return { "X-API-Key": controller.api_key, "Content-Type": "application/json" };
  }
  const cached = unifiSessions[controller.id];
  if (cached && cached.expiresAt > Date.now() + 60_000) {
    return { "Cookie": cached.cookies, "Content-Type": "application/json" };
  }
  const loginUrl = await buildControllerUrl(controller.base_url, "/api/auth/login");
  const r = await undiciFetch(loginUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username: controller.username, password: controller.password }),
    redirect: "manual",
    dispatcher: unifiDispatcher(controller.verify_tls),
    signal: AbortSignal.timeout(8000)
  });
  if (!r.ok) throw new Error("UniFi login HTTP " + r.status);
  const setCookies = r.headers.getSetCookie ? r.headers.getSetCookie() : [];
  const cookies = setCookies.map(c => c.split(";")[0]).join("; ");
  if (!cookies) throw new Error("UniFi login returned no session cookie");
  unifiSessions[controller.id] = { cookies, expiresAt: Date.now() + 3_600_000 };
  return { "Cookie": cookies, "Content-Type": "application/json" };
}

async function unifiApiGet(controller, path) {
  const headers = await unifiGetHeaders(controller);
  const requestUrl = await buildControllerUrl(controller.base_url, path);
  const r = await undiciFetch(requestUrl, {
    headers,
    redirect: "manual",
    dispatcher: unifiDispatcher(controller.verify_tls),
    signal: AbortSignal.timeout(8000)
  });
  if (r.status === 401) {
    delete unifiSessions[controller.id];
    throw new Error("UniFi auth expired - re-login on next poll");
  }
  if (!r.ok) throw new Error("UniFi " + path + " HTTP " + r.status);
  const json = await r.json();
  return json.data !== undefined ? json.data : json;
}

async function unifiListSites(controller) {
  const data = await unifiApiGet(controller, "/api/self/sites");
  return Array.isArray(data) ? data : [];
}

async function unifiListDevices(controller, site) {
  const safeSite = (site || "default").replace(/[^A-Za-z0-9\-_]/g, "");
  const data = await unifiApiGet(controller, "/api/s/" + safeSite + "/stat/device");
  return Array.isArray(data) ? data : [];
}

async function unifiListHealth(controller, site) {
  const safeSite = (site || "default").replace(/[^A-Za-z0-9\-_]/g, "");
  const data = await unifiApiGet(controller, "/api/s/" + safeSite + "/stat/health");
  return Array.isArray(data) ? data : [];
}

const UNIFI_GW_TYPES = new Set(["ugw","udm","udmpro","udm-pro","uxg","udm-se","udm-pro-max","uxg-pro"]);

async function unifiGatewayCheck(controllerId, site, siteName) {
  try {
    const [rows] = await db.query("SELECT * FROM status_unifi_controllers WHERE id=?", [controllerId]);
    if (!rows.length) return { type:"unifi_gateway", ok:false, detail:"controller not found" };
    const ctrl = rows[0];
    const apiStart = Date.now();
    const devices = await unifiListDevices(ctrl, site);
    const apiResponseMs = Date.now() - apiStart;
    const gateway = devices.find(d => UNIFI_GW_TYPES.has((d.type||"").toLowerCase()));
    if (!gateway) {
      return { type:"unifi_gateway", ok:false, detail: devices.length ? "no gateway among " + devices.length + " devices" : "no devices in site" };
    }
    const ok = gateway.state === 1;
    const model = gateway.model || null;
    const modelStr = model ? model + " " : "";
    const uptimeSec = gateway.uptime || null;
    const uptimeStr = uptimeSec ? " \u00b7 up " + formatUptime(uptimeSec) : "";
    const wanIp = (gateway.wan1 && gateway.wan1.ip) || (gateway.wan2 && gateway.wan2.ip) || null;
    const wanStr = wanIp ? " \u00b7 WAN " + wanIp : "";
    const detail = ok
      ? modelStr + "connected" + uptimeStr + wanStr
      : (gateway.name || model || "Gateway") + " offline (state " + gateway.state + ")";
    return { type:"unifi_gateway", ok, detail, response_ms: apiResponseMs };
  } catch(e) {
    return { type:"unifi_gateway", ok:false, detail: e.message };
  }
}

async function unifiDeviceCheck(controllerId, site, siteName, deviceMac, deviceName) {
  try {
    const [rows] = await db.query("SELECT * FROM status_unifi_controllers WHERE id=?", [controllerId]);
    if (!rows.length) return { type:"unifi_device", ok:false, detail:"controller not found" };
    const ctrl = rows[0];
    const apiStart = Date.now();
    const devices = await unifiListDevices(ctrl, site);
    const apiResponseMs = Date.now() - apiStart;
    const norm = mac => (mac||"").toLowerCase().replace(/[:\-]/g,"");
    const device = devices.find(d => norm(d.mac) === norm(deviceMac));
    if (!device) {
      return { type:"unifi_device", ok:false, detail:(deviceName || deviceMac) + " not found in site" };
    }
    const ok = device.state === 1;
    const model = device.model || null;
    const modelStr = model ? model + " " : "";
    const uptimeSec = device.uptime || null;
    const uptimeStr = uptimeSec ? " \u00b7 up " + formatUptime(uptimeSec) : "";
    const clients = device.num_sta != null ? device.num_sta : null;
    const clientStr = clients != null ? " \u00b7 " + clients + " client" + (clients === 1 ? "" : "s") : "";
    const detail = ok
      ? modelStr + "connected" + uptimeStr + clientStr
      : (deviceName || model || "Device") + " offline (state " + device.state + ")";
    return { type:"unifi_device", ok, detail, response_ms: apiResponseMs };
  } catch(e) {
    return { type:"unifi_device", ok:false, detail: e.message };
  }
}

async function unifiWanCheck(controllerId, site, siteName) {
  try {
    const t0 = Date.now();
    const [rows] = await db.query("SELECT * FROM status_unifi_controllers WHERE id=?", [controllerId]);
    if (!rows.length) return { type:"unifi_wan", ok:false, detail:"controller not found" };
    const ctrl = rows[0];
    ctrl.group_ids = await unifiLoadGroupIds(ctrl.id);
    const health = await unifiListHealth(ctrl, site);
    const apiResponseMs = Date.now() - t0;
    const wan = health.find(h => h.subsystem === "wan");
    if (!wan) return { type:"unifi_wan", ok:false, detail:"WAN subsystem not found in health data" };
    const ok = wan.status === "ok";
    let detail = ok ? "WAN up" : "WAN " + (wan.status || "unknown");
    if (wan.latency != null) detail += " \u00b7 " + wan.latency + "ms latency";
    if (wan.speedtest_ping != null) detail += " \u00b7 " + wan.speedtest_ping + "ms ping";
    return { type:"unifi_wan", ok, detail, response_ms: apiResponseMs };
  } catch(e) {
    return { type:"unifi_wan", ok:false, detail: e.message };
  }
}

async function unifiClientCountCheck(controllerId, site, siteName, minClients) {
  try {
    const t0 = Date.now();
    const [rows] = await db.query("SELECT * FROM status_unifi_controllers WHERE id=?", [controllerId]);
    if (!rows.length) return { type:"unifi_client_count", ok:false, detail:"controller not found" };
    const ctrl = rows[0];
    ctrl.group_ids = await unifiLoadGroupIds(ctrl.id);
    const health = await unifiListHealth(ctrl, site);
    const apiResponseMs = Date.now() - t0;
    const lan  = health.find(h => h.subsystem === "lan");
    const wlan = health.find(h => h.subsystem === "wlan");
    const numSta = (lan ? (lan.num_sta || 0) : 0) + (wlan ? (wlan.num_sta || 0) : 0);
    const threshold = minClients != null ? parseInt(minClients) : 0;
    const ok = numSta >= threshold;
    const detail = numSta + " client" + (numSta === 1 ? "" : "s") + " connected"
                 + (threshold > 0 ? " (min: " + threshold + ")" : "");
    return { type:"unifi_client_count", ok, detail, response_ms: apiResponseMs };
  } catch(e) {
    return { type:"unifi_client_count", ok:false, detail: e.message };
  }
}

async function squarePosCheck(accountId, locationId, deviceId, timeout=8000, inlineToken="") {
  const t0 = Date.now();
  try {
    let accessToken = inlineToken;
    let baseUrl = "https://connect.squareup.com";
    if (accountId) {
      const [rows] = await db.query("SELECT access_token, environment FROM status_square_accounts WHERE id=?", [accountId]);
      if (!rows.length) return { type:"square_pos", ok:false, detail:"Square account not found" };
      accessToken = rows[0].access_token;
      baseUrl = rows[0].environment === "sandbox" ? "https://connect.squareupsandbox.com" : "https://connect.squareup.com";
    }
    if (!accessToken) return { type:"square_pos", ok:false, detail:"No access token configured" };
    // Sanitize locationId — Square IDs are uppercase alphanumeric; reject anything
    // that could be used for path traversal or query injection.
    let safeLocationId;
    try { safeLocationId = sanitizePathSegment(locationId); } catch(e) {
      return { type:"square_pos", ok:false, detail:`Invalid location ID: ${e.message}` };
    }
    const headers = {
      "Authorization": `Bearer ${accessToken}`,
      "Square-Version": "2024-01-17",
      "Content-Type": "application/json"
    };
    // 1 — Location status
    const locRes = await fetch(`${baseUrl}/v2/locations/${safeLocationId}`, {
      headers, signal: AbortSignal.timeout(timeout)
    });
    if (!locRes.ok) {
      return { type:"square_pos", ok:false, detail:`Location API HTTP ${locRes.status}` };
    }
    const locData = await locRes.json();
    const loc = locData.location || {};
    const locationActive = loc.status === "ACTIVE";

    // 2 — Device status
    const devRes = await fetch(`${baseUrl}/v2/devices?location_id=${safeLocationId}`, {
      headers, signal: AbortSignal.timeout(timeout)
    });
    if (!devRes.ok) {
      return { type:"square_pos", ok:false, detail:`Devices API HTTP ${devRes.status}` };
    }
    const devData = await devRes.json();
    const devices = devData.devices || [];
    const locLabel = loc.name || locationId;

    // If no Terminal hardware devices are registered (e.g. iPad/mobile POS), skip device check
    if (!devices.length) {
      return { type:"square_pos", ok: locationActive, detail:`${locLabel} ${locationActive ? "ACTIVE" : "INACTIVE"}`, response_ms: Date.now()-t0 };
    }

    const targetDevices = deviceId ? devices.filter(d => d.id === deviceId || d.attributes?.serial_number === deviceId) : devices;
    const isOnline     = d => d.status?.category === "AVAILABLE" || d.status?.category === "NEEDS_ATTENTION";
    const anyOnline    = targetDevices.some(isOnline);
    const onlineCount  = targetDevices.filter(isOnline).length;
    const totalCount   = targetDevices.length;
    const anyNeedsAttn = targetDevices.some(d => d.status?.category === "NEEDS_ATTENTION");

    const ok = locationActive && anyOnline;
    const devName   = targetDevices[0]?.attributes?.name || targetDevices[0]?.attributes?.serial_number || deviceId;
    const devStatus = totalCount === 0        ? " (not found)"
      : anyNeedsAttn && onlineCount === totalCount ? " (needs attention)"
      : !anyOnline                           ? " (offline)" : "";
    const devLabel = deviceId
      ? `${devName}${devStatus}`
      : `${onlineCount}/${totalCount} device${totalCount !== 1 ? "s" : ""} online`;
    const detail = `${locLabel} ${locationActive ? "ACTIVE" : "INACTIVE"} · ${devLabel}`;

    return { type:"square_pos", ok, detail, response_ms: Date.now()-t0 };
  } catch(e) {
    return { type:"square_pos", ok:false, detail: e.message };
  }
}

// Script check — runs a user-defined command; exit 0 = up, non-zero = down.
// Uses spawn (not exec) to avoid shell injection. Command must be pre-validated
// (no shell metacharacters) at save time.
function scriptCheck(command, timeout=5000) {
  const { spawn } = require("child_process");
  return new Promise(resolve => {
    const t0 = Date.now();
    const parts = (command||"").trim().split(/\s+/);
    const [bin, ...args] = parts;
    let stdout = "", stderr = "", done = false, killTimer = null, graceTimer = null;
    // detached: the script leads its own process group, so the kill below takes
    // anything it started in the background too. Otherwise a script ending in
    // "daemon &" left one orphan per poll now that the check settles.
    const child = spawn(bin, args, { timeout, stdio: ["ignore","pipe","pipe"], detached: true });
    const killGroup = () => {
      try { process.kill(-child.pid, "SIGKILL"); } catch { /* group already gone */ }
    };
    // Settles exactly once and releases everything the child could still hold.
    // "close" waits for the stdio pipes, and a script that leaves a background
    // process holding stdout never gets one: the check never settled and its
    // monitor was skipped forever. "exit" (plus a short drain grace) and a
    // SIGKILL backstop for scripts that ignore the SIGTERM from `timeout` now
    // settle it too (T-1349).
    const finish = (code, detailOverride) => {
      if (done) return; done = true;
      clearTimeout(killTimer); clearTimeout(graceTimer);
      if (child.pid) killGroup();
      child.stdout.destroy(); child.stderr.destroy();
      const ok = code === 0 && !detailOverride;
      const detail = (detailOverride || stdout.trim() || stderr.trim() || `exit ${code ?? "timeout"}`).slice(0, 255);
      resolve({ type:"script", ok, response_ms: Date.now()-t0, detail });
    };
    // Cap the TOTAL kept, not each chunk: the old per-chunk slice let a chatty
    // script grow these strings without limit until the timeout.
    child.stdout.on("data", d => { if (stdout.length < 500) stdout = (stdout + d.toString()).slice(0, 500); });
    child.stderr.on("data", d => { if (stderr.length < 200) stderr = (stderr + d.toString()).slice(0, 200); });
    child.on("close", code => finish(code));
    child.on("exit", code => {
      graceTimer = setTimeout(() => finish(code), 250);
      graceTimer.unref?.();
    });
    child.on("error", e => finish(null, e.message));
    killTimer = setTimeout(() => {
      killGroup();
      finish(null, "timeout (killed)");
    }, (Number(timeout) || 5000) + 2000);
    killTimer.unref?.();
  });
}

// TLS certificate expiry check — connects via TLS and reports days until cert expiry.
// Fails when the cert is expired or expires within `warnDays` (default 14).
// Returns { type:"tls_cert", ok, response_ms, detail, cert: { daysLeft, expiry, subject, issuer } }
function tlsCertCheck(host, port = 443, warnDays = 14, timeout = 8000) {
  port = parseInt(port) || 443;
  warnDays = parseInt(warnDays) || 14;
  return new Promise(resolve => {
    const t0 = Date.now();
    let done = false;
    const finish = (result) => { if (done) return; done = true; clearTimeout(timer); try { socket.destroy(); } catch(_) {} resolve(result); };
    const socket = require("tls").connect({ host, port, servername: host, rejectUnauthorized: true }, () => {
      const response_ms = Date.now() - t0;
      try {
        const cert = socket.getPeerCertificate();
        if (!cert || !cert.valid_to) return finish({ type:"tls_cert", ok:false, response_ms, detail:"no certificate" });
        const expiry   = new Date(cert.valid_to);
        const daysLeft = Math.floor((expiry - Date.now()) / 86400000);
        const subject  = (cert.subject && (cert.subject.CN || cert.subject.O)) || host;
        const issuer   = (cert.issuer  && (cert.issuer.O  || cert.issuer.CN))  || "unknown";
        const ok       = daysLeft > warnDays;
        const detail   = daysLeft < 0
          ? `CERT EXPIRED ${-daysLeft}d ago · ${subject}`
          : daysLeft <= warnDays
            ? `CERT expires in ${daysLeft}d · ${subject}`
            : `CERT valid ${daysLeft}d · ${subject}`;
        finish({ type:"tls_cert", ok, response_ms, detail, cert: { daysLeft, expiry: expiry.toISOString(), subject, issuer } });
      } catch(e) {
        finish({ type:"tls_cert", ok:false, response_ms, detail:`cert parse error: ${e.message}` });
      }
    });
    socket.on("error", e => finish({ type:"tls_cert", ok:false, response_ms: Date.now()-t0, detail: e.message }));
    const timer = setTimeout(() => finish({ type:"tls_cert", ok:false, response_ms: Date.now()-t0, detail:"timeout" }), timeout);
  });
}

// A check's timeout comes from the monitor's saved JSON, which any monitor editor
// controls. Unclamped, `timeout: 2147483647` held a socket open for ~25 days.
// Missing/invalid values return undefined so each check keeps its own default.
const CHECK_TIMEOUT_MIN_MS = 500;
const CHECK_TIMEOUT_MAX_MS = 60_000;
function clampCheckTimeout(v) {
  if (v === undefined || v === null || v === "") return undefined;
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) return undefined;
  return Math.min(Math.max(Math.round(n), CHECK_TIMEOUT_MIN_MS), CHECK_TIMEOUT_MAX_MS);
}

// Monitor ids whose checks are currently running; see pollAll().
// Map, not Set: each poll stores its own token, so a late release from an older
// poll can never clear a newer poll's entry.
const _checksInFlight = new Map();
// A check that never settles must not stop its monitor for good. After this
// long the monitor is released (with a warning) and polled again.
const CHECK_STALL_RELEASE_MS = 3 * 90_000;

// Backstop for any check path that can fail to settle (a DB call, a controller
// client, a future check type). Longer than any clamped timeout plus the work a
// controller check does around it, so it only fires on a genuine hang (T-1349).
const CHECK_WATCHDOG_MS = 90_000;
function withCheckWatchdog(c, p) {
  let t;
  const fired = new Promise(resolve => {
    t = setTimeout(() => {
      const detail = `check did not finish within ${CHECK_WATCHDOG_MS / 1000}s`;
      // A hung controller read says nothing about the device: keep it indeterminate.
      if (String(c.type || "").startsWith("omada_")) {
        return resolve(omadaCheckFailure(c.type, new OmadaPlaneError(detail, "timeout"), c.controller_id));
      }
      resolve({ type: c.type, ok: false, detail });
    }, CHECK_WATCHDOG_MS);
    t.unref?.();
  });
  return Promise.race([p, fired]).finally(() => clearTimeout(t));
}

// onAllSettled fires when every ORIGINAL check has settled, which can be after
// the watchdog already answered. pollAll() keeps the monitor "in flight" until
// then, so a hung check is never started a second time on top of itself.
async function runChecks(def, onAllSettled) {
  const list = def.checks || [{ type: "ping" }];
  const originals = list.map(c => runOneCheck(def, c));
  if (onAllSettled) Promise.allSettled(originals).then(onAllSettled);
  return Promise.all(originals.map((p, i) => withCheckWatchdog(list[i], p)));
}

async function runOneCheck(def, c) {
    // Wrap every check in a try/catch so one malformed check (bad URL, etc.)
    // can never crash the poll loop or leak an unhandled rejection.
    try {
      c = { ...c, timeout: clampCheckTimeout(c.timeout) };
      if (c.type==="ping")          return await pingCheck(def.host);
      if (c.type==="tcp")           return await tcpCheck(def.host, c.port, c.timeout);
      if (c.type==="http")          return await httpCheck(c.url, c.expectedStatus, c.timeout, c.show_cert !== false, c.contains || "", c.not_contains || "");
      if (c.type==="udp")           return await udpCheck(def.host, c.port, c.timeout);
      if (c.type==="dns")           return await dnsCheck(c.hostname || def.host, c.record_type, c.expected, c.timeout);
      if (c.type==="omada_gateway") return await omadaGatewayCheck(c.controller_id, c.site_id, c.customer_id, c.site_name, c.customer_name, def.host);
      if (c.type==="omada_lte")     return await omadaLteCheck(c.controller_id, c.site_id, c.customer_id, c.site_name, c.customer_name, c.probe_ip || null);
      if (c.type==="omada_device")  return await omadaDeviceCheck(c.controller_id, c.site_id, c.customer_id, c.site_name, c.customer_name, c.device_mac, c.device_name);
      if (c.type==="unifi_gateway") return await unifiGatewayCheck(c.controller_id, c.site, c.site_name);
      if (c.type==="unifi_device")  return await unifiDeviceCheck(c.controller_id, c.site, c.site_name, c.device_mac, c.device_name);
      if (c.type==="unifi_wan")          return await unifiWanCheck(c.controller_id, c.site, c.site_name);
      if (c.type==="unifi_client_count") return await unifiClientCountCheck(c.controller_id, c.site, c.site_name, c.min_clients);
      if (c.type==="square_pos")   return await squarePosCheck(c.account_id||0, c.location_id, c.device_id||"", c.timeout, c.access_token||"");
      if (c.type==="script")       return await scriptCheck(c.command, c.timeout);
      if (c.type==="tls_cert")     return await tlsCertCheck(c.host || def.host, c.port, c.warn_days, c.timeout);
      return { type:c.type, ok:false, detail:"unknown check type" };
    } catch(e) {
      // An Omada monitoring-plane fault must stay indeterminate even if it escapes
      // as a raw throw (e.g. re-thrown by omadaListDevices' variant loop), otherwise
      // the ok:false default would reinstate the fabricated device outage.
      if (String(c.type || "").startsWith("omada_") && isOmadaPlaneError(e)) {
        return omadaCheckFailure(c.type, e, c.controller_id);
      }
      return { type:c.type, ok:false, detail:`check error: ${e.message}` };
    }
}


// -- History + Incident tracking -----------------------------------------------
async function recordHistory(def, checks, overall) {
  const now = new Date();
  // status_history / status_incidents .server_id are VARCHAR; bind the id as a
  // string so "WHERE server_id = ?" comparisons use the (server_id, checked_at)
  // index instead of MariaDB coercing the whole column to a number (full scan).
  const sid = String(def.id);
  try {
    // Store each check result
    let rollupTotal = 0, rollupUp = 0;
    for (const ch of checks) {
      // Prefer an explicit response_ms field; fall back to parsing the detail string
      // for backwards compatibility with any check that still embeds ms in detail.
      let ms = ch.response_ms != null ? ch.response_ms : null;
      if (ms === null && ch.ok && ch.detail) {
        const match = ch.detail.match(/(\d+)\s*ms/);
        if (match) ms = parseInt(match[1]);
      }
      const label = ch.type === "ping"          ? "ping"
                  : ch.type === "tcp"           ? `tcp:${ch.port}`
                  : ch.type === "udp"           ? `udp:${ch.port}`
                  : ch.type === "http"          ? "http"
                  : ch.type === "dns"           ? `dns:${(ch.record_type||"A").toUpperCase()}`
                  : ch.type === "omada_gateway" ? "omada_gateway"
                  : ch.type === "omada_lte"     ? "omada_lte"
                  : ch.type === "omada_device"  ? `omada_device:${ch.device_name||ch.device_mac||"?"}`
                  : ch.type === "unifi_gateway" ? "unifi_gateway"
                  : ch.type === "unifi_device"  ? "unifi_device:" + (ch.device_name||ch.device_mac||"?")
                  : ch.type === "unifi_wan"          ? "unifi_wan:" + (ch.site_name||ch.site||"?")
                  : ch.type === "unifi_client_count" ? "unifi_clients:" + (ch.site_name||ch.site||"?")
                  : ch.type === "square_pos"    ? `square_pos:${ch.location_id||"?"}`
                  : ch.type === "script"        ? `script`
                  : ch.type === "tls_cert"      ? `tls_cert:${ch.cert && ch.cert.subject ? ch.cert.subject.replace(/[^a-z0-9.\-]/gi,"_").slice(0,30) : "cert"}`
                  : ch.type;
      // An indeterminate check (Omada controller unreadable) is not recorded as a check
      // result at all. `status_history.ok` is NOT NULL, and both available values are
      // wrong here: 0 manufactures the uptime deficit this fixes, 1 would hide a real
      // outage behind an unreadable controller. Skipping the row keeps the uptime
      // denominator honest -- the window simply has fewer samples -- and the fault is
      // recorded against the controller instead (omadaNoteControllerUnreadable).
      if (ch.indeterminate) continue;
      await db.query(
        "INSERT INTO status_history (server_id, check_type, ok, response_ms, detail, checked_at) VALUES (?,?,?,?,?,?)",
        [sid, label, ch.ok ? 1 : 0, ms, ch.detail || null, now]
      );
      rollupTotal += 1;
      if (ch.ok) rollupUp += 1;
    }
    if (rollupTotal) {
      await db.query(
        "INSERT INTO status_uptime_daily (server_id, day, total, up) VALUES (?, DATE(?), ?, ?) ON DUPLICATE KEY UPDATE total = total + VALUES(total), up = up + VALUES(up)",
        [sid, now, rollupTotal, rollupUp]
      );
    }

    // Incident detection � look at the primary check result (overall)
    const [open] = await db.query(
      "SELECT * FROM status_incidents WHERE server_id=? AND ended_at IS NULL ORDER BY started_at DESC LIMIT 1",
      [sid]
    );

    // A poll in which every check was indeterminate must not open an incident, and must
    // not close one either: we do not know the device's state. Guarding here as well as
    // in pollAll() keeps the invariant if a future caller recomputes `overall`.
    const decisiveChecks = checks.filter(c => !c.indeterminate);
    if (!decisiveChecks.length) return;

    if (overall !== "up" && open.length === 0) {
      // New incident. status defaults to 'investigating', impact to 'minor'.
      // We seed the update timeline with the initial detection message so the
      // public page always has at least one entry to show.
      const cause = decisiveChecks.filter(c => !c.ok).map(c => c.detail).join(", ");
      // started_at is NOW() for the same reason ended_at is (T-0836): every
      // endpoint of an incident interval must come from one clock. ended_at is
      // written DB-side, so a JS `now` here would put the two ends of the
      // interval in different clock domains — the mysql2 `timezone: "local"`
      // pool converts a bound Date into the process zone (TZ=America/Los_Angeles),
      // which only matches NOW() while the MariaDB session zone agrees. If it
      // ever does not, every duration_s is off by the offset. GREATEST(0, ...)
      // keeps that from going negative, but the honest fix is for both ends to
      // be stamped by the database.
      const [ins] = await db.query(
        "INSERT INTO status_incidents (server_id, server_name, started_at, cause) VALUES (?,?,NOW(),?)",
        [sid, def.name, cause]
      );
      const detectionMsg = cause
        ? `Automated check failed: ${cause}`
        : `Automated check detected ${def.name} is not responding.`;
      await db.query(
        "INSERT INTO status_incident_updates (incident_id, status, message) VALUES (?,?,?)",
        [ins.insertId, "investigating", detectionMsg]
      );
    } else if (overall === "up" && open.length > 0 && decisiveChecks.every(c => c.ok)) {
      // Auto-close open incident. If an operator hasn't manually moved the status
      // past "investigating" we still mark it resolved and append a recovery update.
      // Only a real passing check result may do this: during the failure-threshold
      // grace period (e.g. the first polls after a restart) `overall` can read
      // "up" while every check is still failing, which once resolved a live
      // incident and then reopened a duplicate (2026-10-07).
      //
      // ended_at and duration_s are computed by the DATABASE (NOW() /
      // TIMESTAMPDIFF), never from this function's `now`. pollAll() reads the
      // clock once at the top of the poll and autoResolveIncidents() closes with
      // THAT timestamp, while `now` here is read later, after this monitor's
      // checks have run. Two writers with two clocks wrote whichever value they
      // held into the same column, so the loser could overwrite ended_at with a
      // time BEFORE started_at and store a negative duration_s (T-0836: six live
      // rows at -5 s to -35 s, exactly the duration of that monitor's checks).
      // One clock, owned by the DB, is the only arrangement where no ordering of
      // the two writers can produce a negative interval. GREATEST(0, ...) floors
      // it so a future clock disagreement still cannot store one.
      //
      // Conditional on still being open, so this and autoResolveIncidents()
      // can't both append a "resolved" update for the same recovery. Both now
      // claim on `ended_at IS NULL` — the column being written — so exactly one
      // writer can ever close a given incident.
      const [upd] = await db.query(
        `UPDATE status_incidents
            SET ended_at=NOW(),
                duration_s=GREATEST(0, TIMESTAMPDIFF(SECOND, started_at, NOW())),
                status='resolved'
          WHERE id=? AND ended_at IS NULL`,
        [open[0].id]
      );
      if (upd.affectedRows) {
        // Read the duration the DB stored rather than recomputing it here, so the
        // timeline message and the row can never disagree.
        const [[durRow]] = await db.query("SELECT duration_s FROM status_incidents WHERE id=?", [open[0].id]);
        const dur = durRow ? Number(durRow.duration_s || 0) : 0;
        await db.query(
          "INSERT INTO status_incident_updates (incident_id, status, message) VALUES (?,?,?)",
          [open[0].id, "resolved", `Automated checks are passing again. Service restored after ${fmtDuration(dur)}.`]
        );
      }
    }

    // Retention (deleting rows older than 90 days) is no longer done here on
    // every poll — it runs as a periodic, batched background job
    // (pruneHistoryBatched) so a slow bulk delete can't stall the poller.
  } catch(e) {
    addLog({ level:"warn", server:"system", message:`recordHistory failed: ${e.message}` });
  }
}

// -- Webhooks ------------------------------------------------------------------
function fmtWebhookTime(iso) {
  const d = new Date(iso);
  return d.toLocaleString("en-US", { year:"numeric", month:"short", day:"2-digit", hour:"numeric", minute:"2-digit", second:"2-digit", hour12:true, timeZoneName:"short" });
}

function buildWebhookPayload(format, evt) {
  // evt: { server, host, status, previous, cause, checks, time, isRecovery, isTest, dashboardUrl, webhookName }
  const displayTime = fmtWebhookTime(evt.time);
  const emoji = evt.isTest ? "🧪" : evt.isRecovery ? "✅" : (evt.status === "down" ? "🚨" : "🟠");
  // A controller-health event (T-0741) is about the monitoring plane, not a service, so
  // it gets its own noun and verb rather than reading as "Service is DEGRADED".
  const isController = evt.kind === "controller";
  const noun  = isController ? "Controller" : "Service";
  const statusLabel = evt.isTest ? "Test" : evt.isRecovery ? (isController ? "Readable" : "Recovered")
                    : isController ? "Unreadable" : (evt.status === "down" ? "Down" : "Degraded");
  const statusEmoji = evt.isTest ? "🧪" : evt.isRecovery ? "🟢" : (evt.status === "down" ? "🔴" : "🟠");
  const verb  = evt.isTest ? "— Test Alert" : evt.isRecovery ? (isController ? "readable again" : "Recovered")
              : isController ? "is UNREADABLE" : (evt.status === "down" ? "is DOWN" : "is DEGRADED");
  const title = `${emoji} ${noun} ${verb}`;

  if (format === "discord") {
    const fields = [
      { name: "Service:", value: evt.server, inline: true },
      { name: "Status:", value: `${statusEmoji} ${statusLabel}`, inline: true },
      { name: "Target:", value: evt.host, inline: true },
      { name: "Time:", value: displayTime, inline: true }
    ];
    // Alert details from individual checks
    const checkDetails = Array.isArray(evt.checks) && evt.checks.length
      ? evt.checks.filter(c => !c.ok || evt.isRecovery || evt.isTest).map(c => {
          const label = c.type === "ping" ? "PING" : c.type === "tcp" ? `TCP :${c.port}` : c.type === "udp" ? `UDP :${c.port}` : c.type.toUpperCase();
          return `${c.ok ? "✅" : "❌"} ${label}: ${c.detail}`;
        }).join("\n")
      : null;
    if (checkDetails || evt.cause) {
      fields.push({ name: "⚠️ Alert Details:", value: "```\n" + (checkDetails || evt.cause) + "\n```", inline: false });
    }
    if (evt.dashboardUrl) {
      fields.push({ name: "Dashboard:", value: `[${evt.dashboardUrl}](${evt.dashboardUrl})`, inline: false });
    }
    const embed = {
      title,
      color: evt.isTest ? 0x5865f2 : evt.isRecovery ? 0x10e88a : (evt.status === "down" ? 0xff3d5a : 0xff8c2a),
      fields,
      timestamp: evt.time
    };
    if (evt.dashboardUrl) embed.url = evt.dashboardUrl;
    if (evt.webhookName) embed.footer = { text: `Added by ${evt.webhookName}` };
    return { embeds: [embed] };
  }

  if (format === "slack") {
    const color = evt.isTest ? "#5865f2" : evt.isRecovery ? "#10e88a" : (evt.status === "down" ? "#ff3d5a" : "#ff8c2a");
    // Build check details for the alert details block
    const checkDetails = Array.isArray(evt.checks) && evt.checks.length
      ? evt.checks.filter(c => !c.ok || evt.isRecovery || evt.isTest).map(c => {
          const label = c.type === "ping" ? "PING" : c.type === "tcp" ? `TCP :${c.port}` : c.type === "udp" ? `UDP :${c.port}` : c.type.toUpperCase();
          return `${label}: ${c.detail}`;
        }).join("\n")
      : null;
    const blocks = [
      { type: "header", text: { type: "plain_text", text: `${emoji} ${noun} ${verb}`, emoji: true } },
      { type: "section", fields: [
        { type: "mrkdwn", text: `*Service:*\n${evt.server}` },
        { type: "mrkdwn", text: `*Status:*\n${statusEmoji} ${statusLabel}` }
      ]},
      { type: "section", fields: [
        { type: "mrkdwn", text: `*Target:*\n${evt.host}` },
        { type: "mrkdwn", text: `*Time:*\n${displayTime}` }
      ]}
    ];
    if (checkDetails || evt.cause) {
      blocks.push(
        { type: "section", text: { type: "mrkdwn", text: ":warning: *Alert Details:*" } },
        { type: "section", text: { type: "mrkdwn", text: "```" + (checkDetails || evt.cause) + "```" } }
      );
    }
    if (evt.dashboardUrl) {
      blocks.push({ type: "section", text: { type: "mrkdwn", text: `*Dashboard:*\n<${evt.dashboardUrl}>` } });
    }
    if (evt.webhookName) {
      blocks.push({ type: "context", elements: [{ type: "mrkdwn", text: `Added by ${evt.webhookName}` }] });
    }
    return {
      text: `${emoji} ${noun} ${verb}: ${evt.server} (${evt.host})`,
      attachments: [{ color, blocks }]
    };
  }
  if (format === "email") {
    const subject = `${emoji} ${evt.server} ${verb}`;
    const checkDetails = Array.isArray(evt.checks) && evt.checks.length
      ? evt.checks.filter(c => !c.ok || evt.isRecovery || evt.isTest).map(c => {
          const label = c.type === "ping" ? "PING" : c.type === "tcp" ? `TCP :${c.port}` : c.type === "udp" ? `UDP :${c.port}` : c.type.toUpperCase();
          return `${c.ok ? "✅" : "❌"} ${label}: ${c.detail}`;
        }).join("\n")
      : null;
    const html = `
      <div style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;max-width:600px;margin:0 auto;background:#0d1117;border:1px solid #30363d;border-radius:12px;overflow:hidden">
        <div style="background:${evt.isTest ? '#5865f2' : evt.isRecovery ? '#10e88a' : evt.status === 'down' ? '#ff3d5a' : '#ff8c2a'};padding:20px 24px">
          <h1 style="margin:0;font-size:20px;font-weight:700;color:#fff">${emoji} ${noun} ${verb}</h1>
        </div>
        <div style="padding:24px">
          <table style="width:100%;border-collapse:collapse;font-size:14px;color:#c9d1d9">
            <tr><td style="padding:8px 0;color:#8b949e;width:100px"><strong>Service:</strong></td><td style="padding:8px 0">${escAttrServer(evt.server)}</td></tr>
            <tr><td style="padding:8px 0;color:#8b949e"><strong>Status:</strong></td><td style="padding:8px 0">${statusEmoji} ${statusLabel}</td></tr>
            <tr><td style="padding:8px 0;color:#8b949e"><strong>Target:</strong></td><td style="padding:8px 0;font-family:monospace">${escAttrServer(evt.host)}</td></tr>
            <tr><td style="padding:8px 0;color:#8b949e"><strong>Time:</strong></td><td style="padding:8px 0">${displayTime}</td></tr>
          </table>
          ${checkDetails || evt.cause ? `
          <div style="margin-top:16px">
            <div style="font-size:13px;font-weight:600;color:#8b949e;margin-bottom:8px">⚠️ Alert Details</div>
            <pre style="background:#161b22;border:1px solid #30363d;border-radius:8px;padding:12px;font-size:12px;color:#c9d1d9;white-space:pre-wrap;margin:0">${escAttrServer(checkDetails || evt.cause)}</pre>
          </div>` : ""}
          ${evt.dashboardUrl ? `
          <div style="margin-top:20px">
            <a href="${escAttrServer(evt.dashboardUrl)}" style="display:inline-block;padding:10px 20px;background:#238636;color:#fff;text-decoration:none;border-radius:6px;font-size:13px;font-weight:600">View Dashboard</a>
          </div>` : ""}
        </div>
        ${evt.webhookName ? `<div style="padding:12px 24px;border-top:1px solid #30363d;font-size:11px;color:#484f58">Sent by ${escAttrServer(evt.webhookName)}</div>` : ""}
      </div>`;
    const text = `${emoji} ${evt.server} ${verb}\n\nService: ${evt.server}\nStatus: ${statusLabel}\nTarget: ${evt.host}\nTime: ${displayTime}\n${checkDetails || evt.cause ? "\nAlert Details:\n" + (checkDetails || evt.cause) : ""}${evt.dashboardUrl ? "\n\nDashboard: " + evt.dashboardUrl : ""}`;
    return { _email: true, subject, html, text };
  }

  if (format === "teams") {
    // Microsoft Teams Incoming Webhook — legacy MessageCard format.
    // Works with the classic "Incoming Webhook" connector on any Teams channel.
    // For Adaptive Cards via Power Automate, use Generic JSON + build your own flow.
    const themeColor = evt.isTest ? "5865F2" : evt.isRecovery ? "10E88A" : (evt.status === "down" ? "FF3D5A" : "FF8C2A");
    const checkDetails = Array.isArray(evt.checks) && evt.checks.length
      ? evt.checks.filter(c => !c.ok || evt.isRecovery || evt.isTest).map(c => {
          const label = c.type === "ping" ? "PING" : c.type === "tcp" ? `TCP :${c.port}` : c.type === "udp" ? `UDP :${c.port}` : c.type.toUpperCase();
          return `${c.ok ? "✅" : "❌"} ${label}: ${c.detail}`;
        }).join("\n\n")
      : null;
    const facts = [
      { name: "Service",  value: evt.server },
      { name: "Status",   value: `${statusEmoji} ${statusLabel}` },
      { name: "Target",   value: evt.host },
      { name: "Time",     value: displayTime }
    ];
    if (checkDetails || evt.cause) {
      facts.push({ name: "Alert Details", value: checkDetails || evt.cause });
    }
    const card = {
      "@type":       "MessageCard",
      "@context":    "http://schema.org/extensions",
      themeColor,
      summary:       `${statusEmoji} ${evt.server} ${verb}`,
      sections: [{
        activityTitle:    `${emoji} ${noun} ${verb}`,
        activitySubtitle: evt.webhookName ? `Applegate Monitor · ${evt.webhookName}` : "Applegate Monitor",
        facts,
        markdown: true
      }]
    };
    if (evt.dashboardUrl) {
      card.potentialAction = [{
        "@type": "OpenUri",
        name:    "View Dashboard",
        targets: [{ os: "default", uri: evt.dashboardUrl }]
      }];
    }
    return card;
  }

  if (format === "telegram") {
    // Telegram Bot API — sendMessage endpoint.
    // Store the webhook URL as:
    //   https://api.telegram.org/bot{TOKEN}/sendMessage?chat_id={CHAT_ID}
    // The chat_id is extracted from the query string and included in the body.
    let chatId = "";
    try { chatId = new URL(evt.hookUrl || "").searchParams.get("chat_id") || ""; } catch(_) {}
    const checkDetails = Array.isArray(evt.checks) && evt.checks.length
      ? evt.checks.filter(c => !c.ok || evt.isRecovery || evt.isTest).map(c => {
          const label = c.type === "ping" ? "PING" : c.type === "tcp" ? `TCP :${c.port}` : c.type === "udp" ? `UDP :${c.port}` : c.type.toUpperCase();
          return `${c.ok ? "✅" : "❌"} ${label}: ${c.detail}`;
        }).join("\n")
      : null;
    const lines = [
      `${emoji} <b>${noun} ${verb}</b>`,
      "",
      `<b>Service:</b> ${evt.server}`,
      `<b>Host:</b> ${evt.host}`,
      `<b>Status:</b> ${statusEmoji} ${statusLabel}`,
      `<b>Time:</b> ${displayTime}`
    ];
    if (checkDetails || evt.cause) {
      lines.push("", `⚠️ <b>Alert Details</b>`, `<pre>${checkDetails || evt.cause}</pre>`);
    }
    if (evt.dashboardUrl) {
      lines.push("", `📊 <a href="${evt.dashboardUrl}">View Dashboard</a>`);
    }
    if (evt.webhookName) lines.push(`\n<i>— ${evt.webhookName}</i>`);
    return {
      chat_id:                  chatId,
      text:                     lines.join("\n"),
      parse_mode:               "HTML",
      disable_web_page_preview: true
    };
  }

  if (format === "pushover") {
    // Pushover — https://pushover.net/api
    // Store the webhook URL as:
    //   https://api.pushover.net/1/messages.json?token={APP_TOKEN}&user={USER_KEY}
    // token and user are extracted from query params and included in the POST body.
    let pushToken = "", pushUser = "";
    try {
      const u = new URL(evt.hookUrl || "");
      pushToken = u.searchParams.get("token") || "";
      pushUser  = u.searchParams.get("user")  || "";
    } catch(_) {}
    const checkDetails = Array.isArray(evt.checks) && evt.checks.length
      ? evt.checks.filter(c => !c.ok || evt.isRecovery || evt.isTest).map(c => {
          const label = c.type === "ping" ? "PING" : c.type === "tcp" ? `TCP :${c.port}` : c.type === "udp" ? `UDP :${c.port}` : c.type.toUpperCase();
          return `${c.ok ? "✅" : "❌"} ${label}: ${c.detail}`;
        }).join("\n")
      : null;
    // Priority: high (1) for down, normal (0) for degraded/test, low (-1) for recovery
    const priority = evt.isRecovery ? -1 : (evt.status === "down" && !evt.isTest) ? 1 : 0;
    const msgLines = [
      `<b>Host:</b> ${evt.host}`,
      `<b>Status:</b> ${statusEmoji} ${statusLabel}`,
      `<b>Time:</b> ${displayTime}`
    ];
    if (checkDetails || evt.cause) {
      msgLines.push(`\n⚠️ <b>Alert Details</b>\n${checkDetails || evt.cause}`);
    }
    const payload = {
      token:    pushToken,
      user:     pushUser,
      title:    `${emoji} ${evt.server} ${verb}`,
      message:  msgLines.join("\n"),
      priority,
      html:     1
    };
    if (evt.dashboardUrl) {
      payload.url       = evt.dashboardUrl;
      payload.url_title = "View Dashboard";
    }
    return payload;
  }

  if (format === "ntfy") {
    // ntfy.sh (https://ntfy.sh/docs/) — HTTP POST to the topic URL.
    // Headers carry title, priority, tags, and click URL.
    // No JSON body needed — just a plain-text message in the body.
    const priority = evt.isRecovery ? "low" : (evt.status === "down" && !evt.isTest) ? "urgent" : "default";
    const tags = evt.isTest ? ["test_tube"] : evt.isRecovery ? ["white_check_mark"] : (evt.status === "down" ? ["rotating_light"] : ["warning"]);
    const checkDetails = Array.isArray(evt.checks) && evt.checks.length
      ? evt.checks.filter(c => !c.ok || evt.isRecovery || evt.isTest).map(c => {
          const label = c.type === "ping" ? "PING" : c.type === "tcp" ? `TCP :${c.port}` : c.type === "udp" ? `UDP :${c.port}` : c.type.toUpperCase();
          return `${c.ok ? "✅" : "❌"} ${label}: ${c.detail}`;
        }).join("\n")
      : null;
    const lines = [
      `Host: ${evt.host}`,
      `Status: ${statusLabel}`,
      `Time: ${displayTime}`
    ];
    if (checkDetails || evt.cause) lines.push(`\nDetails:\n${checkDetails || evt.cause}`);
    // _ntfy signals the dispatcher to use header-based delivery
    return {
      _ntfy: true,
      message: lines.join("\n"),
      title: `${emoji} ${evt.server} ${verb}`,
      priority,
      tags,
      click: evt.dashboardUrl || undefined
    };
  }

  // generic
  return {
    event: evt.isTest ? "webhook.test" : evt.event || (evt.isRecovery ? "server.recovered" : "server.down"),
    server: evt.server,
    host: evt.host,
    status: evt.status,
    previous: evt.previous,
    cause: evt.cause || null,
    time: evt.time,
    dashboard_url: evt.dashboardUrl || null,
    ...(evt.controller ? { controller: evt.controller } : {})
  };
}

function detectFormat(url) {
  if (/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(url)) return "email";
  if (/discord(app)?\.com\/api\/webhooks/i.test(url)) return "discord";
  if (/hooks\.slack\.com/i.test(url)) return "slack";
  if (/webhook\.office\.com|outlook\.office\.com\/webhook/i.test(url)) return "teams";
  if (/api\.telegram\.org\/bot/i.test(url)) return "telegram";
  if (/api\.pushover\.net/i.test(url)) return "pushover";
  if (/ntfy\.sh\/|ntfy\./i.test(url)) return "ntfy";
  return "generic";
}

// HTTP header values must be Latin-1 ByteStrings — Node's fetch throws on emoji or
// other non-Latin-1 characters. ntfy decodes RFC 2047 encoded-words, so encode any
// value that is not plain printable ASCII as =?UTF-8?B?<base64>?= (T-1208).
function encodeHeaderValue(value) {
  const s = String(value == null ? "" : value).replace(/[\r\n]+/g, " ");
  if (/^[\x20-\x7e]*$/.test(s)) return s;
  return `=?UTF-8?B?${Buffer.from(s, "utf8").toString("base64")}?=`;
}

// Webhooks may target LAN hosts (ntfy, n8n), so only metadata ranges are
// refused, and they are checked on the address actually connected to.
let _webhookAgent = null;
function webhookAgent() {
  if (!_webhookAgent) _webhookAgent = new UndiciAgent({ connect: { lookup: metadataLookup } });
  return _webhookAgent;
}

async function postWebhook(url, body) {
  // Validate and reconstruct from parsed components — breaks taint chain (SSRF hardening)
  let safeUrl;
  try { safeUrl = sanitizeRequestUrl(url); } catch(e) { throw new Error("Invalid webhook URL"); }
  // ntfy uses header-based delivery instead of a JSON body
  if (body && body._ntfy) {
    const headers = {
      "Content-Type":  "text/plain; charset=utf-8",
      "Title":         encodeHeaderValue(body.title || "Applegate Monitor"),
      "Priority":      body.priority || "default",
      "Tags":          encodeHeaderValue((body.tags || []).join(",")),
      "User-Agent":    "applegate-monitor-webhook/1.0"
    };
    if (body.click) headers["Click"] = encodeHeaderValue(body.click);
    const r = await undiciFetch(safeUrl, {
      method:  "POST",
      headers,
      body:    body.message || "",
      redirect: "manual",
      dispatcher: webhookAgent(),
      signal:  AbortSignal.timeout(8000)
    });
    if (!r.ok) {
      if (r.status >= 300 && r.status < 400) throw new Error(`HTTP ${r.status} redirect not followed - use the final webhook URL`);
      // Report the status only. Reflecting the upstream response body back to the
      // caller (e.g. the operator "test webhook" button) would leak the contents
      // of whatever URL was configured — a read-SSRF/exfil primitive.
      throw new Error(`HTTP ${r.status}`);
    }
    return { status: r.status };
  }
  const r = await undiciFetch(safeUrl, {
    method:  "POST",
    headers: {
      "Content-Type": "application/json",
      "User-Agent":   "applegate-monitor-webhook/1.0"
    },
    body:   JSON.stringify(body),
    redirect: "manual",
    dispatcher: webhookAgent(),
    signal: AbortSignal.timeout(8000)
  });
  if (!r.ok) {
    if (r.status >= 300 && r.status < 400) throw new Error(`HTTP ${r.status} redirect not followed - use the final webhook URL`);
    // Report the status only — see the _ntfy branch above; the upstream body is
    // not surfaced to the caller to avoid a read-SSRF/exfil primitive.
    throw new Error(`HTTP ${r.status}`);
  }
  return { status: r.status };
}

async function sendEmailAlert(to, payload) {
  if (!smtpTransport) throw new Error("SMTP not configured — set it up in Manage → Settings");
  await smtpTransport.sendMail({
    from: smtpConfig.from || smtpConfig.user || "monitor@example.com",
    to,
    subject: payload.subject,
    text: payload.text,
    html: payload.html
  });
}

// -- Weekly uptime report build/send -----------------------------------------
// Aggregates the last 7 days of status_history + status_incidents into a summary
// email. Called by the hourly scheduler (auto) and by the admin "Send Now" route.
async function buildWeeklyReport() {
  const periodEnd = new Date();
  const periodStart = new Date(periodEnd.getTime() - 7 * 24 * 60 * 60 * 1000);

  // Per-server uptime + avg/p95 response time
  const [upRows] = await db.query(
    `SELECT server_id,
            COUNT(*) AS total,
            SUM(ok)  AS ok_count,
            AVG(response_ms) AS avg_ms
     FROM status_history
     WHERE checked_at >= ? AND checked_at <= ?
     GROUP BY server_id`,
    [periodStart, periodEnd]
  );

  // Per-server incident summary.
  //
  // Count incidents that OVERLAP the window, not just those that STARTED in it.
  // Counting by started_at hides any outage that began before the window — the
  // exact case that let a service sit at 0.00% uptime for a full week and still
  // render as "0 incidents · longest 0s", which makes a total outage read as a
  // non-event. An ongoing incident (ended_at IS NULL) overlaps every later
  // window, so it keeps being reported until it actually resolves.
  //
  // longest_s is the duration INSIDE the window, so a 16-day-old incident does
  // not report 16 days of outage against a 7-day report; open_age_s carries the
  // full running age for the "still open, N and counting" annotation.
  const [incRows] = await db.query(
    `SELECT server_id,
            COUNT(*) AS incidents,
            MAX(TIMESTAMPDIFF(
                  SECOND,
                  GREATEST(started_at, ?),
                  LEAST(COALESCE(ended_at, NOW()), ?)
                )) AS longest_s,
            SUM(ended_at IS NULL) AS open_count,
            MAX(CASE WHEN ended_at IS NULL
                     THEN TIMESTAMPDIFF(SECOND, started_at, NOW()) END) AS open_age_s,
            MIN(CASE WHEN ended_at IS NULL THEN started_at END) AS open_since
     FROM status_incidents
     WHERE started_at < ? AND (ended_at IS NULL OR ended_at > ?)
     GROUP BY server_id`,
    [periodStart, periodEnd, periodEnd, periodStart]
  );

  const incById = {};
  for (const r of incRows) incById[r.server_id] = r;

  const servers = serverConfig.map(s => {
    const u = upRows.find(r => r.server_id === s.id);
    const i = incById[s.id];
    const total = u ? Number(u.total) : 0;
    const okC   = u ? Number(u.ok_count) : 0;
    const uptime = total > 0 ? (okC / total) * 100 : null;
    return {
      id:        s.id,
      name:      s.name,
      host:      s.host,
      total,
      uptime,
      avgMs:     u && u.avg_ms != null ? Math.round(Number(u.avg_ms)) : null,
      incidents: i ? Number(i.incidents) : 0,
      longestS:  i ? Math.max(0, Number(i.longest_s || 0)) : 0,
      // Still-open incidents get called out explicitly, so a long-running outage
      // reads as "open, N and counting" instead of a quiet zero.
      openIncidents: i ? Number(i.open_count || 0) : 0,
      openAgeS:      i && i.open_age_s != null ? Number(i.open_age_s) : null,
      openSince:     i && i.open_since ? new Date(i.open_since) : null
    };
  });

  // Overall metrics
  const totalChecks   = servers.reduce((a, s) => a + s.total, 0);
  const totalIncidents = servers.reduce((a, s) => a + s.incidents, 0);
  const totalOpenIncidents = servers.reduce((a, s) => a + s.openIncidents, 0);
  const weightedUp = servers.reduce((a, s) => s.total > 0 ? a + (s.uptime * s.total) : a, 0);
  const overallUptime = totalChecks > 0 ? (weightedUp / totalChecks) : null;

  const worst = [...servers]
    .filter(s => s.uptime != null)
    .sort((a, b) => a.uptime - b.uptime)
    .slice(0, 5);
  const slowest = [...servers]
    .filter(s => s.avgMs != null)
    .sort((a, b) => b.avgMs - a.avgMs)
    .slice(0, 5);

  return { periodStart, periodEnd, servers, totalChecks, totalIncidents, totalOpenIncidents, overallUptime, worst, slowest };
}

function fmtReportDuration(s) {
  if (!s || s < 60) return `${Math.round(s || 0)}s`;
  if (s < 3600) return `${Math.floor(s/60)}m ${Math.round(s%60)}s`;
  if (s < 86400) return `${Math.floor(s/3600)}h ${Math.floor((s%3600)/60)}m`;
  return `${Math.floor(s/86400)}d ${Math.floor((s%86400)/3600)}h`;
}

function renderWeeklyReportHtml(rep) {
  const fmtPct = v => v == null ? "—" : `${v.toFixed(2)}%`;
  const periodLabel = `${rep.periodStart.toISOString().slice(0,10)} → ${rep.periodEnd.toISOString().slice(0,10)}`;
  const upColor = v => v == null ? "#8b949e" : (v >= 99.9 ? "#10e88a" : (v >= 99 ? "#f5a623" : "#ef3d5a"));

  const worstRows = rep.worst.length ? rep.worst.map(s => `
    <tr>
      <td style="padding:8px 10px;border-bottom:1px solid #21262d">${escAttrServer(s.name)}${s.openIncidents ? `<div style="font-size:11px;color:#ef3d5a;margin-top:2px">● Still open — ${fmtReportDuration(s.openAgeS)} and counting</div>` : ""}</td>
      <td style="padding:8px 10px;border-bottom:1px solid #21262d;color:${upColor(s.uptime)};font-weight:600">${fmtPct(s.uptime)}</td>
      <td style="padding:8px 10px;border-bottom:1px solid #21262d;text-align:right">${s.incidents}</td>
      <td style="padding:8px 10px;border-bottom:1px solid #21262d;text-align:right">${fmtReportDuration(s.longestS)}</td>
    </tr>`).join("") : `<tr><td colspan="4" style="padding:12px;color:#8b949e;text-align:center">No data for this period.</td></tr>`;

  const slowRows = rep.slowest.length ? rep.slowest.map(s => `
    <tr>
      <td style="padding:8px 10px;border-bottom:1px solid #21262d">${escAttrServer(s.name)}</td>
      <td style="padding:8px 10px;border-bottom:1px solid #21262d;text-align:right">${s.avgMs} ms</td>
      <td style="padding:8px 10px;border-bottom:1px solid #21262d;color:${upColor(s.uptime)};text-align:right">${fmtPct(s.uptime)}</td>
    </tr>`).join("") : `<tr><td colspan="3" style="padding:12px;color:#8b949e;text-align:center">No response data for this period.</td></tr>`;

  return `<!DOCTYPE html><html><head><meta charset="utf-8"></head>
  <body style="margin:0;background:#f4f7fb;font-family:-apple-system,Segoe UI,sans-serif;color:#c9d1d9">
    <div style="max-width:640px;margin:0 auto;padding:24px">
      <div style="background:#0d1117;border:1px solid #21262d;border-radius:12px;overflow:hidden">
        <div style="padding:24px;background:linear-gradient(135deg,#10e88a22,#0d1117)">
          <div style="font-size:12px;color:#8b949e;letter-spacing:.05em;text-transform:uppercase">Weekly Uptime Report</div>
          <div style="font-size:22px;font-weight:700;color:#f0f6fc;margin-top:4px">${periodLabel}</div>
        </div>
        <div style="padding:20px 24px;display:flex;gap:16px;flex-wrap:wrap;border-bottom:1px solid #21262d">
          <div style="flex:1;min-width:140px">
            <div style="font-size:11px;color:#8b949e;text-transform:uppercase;letter-spacing:.05em">Overall Uptime</div>
            <div style="font-size:26px;font-weight:700;color:${upColor(rep.overallUptime)};margin-top:2px">${fmtPct(rep.overallUptime)}</div>
          </div>
          <div style="flex:1;min-width:140px">
            <div style="font-size:11px;color:#8b949e;text-transform:uppercase;letter-spacing:.05em">Incidents</div>
            <div style="font-size:26px;font-weight:700;color:#f0f6fc;margin-top:2px">${rep.totalIncidents}</div>
            ${rep.totalOpenIncidents ? `<div style="font-size:11px;color:#ef3d5a;margin-top:2px">${rep.totalOpenIncidents} still open</div>` : ""}
          </div>
          <div style="flex:1;min-width:140px">
            <div style="font-size:11px;color:#8b949e;text-transform:uppercase;letter-spacing:.05em">Checks Run</div>
            <div style="font-size:26px;font-weight:700;color:#f0f6fc;margin-top:2px">${rep.totalChecks.toLocaleString()}</div>
          </div>
        </div>

        <div style="padding:20px 24px">
          <div style="font-size:14px;font-weight:600;color:#f0f6fc;margin-bottom:10px">Lowest Uptime</div>
          <table style="width:100%;border-collapse:collapse;font-size:13px">
            <thead>
              <tr style="color:#8b949e;font-size:11px;text-transform:uppercase;letter-spacing:.05em">
                <th style="text-align:left;padding:6px 10px;border-bottom:1px solid #21262d">Server</th>
                <th style="text-align:left;padding:6px 10px;border-bottom:1px solid #21262d">Uptime</th>
                <th style="text-align:right;padding:6px 10px;border-bottom:1px solid #21262d">Incidents</th>
                <th style="text-align:right;padding:6px 10px;border-bottom:1px solid #21262d">Longest Outage</th>
              </tr>
            </thead>
            <tbody>${worstRows}</tbody>
          </table>
        </div>

        <div style="padding:0 24px 20px">
          <div style="font-size:14px;font-weight:600;color:#f0f6fc;margin-bottom:10px">Slowest Services (avg response)</div>
          <table style="width:100%;border-collapse:collapse;font-size:13px">
            <thead>
              <tr style="color:#8b949e;font-size:11px;text-transform:uppercase;letter-spacing:.05em">
                <th style="text-align:left;padding:6px 10px;border-bottom:1px solid #21262d">Server</th>
                <th style="text-align:right;padding:6px 10px;border-bottom:1px solid #21262d">Avg Response</th>
                <th style="text-align:right;padding:6px 10px;border-bottom:1px solid #21262d">Uptime</th>
              </tr>
            </thead>
            <tbody>${slowRows}</tbody>
          </table>
        </div>

        ${EXTERNAL_URL ? `<div style="padding:16px 24px;border-top:1px solid #21262d;background:#010409"><a href="${EXTERNAL_URL}" style="color:#10e88a;text-decoration:none;font-size:13px">Open the dashboard →</a></div>` : ""}
      </div>
      <div style="text-align:center;color:#8b949e;font-size:11px;margin-top:16px">Sent by Applegate Monitor · Manage in Admin → Settings → Weekly Report</div>
    </div>
  </body></html>`;
}

function renderWeeklyReportText(rep) {
  const fmtPct = v => v == null ? "—" : `${v.toFixed(2)}%`;
  const periodLabel = `${rep.periodStart.toISOString().slice(0,10)} to ${rep.periodEnd.toISOString().slice(0,10)}`;
  const lines = [
    `Weekly Uptime Report — ${periodLabel}`,
    ``,
    `Overall uptime: ${fmtPct(rep.overallUptime)}`,
    `Incidents: ${rep.totalIncidents}${rep.totalOpenIncidents ? ` (${rep.totalOpenIncidents} still open)` : ""}`,
    `Checks run: ${rep.totalChecks.toLocaleString()}`,
    ``,
    `Lowest uptime:`
  ];
  if (rep.worst.length) {
    for (const s of rep.worst) {
      const open = s.openIncidents
        ? ` · STILL OPEN (${fmtReportDuration(s.openAgeS)} and counting)`
        : "";
      lines.push(`  - ${s.name}: ${fmtPct(s.uptime)} · ${s.incidents} incidents · longest ${fmtReportDuration(s.longestS)}${open}`);
    }
  } else {
    lines.push(`  (no data)`);
  }
  lines.push(``, `Slowest services:`);
  if (rep.slowest.length) {
    for (const s of rep.slowest) lines.push(`  - ${s.name}: ${s.avgMs} ms · ${fmtPct(s.uptime)}`);
  } else {
    lines.push(`  (no response data)`);
  }
  return lines.join("\n");
}

// Minimal HTML-safe escape for server names inside report markup.
function escAttrServer(s) {
  return String(s == null ? "" : s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

async function sendWeeklyReport(overrideRecipients) {
  if (!smtpTransport) throw new Error("SMTP not configured");
  const recipients = (overrideRecipients && overrideRecipients.length)
    ? overrideRecipients
    : weeklyReportConfig.recipients;
  if (!recipients.length) throw new Error("No recipients configured");
  const rep = await buildWeeklyReport();
  const html = renderWeeklyReportHtml(rep);
  const text = renderWeeklyReportText(rep);
  const subject = `Weekly Uptime Report — ${rep.periodStart.toISOString().slice(0,10)} → ${rep.periodEnd.toISOString().slice(0,10)}`;
  await smtpTransport.sendMail({
    from: smtpConfig.from || smtpConfig.user || "monitor@example.com",
    to: recipients.join(", "),
    subject, text, html
  });
  return { recipients: recipients.length, overallUptime: rep.overallUptime, incidents: rep.totalIncidents };
}

// Fires Monday ≥09:00 UTC, at most once per ISO week.
async function maybeSendScheduledWeeklyReport() {
  if (!weeklyReportConfig.enabled) return;
  if (!smtpTransport) return;
  if (!weeklyReportConfig.recipients.length) return;
  const now = new Date();
  if (now.getUTCDay() !== 1) return;           // Monday only
  if (now.getUTCHours() < 9) return;           // After 09:00 UTC
  // Anchor: Monday 00:00 UTC of this week
  const weekAnchor = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  if (weeklyReportConfig.lastSentAt) {
    const last = new Date(weeklyReportConfig.lastSentAt);
    if (!isNaN(last.getTime()) && last >= weekAnchor) return; // already sent this week
  }
  try {
    await sendWeeklyReport();
    const ts = new Date().toISOString();
    await db.query(
      "INSERT INTO status_settings (key_name, value) VALUES (?, ?) ON DUPLICATE KEY UPDATE value=VALUES(value)",
      ["weekly_report_last_sent_at", ts]
    );
    weeklyReportConfig.lastSentAt = ts;
    addLog({ level:"info", server:"system", message:`Weekly report sent to ${weeklyReportConfig.recipients.length} recipient(s)` });
  } catch(e) {
    addLog({ level:"error", server:"system", message:`Weekly report failed: ${e.message}` });
  }
}

async function fireWebhooks(evt) {
  // Quiet hours suppress downward alerts; recovery alerts always fire
  if (!evt.isRecovery && !evt.isTest && isInQuietHours()) {
    addLog({ level:"info", server:evt.server, message:`Alert suppressed — quiet hours active (${alertQuietStart}:00–${alertQuietEnd}:00)` });
    return;
  }
  let hooks;
  try {
    // A global webhook (group_id IS NULL) fires for any server. A group-scoped webhook
    // fires only when the affected server is a member of that group (many-to-many).
    const serverGroupIds = Array.isArray(evt.serverGroupIds) ? evt.serverGroupIds : [];
    let rows;
    if (serverGroupIds.length === 0) {
      // Server is not in any group → only global webhooks fire
      [rows] = await db.query("SELECT * FROM status_webhooks WHERE enabled=1 AND group_id IS NULL");
    } else {
      [rows] = await db.query(
        "SELECT * FROM status_webhooks WHERE enabled=1 AND (group_id IS NULL OR group_id IN (?))",
        [serverGroupIds]
      );
    }
    hooks = rows;
  } catch(e) {
    addLog({ level:"warn", server:"webhook", message:`Failed to load webhooks: ${e.message}` });
    return;
  }
  // Look up group info (slug + custom_domain) for dashboard links
  {
    // Collect group IDs to look up slugs for
    const groupIdSet = new Set();
    for (const h of hooks) { if (h.group_id) groupIdSet.add(h.group_id); }
    if (evt.serverGroupIds) evt.serverGroupIds.forEach(gid => groupIdSet.add(gid));
    let groupInfoMap = {};
    if (groupIdSet.size) {
      try {
        const [slugRows] = await db.query("SELECT id, slug, custom_domain FROM status_groups WHERE id IN (?)", [Array.from(groupIdSet)]);
        for (const r of slugRows) groupInfoMap[r.id] = { slug: r.slug, custom_domain: r.custom_domain };
      } catch(e) { /* proceed without links */ }
    }
    evt._groupInfoMap = groupInfoMap;
  }

  for (const h of hooks) {
    if (evt.isRecovery && !h.fire_on_recovery) continue;
    if (!evt.isRecovery && !h.fire_on_down)    continue;
    // Resolve dashboard link: use custom_domain if set, otherwise EXTERNAL_URL + slug as fallback
    let hookDashboardUrl = null;
    if (evt._groupInfoMap) {
      const gid = h.group_id || (evt.serverGroupIds && evt.serverGroupIds.length ? evt.serverGroupIds[0] : null);
      const info = gid ? evt._groupInfoMap[gid] : null;
      if (info && info.custom_domain) {
        hookDashboardUrl = `https://${info.custom_domain}`;
      } else if (info && EXTERNAL_URL) {
        hookDashboardUrl = `${EXTERNAL_URL}/dashboard/${info.slug}`;
      }
    }
    const fmt  = h.format === "auto" ? detectFormat(h.url) : h.format;
    const body = buildWebhookPayload(fmt, { ...evt, dashboardUrl: hookDashboardUrl, webhookName: h.name, hookUrl: h.url });
    // Fire-and-forget with one retry
    (async () => {
      try {
        if (body._email) {
          await sendEmailAlert(h.url, body);
        } else {
          await postWebhook(h.url, body);
        }
        addLog({ level:"info", server:"webhook", message:`Sent "${h.name}" for ${evt.server} (${evt.isRecovery?"recovery":evt.status})` });
      } catch(e1) {
        addLog({ level:"warn", server:"webhook", message:`Webhook "${h.name}" attempt 1 failed: ${e1.message}` });
        await new Promise(r => setTimeout(r, 1500));
        try {
          if (body._email) {
            await sendEmailAlert(h.url, body);
          } else {
            await postWebhook(h.url, body);
          }
          addLog({ level:"info", server:"webhook", message:`Sent "${h.name}" on retry for ${evt.server}` });
        } catch(e2) {
          addLog({ level:"error", server:"webhook", message:`Webhook "${h.name}" failed: ${e2.message}` });
        }
      }
    })();
  }
}

async function fireSubscriberEmails(evt) {
  if (!smtpTransport) return;
  if (!evt.isRecovery && !evt.isTest && isInQuietHours()) return; // quiet hours
  if (!Array.isArray(evt.serverGroupIds) || !evt.serverGroupIds.length) return;
  try {
    const field = evt.isRecovery ? "notify_recovery" : "notify_down";
    const [subs] = await db.query(
      `SELECT s.email, s.unsubscribe_token, g.name AS group_name, g.slug
       FROM status_email_subscriptions s
       JOIN status_groups g ON g.id = s.group_id
       WHERE s.group_id IN (?) AND s.${field} = 1`,
      [evt.serverGroupIds]
    );
    if (!subs.length) return;
    const emoji  = evt.isRecovery ? "\u2705" : "\uD83D\uDD34";
    const verb   = evt.isRecovery ? "recovered" : "is down";
    const subject = `${emoji} ${evt.server} ${verb}`;
    for (const sub of subs) {
      const unsubUrl = EXTERNAL_URL
        ? `${EXTERNAL_URL}/api/public/unsubscribe?token=${sub.unsubscribe_token}`
        : `/api/public/unsubscribe?token=${sub.unsubscribe_token}`;
      const dashUrl = EXTERNAL_URL ? `${EXTERNAL_URL}/dashboard/${sub.slug}` : `/dashboard/${sub.slug}`;
      // Subscribers are visitors: escape what editors can set, and leave out the
      // service's address and any address in the check's error text.
      const cause = hideAddresses(evt.cause);
      const html = `<!DOCTYPE html><html><head><meta charset="utf-8"></head><body style="font-family:sans-serif;background:#f4f7fb;padding:20px">
        <div style="max-width:520px;margin:0 auto;background:#fff;border-radius:12px;border:1px solid #dce6f0;overflow:hidden">
          <div style="background:${evt.isRecovery?"#10b87a":"#ef3d5a"};padding:18px 24px">
            <h2 style="margin:0;color:#fff;font-size:18px">${emoji} ${escAttrServer(evt.server)} ${verb}</h2>
          </div>
          <div style="padding:20px 24px">
            <p style="margin:0 0 12px;color:#5a6a7e">A status change was detected on <strong>${escAttrServer(sub.group_name)}</strong>.</p>
            <table style="width:100%;border-collapse:collapse;font-size:13px;color:#2d3a4a">
              <tr><td style="padding:6px 0;color:#8fa0b5;width:100px">Service</td><td>${escAttrServer(evt.server)}</td></tr>
              <tr><td style="padding:6px 0;color:#8fa0b5">Status</td><td><strong>${evt.isRecovery?"UP":"DOWN"}</strong></td></tr>
              <tr><td style="padding:6px 0;color:#8fa0b5">Time</td><td>${new Date(evt.time).toLocaleString()}</td></tr>
              ${cause ? `<tr><td style="padding:6px 0;color:#8fa0b5">Detail</td><td>${escAttrServer(cause)}</td></tr>` : ""}
            </table>
            <div style="margin-top:20px">
              <a href="${dashUrl}" style="display:inline-block;padding:10px 20px;background:#2a7fff;color:#fff;text-decoration:none;border-radius:6px;font-size:13px;font-weight:600">View Dashboard</a>
            </div>
          </div>
          <div style="padding:16px 24px;background:#f4f7fb;border-top:1px solid #dce6f0;text-align:center">
            <a href="${unsubUrl}" style="display:inline-block;padding:8px 18px;background:#fff;border:1px solid #d0d9e5;border-radius:6px;color:#5a6a7e;text-decoration:none;font-size:12px;font-weight:500">🔕 Unsubscribe from alerts</a>
            <div style="margin-top:8px;font-size:11px;color:#b0bec8">You subscribed to alerts for <strong>${escAttrServer(sub.group_name)}</strong>.</div>
          </div>
        </div>
      </body></html>`;
      try {
        await sendEmailAlert(sub.email, { subject, text: `${evt.server} ${verb}. View dashboard: ${dashUrl}`, html });
        addLog({ level:"info", server:"subscriptions", message:`Alert email sent to ${sub.email} for ${evt.server}` });
      } catch(e) {
        addLog({ level:"warn", server:"subscriptions", message:`Failed to email ${sub.email}: ${e.message}` });
      }
    }
  } catch(e) {
    addLog({ level:"error", server:"subscriptions", message:`fireSubscriberEmails error: ${e.message}` });
  }
}

// -- Controller-health alerts (T-0741) ----------------------------------------
// Our own wording for each OmadaPlaneError kind. The controller's error text is NOT put
// into the alert: it is controller-supplied, and external payloads (Slack/Discord
// markdown, Telegram/email HTML) are exactly the sink the T-0487 security review kept
// it out of. The admin UI shows it as the controller's last error.
const OMADA_CONTROLLER_FAULT_TEXT = {
  auth:    "authentication to the controller is failing",
  timeout: "the controller is not reachable",
  http:    "the controller returned an HTTP error",
  api:     "the controller API returned an error",
};
const CONTROLLER_ALERT_MAX_LISTED = 10;

// Pure: build the fireWebhooks() event for a controller-health transition. `monitors`
// are the enabled monitor defs with an Omada check on this controller.
function buildControllerHealthEvent({ controllerId, name, host, state, kind, since, now, monitors }) {
  const recovered = state === "readable";
  const at    = Number.isFinite(now) ? now : Date.now();
  const mins  = Number.isFinite(since) ? Math.max(0, Math.round((at - since) / 60000)) : 0;
  const clean = s => String(s == null ? "" : s).replace(/[\x00-\x1f\x7f<>]/g, " ").trim().slice(0, 120);
  const label = name ? `Omada controller "${clean(name)}"` : `Omada controller #${clean(controllerId)}`;
  const list  = Array.isArray(monitors) ? monitors : [];
  const names = list.map(d => clean(d && d.name)).filter(Boolean);
  const shown = names.slice(0, CONTROLLER_ALERT_MAX_LISTED).join(", ")
              + (names.length > CONTROLLER_ALERT_MAX_LISTED ? `, +${names.length - CONTROLLER_ALERT_MAX_LISTED} more` : "");
  const groupIds = [...new Set(list.flatMap(d => (d && Array.isArray(d.group_ids)) ? d.group_ids : []))];
  const fault = OMADA_CONTROLLER_FAULT_TEXT[kind] || "the controller could not be read";
  const cause = recovered
    ? `${label} is readable again after ${mins} min. Monitor states on it are verified again.`
    : `${label} has been unreadable for ${mins} min: ${fault}. ` +
      `${names.length} monitor(s) on it are INDETERMINATE and holding their last known status, ` +
      `which is NOT verified${names.length ? `: ${shown}` : ""}. ` +
      `The controller's last error is in Manage → Omada controllers.`;
  return {
    kind:           "controller",
    event:          recovered ? "controller.recovered" : "controller.unreadable",
    server:         label,
    host:           host ? clean(host) : "Omada controller",
    status:         recovered ? "readable" : "unreadable",
    previous:       recovered ? "unreadable" : "readable",
    cause,
    checks:         [],
    time:           new Date(at).toISOString(),
    isRecovery:     recovered,
    serverGroupIds: groupIds,
    controller: {
      id:                controllerId,
      name:              name ? clean(name) : null,
      state:             recovered ? "readable" : "unreadable",
      fault:             recovered ? null : (OMADA_CONTROLLER_FAULT_TEXT[kind] ? kind : "unknown"),
      unreadable_since:  Number.isFinite(since) ? new Date(since).toISOString() : null,
      minutes:           mins,
      affected_monitors: names,
    },
  };
}

// Send one controller-health alert. Scoped to the CONTROLLER, not per monitor: six
// monitors on one dead controller produce one alert that names them. Delivered through
// the configured webhooks (email-format hooks included) and routed to the groups of the
// monitors that went blind, the same routing their own alerts use. Public email
// subscribers are deliberately NOT notified: they subscribe to service status, and
// controller health is an internal monitoring-plane fact.
//
// Resolves false when nothing was sent because every affected monitor is inside a
// maintenance window (planned site work going dark is expected), so the caller can
// retry once the window ends; true otherwise.
async function fireControllerHealthAlert(controllerId, info) {
  const id = String(controllerId);
  const monitors = serverConfig.filter(def =>
    def.enabled !== false &&
    (def.checks || []).some(c => String(c.type || "").startsWith("omada_") && String(c.controller_id) === id));
  if (info.state !== "readable" && monitors.length && monitors.every(def => isUnderMaintenance(def.id))) {
    return false;
  }
  let name = null, host = null;
  try {
    const [rows] = await db.query("SELECT name, base_url FROM status_omada_controllers WHERE id=?", [controllerId]);
    if (rows.length) {
      name = rows[0].name || null;
      try { host = new URL(rows[0].base_url).host; } catch (_) { host = null; }
    }
  } catch (_) { /* the name is cosmetic -- still alert */ }
  const evt = buildControllerHealthEvent({ controllerId, name, host, monitors, ...info });
  addLog({ level: evt.isRecovery ? "info" : "error", server:"omada", check:"CONTROLLER",
    message:`Controller-health alert: ${evt.server} ${evt.isRecovery ? "readable again" : "unreadable"} (${monitors.length} monitor(s) affected)` });
  await fireWebhooks(evt);
  return true;
}

// -- Poll ----------------------------------------------------------------------
// `cause` written on incidents an operator opens by hand (POST /api/admin/incidents).
// It is the only thing that tells them apart from auto-created ones.
const MANUAL_INCIDENT_CAUSE = "manually opened by operator";

// Boot-time restore of the committed monitor state. serverStatus lives only in
// memory, so after a restart every server starts "pending" with no fail streak.
// For a server that was already down, the first polls then fall into the
// failure-threshold grace period, which reads as "up": that resolved its open
// incident, and once the threshold was reached again it looked like a fresh
// UP -> DOWN transition (duplicate incident + second DOWN alert; 2026-10-07).
// An open auto-created incident means the previous process had committed the
// server as down, so resume from there: further failures change nothing and the
// first real passing check is a normal DOWN -> UP recovery (alert + resolve).
async function seedStatusFromOpenIncidents() {
  try {
    const [rows] = await db.query(
      "SELECT DISTINCT server_id FROM status_incidents WHERE ended_at IS NULL AND status <> 'resolved' AND (cause IS NULL OR cause <> ?)",
      [MANUAL_INCIDENT_CAUSE]
    );
    let seeded = 0;
    for (const { server_id } of rows) {
      const sid = String(server_id);
      const def = serverConfig.find(s => s.id === sid);
      const st  = Object.hasOwn(serverStatus, sid) ? serverStatus[sid] : null;
      if (!def || !st || def.enabled === false || (st.overall && st.overall !== "pending")) continue;
      // Down vs degraded comes from the last stored batch of check results
      // (all checks of one poll share checked_at). If that batch passed, the
      // incident is stale rather than live; let the next poll decide.
      const [last] = await db.query(
        "SELECT ok FROM status_history WHERE server_id=? AND checked_at=(SELECT MAX(checked_at) FROM status_history WHERE server_id=?)",
        [sid, sid]
      );
      if (last.length && last.every(r => r.ok)) continue;
      st.overall    = last.some(r => r.ok) ? "degraded" : "down";
      st.failStreak = Math.max(1, def.failure_threshold || 1);
      seeded++;
    }
    if (seeded) addLog({ level:"info", server:"system", message:`Restored DOWN state for ${seeded} server(s) with open incidents` });
  } catch(e) {
    addLog({ level:"warn", server:"system", message:`Restoring monitor state from open incidents failed: ${e.message}` });
  }
}

// Auto-resolve open incidents when a service recovers.
// Adds a system recovery update and marks the incident resolved.
//
// This runs from pollAll() on the DOWN -> UP transition, concurrently with
// recordHistory(), which closes the same incident from the same recovery. Both
// must therefore agree on two things, or they corrupt the row they are racing for
// (T-0836):
//
//  - ONE CLOCK. Both write `ended_at=NOW()`, computed DB-side. This function used
//    to bind pollAll()'s `nowIso`, read before any check ran, while recordHistory()
//    bound its own later `new Date()`. Whichever writer landed second overwrote
//    ended_at with its own value, so this one could push ended_at BEFORE started_at
//    (started_at having come from the later clock on an earlier poll) and store a
//    negative duration_s. The six live rows were -5 s to -35 s, i.e. exactly how
//    long that monitor's checks took that poll.
//  - ONE GUARD. Both claim on `ended_at IS NULL`, the column being written. The old
//    pair of predicates were on DIFFERENT columns (`ended_at IS NULL` in
//    recordHistory vs `status <> 'resolved'` here), so they did not mutually
//    exclude and both writers could "win".
//
// `nowIso` is still accepted and still used for the human-readable detection time
// in the timeline message, which is a label, not an interval endpoint.
async function autoResolveIncidents(serverId, nowIso) {
  const [open] = await db.query(
    "SELECT id FROM status_incidents WHERE server_id=? AND ended_at IS NULL",
    [serverId]
  );
  for (const inc of open) {
    // Claim the incident first; recordHistory() may be resolving it concurrently,
    // and only the writer that actually closes it appends the "resolved" update.
    const [upd] = await db.query(
      `UPDATE status_incidents
          SET status='resolved',
              ended_at=NOW(),
              duration_s=GREATEST(0, TIMESTAMPDIFF(SECOND, started_at, NOW()))
        WHERE id=? AND ended_at IS NULL`,
      [inc.id]
    );
    if (!upd.affectedRows) continue;
    await db.query(
      "INSERT INTO status_incident_updates (incident_id, status, message, created_at) VALUES (?,?,?,NOW())",
      [inc.id, "resolved", `Service recovered — automatically detected at ${new Date(nowIso).toUTCString()}.`]
    );
  }
}

// Tracks last-polled epoch (ms) per server, so per-server intervals work.
// `pollAll(force=true)` ignores the schedule and polls every server (used by /api/refresh).
const _lastPolled = {};
async function pollAll(force = false) {
  const now = new Date().toISOString();
  const nowMs = Date.now();
  // Pick only servers that are DUE for polling based on their poll_interval_sec.
  // Default interval is 30s; servers can override to be faster (e.g. 20s) or slower.
  const due = (force ? serverConfig : serverConfig.filter(def => {
    const interval = Math.max(5, def.poll_interval_sec || 30) * 1000;
    const last = _lastPolled[def.id] || 0;
    return (nowMs - last) >= interval;
  })).filter(def => def.enabled !== false && !_checksInFlight.has(def.id));
  if (!due.length) return;
  due.forEach(def => { _lastPolled[def.id] = nowMs; });
  await Promise.all(due.map(async def => {
    // A monitor whose previous checks are still running is skipped (filter above)
    // rather than started again on top of them. Without this a check that never
    // finished was relaunched every interval, piling up sockets and buffers.
    const flight = Symbol(def.id);
    _checksInFlight.set(def.id, flight);
    const release = () => { if (_checksInFlight.get(def.id) === flight) _checksInFlight.delete(def.id); };
    const stall = setTimeout(() => {
      if (_checksInFlight.get(def.id) !== flight) return;
      addLog({ level:"warn", server:def.name, message:`checks still running after ${CHECK_STALL_RELEASE_MS / 1000}s - releasing the monitor so it is polled again` });
      release();
    }, CHECK_STALL_RELEASE_MS);
    stall.unref?.();
    let checks;
    try { checks = await runChecks(def, () => { clearTimeout(stall); release(); }); }
    catch (e) { clearTimeout(stall); release(); throw e; }
    // Indeterminate checks (Omada controller unreadable) carry no device information, so
    // they may neither mark the monitor down nor vouch that it is up. If EVERY check is
    // indeterminate the monitor keeps its previous status instead of inventing one
    // (T-0487: this is what turned one dead token into six synchronized "outages").
    const decisive   = checks.filter(c => !c.indeterminate);
    const rawOverall = !decisive.length
      ? null
      : decisive.every(c=>c.ok) ? "up" : decisive.some(c=>c.ok) ? "degraded" : "down";
    const prev       = serverStatus[def.id] || {};
    // A blind poll (rawOverall === null) appends NOTHING: `null === "up"` is false, so
    // recording it would push a false sample and deflate the uptime sparkline and flap
    // detection exactly the way the incident rows were deflating the weekly report.
    const history    = rawOverall === null
      ? (prev.uptimeHistory || []).slice(-90)
      : [...(prev.uptimeHistory||[]), rawOverall==="up"].slice(-90);

    // Flap detection: if status alternates ≥4 times in the last 10 checks, the
    // service is flapping. Downward alerts are suppressed while flapping to prevent
    // alert spam; recovery alerts still fire so operators know when it stabilises.
    const flapping = history.length >= 6 && countFlips(history, 10) >= 4;

    // Sticky status: suppress transitions to down/degraded until rawOverall has
    // stayed non-up for `failure_threshold` consecutive polls. Recovery is immediate.
    const threshold = Math.max(1, def.failure_threshold || 1);
    // rawOverall === null means "we learned nothing this poll": hold the streak where it
    // is so an unreadable controller neither escalates toward an incident nor clears one.
    const failStreak = rawOverall === null ? (prev.failStreak || 0)
                     : rawOverall === "up" ? 0
                     : (prev.failStreak || 0) + 1;
    let overall;
    if (rawOverall === null) {
      overall = (prev.overall && prev.overall !== "pending") ? prev.overall : "pending";
    } else if (rawOverall === "up") {
      overall = "up";
    } else if (failStreak >= threshold) {
      overall = rawOverall;
    } else {
      // Still within grace period — keep the last committed status (or "up" if first-ever).
      overall = (prev.overall && prev.overall !== "pending") ? prev.overall : "up";
    }

    checks.forEach(c => {
      const label =
        c.type === "ping"          ? "PING" :
        c.type === "tcp"           ? `TCP :${c.port}` :
        c.type === "udp"           ? `UDP :${c.port}` :
        c.type === "http"          ? "HTTP" :
        c.type === "dns"           ? `DNS ${(c.record_type||"A").toUpperCase()}` :
        c.type === "omada_gateway" ? "OMADA-GW" :
        c.type === "omada_device"  ? `OMADA-DEV:${c.device_name||c.device_mac||"?"}` :
        c.type.toUpperCase();
      // An indeterminate check is a controller fault, not a device failure. Logging it
      // at "error" against this monitor reinstates exactly the per-monitor-per-poll
      // fan-out that the single controller warning exists to replace, and paints the
      // monitor red in the event log while its status is correctly held (T-0487).
      const lvl = c.indeterminate ? "warn" : (c.ok ? "info" : "error");
      addLog({ level:lvl, server:def.name, serverId:def.id, check:label, message:`${label} - ${c.detail}`, ok:c.ok, indeterminate:!!c.indeterminate, detail:c.detail });
    });

    const inMaintenance = isUnderMaintenance(def.id);

    if (prev.overall && prev.overall!=="pending" && prev.overall!==overall) {
      addLog({ level:overall==="up"?"info":"error", server:def.name, serverId:def.id, check:"STATUS", message:`Status changed: ${prev.overall.toUpperCase()} -> ${overall.toUpperCase()}${inMaintenance ? " (under maintenance — alerts suppressed)" : ""}`, ok:overall==="up", isStatusChange:true });

      const isRecovery = overall === "up";
      const isDownward = overall === "down" || overall === "degraded";
      const isSquare   = (def.checks || []).some(c => c.type === "square_pos");

      if (inMaintenance) {
        // Server is in a planned maintenance window — skip all webhook/email alerts.
        // The status change is still logged above and still appears in SSE/dashboard;
        // we just don't page anyone about it.
      } else if (flapping) {
        // Service is flapping (rapidly alternating up/down). Suppress downward alerts
        // to avoid alert spam; recovery alerts still fire (handled below).
      } else if (isDownward) {
        if (isSquare) {
          // Square POS: hold alert for 5 min — cancel if it recovers first
          if (pendingDownAlerts.has(def.id)) {
            clearTimeout(pendingDownAlerts.get(def.id).timer);
            pendingDownAlerts.delete(def.id);
          }
          const evt = {
            server:         def.name,
            host:           def.host,
            status:         overall,
            previous:       prev.overall,
            cause:          checks.filter(c => !c.ok && !c.indeterminate).map(c => c.detail).join(", ") || null,
            checks:         checks.filter(c => !c.indeterminate).map(c => ({ type:c.type, port:c.port, ok:c.ok, detail:c.detail, response_ms:c.response_ms })),
            time:           now,
            isRecovery:     false,
            serverGroupIds: def.group_ids || []
          };
          const timer = setTimeout(() => {
            pendingDownAlerts.delete(def.id);
            sentDownAlerts.add(def.id);
            fireWebhooks(evt).catch(() => {});
            fireSubscriberEmails(evt).catch(() => {});
            addLog({ level:"error", server:def.name, serverId:def.id, check:"ALERT", message:`Alert fired — Square POS down for 5+ minutes`, ok:false });
          }, 5 * 60 * 1000);
          pendingDownAlerts.set(def.id, { timer, evt });
          addLog({ level:"warn", server:def.name, serverId:def.id, check:"ALERT", message:`Square POS DOWN — holding alert for 5-minute confirmation window`, ok:false });
        } else {
          // All other check types: alert immediately as normal
          const _alertEvtDown = {
            server:         def.name,
            host:           def.host,
            status:         overall,
            previous:       prev.overall,
            cause:          checks.filter(c => !c.ok && !c.indeterminate).map(c => c.detail).join(", ") || null,
            checks:         checks.filter(c => !c.indeterminate).map(c => ({ type:c.type, port:c.port, ok:c.ok, detail:c.detail, response_ms:c.response_ms })),
            time:           now,
            isRecovery:     false,
            serverGroupIds: def.group_ids || []
          };
          fireWebhooks(_alertEvtDown).catch(() => {});
          fireSubscriberEmails(_alertEvtDown).catch(() => {});
        }
      }

      if (isRecovery && !inMaintenance) {
        if (isSquare && pendingDownAlerts.has(def.id)) {
          // Square recovered before 5-min window — suppress the alert entirely
          clearTimeout(pendingDownAlerts.get(def.id).timer);
          pendingDownAlerts.delete(def.id);
          addLog({ level:"info", server:def.name, serverId:def.id, check:"ALERT", message:`Square POS recovered within 5-minute window — alert suppressed`, ok:true });
        } else if (isSquare && sentDownAlerts.has(def.id)) {
          // Square was genuinely down (alert was sent) — send recovery
          sentDownAlerts.delete(def.id);
          const _alertEvtSqRec = {
            server:         def.name,
            host:           def.host,
            status:         overall,
            previous:       prev.overall,
            cause:          null,
            checks:         checks.filter(c => !c.indeterminate).map(c => ({ type:c.type, port:c.port, ok:c.ok, detail:c.detail, response_ms:c.response_ms })),
            time:           now,
            isRecovery:     true,
            serverGroupIds: def.group_ids || []
          };
          fireWebhooks(_alertEvtSqRec).catch(() => {});
          fireSubscriberEmails(_alertEvtSqRec).catch(() => {});
        } else if (!isSquare) {
          // Non-Square recovery: alert immediately as normal
          const _alertEvtRec = {
            server:         def.name,
            host:           def.host,
            status:         overall,
            previous:       prev.overall,
            cause:          null,
            checks:         checks.filter(c => !c.indeterminate).map(c => ({ type:c.type, port:c.port, ok:c.ok, detail:c.detail, response_ms:c.response_ms })),
            time:           now,
            isRecovery:     true,
            serverGroupIds: def.group_ids || []
          };
          fireWebhooks(_alertEvtRec).catch(() => {});
          fireSubscriberEmails(_alertEvtRec).catch(() => {});
        }
        // Auto-resolve any open incidents linked to this server
        autoResolveIncidents(def.id, now).catch(() => {});
      }
    }

    const response_ms = checks.find(c => c.response_ms != null)?.response_ms ?? null;
    serverStatus[def.id] = { id:def.id, name:def.name, host:def.host, description:def.description||"", category:def.category||"", sub_category:def.sub_category||"", runbook:def.runbook||"", group_ids:def.group_ids||[], tags:def.tags||[], checks, overall, lastChecked:now, uptimeHistory:history, failStreak, flapping, enabled:def.enabled !== false, lat:def.lat||null, lng:def.lng||null, maintenance:inMaintenance, response_ms };
    // Record to DB (non-blocking)
    recordHistory(def, checks, overall).catch(() => {});
  }));

  broadcastToSseClients();
  lastPollAt = Date.now();
}

// -- Auth routes ---------------------------------------------------------------
// Compute the landing page after login. Admins land on the master dashboard "/"
// so they see everything at a glance. Viewers land on their first assigned
// dashboard (e.g. AnthemAdmin → /dashboard/anthemstatus) so they immediately see
// the branded page for the group they manage, not a generic master view.
async function computeLoginRedirect(userId, role) {
  if (role === "admin") {
    // Fresh install: no servers yet → send admin straight to management panel
    try {
      const [cnt] = await db.query("SELECT COUNT(*) AS c FROM status_servers");
      if (cnt[0].c === 0) return "/admin?welcome=1";
    } catch(_) {}
    return "/";
  }
  try {
    const allowed = await getUserAllowedGroupIds(userId, role);
    if (!Array.isArray(allowed) || allowed.length === 0) return "/";
    const [rows] = await db.query(
      "SELECT slug FROM status_groups WHERE id IN (?) ORDER BY id LIMIT 1",
      [allowed]
    );
    if (rows.length && rows[0].slug) return `/dashboard/${rows[0].slug}`;
  } catch(_) { /* fall through to safe default */ }
  return "/";
}

// Regenerate the session ID on every successful authentication, then attach the
// identity to the fresh session. This prevents session fixation: any session id
// the client held before logging in (which an attacker could have planted) is
// discarded and replaced with a new one bound to the authenticated user.
// passwordHash (when known) pins the session to the current password so that a
// later password change revokes it; see revalidateSessionUser.
function establishSession(req, { userId, username, role, passwordHash }) {
  return new Promise((resolve, reject) => {
    req.session.regenerate(err => {
      if (err) return reject(err);
      req.session.userId   = userId;
      req.session.username = username;
      req.session.role     = role;
      if (passwordHash !== undefined) req.session.pwv = passwordFingerprint(passwordHash);
      req.session.save(saveErr => (saveErr ? reject(saveErr) : resolve()));
    });
  });
}

app.post("/api/login", loginLimiter, async (req, res) => {
  const { username, password, turnstile_token } = req.body;
  if (!username || !password) return res.status(400).json({ error:"Username and password required" });
  try {
    if (turnstileConfig.enabled) {
      const ip = (req.headers["x-forwarded-for"] || "").split(",")[0].trim() || req.socket.remoteAddress;
      const cap = await verifyTurnstile(turnstile_token, ip);
      if (!cap.ok) {
        addLog({ level:"warn", server:"auth", message:`Login blocked by Turnstile for ${username}: ${cap.error}` });
        return res.status(400).json({ error: cap.error, turnstile_failed: true });
      }
    }
    const [rows] = await db.query("SELECT * FROM status_users WHERE username = ?", [username]);
    if (!rows.length) {
      addAuditLog({ action:"login.failed", username, detail:"user not found", ip: req.ip });
      return res.status(401).json({ error:"Invalid credentials" });
    }
    const valid = await bcrypt.compare(password, rows[0].password_hash);
    if (!valid) {
      addAuditLog({ userId: rows[0].id, username, action:"login.failed", detail:"wrong password", ip: req.ip });
      return res.status(401).json({ error:"Invalid credentials" });
    }
    await establishSession(req, { userId: rows[0].id, username: rows[0].username, role: rows[0].role, passwordHash: rows[0].password_hash });
    addLog({ level:"info", server:"auth", message:`Login: ${username} (${rows[0].role})` });
    addAuditLog({ userId: rows[0].id, username, action:"login", detail: rows[0].role, ip: req.ip });
    const redirect = await computeLoginRedirect(rows[0].id, rows[0].role);
    res.json({ ok:true, username: rows[0].username, role: rows[0].role, redirect });
  } catch(err) {
    res.status(500).json({ error:err.message });
  }
});

// Check if setup is needed (no users exist yet)
app.get("/api/setup-status", async (req, res) => {
  try {
    const [rows] = await db.query("SELECT COUNT(*) as cnt FROM status_users");
    res.json({ needsSetup: rows[0].cnt === 0 });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// First-time signup — only works when no users exist
app.post("/api/setup", setupLimiter, async (req, res) => {
  const { username, password } = req.body;
  if (!username || !password) return res.status(400).json({ error: "Username and password required" });
  if (username.length < 3) return res.status(400).json({ error: "Username must be at least 3 characters" });
  if (password.length < 6) return res.status(400).json({ error: "Password must be at least 6 characters" });
  try {
    const [users] = await db.query("SELECT COUNT(*) as cnt FROM status_users");
    if (users[0].cnt > 0) return res.status(403).json({ error: "Setup already completed — use the login form" });
    const hash = await bcrypt.hash(password, 10);
    const [result] = await db.query("INSERT INTO status_users (username, password_hash, role) VALUES (?, ?, 'admin')", [username, hash]);
    await establishSession(req, { userId: result.insertId, username, role: "admin", passwordHash: hash });
    addLog({ level:"info", server:"system", message:`First admin account created: ${username}` });
    addAuditLog({ userId: result.insertId, username, action:"user.setup", detail:"initial admin created", ip: req.ip });
    res.json({ ok: true, redirect: "/admin?welcome=1" });
  } catch(e) {
    if (e.code === "ER_DUP_ENTRY") return res.status(409).json({ error: "Username already exists" });
    res.status(500).json({ error: e.message });
  }
});

// Google OAuth — redirect to Google consent screen
app.get("/auth/google", (req, res) => {
  if (!googleOAuth) return res.redirect("/login");
  const state = crypto.randomBytes(16).toString("hex");
  req.session.oauthState = state;
  // Save session to DB before redirecting — without this the state won't be
  // present when Google returns to the callback (async session write race).
  req.session.save(err => {
    if (err) return res.redirect("/login?error=google_failed");
    const url = googleOAuth.generateAuthUrl({
      access_type: "offline",
      scope: ["openid", "email", "profile"],
      state,
      prompt: "select_account"
    });
    res.redirect(url);
  });
});

// Google OAuth — callback after Google consent
app.get("/auth/google/callback", loginLimiter, async (req, res) => {
  if (!googleOAuth) return res.redirect("/login");
  const { code, state, error } = req.query;
  if (error) return res.redirect("/login?error=google_denied");
  if (!state || state !== req.session.oauthState) return res.redirect("/login?error=state_mismatch");
  delete req.session.oauthState;
  try {
    const { tokens } = await googleOAuth.getToken(String(code));
    const ticket = await googleOAuth.verifyIdToken({ idToken: tokens.id_token, audience: googleOAuthConfig.client_id });
    const payload   = ticket.getPayload();
    const googleId  = payload.sub;
    const email     = payload.email     || null;
    const emailVerified = payload.email_verified === true;
    const firstName = payload.given_name  || null;
    const lastName  = payload.family_name || null;

    // Optional hosted-domain allowlist. GOOGLE_ALLOWED_DOMAINS is a comma-separated
    // list of domains; unset preserves the existing behaviour (any Google account),
    // set restricts sign-in to those domains (matched against the email domain or
    // the Google `hd` claim).
    const allowedDomains = (process.env.GOOGLE_ALLOWED_DOMAINS || "")
      .split(",").map(s => s.trim().toLowerCase()).filter(Boolean);
    if (allowedDomains.length) {
      const domain = ((email || "").split("@")[1] || "").toLowerCase();
      const hd     = (payload.hd || "").toLowerCase();
      if (!allowedDomains.includes(domain) && !allowedDomains.includes(hd)) {
        addLog({ level:"warn", server:"auth", message:`Google OAuth rejected: domain not allowed (${email || "no-email"})` });
        return res.redirect("/login?error=google_domain");
      }
    }

    // 1. Existing account with this Google ID
    let [rows] = await db.query("SELECT * FROM status_users WHERE google_id=?", [googleId]);

    // 2. Link by matching email — only for a Google-verified email, so an
    //    unverified / attacker-asserted address can't be used to take over an
    //    existing account (which may be an admin).
    if (!rows.length && email && emailVerified) {
      [rows] = await db.query("SELECT * FROM status_users WHERE email=?", [email]);
      if (rows.length) {
        await db.query(
          "UPDATE status_users SET google_id=?, first_name=COALESCE(NULLIF(first_name,''),?), last_name=COALESCE(NULLIF(last_name,''),?) WHERE id=?",
          [googleId, firstName, lastName, rows[0].id]
        );
      }
    }

    let user;
    if (rows.length) {
      user = rows[0];
    } else {
      // 3. Auto-create as viewer — require a Google-verified email so an account
      //    is never provisioned from an unverified / attacker-asserted address.
      if (!emailVerified) {
        addLog({ level:"warn", server:"auth", message:`Google OAuth rejected: unverified email (${email || "no-email"})` });
        return res.redirect("/login?error=google_unverified");
      }
      let base = (email || "user").split("@")[0].toLowerCase().replace(/[^a-z0-9._-]/g, "") || "user";
      let username = base, suffix = 1;
      while ((await db.query("SELECT id FROM status_users WHERE username=?", [username]))[0].length) {
        username = `${base}${++suffix}`;
      }
      const [result] = await db.query(
        "INSERT INTO status_users (username, password_hash, role, google_id, first_name, last_name, email) VALUES (?,?,?,?,?,?,?)",
        [username, null, "viewer", googleId, firstName, lastName, email]
      );
      [rows] = await db.query("SELECT * FROM status_users WHERE id=?", [result.insertId]);
      user = rows[0];
      addLog({ level:"info", server:"auth", message:`Google OAuth: auto-created user ${username}` });
      addAuditLog({ userId: user.id, username, action:"user.create", resourceType:"user", resourceId: user.id, resourceName: username, detail:"google-oauth auto-created", ip: req.ip });
    }

    await establishSession(req, { userId: user.id, username: user.username, role: user.role, passwordHash: user.password_hash });
    addLog({ level:"info", server:"auth", message:`Google OAuth login: ${user.username} (${user.role})` });
    addAuditLog({ userId: user.id, username: user.username, action:"login", detail:`google-oauth / ${user.role}`, ip: req.ip });
    const redirect = await computeLoginRedirect(user.id, user.role);
    res.redirect(redirect);
  } catch(e) {
    addLog({ level:"error", server:"auth", message:`Google OAuth error: ${e.message}` });
    res.redirect("/login?error=google_failed");
  }
});

app.post("/api/logout", (req, res) => {
  const user   = req.session.username || "unknown";
  const userId = req.session.userId;
  const ip     = req.ip;
  req.session.destroy(() => {
    addLog({ level:"info", server:"auth", message:`Logout: ${user}` });
    addAuditLog({ userId, username: user, action:"logout", ip });
    res.json({ ok:true });
  });
});

// -- Version check -------------------------------------------------------------
let _versionCache = { latest: null, checkedAt: 0 };

async function fetchLatestVersion() {
  const ONE_HOUR = 3600000;
  if (Date.now() - _versionCache.checkedAt < ONE_HOUR && _versionCache.latest) {
    return _versionCache.latest;
  }
  try {
    const res = await fetch(`https://api.github.com/repos/${GITHUB_REPO}/releases/latest`, {
      headers: { "User-Agent": "applegate-monitor-version-check" },
      signal:  AbortSignal.timeout(8000)
    });
    if (!res.ok) return _versionCache.latest;
    const data = await res.json();
    const tag = (data.tag_name || "").replace(/^v/, "");
    if (tag) { _versionCache.latest = tag; _versionCache.checkedAt = Date.now(); }
  } catch(e) { /* network unavailable — keep cached value */ }
  return _versionCache.latest;
}

// Numeric semver comparison: returns true iff `latest` is strictly newer
// than `current`. Ignores any pre-release suffix on the core numbers (parseInt
// picks off the leading integer), and treats missing segments as 0 so that
// e.g. "3.3" is equal to "3.3.0". This is the minimum we need for "should the
// 'Update available' banner appear?" — a running dev build ahead of the last
// GitHub release should NOT trigger the banner (previous code compared with
// `!==`, which flagged any difference including downgrades).
function isNewerVersion(latest, current) {
  if (!latest || !current) return false;
  const a = String(latest).split(".").map(s => parseInt(s, 10) || 0);
  const b = String(current).split(".").map(s => parseInt(s, 10) || 0);
  const len = Math.max(a.length, b.length);
  for (let i = 0; i < len; i++) {
    const av = a[i] || 0, bv = b[i] || 0;
    if (av > bv) return true;
    if (av < bv) return false;
  }
  return false; // equal
}

app.get("/api/version", requireAdmin, async (req, res) => {
  const latest = await fetchLatestVersion();
  res.json({
    current: APP_VERSION,
    latest:  latest || APP_VERSION,
    update_available: isNewerVersion(latest, APP_VERSION),
    release_url: `https://github.com/${GITHUB_REPO}/releases/latest`
  });
});

app.get("/api/me", async (req, res) => {
  if (req.session && req.session.userId) {
    try {
      const [allowed, login_redirect, rows] = await Promise.all([
        getUserAllowedGroupIds(req.session.userId, req.session.role),
        computeLoginRedirect(req.session.userId, req.session.role),
        db.query("SELECT first_name, last_name, email FROM status_users WHERE id=?", [req.session.userId]).then(([r]) => r)
      ]);
      const profile = rows[0] || {};
      res.json({
        loggedIn:   true,
        username:   req.session.username,
        role:       req.session.role,
        first_name: profile.first_name || null,
        last_name:  profile.last_name  || null,
        email:      profile.email      || null,
        allowed_group_ids: allowed,
        login_redirect
      });
    } catch(e) {
      res.json({ loggedIn:true, username: req.session.username, role: req.session.role, allowed_group_ids: [], login_redirect: "/" });
    }
  } else {
    res.json({ loggedIn:false });
  }
});

// ── Pin servers (DB-backed for logged-in users) ───────────────────────────────
app.get("/api/pinned", requireAuth, async (req, res) => {
  try {
    const [rows] = await db.query(
      "SELECT server_id FROM status_pinned_servers WHERE user_id=?",
      [req.session.userId]
    );
    res.json(rows.map(r => r.server_id));
  } catch(e) { res.status(500).json({ error: "Server error" }); }
});

app.post("/api/pinned/:serverId", requireAuth, async (req, res) => {
  try {
    const sid = req.params.serverId;
    const [existing] = await db.query(
      "SELECT 1 FROM status_pinned_servers WHERE user_id=? AND server_id=?",
      [req.session.userId, sid]
    );
    if (existing.length) {
      await db.query("DELETE FROM status_pinned_servers WHERE user_id=? AND server_id=?", [req.session.userId, sid]);
      res.json({ pinned: false });
    } else {
      await db.query("INSERT INTO status_pinned_servers (user_id, server_id) VALUES (?,?)", [req.session.userId, sid]);
      res.json({ pinned: true });
    }
  } catch(e) { res.status(500).json({ error: "Server error" }); }
});

// Change password
app.post("/api/admin/change-password", requireAdmin, async (req, res) => {
  const { currentPassword, newPassword } = req.body;
  if (!currentPassword || !newPassword) return res.status(400).json({ error:"Both fields required" });
  if (newPassword.length < 8) return res.status(400).json({ error:"Password must be at least 8 characters" });
  try {
    const [rows] = await db.query("SELECT * FROM status_users WHERE id = ?", [req.session.userId]);
    if (!rows.length) return res.status(404).json({ error:"User not found" });
    const valid = await bcrypt.compare(currentPassword, rows[0].password_hash);
    if (!valid) return res.status(401).json({ error:"Current password incorrect" });
    const hash = await bcrypt.hash(newPassword, 10);
    await db.query("UPDATE status_users SET password_hash = ? WHERE id = ?", [hash, req.session.userId]);
    // Keep this session, revoke the user's other sessions (see revalidateSessionUser).
    invalidateSessionUser(req.session.userId);
    req.session.pwv = passwordFingerprint(hash);
    addLog({ level:"info", server:"auth", message:`Password changed: ${rows[0].username}` });
    addAuditLog({ userId: req.session.userId, username: req.session.username, action:"password.change", resourceType:"user", resourceId: req.session.userId, resourceName: rows[0].username, ip: req.ip });
    res.json({ ok:true });
  } catch(err) {
    res.status(500).json({ error:err.message });
  }
});

// -- Live operator API ---------------------------------------------------------
// Full live records contain infrastructure addresses, runbooks, coordinates,
// failure state, and raw check details. Keep this legacy endpoint authenticated
// and scope viewers to the dashboard groups they are assigned to.
app.get("/api/status", requireAuth, async (req, res) => {
  try {
    const allowed = await getUserAllowedGroupIds(req.session.userId, req.session.role);
    let servers = Object.values(serverStatus);
    if (allowed !== null) {
      const allowedSet = new Set(allowed.map(Number));
      servers = servers.filter(server => Array.isArray(server.group_ids)
        && server.group_ids.some(groupId => allowedSet.has(Number(groupId))));
    }
    res.json(servers);
  } catch (e) {
    res.status(500).json({ error: "Server error" });
  }
});

// Event logs contain internal probe output and operator identity data.
app.get("/api/logs", requireAdmin, (req, res) => {
  let logs = [...eventLog].reverse();
  if (req.query.server) logs = logs.filter(l => l.serverId===req.query.server||l.server===req.query.server);
  if (req.query.level)  logs = logs.filter(l => l.level===req.query.level);
  res.json(logs.slice(0, Math.min(parseInt(req.query.limit||"200"), LOG_MAX)));
});

app.get("/api/events", async (req, res) => {
  res.setHeader("Content-Type","text/event-stream");
  res.setHeader("Cache-Control","no-cache");
  res.setHeader("Connection","keep-alive");
  res.flushHeaders();
  // Tag the connection so the broadcaster knows what to send.
  // - Admin    → full server list (all groups + ungrouped)
  // - Viewer   → only servers in groups they're granted (resolved at connect time)
  // - Public   → only servers in any group (for dashboard pages)
  res._authed   = !!(req.session && req.session.userId);
  res._isAdmin  = res._authed && req.session.role === "admin";
  res._slug     = req.query.slug || null;  // group-slug dashboard context (may be null)
  res._allowed  = null;          // null = unrestricted
  if (res._authed && !res._isAdmin) {
    try {
      const ids = await getUserAllowedGroupIds(req.session.userId, req.session.role);
      res._allowed = new Set(ids || []);
    } catch(e) { res._allowed = new Set(); }
  }
  // A public status page always connects with its group slug. Resolve it once
  // so both this initial event and later broadcasts stay within that dashboard.
  // Anonymous connections without the slug of a public group receive no rows.
  res._publicGroupId = null;
  if (!res._authed && res._slug) {
    try {
      const [groups] = await db.query("SELECT id, public_enabled FROM status_groups WHERE slug=? LIMIT 1", [res._slug]);
      res._publicGroupId = groups.length && groups[0].public_enabled ? Number(groups[0].id) : null;
    } catch(e) {
      res._publicGroupId = null;
    }
  }
  sendServersToSseClient(res);
  sseClients.push(res);
  req.on("close", () => { sseClients = sseClients.filter(c=>c!==res); });
});

// Returns the subset of server records this SSE client is allowed to see.
// Authenticated users retain the complete operator payload. Anonymous clients
// receive a group-scoped, allowlisted visitor payload with no infrastructure
// addresses, coordinates, runbook, failure state, or internal check details.
function filterServersForSseClient(res, all) {
  if (res._isAdmin) return all;                                              // admin → everything
  if (res._authed) {
    return all.filter(s => Array.isArray(s.group_ids) && s.group_ids.some(gid => res._allowed.has(gid)));
  }
  // Anonymous: exactly what /api/public/group/:slug shows for the one public
  // dashboard being viewed. Re-checked on every write, so a group made private
  // stops streaming at the next loadConfig() even to connected visitors.
  const gid = res._publicGroupId;
  if (gid === null || !publicGroupIds.has(gid)) return [];
  all = all.filter(s => s.enabled !== false);
  return serializePublicServers(all, { groupId: gid });
}

// Every server-list write to /api/events must go through these two functions,
// never straight to sseClients: each client may only receive its own
// filterServersForSseClient() view, so anonymous visitors never see hosts,
// runbooks, check details or private groups.
function sendServersToSseClient(res, all = Object.values(serverStatus)) {
  if (res.writableEnded) return;
  try { res.write(`data: ${JSON.stringify(filterServersForSseClient(res, all))}\n\n`); } catch(_) {}
}

function broadcastToSseClients() {
  sseClients = sseClients.filter(r => !r.writableEnded);
  const all = Object.values(serverStatus);
  sseClients.forEach(r => sendServersToSseClient(r, all));
}

// Logs reveal internal system state — admin only
app.get("/api/log-events", requireAdmin, (req, res) => {
  res.setHeader("Content-Type","text/event-stream");
  res.setHeader("Cache-Control","no-cache");
  res.setHeader("Connection","keep-alive");
  res.flushHeaders();
  [...eventLog].slice(-50).forEach(e => res.write(`data: ${JSON.stringify(e)}\n\n`));
  logClients.push(res);
  req.on("close", () => { logClients = logClients.filter(c=>c!==res); });
});

// Force-polling every monitor is the most expensive thing a logged-in user can
// trigger, so it is rate limited per user and concurrent clicks share one run (T-1349).
const refreshLimiter = rateLimit({
  windowMs:        60 * 1000,
  max:             6,
  standardHeaders: true,
  legacyHeaders:   false,
  // requireAuth runs first, so there is always a userId here.
  keyGenerator:    req => `u:${req.session.userId}`,
  message:         { error: "Refreshing too often - wait a minute and try again." }
});
let _forcedRefresh = null;

// Endpoints that make outbound requests on demand (controller lookups, webhook
// tests, geocoding). Per user, on top of the global per-IP API limit (T-1349).
const outboundLimiter = rateLimit({
  windowMs:        60 * 1000,
  max:             60,
  standardHeaders: true,
  legacyHeaders:   false,
  keyGenerator:    req => `u:${req.session.userId}`,
  message:         { error: "Too many requests to external services - wait a minute and try again." }
});
// Nominatim's usage policy is about 1 request per second for the whole app.
const geocodeLimiter = rateLimit({
  windowMs:        60 * 1000,
  max:             20,
  standardHeaders: true,
  legacyHeaders:   false,
  keyGenerator:    req => `u:${req.session.userId}`,
  message:         { error: "Too many address lookups - wait a minute and try again." }
});
app.post("/api/refresh", requireAuth, refreshLimiter, async (req, res) => {
  if (!_forcedRefresh) {
    _forcedRefresh = (async () => {
      await loadConfig();   // pick up newly added/edited servers without waiting for the next interval
      await pollAll(true);  // force-poll every server, ignoring per-server intervals
    })().finally(() => { _forcedRefresh = null; });
    // A failure after the 15 s answer below would otherwise vanish silently.
    _forcedRefresh.catch(e => addLog({ level:"warn", server:"system", message:`manual refresh failed: ${e.message}` }));
  }
  // Answer within 15 s even if one monitor is slow: otherwise a single check
  // pointed at a black hole made every user's Refresh hang for its full timeout.
  // The poll keeps running and its results arrive over the live event stream.
  let waitTimer;
  const pending = await Promise.race([
    _forcedRefresh.then(() => false),
    new Promise(r => { waitTimer = setTimeout(() => r(true), 15_000); waitTimer.unref?.(); }),
  ]).finally(() => clearTimeout(waitTimer));
  res.json(pending ? { ok:true, pending:true } : { ok:true });
});

// Audit log — admin-only, paginated, filterable by action prefix
app.get("/api/audit-log", requireAdmin, async (req, res) => {
  try {
    const limit  = Math.min(Math.max(1, parseInt(req.query.limit)  || 100), 500);
    const offset = Math.max(0, parseInt(req.query.offset) || 0);
    const action = req.query.action || "";   // e.g. "server" filters server.*
    const userId = req.query.user_id ? parseInt(req.query.user_id) : null;
    const where  = [];
    const params = [];
    if (action) { where.push("action LIKE ?"); params.push(action + "%"); }
    if (userId) { where.push("user_id = ?");   params.push(userId); }
    const clause = where.length ? "WHERE " + where.join(" AND ") : "";
    const [[{ total }]] = await db.query(`SELECT COUNT(*) as total FROM status_audit_log ${clause}`, params);
    const [rows] = await db.query(
      `SELECT * FROM status_audit_log ${clause} ORDER BY ts DESC LIMIT ? OFFSET ?`,
      [...params, limit, offset]
    );
    res.json({ entries: rows, total, limit, offset });
  } catch(err) {
    res.status(500).json({ error: err.message });
  }
});

// -- Admin API (protected) -----------------------------------------------------
// Many-to-many server↔group: viewers manage servers they share any group with; admins manage all.
// A viewer may only assign servers to groups in their allowed list. Admins can assign anything.
function validateViewerGroupIds(allowedIds, groupIds) {
  if (!Array.isArray(groupIds) || groupIds.length === 0) {
    return { ok: false, msg: "Must assign at least one group (viewers cannot create ungrouped servers)" };
  }
  if (!Array.isArray(allowedIds)) {
    return { ok: false, msg: "No allowed groups for this user" };
  }
  const bad = groupIds.filter(g => !allowedIds.includes(parseInt(g)));
  if (bad.length) {
    return { ok: false, msg: "You don't have access to group(s): " + bad.join(",") };
  }
  return { ok: true };
}

// -- 30-day uptime --------------------------------------------------------------
// The per-server 30-day uptime used to be aggregated straight from
// status_history on every GET /api/admin/servers. That filter cannot use the
// table's (server_id, checked_at) index, so each call scanned the whole table
// (150 s+ once the table reached a few million rows). The admin page requests
// that endpoint on load, on tab switches and every 60 s, so the scans overlapped
// until every pool connection was busy and the entire API hung behind them.
//
// Now: recordHistory keeps status_uptime_daily up to date (one tiny upsert per
// poll), the figure is summed from that rollup in the background, and the
// route only reads memory. Historical days are backfilled once, one day at a
// time, after startup (see runHistoryMaintenance).
// Calendar day in the app's time zone, the one recordHistory files checks under.
const localDay = date => `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
// "Clear all history" used to leave this rollup behind, so days from before a
// clear (false alarms included) kept counting. The day of the last such clear is
// worked out once from the audit log and kept in settings; days up to it are
// ignored. A clear now empties the rollup itself and resets this.
const UPTIME_FLOOR_SETTING = "uptime_daily_floor";
const NO_FLOOR = "1970-01-01";
let uptimeFloorDay = null;
async function getUptimeFloorDay() {
  if (uptimeFloorDay) return uptimeFloorDay;
  const [saved] = await db.query("SELECT value FROM status_settings WHERE key_name=?", [UPTIME_FLOOR_SETTING]);
  let day = saved[0]?.value;
  if (!day) {
    const [wipes] = await db.query("SELECT MAX(ts) AS ts FROM status_audit_log WHERE action='history.wipe'");
    day = wipes[0]?.ts ? localDay(new Date(wipes[0].ts)) : NO_FLOOR;
    await saveUptimeFloorDay(day);
  }
  return (uptimeFloorDay = day);
}
async function saveUptimeFloorDay(day) {
  await db.query("INSERT INTO status_settings (key_name, value) VALUES (?, ?) ON DUPLICATE KEY UPDATE value=VALUES(value)", [UPTIME_FLOOR_SETTING, day]);
  uptimeFloorDay = day;
}
const UPTIME30_REFRESH_MS = Math.max(15 * 1000, parseInt(process.env.UPTIME_CACHE_MS) || 60 * 1000);
const uptime30Cache = { map: {}, at: 0, inflight: null };
function refreshUptime30Cache() {
  if (uptime30Cache.inflight) return uptime30Cache.inflight;
  if (!db) return Promise.resolve();
  uptime30Cache.inflight = (async () => {
    const [rows] = await db.query(
      `SELECT server_id, SUM(total) AS total, SUM(up) AS up_count
       FROM status_uptime_daily
       WHERE day >= DATE_SUB(CURDATE(), INTERVAL 30 DAY) AND day > ?
       GROUP BY server_id`, [await getUptimeFloorDay()]
    );
    const map = {};
    for (const u of rows) {
      const total = Number(u.total), up = Number(u.up_count);
      map[u.server_id] = total > 0 ? Math.round((up / total) * 1000) / 10 : null;
    }
    uptime30Cache.map = map;
    uptime30Cache.at  = Date.now();
  })().catch((e) => {
    addLog({ level:"warn", server:"system", message:`30-day uptime refresh failed: ${e.message}` });
  }).finally(() => { uptime30Cache.inflight = null; });
  return uptime30Cache.inflight;
}
function getUptime30Map() {
  if (Date.now() - uptime30Cache.at > UPTIME30_REFRESH_MS) refreshUptime30Cache();
  return uptime30Cache.map;
}

// SLA dashboard (24h/7d/30d per server). This aggregate used to run inline on
// every GET /api/admin/sla; because the join compared VARCHAR server_id to INT
// s.id it could not use the history index and scanned the whole table, so a few
// concurrent tab loads pinned the pool (same failure mode as the v3.16.3
// /api/admin/servers outage, just on a different route). It now:
//   - joins on CAST(s.id AS CHAR) so the (server_id, checked_at, ok) index is used,
//   - refreshes on a single-flight promise (concurrent callers share ONE query,
//     never N), so it can never pile up and exhaust the pool,
//   - is served from memory; only the first-ever load awaits, later loads return
//     the cached rows and refresh in the background when stale.
const SLA_REFRESH_MS = UPTIME30_REFRESH_MS;
const slaCache = { rows: [], at: 0, inflight: null };
function refreshSlaCache() {
  if (slaCache.inflight) return slaCache.inflight;
  if (!db) return Promise.resolve(slaCache.rows);
  slaCache.inflight = (async () => {
    const [rows] = await db.query(`
      SELECT s.id, s.name, s.sla_target,
        SUM(CASE WHEN h.checked_at >= DATE_SUB(NOW(), INTERVAL 24 HOUR) THEN 1 ELSE 0 END) AS total_24,
        SUM(CASE WHEN h.checked_at >= DATE_SUB(NOW(), INTERVAL 24 HOUR) AND h.ok=1 THEN 1 ELSE 0 END) AS up_24,
        SUM(CASE WHEN h.checked_at >= DATE_SUB(NOW(), INTERVAL 7  DAY)  THEN 1 ELSE 0 END) AS total_7,
        SUM(CASE WHEN h.checked_at >= DATE_SUB(NOW(), INTERVAL 7  DAY)  AND h.ok=1 THEN 1 ELSE 0 END) AS up_7,
        COUNT(h.id) AS total_30,
        SUM(CASE WHEN h.ok=1 THEN 1 ELSE 0 END) AS up_30
      FROM status_servers s
      LEFT JOIN status_history h ON h.server_id = CAST(s.id AS CHAR)
        AND h.checked_at >= DATE_SUB(NOW(), INTERVAL 30 DAY)
      GROUP BY s.id, s.name, s.sla_target
      ORDER BY s.sort_order, s.created_at`);
    const pct = (t, u) => Number(t) > 0 ? Math.round((Number(u) / Number(t)) * 10000) / 100 : null;
    slaCache.rows = rows.map(r => ({
      id:         r.id,
      name:       r.name,
      sla_target: r.sla_target != null ? parseFloat(r.sla_target) : null,
      uptime_24h: pct(r.total_24, r.up_24), checks_24h: Number(r.total_24),
      uptime_7d:  pct(r.total_7,  r.up_7),  checks_7d:  Number(r.total_7),
      uptime_30d: pct(r.total_30, r.up_30), checks_30d: Number(r.total_30),
    }));
    slaCache.at = Date.now();
    return slaCache.rows;
  })().catch((e) => {
    addLog({ level:"warn", server:"system", message:`SLA refresh failed: ${e.message}` });
    return slaCache.rows;
  }).finally(() => { slaCache.inflight = null; });
  return slaCache.inflight;
}

// -- History maintenance (background, once per startup) ------------------------
// 1. Covering index (server_id, checked_at, ok): every uptime-style query only
//    needs those three columns, so with this index MariaDB answers them from
//    the index alone instead of fetching each row. Built online (INPLACE,
//    LOCK=NONE) so polling keeps writing while it runs.
// 2. Backfill status_uptime_daily from status_history for the last 31 days,
//    newest day first, one day per statement, with a pause between days.
//    Progress is recorded in status_settings so a restart resumes, not repeats.
// Both run on a dedicated connection with the server-side statement cap lifted,
// and never block startup or request handling.
const UPTIME_BACKFILL_DAYS = 31;
const UPTIME_BACKFILL_SETTING = "uptime_daily_backfill_days";
const HISTORY_MAINTENANCE_RETRY_MS = 10 * 60 * 1000;
let historyMaintenanceRunning = false;
let historyMaintenanceDone = false;
// Maintenance statements get a dedicated connection: no server-side statement
// cap (they are meant to run long), but a SHORT metadata-lock wait so that a
// busy table makes them give up quickly instead of stalling every other
// statement on that table behind their pending lock request.
async function withMaintenanceConnection(fn, timeoutMs) {
  const conn = await db.getConnection();
  try {
    await conn.query("SET SESSION max_statement_time=0").catch(() => {});
    await conn.query("SET SESSION MAX_EXECUTION_TIME=0").catch(() => {});
    await conn.query("SET SESSION lock_wait_timeout=10").catch(() => {});
    await conn.query("SET SESSION innodb_lock_wait_timeout=10").catch(() => {});
    return await withDbTimeout(fn(conn), "maintenance", timeoutMs);
  } finally {
    try { conn.release(); } catch(_) {}
  }
}
async function historyCoveringIndexExists() {
  const [idx] = await db.query(
    "SELECT 1 FROM information_schema.STATISTICS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='status_history' AND INDEX_NAME='idx_server_time_ok' LIMIT 1"
  );
  return idx.length > 0;
}
async function ensureHistoryCoveringIndex() {
  if (await historyCoveringIndexExists()) return true;
  addLog({ level:"info", server:"system", message:"Building covering index status_history(server_id, checked_at, ok) online — this can take several minutes on a large table" });
  const started = Date.now();
  await withMaintenanceConnection(
    (conn) => conn.query("ALTER TABLE status_history ADD INDEX idx_server_time_ok (server_id, checked_at, ok), ALGORITHM=INPLACE, LOCK=NONE"),
    60 * 60 * 1000
  );
  addLog({ level:"info", server:"system", message:`Covering index built in ${Math.round((Date.now() - started) / 1000)}s` });
  return true;
}
async function backfillUptimeDaily() {
  const [setRows] = await db.query("SELECT value FROM status_settings WHERE key_name=?", [UPTIME_BACKFILL_SETTING]);
  let done = [];
  try { done = JSON.parse(setRows[0]?.value || "[]"); } catch(_) { done = []; }
  const [[{ today }]] = await db.query("SELECT DATE_FORMAT(CURDATE(), '%Y-%m-%d') AS today");
  const dayStr = (n) => { const d = new Date(`${today}T00:00:00Z`); d.setUTCDate(d.getUTCDate() - n); return d.toISOString().slice(0, 10); };
  let filled = 0;
  for (let n = 0; n < UPTIME_BACKFILL_DAYS; n++) {
    const day = dayStr(n), next = dayStr(n - 1);
    if (done.includes(day)) continue;
    const started = Date.now();
    // Plain SELECT first: a consistent non-locking read. (INSERT ... SELECT
    // would take shared next-key locks on the history rows it reads and block
    // the poller's INSERTs for the whole minute-plus the scan takes.)
    const rows = await withMaintenanceConnection(
      (conn) => conn.query(
        `SELECT s.id AS server_id, COUNT(h.id) AS total, COALESCE(SUM(h.ok), 0) AS up_count
         FROM status_servers s
         LEFT JOIN status_history h
           ON h.server_id = s.id AND h.checked_at >= ? AND h.checked_at < ?
         GROUP BY s.id`,
        [day, next]
      ).then(([r]) => r),
      30 * 60 * 1000
    );
    if (rows.length) {
      const values = rows.map(r => [r.server_id, day, Number(r.total), Number(r.up_count)]);
      await db.query(
        "INSERT INTO status_uptime_daily (server_id, day, total, up) VALUES ? ON DUPLICATE KEY UPDATE total = VALUES(total), up = VALUES(up)",
        [values]
      );
    }
    done.push(day);
    done = done.filter(d => d >= dayStr(UPTIME_BACKFILL_DAYS + 5)).sort();
    await db.query(
      "INSERT INTO status_settings (key_name, value) VALUES (?, ?) ON DUPLICATE KEY UPDATE value=VALUES(value)",
      [UPTIME_BACKFILL_SETTING, JSON.stringify(done)]
    );
    filled += 1;
    addLog({ level:"info", server:"system", message:`Uptime rollup backfilled ${day} in ${Math.round((Date.now() - started) / 1000)}s` });
    refreshUptime30Cache();
    await new Promise(r => setTimeout(r, 10 * 1000));
  }
  return filled;
}
// Runs 20 s after startup and then every 10 min until both steps have
// succeeded. The backfill only starts once the covering index exists — without
// it each day's scan is a minute-plus of random I/O on a large table.
async function runHistoryMaintenance() {
  if (historyMaintenanceDone || historyMaintenanceRunning || !db) return;
  historyMaintenanceRunning = true;
  try {
    try {
      await ensureHistoryCoveringIndex();
    } catch(e) {
      addLog({ level:"warn", server:"system", message:`Covering index build postponed (table busy?): ${e.message} — retrying in ${HISTORY_MAINTENANCE_RETRY_MS / 60000} min` });
      return;
    }
    try {
      const filled = await backfillUptimeDaily();
      if (filled) addLog({ level:"info", server:"system", message:`Uptime rollup backfill complete (${filled} day(s))` });
      historyMaintenanceDone = true;
    } catch(e) {
      addLog({ level:"warn", server:"system", message:`Uptime rollup backfill paused: ${e.message} — resuming in ${HISTORY_MAINTENANCE_RETRY_MS / 60000} min` });
    }
  } finally {
    historyMaintenanceRunning = false;
  }
}

// -- History retention (background, periodic, batched) -------------------------
// Retention used to run inline in recordHistory as one unbounded
// `DELETE ... WHERE server_id=? AND checked_at < 90d` per server on EVERY poll.
// On a large table / slow disk that delete could exceed the query timeout, so it
// was retried every cycle without ever completing — constant write load that
// helped wedge the pool. Retention now runs on its own schedule, deleting in
// small bounded batches (per server, so the (server_id, checked_at) index is
// used) with a hard cap per run so it can never monopolise the pool.
const HISTORY_RETENTION_DAYS   = 90;
const HISTORY_PRUNE_BATCH      = 5000;
const HISTORY_PRUNE_MAX_BATCHES = 400; // safety cap per run
let historyPruneRunning = false;
async function pruneHistoryBatched() {
  if (historyPruneRunning || !db) return;
  historyPruneRunning = true;
  try {
    const [servers] = await db.query("SELECT DISTINCT server_id FROM status_history");
    let batches = 0, deleted = 0;
    outer:
    for (const { server_id } of servers) {
      let n;
      do {
        const [res] = await db.query(
          "DELETE FROM status_history WHERE server_id=? AND checked_at < DATE_SUB(NOW(), INTERVAL ? DAY) LIMIT ?",
          [String(server_id), HISTORY_RETENTION_DAYS, HISTORY_PRUNE_BATCH]
        );
        n = res.affectedRows;
        deleted += n;
        if (++batches >= HISTORY_PRUNE_MAX_BATCHES) break outer;
      } while (n === HISTORY_PRUNE_BATCH);
    }
    if (deleted) addLog({ level:"info", server:"system", message:`History retention: pruned ${deleted} row(s) older than ${HISTORY_RETENTION_DAYS} days` });
  } catch(e) {
    addLog({ level:"warn", server:"system", message:`History retention prune failed: ${e.message}` });
  } finally {
    historyPruneRunning = false;
  }
}

app.get("/api/admin/servers", requireAuth, async (req, res) => {
  try {
    const [rows] = await db.query("SELECT * FROM status_servers ORDER BY sort_order, created_at");
    const [mapRows] = await db.query("SELECT server_id, group_id FROM status_server_group_map");
    const groupsByServer = {};
    mapRows.forEach(m => { (groupsByServer[m.server_id] ||= []).push(m.group_id); });
    // 30-day uptime % per server — served from the background cache, never
    // computed inline (see refreshUptime30Cache).
    const uptimeMap = getUptime30Map();
    const allowed = await getUserAllowedGroupIds(req.session.userId, req.session.role);
    const filtered = (allowed === null)
      ? rows
      : rows.filter(r => {
          const ids = groupsByServer[r.id] || [];
          return ids.some(gid => allowed.includes(gid));
        });
    res.json(filtered.map(r => {
      const defChecks = typeof r.checks === "string" ? JSON.parse(r.checks) : r.checks;
      // Merge live cert info from the in-memory serverStatus so the admin list
      // can show "SSL 180d" style badges next to each HTTP check.
      const liveChecks = serverStatus[r.id]?.checks || [];
      const mergedChecks = (defChecks || []).map(dc => {
        if (dc.type !== "http") return dc;
        const match = liveChecks.find(lc => lc.type === "http" && lc.url === dc.url);
        if (match && match.cert) return { ...dc, cert: match.cert };
        return dc;
      });
      return {
        ...r,
        group_ids: groupsByServer[r.id] || [],
        tags:   typeof r.tags   === "string" ? JSON.parse(r.tags)   : r.tags,
        checks: mergedChecks,
        overall: serverStatus[r.id]?.overall || "pending",
        response_ms: serverStatus[r.id]?.response_ms ?? null,
        uptime_30d: uptimeMap[r.id] ?? null
      };
    }));
  } catch(e) {
    res.status(500).json({ error: e.message });
  }
});

app.post("/api/admin/servers", requireAuth, async (req, res) => {
  const { name, host, description, category, sub_category, tags, checks, group_ids, poll_interval_sec, failure_threshold } = req.body;
  // Runbook is optional markdown; cap at 64KB to match the TEXT column limit.
  const runbook = String(req.body.runbook || "").slice(0, 65535);
  if (!name || !host) return res.status(400).json({ error:"name and host are required" });
  if (Array.isArray(checks)) {
    for (const c of checks) {
      if (c.type === "script") {
        if (req.session.role !== "admin") return res.status(403).json({ error:"Only admins can create script checks" });
        if (!c.command || /[|&;$`<>(){}!\\\n\r]/.test(c.command)) return res.status(400).json({ error:"Script command contains disallowed characters" });
      }
    }
  }
  const wantGroups = Array.isArray(group_ids) ? group_ids.map(g => parseInt(g)).filter(Number.isFinite) : [];
  const interval = Math.max(10, Math.min(3600, parseInt(poll_interval_sec) || 30));
  const threshold = Math.max(1, Math.min(10, parseInt(failure_threshold) || 1));
  const slaTarget = req.body.sla_target != null && req.body.sla_target !== "" ? Math.max(0, Math.min(100, parseFloat(req.body.sla_target))) : null;
  const lat = req.body.lat != null && req.body.lat !== "" ? parseFloat(req.body.lat) : null;
  const lng = req.body.lng != null && req.body.lng !== "" ? parseFloat(req.body.lng) : null;
  // Viewers must put new servers into at least one of their allowed groups
  if (req.session.role !== "admin") {
    const allowed = await getUserAllowedGroupIds(req.session.userId, req.session.role);
    const v = validateViewerGroupIds(allowed, wantGroups);
    if (!v.ok) return res.status(v.msg.startsWith("Must assign") ? 400 : 403).json({ error: v.msg });
  }
  const id = name.toLowerCase().replace(/[^a-z0-9]+/g,"-").replace(/^-|-$/g,"") + "-" + Date.now();
  try {
    await db.query(
      "INSERT INTO status_servers (id, name, host, description, category, sub_category, tags, checks, poll_interval_sec, failure_threshold, lat, lng, location_address, runbook, sla_target, enabled) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
      [id, name, host, description||"", (category||"").trim() || null, (sub_category||"").trim() || null, JSON.stringify(tags||[]), JSON.stringify(checks||[{type:"ping"}]), interval, threshold, lat, lng, req.body.location_address||null, runbook || null, slaTarget, req.session.role === "admin" && req.body.enabled === 0 ? 0 : 1]
    );
    await setServerGroupIds(id, wantGroups);
    await loadConfig();
    addLog({ level:"info", server:"admin", message:`Added: ${name} (${host}) by ${req.session.username}` });
    addAuditLog({ userId: req.session.userId, username: req.session.username, action:"server.create", resourceType:"server", resourceId: id, resourceName: name, detail: host, ip: req.ip });
    res.json({ ok:true, id });
  } catch(err) {
    res.status(500).json({ error:err.message });
  }
});

app.put("/api/admin/servers/:id", requireAuth, async (req, res) => {
  const { name, host, description, category, sub_category, tags, checks, group_ids, poll_interval_sec, failure_threshold, location_address } = req.body;
  const runbook = String(req.body.runbook || "").slice(0, 65535);
  if (!name || !host) return res.status(400).json({ error:"name and host are required" });
  if (Array.isArray(checks)) {
    for (const c of checks) {
      if (c.type === "script") {
        if (req.session.role !== "admin") return res.status(403).json({ error:"Only admins can create script checks" });
        if (!c.command || /[|&;$`<>(){}!\\\n\r]/.test(c.command)) return res.status(400).json({ error:"Script command contains disallowed characters" });
      }
    }
  }
  const wantGroups = Array.isArray(group_ids) ? group_ids.map(g => parseInt(g)).filter(Number.isFinite) : [];
  const interval = Math.max(10, Math.min(3600, parseInt(poll_interval_sec) || 30));
  const threshold = Math.max(1, Math.min(10, parseInt(failure_threshold) || 1));
  const slaTarget = req.body.sla_target != null && req.body.sla_target !== "" ? Math.max(0, Math.min(100, parseFloat(req.body.sla_target))) : null;
  const lat = req.body.lat != null && req.body.lat !== "" ? parseFloat(req.body.lat) : null;
  const lng = req.body.lng != null && req.body.lng !== "" ? parseFloat(req.body.lng) : null;
  try {
    // Viewers: can only edit servers they currently share a group with, and they can only
    // add/remove groups THEY own. Groups on the server they don't own are preserved.
    // Admins are unrestricted.
    let finalGroups = wantGroups;
    if (req.session.role !== "admin") {
      const [existRows] = await db.query("SELECT id FROM status_servers WHERE id=?", [req.params.id]);
      if (!existRows.length) return res.status(404).json({ error:"Server not found" });
      const existingGroups = await getServerGroupIds(req.params.id);
      const allowed = await getUserAllowedGroupIds(req.session.userId, req.session.role);
      if (!Array.isArray(allowed) || !existingGroups.some(gid => allowed.includes(gid))) {
        return res.status(403).json({ error:"You don't have access to this server" });
      }
      // Strip groups the viewer doesn't own from their request — they're re-added
      // via preserved below, so the server stays in those groups automatically.
      const viewerGroups = wantGroups.filter(g => allowed.includes(g));
      // Preserve groups the viewer doesn't own (protected from accidental removal)
      const preserved = existingGroups.filter(g => !allowed.includes(g));
      // Merge: viewer-controlled set + preserved set (de-duplicated)
      const merged = new Set([...viewerGroups, ...preserved]);
      finalGroups = Array.from(merged);
      // The viewer must leave the server in AT LEAST ONE of their own groups
      // (otherwise they've effectively removed themselves from it — silent ownership loss)
      if (!finalGroups.some(g => allowed.includes(g))) {
        return res.status(400).json({ error:"Server must remain in at least one of your allowed groups" });
      }
    }
    const [result] = await db.query(
      "UPDATE status_servers SET name=?, host=?, description=?, category=?, sub_category=?, tags=?, checks=?, poll_interval_sec=?, failure_threshold=?, lat=?, lng=?, location_address=?, runbook=?, sla_target=?, enabled=?, updated_at=NOW() WHERE id=?",
      [name, host, description||"", (category||"").trim() || null, (sub_category||"").trim() || null, JSON.stringify(tags||[]), JSON.stringify(checks||[]), interval, threshold, lat, lng, location_address||null, runbook || null, slaTarget, req.session.role === "admin" && req.body.enabled === 0 ? 0 : 1, req.params.id]
    );
    if (result.affectedRows === 0) return res.status(404).json({ error:"Server not found" });
    // Admins with undefined group_ids leave groups alone; otherwise replace the full set.
    if (req.session.role !== "admin" || Array.isArray(group_ids)) {
      await setServerGroupIds(req.params.id, finalGroups);
    }
    await loadConfig();
    addLog({ level:"info", server:"admin", message:`Updated: ${name} (${host}) by ${req.session.username}` });
    addAuditLog({ userId: req.session.userId, username: req.session.username, action:"server.update", resourceType:"server", resourceId: req.params.id, resourceName: name, detail: host, ip: req.ip });
    res.json({ ok:true });
  } catch(err) {
    res.status(500).json({ error:err.message });
  }
});

app.get("/api/admin/sla", requireAdmin, async (req, res) => {
  try {
    const fresh = slaCache.at && (Date.now() - slaCache.at < SLA_REFRESH_MS);
    if (!fresh) {
      const p = refreshSlaCache();
      // First-ever load has nothing to show yet, so wait for it once. The query
      // is single-flight and 60s-capped, so this cannot pile up or hang the pool.
      // Later loads return the cached rows immediately and refresh in the background.
      if (!slaCache.at) await p;
    }
    res.json(slaCache.rows);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.delete("/api/admin/servers/:id", requireAdmin, async (req, res) => {
  try {
    const [rows] = await db.query("SELECT name FROM status_servers WHERE id=?", [req.params.id]);
    if (!rows.length) return res.status(404).json({ error:"Server not found" });
    // Close in-flight incidents BEFORE the monitor row goes away: once it is
    // deleted it is never polled again, so nothing can ever resolve them.
    await closeIncidentsForDeletedServer(req.params.id, rows[0].name);
    await db.query("DELETE FROM status_server_group_map WHERE server_id=?", [req.params.id]);
    await db.query("DELETE FROM status_servers WHERE id=?", [req.params.id]);
    delete serverStatus[req.params.id];
    await loadConfig();
    addLog({ level:"warn", server:"admin", message:`Removed: ${rows[0].name}` });
    addAuditLog({ userId: req.session.userId, username: req.session.username, action:"server.delete", resourceType:"server", resourceId: req.params.id, resourceName: rows[0].name, ip: req.ip });
    broadcastToSseClients();
    res.json({ ok:true });
  } catch(err) {
    res.status(500).json({ error:err.message });
  }
});


// Reorder a single server up or down within the sort_order sequence.
app.post("/api/admin/servers/reorder", requireManager, async (req, res) => {
  const { id, direction } = req.body;
  if (!id || !["up","down"].includes(direction)) return res.status(400).json({ error:"id and direction (up|down) required" });
  try {
    if (!(await managesAllServers(req.session, [id]))) return res.status(403).json({ error: OUTSIDE_PAGES });
    const [rows] = await db.query("SELECT id, sort_order FROM status_servers ORDER BY sort_order, created_at");
    const idx = rows.findIndex(r => String(r.id) === String(id));
    if (idx < 0) return res.status(404).json({ error:"Server not found" });
    const swapIdx = direction === "up" ? idx - 1 : idx + 1;
    if (swapIdx < 0 || swapIdx >= rows.length) return res.json({ ok:true }); // already at edge
    // Assign sequential sort_orders then swap the two positions
    const orderedIds = rows.map(r => r.id);
    orderedIds.splice(idx, 1);
    orderedIds.splice(swapIdx, 0, id);
    await Promise.all(orderedIds.map((sid, i) =>
      db.query("UPDATE status_servers SET sort_order=? WHERE id=?", [i, sid])
    ));
    await loadConfig();
    res.json({ ok: true });
  } catch(e) {
    res.status(500).json({ error: e.message });
  }
});

// A manager works only on services that are on a status page assigned to them.
// Without this check requireManager alone let one act on every service by id,
// and ids are visible in the public pages' markup.
const OUTSIDE_PAGES = "Forbidden — outside your status pages";
async function managesAllServers(session, ids) {
  if (session.role === "admin") return true;
  const allowed = new Set(await allowedServerIdsFor(session));
  return ids.every(id => allowed.has(String(id)));
}

// Bulk server actions. Managers may enable, disable and set the status of their
// own services; deleting and moving also affect other pages, so only admins can.
// Accepts { ids, action, group_id? }
// actions: enable | disable | delete | move (reassign to a single group)
app.post("/api/admin/servers/bulk", requireManager, async (req, res) => {
  const { ids, action, group_id } = req.body;
  if (!Array.isArray(ids) || !ids.length) return res.status(400).json({ error: "ids required" });
  const ACTIONS = ["enable", "disable", "delete", "move", "status"];
  if (!ACTIONS.includes(action)) return res.status(400).json({ error: `action must be one of: ${ACTIONS.join(", ")}` });
  const safeIds = ids.filter(id => typeof id === "string" && id.length <= 200 && isSafeObjectKey(id));
  if (!safeIds.length) return res.status(400).json({ error: "No valid ids" });
  if (["delete", "move"].includes(action) && req.session.role !== "admin") return res.status(403).json({ error: "Forbidden — admin only" });
  try {
    if (!(await managesAllServers(req.session, safeIds))) return res.status(403).json({ error: OUTSIDE_PAGES });
    if (action === "enable") {
      await db.query("UPDATE status_servers SET enabled=1 WHERE id IN (?)", [safeIds]);
      safeIds.forEach(id => { if (Object.hasOwn(serverStatus, id)) serverStatus[id].enabled = true; });
    } else if (action === "disable") {
      await db.query("UPDATE status_servers SET enabled=0 WHERE id IN (?)", [safeIds]);
      safeIds.forEach(id => {
        if (Object.hasOwn(serverStatus, id)) { serverStatus[id].enabled = false; serverStatus[id].overall = "pending"; serverStatus[id].flapping = false; }
      });
    } else if (action === "delete") {
      for (const id of safeIds) {
        const [rows] = await db.query("SELECT name FROM status_servers WHERE id=?", [id]);
        if (!rows.length) continue;
        await closeIncidentsForDeletedServer(id, rows[0].name);
        await db.query("DELETE FROM status_server_group_map WHERE server_id=?", [id]);
        await db.query("DELETE FROM status_servers WHERE id=?", [id]);
        delete serverStatus[id];
        addAuditLog({ userId: req.session.userId, username: req.session.username, action:"server.delete", resourceType:"server", resourceId: id, resourceName: rows[0].name, ip: req.ip });
      }
    } else if (action === "move") {
      const gid = parseInt(group_id);
      if (!Number.isFinite(gid)) return res.status(400).json({ error: "group_id required for move" });
      const [groupRows] = await db.query("SELECT id FROM status_groups WHERE id=?", [gid]);
      if (!groupRows.length) return res.status(404).json({ error: "Group not found" });
      for (const id of safeIds) await setServerGroupIds(id, [gid]);
    } else if (action === "status") {
      const { status } = req.body;
      if (!["up","degraded","down"].includes(status)) return res.status(400).json({ error: "status must be up|degraded|down" });
      const now = new Date().toISOString();
      for (const id of safeIds) {
        const def = serverConfig.find(s => s.id === id);
        if (!def) continue;
        const result = { type:"external", ok: status === "up", detail: `set via admin bulk action by ${req.session.username}`, response_ms: null };
        serverStatus[id] = { ...(Object.hasOwn(serverStatus, id) ? serverStatus[id] : {}), overall: status, checks: [result], lastChecked: now };
        await recordHistory(def, [result], status).catch(() => {});
      }
      broadcastToSseClients();
    }
    await loadConfig();
    addLog({ level:"info", server:"admin", message:`Bulk ${action}: ${safeIds.length} server(s) by ${req.session.username}` });
    res.json({ ok: true, affected: safeIds.length });
  } catch(err) {
    res.status(500).json({ error: err.message });
  }
});

// Quick status override — admin/manager can push a status without a full server edit.
app.patch("/api/admin/servers/:id/status", requireManager, async (req, res) => {
  const { status } = req.body;
  if (!["up","degraded","down"].includes(status)) return res.status(400).json({ error:"status must be up|degraded|down" });
  const def = serverConfig.find(s => s.id === req.params.id);
  if (!def) return res.status(404).json({ error:"Server not found" });
  try {
    if (!(await managesAllServers(req.session, [def.id]))) return res.status(403).json({ error: OUTSIDE_PAGES });
  } catch(e) { return res.status(500).json({ error: e.message }); }
  const result = { type:"external", ok: status === "up", detail: `set by ${req.session.username} via admin`, response_ms: null };
  serverStatus[def.id] = { ...(serverStatus[def.id] || {}), overall: status, checks: [result], lastChecked: new Date().toISOString() };
  await recordHistory(def, [result], status).catch(() => {});
  broadcastToSseClients();
  addAuditLog({ userId: req.session.userId, username: req.session.username, action:"server.status", resourceType:"server", resourceId: def.id, resourceName: def.name, detail: status, ip: req.ip });
  res.json({ ok: true });
});

// -- User Management (admin only) ----------------------------------------------
// Helper: get the set of group IDs a user is allowed to view.
// Returns null for admins (= unrestricted), an empty array if no grants, otherwise an array of ids.
async function getUserAllowedGroupIds(userId, role) {
  if (role === "admin") return null;
  const [rows] = await db.query("SELECT group_id FROM status_user_groups WHERE user_id=?", [userId]);
  return rows.map(r => r.group_id);
}

// Reconcile the group assignments a viewer is allowed to edit without dropping
// assignments they cannot see.  Integration credentials are shared by every
// mapped dashboard, so silently replacing the complete map with the viewer's
// visible subset would affect resources outside their scope.
function reconcileViewerManagedGroupIds(existingGroupIds, submittedGroupIds, allowedGroupIds, requireAccessibleGroup) {
  const existing = Array.from(new Set((existingGroupIds || []).map(Number).filter(Number.isInteger)));
  const allowed = Array.from(new Set((allowedGroupIds || []).map(Number).filter(Number.isInteger)));

  // An omitted field means "leave mappings unchanged".
  if (submittedGroupIds === undefined) return { ok:true, groupIds:existing };
  if (!Array.isArray(submittedGroupIds)) {
    return { ok:false, status:400, error:"group_ids must be an array" };
  }

  const submitted = [];
  for (const rawId of submittedGroupIds) {
    const groupId = Number(rawId);
    if (!Number.isInteger(groupId) || groupId <= 0) {
      return { ok:false, status:400, error:"group_ids must contain positive integers" };
    }
    if (!submitted.includes(groupId)) submitted.push(groupId);
  }

  const allowedSet = new Set(allowed);
  if (submitted.some(groupId => !allowedSet.has(groupId))) {
    return { ok:false, status:403, error:"You don't have access to one or more of those groups" };
  }
  if (requireAccessibleGroup && submitted.length === 0) {
    return { ok:false, status:400, error:"Must keep at least one of your allowed groups" };
  }

  const inaccessible = existing.filter(groupId => !allowedSet.has(groupId));
  return { ok:true, groupIds:Array.from(new Set([...submitted, ...inaccessible])) };
}

function viewerHasInaccessibleGroupMappings(existingGroupIds, allowedGroupIds) {
  const allowed = new Set((allowedGroupIds || []).map(Number));
  return (existingGroupIds || []).some(groupId => !allowed.has(Number(groupId)));
}

function scopeGroupMappingsForViewer(existingGroupIds, allowedGroupIds) {
  const existing = Array.from(new Set((existingGroupIds || []).map(Number).filter(Number.isInteger)));
  const allowed = new Set((allowedGroupIds || []).map(Number));
  return {
    groupIds: existing.filter(groupId => allowed.has(groupId)),
    sharedOutsideScope: existing.some(groupId => !allowed.has(groupId))
  };
}

// -- Settings (SMTP, etc.) ---------------------------------------------------
app.get("/api/admin/settings/smtp", requireAdmin, async (req, res) => {
  try {
    res.json({
      host:   smtpConfig.host,
      port:   smtpConfig.port,
      user:   smtpConfig.user,
      pass:   smtpConfig.pass ? "********" : "",  // never expose actual password
      from:   smtpConfig.from,
      secure: smtpConfig.secure,
      configured: !!smtpTransport
    });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.post("/api/admin/settings/smtp", requireAdmin, async (req, res) => {
  const { host, port, user, pass, from, secure } = req.body;
  try {
    const newPort = parseInt(port) || 587;
    const newSecure = !!secure;
    // Only update password if a real value (not the masked placeholder) was sent
    const finalPass = (pass && pass !== "********") ? pass : smtpConfig.pass;
    const settings = [
      ["smtp_host", host || ""],
      ["smtp_port", String(newPort)],
      ["smtp_user", user || ""],
      ["smtp_pass", finalPass || ""],
      ["smtp_from", from || ""],
      ["smtp_secure", newSecure ? "true" : "false"]
    ];
    for (const [k, v] of settings) {
      await db.query("INSERT INTO status_settings (key_name, value) VALUES (?, ?) ON DUPLICATE KEY UPDATE value=VALUES(value)", [k, v]);
    }
    smtpConfig = { host: host || "", port: newPort, user: user || "", pass: finalPass || "", from: from || "", secure: newSecure };
    rebuildSmtpTransport();
    addLog({ level:"info", server:"admin", message:`SMTP settings updated by ${req.session.username}` });
    res.json({ ok:true, configured: !!smtpTransport });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Public — login page reads this to know whether to render the Turnstile widget.
// Only exposes the site key (safe for client-side); never the secret.
app.get("/api/turnstile-config", (req, res) => {
  res.json({
    enabled:  !!(turnstileConfig.enabled && turnstileConfig.site_key),
    site_key: turnstileConfig.enabled ? (turnstileConfig.site_key || "") : ""
  });
});

app.get("/api/admin/settings/turnstile", requireAdmin, async (req, res) => {
  res.json({
    enabled:    turnstileConfig.enabled,
    site_key:   turnstileConfig.site_key,
    secret_key: turnstileConfig.secret_key ? "********" : ""
  });
});

app.post("/api/admin/settings/turnstile", requireAdmin, async (req, res) => {
  const { enabled, site_key, secret_key } = req.body;
  try {
    const newEnabled  = !!enabled;
    const newSiteKey  = (site_key || "").trim();
    const finalSecret = (secret_key && secret_key !== "********") ? secret_key.trim() : turnstileConfig.secret_key;
    if (newEnabled && (!newSiteKey || !finalSecret)) {
      return res.status(400).json({ error: "Site Key and Secret Key are both required to enable Turnstile" });
    }
    const settings = [
      ["turnstile_enabled",    newEnabled ? "true" : "false"],
      ["turnstile_site_key",   newSiteKey],
      ["turnstile_secret_key", finalSecret || ""]
    ];
    for (const [k, v] of settings) {
      await db.query("INSERT INTO status_settings (key_name, value) VALUES (?, ?) ON DUPLICATE KEY UPDATE value=VALUES(value)", [k, v]);
    }
    turnstileConfig = { enabled: newEnabled, site_key: newSiteKey, secret_key: finalSecret || "" };
    addLog({ level:"info", server:"admin", message:`Turnstile ${newEnabled ? "enabled" : "disabled"} by ${req.session.username}` });
    res.json({ ok: true, enabled: turnstileConfig.enabled });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.get("/api/admin/settings/google-oauth", requireAdmin, async (req, res) => {
  res.json({
    enabled:       googleOAuthConfig.enabled,
    client_id:     googleOAuthConfig.client_id,
    client_secret: googleOAuthConfig.client_secret ? "********" : "",
    callback_url:  GOOGLE_CALLBACK_URL
  });
});

app.post("/api/admin/settings/google-oauth", requireAdmin, async (req, res) => {
  const { enabled, client_id, client_secret } = req.body;
  try {
    const newEnabled  = !!enabled;
    const newClientId = (client_id || "").trim();
    const finalSecret = (client_secret && client_secret !== "********") ? client_secret.trim() : googleOAuthConfig.client_secret;
    if (newEnabled && (!newClientId || !finalSecret)) {
      return res.status(400).json({ error: "Client ID and Client Secret are both required to enable Google OAuth" });
    }
    const settings = [
      ["google_oauth_enabled",       newEnabled ? "true" : "false"],
      ["google_oauth_client_id",     newClientId],
      ["google_oauth_client_secret", finalSecret || ""]
    ];
    for (const [k, v] of settings) {
      await db.query("INSERT INTO status_settings (key_name, value) VALUES (?, ?) ON DUPLICATE KEY UPDATE value=VALUES(value)", [k, v]);
    }
    googleOAuthConfig = { enabled: newEnabled, client_id: newClientId, client_secret: finalSecret || "" };
    rebuildGoogleOAuthClient();
    addLog({ level:"info", server:"admin", message:`Google OAuth ${newEnabled ? "enabled" : "disabled"} by ${req.session.username}` });
    res.json({ ok: true, enabled: newEnabled });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Mapbox token — admin reads masked value, writes plain; only conditionally
// overwrites when the posted value is not the mask.
app.get("/api/admin/settings/mapbox", requireAdmin, async (req, res) => {
  res.json({ token: mapboxConfig.token ? "********" : "" });
});

app.post("/api/admin/settings/mapbox", requireAdmin, async (req, res) => {
  const { token } = req.body;
  try {
    const finalToken = (token && token !== "********") ? String(token).trim() : mapboxConfig.token;
    await db.query(
      "INSERT INTO status_settings (key_name, value) VALUES (?, ?) ON DUPLICATE KEY UPDATE value=VALUES(value)",
      ["mapbox_token", finalToken || ""]
    );
    mapboxConfig = { token: finalToken || "" };
    addLog({ level:"info", server:"admin", message:`Mapbox token ${finalToken ? "updated" : "cleared"} by ${req.session.username}` });
    res.json({ ok: true, configured: !!mapboxConfig.token });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Authenticated-only token fetch for the map tile layer. Viewers + admins may
// read it; anonymous visitors on /dashboard/<slug> get 401 and fall back to OSM.
app.get("/api/mapbox-token", requireAuth, (req, res) => {
  res.json({ token: mapboxConfig.token || "" });
});

// -- Weekly uptime report settings + actions ---------------------------------
app.get("/api/admin/settings/weekly-report", requireAdmin, (req, res) => {
  res.json({
    enabled:    weeklyReportConfig.enabled,
    recipients: weeklyReportConfig.recipients.join(", "),
    lastSentAt: weeklyReportConfig.lastSentAt,
    smtpConfigured: !!smtpTransport
  });
});

app.post("/api/admin/settings/weekly-report", requireAdmin, async (req, res) => {
  const { enabled, recipients } = req.body;
  try {
    const newEnabled = !!enabled;
    const parsed = String(recipients || "")
      .split(/[\s,;]+/)
      .map(s => s.trim())
      .filter(Boolean);
    const invalid = parsed.filter(e => !isValidEmail(e));
    if (invalid.length) return res.status(400).json({ error: `Invalid email(s): ${invalid.join(", ")}` });
    if (newEnabled && !parsed.length) return res.status(400).json({ error: "At least one recipient is required to enable the weekly report" });
    const settings = [
      ["weekly_report_enabled",    newEnabled ? "true" : "false"],
      ["weekly_report_recipients", parsed.join(",")]
    ];
    for (const [k, v] of settings) {
      await db.query("INSERT INTO status_settings (key_name, value) VALUES (?, ?) ON DUPLICATE KEY UPDATE value=VALUES(value)", [k, v]);
    }
    weeklyReportConfig.enabled    = newEnabled;
    weeklyReportConfig.recipients = parsed;
    addLog({ level:"info", server:"admin", message:`Weekly report ${newEnabled ? "enabled" : "disabled"} by ${req.session.username}` });
    res.json({ ok: true, enabled: newEnabled, recipients: parsed.length });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Manually trigger a send now — admin's own recipients or an ad-hoc "to" address.
app.post("/api/admin/settings/weekly-report/send", requireAdmin, async (req, res) => {
  if (!smtpTransport) return res.status(400).json({ error: "SMTP not configured — set it up first" });
  try {
    const ad = String(req.body && req.body.to || "").split(/[\s,;]+/).map(s => s.trim()).filter(Boolean);
    const invalid = ad.filter(e => !isValidEmail(e));
    if (invalid.length) return res.status(400).json({ error: `Invalid email(s): ${invalid.join(", ")}` });
    const result = await sendWeeklyReport(ad.length ? ad : null);
    addLog({ level:"info", server:"admin", message:`Weekly report sent manually by ${req.session.username} to ${result.recipients} recipient(s)` });
    res.json({ ok: true, ...result });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Geocoding proxy — tries Nominatim first, falls back to Photon if no results.
// Admin-only; used by the server edit form to resolve an address to lat/lng.
app.get("/api/admin/geocode", requireAuth, geocodeLimiter, async (req, res) => {
  const q = (req.query.q || "").trim();
  if (!q) return res.status(400).json({ error: "Missing query" });
  const headers = {
    "User-Agent": "status-server/1.0 (self-hosted monitoring; admin geocode)",
    "Accept-Language": "en"
  };
  try {
    // 1) Try Nominatim
    const nr = await fetch(`https://nominatim.openstreetmap.org/search?format=json&limit=3&addressdetails=1&q=${encodeURIComponent(q)}`, { headers });
    if (nr.ok) {
      const nd = await nr.json();
      if (nd.length) return res.json(nd);
    }
    // 2) Fall back to Photon (different OSM dataset, better address coverage)
    const pr = await fetch(`https://photon.komoot.io/api/?q=${encodeURIComponent(q)}&limit=3`, { headers });
    if (!pr.ok) return res.json([]);
    const pd = await pr.json();
    if (!pd.features || !pd.features.length) return res.json([]);
    // Normalize Photon features to Nominatim-style {lat, lon, display_name}
    const normalized = pd.features.map(f => {
      const p = f.properties || {};
      const [lon, lat] = f.geometry.coordinates;
      const parts = [
        p.housenumber && p.street ? `${p.housenumber} ${p.street}` : (p.street || p.name || ""),
        p.locality || p.city || p.town || p.village || "",
        p.state || "",
        p.postcode || "",
        p.country || ""
      ].filter(Boolean);
      return { lat: String(lat), lon: String(lon), display_name: parts.join(", ") };
    });
    res.json(normalized);
  } catch(e) {
    res.status(502).json({ error: e.message });
  }
});

app.post("/api/admin/settings/smtp/test", requireAdmin, async (req, res) => {
  const { to } = req.body;
  if (!to) return res.status(400).json({ error: "Recipient email required" });
  if (!smtpTransport) return res.status(400).json({ error: "SMTP not configured — save your settings first" });
  try {
    await smtpTransport.sendMail({
      from: smtpConfig.from || smtpConfig.user || "monitor@example.com",
      to,
      subject: "🧪 Applegate Monitor — SMTP Test",
      text: "This is a test email from Applegate Monitor. If you received this, your SMTP settings are working correctly!",
      html: `<div style="font-family:sans-serif;padding:24px;background:#0d1117;color:#c9d1d9;border-radius:12px;max-width:480px;margin:0 auto"><h2 style="color:#10e88a;margin:0 0 12px">✅ SMTP Test Successful</h2><p>Your Applegate Monitor SMTP settings are working correctly. You'll now receive email alerts when servers go down.</p></div>`
    });
    addLog({ level:"info", server:"admin", message:`SMTP test email sent to ${to} by ${req.session.username}` });
    res.json({ ok: true });
  } catch(e) {
    addLog({ level:"warn", server:"admin", message:`SMTP test failed: ${e.message}` });
    res.status(500).json({ error: e.message });
  }
});

app.get("/api/admin/settings/alert-quiet-hours", requireAdmin, (req, res) => {
  res.json({ start: alertQuietStart, end: alertQuietEnd });
});

app.post("/api/admin/settings/alert-quiet-hours", requireAdmin, async (req, res) => {
  const start = parseInt(req.body.start);
  const end   = parseInt(req.body.end);
  const disabling = req.body.start === "" || req.body.start === null || isNaN(start);
  try {
    if (disabling) {
      await db.query("DELETE FROM status_settings WHERE key_name IN ('alert_quiet_start','alert_quiet_end')");
      alertQuietStart = -1;
      alertQuietEnd   = -1;
    } else {
      if (start < 0 || start > 23 || end < 0 || end > 23) return res.status(400).json({ error:"Hours must be 0–23" });
      await db.query(
        "INSERT INTO status_settings (key_name, value) VALUES ('alert_quiet_start',?),('alert_quiet_end',?) ON DUPLICATE KEY UPDATE value=VALUES(value)",
        [String(start), String(end)]
      );
      alertQuietStart = start;
      alertQuietEnd   = end;
    }
    res.json({ ok: true, start: alertQuietStart, end: alertQuietEnd });
  } catch(e) {
    res.status(500).json({ error: e.message });
  }
});

app.get("/api/admin/users", requireAdmin, async (req, res) => {
  const [users] = await db.query("SELECT id, username, role, first_name, last_name, email, created_at FROM status_users ORDER BY created_at");
  // Pull all user→group mappings in one query and bucket them
  const [maps] = await db.query("SELECT user_id, group_id FROM status_user_groups");
  const byUser = {};
  maps.forEach(m => { (byUser[m.user_id] ||= []).push(m.group_id); });
  res.json(users.map(u => ({ ...u, allowed_group_ids: byUser[u.id] || [] })));
});

// Replace a user's group grants with the given list. Used by both POST and PUT.
async function setUserGroupGrants(userId, groupIds) {
  await db.query("DELETE FROM status_user_groups WHERE user_id=?", [userId]);
  if (Array.isArray(groupIds) && groupIds.length) {
    const values = groupIds.map(gid => [userId, parseInt(gid)]).filter(([, g]) => Number.isFinite(g));
    if (values.length) {
      await db.query("INSERT INTO status_user_groups (user_id, group_id) VALUES ?", [values]);
    }
  }
}

app.post("/api/admin/users", requireAdmin, async (req, res) => {
  const { username, password, role, allowed_group_ids, first_name, last_name, email } = req.body;
  if (!username || !password) return res.status(400).json({ error:"Username and password required" });
  if (!["admin","manager","viewer"].includes(role)) return res.status(400).json({ error:"Role must be admin, manager or viewer" });
  if (password.length < 8) return res.status(400).json({ error:"Password must be at least 8 characters" });
  if (email && !isValidEmail(email)) return res.status(400).json({ error:"Invalid email address" });
  try {
    const hash = await bcrypt.hash(password, 10);
    const [result] = await db.query(
      "INSERT INTO status_users (username, password_hash, role, first_name, last_name, email) VALUES (?,?,?,?,?,?)",
      [username, hash, role, first_name?.trim()||null, last_name?.trim()||null, email?.trim()||null]
    );
    // Only viewers get explicit group grants — admins see everything anyway
    if (role !== "admin" && Array.isArray(allowed_group_ids)) {
      await setUserGroupGrants(result.insertId, allowed_group_ids);
    }
    addLog({ level:"info", server:"admin", message:`Created user: ${username} (${role})` });
    addAuditLog({ userId: req.session.userId, username: req.session.username, action:"user.create", resourceType:"user", resourceId: result.insertId, resourceName: username, detail: role, ip: req.ip });
    res.json({ ok:true });
  } catch(err) {
    if (err.code === "ER_DUP_ENTRY") return res.status(409).json({ error:"Username already exists" });
    res.status(500).json({ error:err.message });
  }
});

app.put("/api/admin/users/:id", requireAdmin, async (req, res) => {
  const { username, role, password, allowed_group_ids, first_name, last_name, email } = req.body;
  if (!username) return res.status(400).json({ error:"Username required" });
  if (!["admin","manager","viewer"].includes(role)) return res.status(400).json({ error:"Invalid role" });
  if (email && !isValidEmail(email)) return res.status(400).json({ error:"Invalid email address" });
  // Prevent removing admin role from yourself
  if (parseInt(req.params.id) === req.session.userId && role !== "admin") {
    return res.status(400).json({ error:"Cannot remove admin role from your own account" });
  }
  const fn = first_name?.trim()||null, ln = last_name?.trim()||null, em = email?.trim()||null;
  try {
    if (password) {
      if (password.length < 8) return res.status(400).json({ error:"Password must be at least 8 characters" });
      const hash = await bcrypt.hash(password, 10);
      await db.query("UPDATE status_users SET username=?, role=?, password_hash=?, first_name=?, last_name=?, email=? WHERE id=?", [username, role, hash, fn, ln, em, req.params.id]);
      // A password reset revokes the user's sessions; an admin resetting their
      // own password keeps the session they are using.
      if (parseInt(req.params.id) === req.session.userId) req.session.pwv = passwordFingerprint(hash);
    } else {
      await db.query("UPDATE status_users SET username=?, role=?, first_name=?, last_name=?, email=? WHERE id=?", [username, role, fn, ln, em, req.params.id]);
    }
    // Role/username/password changes apply to the user's sessions on their next request.
    invalidateSessionUser(req.params.id);
    // Only viewers can have explicit group restrictions; admins always see all
    if (role !== "admin" && Array.isArray(allowed_group_ids)) {
      await setUserGroupGrants(parseInt(req.params.id), allowed_group_ids);
    } else if (role === "admin") {
      // Promoting a user to admin clears any prior viewer restrictions
      await db.query("DELETE FROM status_user_groups WHERE user_id=?", [req.params.id]);
    }
    addLog({ level:"info", server:"admin", message:`Updated user: ${username} (${role})` });
    addAuditLog({ userId: req.session.userId, username: req.session.username, action:"user.update", resourceType:"user", resourceId: req.params.id, resourceName: username, detail: role, ip: req.ip });
    res.json({ ok:true });
  } catch(err) {
    if (err.code === "ER_DUP_ENTRY") return res.status(409).json({ error:"Username already exists" });
    res.status(500).json({ error:err.message });
  }
});

app.delete("/api/admin/users/:id", requireAdmin, async (req, res) => {
  if (parseInt(req.params.id) === req.session.userId) {
    return res.status(400).json({ error:"Cannot delete your own account" });
  }
  try {
    const [rows] = await db.query("SELECT username FROM status_users WHERE id=?", [req.params.id]);
    if (!rows.length) return res.status(404).json({ error:"User not found" });
    // Ensure at least one admin remains
    const [admins] = await db.query("SELECT COUNT(*) as cnt FROM status_users WHERE role='admin'");
    const [targetRole] = await db.query("SELECT role FROM status_users WHERE id=?", [req.params.id]);
    if (targetRole[0].role === "admin" && admins[0].cnt <= 1) {
      return res.status(400).json({ error:"Cannot delete the last admin account" });
    }
    await db.query("DELETE FROM status_user_groups WHERE user_id=?", [req.params.id]);
    await db.query("DELETE FROM status_users WHERE id=?", [req.params.id]);
    invalidateSessionUser(req.params.id);  // their sessions are logged out on the next request
    addLog({ level:"warn", server:"admin", message:`Deleted user: ${rows[0].username}` });
    addAuditLog({ userId: req.session.userId, username: req.session.username, action:"user.delete", resourceType:"user", resourceId: req.params.id, resourceName: rows[0].username, ip: req.ip });
    res.json({ ok:true });
  } catch(err) {
    res.status(500).json({ error:err.message });
  }
});

// -- User Invite Tokens (admin only) -------------------------------------------
// Admin generates a one-time link; recipient fills in username + password to claim it.

const { randomBytes } = require("node:crypto");

function generateInviteToken() { return randomBytes(32).toString("hex"); }
// Tokens are always 32 random bytes hex-encoded; anything else is rejected
// before it reaches the database.
const INVITE_TOKEN_RE = /^[a-f0-9]{64}$/;
function isValidInviteToken(token) { return typeof token === "string" && INVITE_TOKEN_RE.test(token); }

app.get("/api/admin/invites", requireAdmin, async (req, res) => {
  try {
    const [rows] = await db.query(
      `SELECT i.id, i.token, i.role, i.note, i.created_at, i.expires_at, i.used_at,
              u.username AS created_by_name, uu.username AS used_by_name
       FROM status_invite_tokens i
       LEFT JOIN status_users u  ON u.id = i.created_by
       LEFT JOIN status_users uu ON uu.id = i.used_by
       ORDER BY i.created_at DESC LIMIT 100`
    );
    res.json(rows.map(r => ({
      id: r.id, role: r.role, note: r.note || "",
      created_at: r.created_at, expires_at: r.expires_at,
      used_at: r.used_at || null, used_by: r.used_by_name || null,
      created_by: r.created_by_name || "System",
      expired: new Date(r.expires_at) < new Date(),
      token_prefix: r.token.slice(0, 8) + "…"
    })));
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.post("/api/admin/invites", requireAdmin, async (req, res) => {
  const role = req.body.role === "manager" ? "manager" : "viewer";
  const note = String(req.body.note || "").slice(0, 200).trim();
  const ttlH = Math.max(1, Math.min(168, parseInt(req.body.ttl_hours) || 24));
  const token = generateInviteToken();
  try {
    await db.query(
      "INSERT INTO status_invite_tokens (token, role, note, created_by, expires_at) VALUES (?,?,?,?,DATE_ADD(NOW(), INTERVAL ? HOUR))",
      [token, role, note || null, req.session.userId, ttlH]
    );
    addAuditLog({ userId: req.session.userId, username: req.session.username, action:"invite.create", resourceType:"invite", detail: role, ip: req.ip });
    const baseUrl = process.env.EXTERNAL_URL || `http://localhost:${PORT}`;
    res.json({ ok: true, url: `${baseUrl}/invite/${token}`, token_prefix: token.slice(0, 8) + "…", role, ttl_hours: ttlH });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.delete("/api/admin/invites/:id", requireAdmin, async (req, res) => {
  try {
    await db.query("DELETE FROM status_invite_tokens WHERE id=? AND used_at IS NULL", [req.params.id]);
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Public invite claim endpoints
app.get("/api/invite/:token", async (req, res) => {
  if (!isValidInviteToken(req.params.token)) return res.status(404).json({ error: "Invite not found or already used" });
  try {
    const [rows] = await db.query(
      "SELECT role, note, expires_at, used_at FROM status_invite_tokens WHERE token=?",
      [req.params.token]
    );
    if (!rows.length) return res.status(404).json({ error: "Invite not found or already used" });
    const inv = rows[0];
    if (inv.used_at) return res.status(410).json({ error: "This invite has already been used" });
    if (new Date(inv.expires_at) < new Date()) return res.status(410).json({ error: "This invite has expired" });
    res.json({ role: inv.role, note: inv.note || "" });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Claim an invite. The invite-claim page posts to the fixed /api/invite/claim
// URL with the token in the JSON body so the browser never builds a request URL
// from a page-supplied value (CodeQL js/request-forgery). The legacy
// /api/invite/:token/claim form is kept for any already-open invite pages.
app.post("/api/invite/claim", (req, res) => claimInvite(req.body && req.body.token, req, res));
app.post("/api/invite/:token/claim", (req, res) => claimInvite(req.params.token, req, res));
async function claimInvite(token, req, res) {
  const { username, password } = req.body;
  if (!isValidInviteToken(token)) return res.status(410).json({ error: "Invite not found or already used" });
  if (!username || !password) return res.status(400).json({ error: "Username and password are required" });
  if (password.length < 8) return res.status(400).json({ error: "Password must be at least 8 characters" });
  if (!/^[a-zA-Z0-9_.\-@]{3,50}$/.test(username)) return res.status(400).json({ error: "Username: 3–50 chars, letters/digits/._-@ only" });
  try {
    const [rows] = await db.query(
      "SELECT id, role, expires_at, used_at FROM status_invite_tokens WHERE token=?",
      [token]
    );
    if (!rows.length || rows[0].used_at) return res.status(410).json({ error: "Invite not found or already used" });
    if (new Date(rows[0].expires_at) < new Date()) return res.status(410).json({ error: "Invite has expired" });
    const inv = rows[0];
    const [existing] = await db.query("SELECT id FROM status_users WHERE username=?", [username]);
    if (existing.length) return res.status(409).json({ error: "Username already taken" });
    const hash = await bcrypt.hash(password, 10);
    const [result] = await db.query(
      "INSERT INTO status_users (username, password_hash, role) VALUES (?,?,?)",
      [username, hash, inv.role]
    );
    await db.query(
      "UPDATE status_invite_tokens SET used_at=NOW(), used_by=? WHERE id=?",
      [result.insertId, inv.id]
    );
    addAuditLog({ action:"user.create", resourceType:"user", resourceId: result.insertId, resourceName: username, detail: `via invite / ${inv.role}`, ip: req.ip });
    res.json({ ok: true, role: inv.role });
  } catch(e) { res.status(500).json({ error: e.message }); }
}

// -- Webhook Management (admin only) -------------------------------------------
// Helper: viewer can manage a webhook iff its group_id is in their allowed list.
async function userCanManageWebhook(req, hookGroupId) {
  if (req.session.role === "admin") return true;
  if (!hookGroupId) return false;     // global webhooks are admin-only
  const allowed = await getUserAllowedGroupIds(req.session.userId, req.session.role);
  return Array.isArray(allowed) && allowed.includes(parseInt(hookGroupId));
}

app.get("/api/admin/webhooks", requireAuth, async (req, res) => {
  try {
    const [rows] = await db.query("SELECT * FROM status_webhooks ORDER BY created_at");
    const allowed = await getUserAllowedGroupIds(req.session.userId, req.session.role);
    const filtered = (allowed === null) ? rows : rows.filter(r => r.group_id && allowed.includes(r.group_id));
    res.json(filtered);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.post("/api/admin/webhooks", requireAuth, async (req, res) => {
  const { name, url, enabled, fire_on_down, fire_on_recovery, format, group_id } = req.body;
  if (!name || !url) return res.status(400).json({ error:"Name and URL required" });
  const isEmail = isValidEmail(url);
  if (!isEmail && !/^https?:\/\//i.test(url)) return res.status(400).json({ error:"URL must start with http:// or https:// (or be an email address)" });
  const fmt = ["auto","generic","discord","slack","email","teams","telegram","pushover","ntfy"].includes(format) ? format : "auto";
  // Viewers must scope the webhook to one of their allowed groups; admin can omit (= global)
  let groupIdToStore = null;
  if (req.session.role !== "admin") {
    if (!group_id) return res.status(400).json({ error: "Must assign a group (viewers cannot create global webhooks)" });
    const allowed = await getUserAllowedGroupIds(req.session.userId, req.session.role);
    if (!Array.isArray(allowed) || !allowed.includes(parseInt(group_id))) {
      return res.status(403).json({ error: "You don't have access to that group" });
    }
    groupIdToStore = parseInt(group_id);
  } else if (group_id) {
    groupIdToStore = parseInt(group_id);
  }
  try {
    const [r] = await db.query(
      "INSERT INTO status_webhooks (name, url, enabled, fire_on_down, fire_on_recovery, format, group_id) VALUES (?,?,?,?,?,?,?)",
      [name, url, enabled ? 1 : 0, fire_on_down ? 1 : 0, fire_on_recovery ? 1 : 0, fmt, groupIdToStore]
    );
    addLog({ level:"info", server:"admin", message:`Added webhook: ${name} by ${req.session.username}` });
    res.json({ ok:true, id: r.insertId });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.put("/api/admin/webhooks/:id", requireAuth, async (req, res) => {
  const { name, url, enabled, fire_on_down, fire_on_recovery, format, group_id } = req.body;
  if (!name || !url) return res.status(400).json({ error:"Name and URL required" });
  const isEmail = isValidEmail(url);
  if (!isEmail && !/^https?:\/\//i.test(url)) return res.status(400).json({ error:"URL must start with http:// or https:// (or be an email address)" });
  const fmt = ["auto","generic","discord","slack","email","teams","telegram","pushover","ntfy"].includes(format) ? format : "auto";
  try {
    const [existing] = await db.query("SELECT group_id FROM status_webhooks WHERE id=?", [req.params.id]);
    if (!existing.length) return res.status(404).json({ error:"Webhook not found" });
    if (!(await userCanManageWebhook(req, existing[0].group_id))) {
      return res.status(403).json({ error:"You don't have access to this webhook" });
    }
    // Determine target group_id (viewers can only move within their groups; admins unrestricted)
    let newGroupId = existing[0].group_id;
    if (req.session.role === "admin") {
      newGroupId = group_id ? parseInt(group_id) : null;
    } else if (group_id !== undefined) {
      if (!group_id) return res.status(400).json({ error:"Cannot remove group ownership as a viewer" });
      const allowed = await getUserAllowedGroupIds(req.session.userId, req.session.role);
      if (!Array.isArray(allowed) || !allowed.includes(parseInt(group_id))) {
        return res.status(403).json({ error:"Webhook must remain in one of your allowed groups" });
      }
      newGroupId = parseInt(group_id);
    }
    const [r] = await db.query(
      "UPDATE status_webhooks SET name=?, url=?, enabled=?, fire_on_down=?, fire_on_recovery=?, format=?, group_id=? WHERE id=?",
      [name, url, enabled ? 1 : 0, fire_on_down ? 1 : 0, fire_on_recovery ? 1 : 0, fmt, newGroupId, req.params.id]
    );
    if (r.affectedRows === 0) return res.status(404).json({ error:"Webhook not found" });
    addLog({ level:"info", server:"admin", message:`Updated webhook: ${name} by ${req.session.username}` });
    res.json({ ok:true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.delete("/api/admin/webhooks/:id", requireAuth, async (req, res) => {
  try {
    const [rows] = await db.query("SELECT name, group_id FROM status_webhooks WHERE id=?", [req.params.id]);
    if (!rows.length) return res.status(404).json({ error:"Webhook not found" });
    if (!(await userCanManageWebhook(req, rows[0].group_id))) {
      return res.status(403).json({ error:"You don't have access to this webhook" });
    }
    await db.query("DELETE FROM status_webhooks WHERE id=?", [req.params.id]);
    addLog({ level:"warn", server:"admin", message:`Removed webhook: ${rows[0].name} by ${req.session.username}` });
    res.json({ ok:true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.post("/api/admin/webhooks/:id/test", requireAuth, outboundLimiter, async (req, res) => {
  try {
    const [rows] = await db.query("SELECT * FROM status_webhooks WHERE id=?", [req.params.id]);
    if (!rows.length) return res.status(404).json({ error:"Webhook not found" });
    if (!(await userCanManageWebhook(req, rows[0].group_id))) {
      return res.status(403).json({ error:"You don't have access to this webhook" });
    }
    const h = rows[0];
    // Resolve dashboard link: use custom_domain if set, otherwise EXTERNAL_URL + slug
    let dashboardUrl = null;
    if (h.group_id) {
      try {
        const [slugRows] = await db.query("SELECT slug, custom_domain FROM status_groups WHERE id=?", [h.group_id]);
        if (slugRows.length && slugRows[0].custom_domain) {
          dashboardUrl = `https://${slugRows[0].custom_domain}`;
        } else if (slugRows.length && EXTERNAL_URL) {
          dashboardUrl = `${EXTERNAL_URL}/dashboard/${slugRows[0].slug}`;
        }
      } catch(e) { /* proceed without link */ }
    }
    const fmt = h.format === "auto" ? detectFormat(h.url) : h.format;
    const body = buildWebhookPayload(fmt, {
      server:   "Test Server",
      host:     "127.0.0.1",
      status:   "test",
      previous: "test",
      cause:    "This is a test event from Status Monitor — no actual issue detected",
      time:     new Date().toISOString(),
      isRecovery: false,
      isTest:   true,
      dashboardUrl,
      webhookName: h.name,
      hookUrl: h.url
    });
    try {
      if (body._email) {
        await sendEmailAlert(h.url, body);
        addLog({ level:"info", server:"webhook", message:`Test email sent for "${h.name}" to ${h.url}` });
        res.json({ ok:true, status: 200, format: fmt });
      } else {
        const result = await postWebhook(h.url, body);
        addLog({ level:"info", server:"webhook", message:`Test sent for "${h.name}" (HTTP ${result.status})` });
        res.json({ ok:true, status: result.status, format: fmt });
      }
    } catch(e) {
      addLog({ level:"warn", server:"webhook", message:`Test failed for "${h.name}": ${e.message}` });
      res.status(502).json({ error: e.message });
    }
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// -- Groups (Dashboards) admin -------------------------------------------------
function slugify(s) {
  return String(s||"").toLowerCase().trim()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 64);
}

// Viewers need to see their allowed groups so the server form's group picker can populate.
// Server counts and server_ids come from the many-to-many map table.
app.get("/api/admin/groups", requireAuth, async (req, res) => {
  try {
    const [allGroups] = await db.query("SELECT * FROM status_groups ORDER BY created_at");
    const [counts]    = await db.query("SELECT group_id, COUNT(*) AS cnt FROM status_server_group_map GROUP BY group_id");
    const cmap = Object.fromEntries(counts.map(c => [c.group_id, c.cnt]));
    const [assigns] = await db.query("SELECT server_id, group_id FROM status_server_group_map");
    const idsByGroup = {};
    assigns.forEach(a => { (idsByGroup[a.group_id] ||= []).push(a.server_id); });
    // Filter to viewer's allowed groups (admin = unrestricted)
    const allowed = await getUserAllowedGroupIds(req.session.userId, req.session.role);
    const visible = (allowed === null) ? allGroups : allGroups.filter(g => allowed.includes(g.id));
    res.json(visible.map(g => ({ ...g, server_count: cmap[g.id] || 0, server_ids: idsByGroup[g.id] || [] })));
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Validate a group logo: a base64 data URL of a raster image, or an https URL.
// The whole value is matched, so it cannot carry quotes or angle brackets into
// the <img src> and SVG href it is written to (the old check only tested the
// prefix). image/svg+xml is refused: SVG is an active format (script, event
// handlers, external references) that is inert only while a browser treats it
// as an image, and the admin UI's file picker never produces it. SVG logos
// stored earlier still render in <img>; they must be replaced on the next edit.
const LOGO_DATA_URL  = /^data:image\/(?:png|jpe?g|gif|webp);base64,[A-Za-z0-9+/]+={0,2}$/i;
const LOGO_HTTPS_URL = /^https:\/\/[A-Za-z0-9\-._~:/?#[\]@!$&'()*+,;=%]+$/;
function validateLogoImage(s) {
  if (!s) return null;
  if (typeof s !== "string") return null;
  let ok = LOGO_DATA_URL.test(s);
  if (!ok && s.length <= 2048 && LOGO_HTTPS_URL.test(s)) {
    try { ok = !!new URL(s).hostname; } catch { ok = false; }
  }
  if (!ok) {
    throw new Error("logo_image must be a base64 data:image/(png|jpeg|gif|webp) URL or an https:// URL");
  }
  if (s.length > 256 * 1024) {
    throw new Error("logo_image too large (max 256 KB; please resize the image)");
  }
  return s;
}

// Validate a hex color string. Accepts "#RGB" or "#RRGGBB", plus "#RRGGBBAA"
// when alpha is allowed. Empty/null returns null.
function cleanHexColor(s, { alpha = false } = {}) {
  if (!s) return null;
  if (typeof s !== "string") return null;
  const trimmed = s.trim();
  if (!trimmed) return null;
  const re = alpha ? /^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/ : /^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/;
  if (!re.test(trimmed)) {
    throw new Error("Color must be a hex value like #ff0000");
  }
  return trimmed;
}

// Validate a custom domain string. Lower-cased, trimmed, basic hostname shape. Empty → null.
function cleanCustomDomain(s) {
  if (!s) return null;
  const v = String(s).trim().toLowerCase();
  if (!v) return null;
  if (!/^[a-z0-9][a-z0-9.-]*[a-z0-9]$/.test(v)) {
    throw new Error("Must be a hostname like status.example.com");
  }
  return v;
}

app.post("/api/admin/groups", requireManager, async (req, res) => {
  const { name, slug, description, logo_text, logo_image, logo_size, accent_color, bg_color, default_theme, custom_domain, server_ids, privacy_text, terms_text } = req.body;
  const public_enabled = req.body.public_enabled ? 1 : 0;
  // Strip every '<' so operator-supplied CSS cannot break out of the inline
  // <style> element. The old filter only removed the literal "</style>", but the
  // HTML tokenizer also closes the element on "</style >", "</style\n>", etc., so
  // "</style ><script>…</script>" slipped through. No valid CSS needs '<'.
  const cleanCustomCss = req.body.custom_css ? String(req.body.custom_css).replace(/</g, "").slice(0, 65535) : null;
  const cleanHeroTitle  = req.body.hero_title  ? String(req.body.hero_title).trim().slice(0, 200)  : null;
  const cleanKickerText = req.body.kicker_text ? String(req.body.kicker_text).trim().slice(0, 100) : null;
  const cleanLayout     = ["minimal","grid"].includes(req.body.layout) ? req.body.layout : "default";
  if (!name) return res.status(400).json({ error: "Name is required" });
  const finalSlug = slugify(slug || name);
  if (!finalSlug) return res.status(400).json({ error: "Slug is required" });
  let cleanLogo, cleanAccent, cleanBg, cleanDomain;
  try { cleanLogo = validateLogoImage(logo_image); }
  catch(e) { return res.status(400).json({ error: e.message }); }
  try { cleanAccent = cleanHexColor(accent_color, { alpha: true }); }
  catch(e) { return res.status(400).json({ error: "Accent color: " + e.message }); }
  try { cleanBg = cleanHexColor(bg_color); }
  catch(e) { return res.status(400).json({ error: "Background color: " + e.message }); }
  try { cleanDomain = cleanCustomDomain(custom_domain); }
  catch(e) { return res.status(400).json({ error: "Custom domain: " + e.message }); }
  const cleanTheme = (default_theme === "light") ? "light" : "dark";
  // Logo size: clamp to a safe display range; fall back to the 42px default.
  const cleanLogoSize = Math.max(20, Math.min(120, parseInt(logo_size) || 42));
  try {
    // A new page can be public, so a manager may only put their own services on it.
    if (Array.isArray(server_ids) && !(await managesAllServers(req.session, server_ids))) return res.status(403).json({ error: OUTSIDE_PAGES });
    const [result] = await db.query(
      "INSERT INTO status_groups (slug, name, description, logo_text, logo_image, logo_size, accent_color, bg_color, default_theme, custom_domain, privacy_text, terms_text, public_enabled, custom_css, hero_title, kicker_text, layout) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
      [finalSlug, name, description || "", logo_text || "", cleanLogo, cleanLogoSize, cleanAccent || "#2a7fff", cleanBg, cleanTheme, cleanDomain, privacy_text || null, terms_text || null, public_enabled, cleanCustomCss, cleanHeroTitle, cleanKickerText, cleanLayout]
    );
    const newId = result.insertId;
    if (Array.isArray(server_ids) && server_ids.length) {
      // Add each server to this group (many-to-many — does NOT remove them from other groups)
      const rows = server_ids.map(sid => [sid, newId]);
      await db.query("INSERT IGNORE INTO status_server_group_map (server_id, group_id) VALUES ?", [rows]);
      await loadConfig();
    }
    addLog({ level:"info", server:"admin", message:`Group created: ${name} (/${finalSlug})` });
    addAuditLog({ userId: req.session.userId, username: req.session.username, action:"group.create", resourceType:"group", resourceId: newId, resourceName: name, detail: `/${finalSlug}`, ip: req.ip });
    res.json({ ok:true, id: newId, slug: finalSlug });
  } catch(err) {
    if (err.code === "ER_DUP_ENTRY") return res.status(409).json({ error: "Slug already in use" });
    res.status(500).json({ error: err.message });
  }
});

app.put("/api/admin/groups/:id", requireAuth, async (req, res) => {
  const gid = parseInt(req.params.id);
  // Viewers may only edit groups they are assigned to
  if (req.session.role !== "admin") {
    const allowed = await getUserAllowedGroupIds(req.session.userId, req.session.role);
    if (!Array.isArray(allowed) || !allowed.includes(gid))
      return res.status(403).json({ error: "Forbidden – you can only edit your own dashboards" });
  }
  const { name, slug, description, logo_text, logo_image, logo_size, accent_color, bg_color, default_theme, custom_domain, privacy_text, terms_text } = req.body;
  const public_enabled = req.body.public_enabled ? 1 : 0;
  // Strip every '<' so operator-supplied CSS cannot break out of the inline
  // <style> element. The old filter only removed the literal "</style>", but the
  // HTML tokenizer also closes the element on "</style >", "</style\n>", etc., so
  // "</style ><script>…</script>" slipped through. No valid CSS needs '<'.
  const cleanCustomCss = req.body.custom_css ? String(req.body.custom_css).replace(/</g, "").slice(0, 65535) : null;
  const cleanHeroTitle  = req.body.hero_title  ? String(req.body.hero_title).trim().slice(0, 200)  : null;
  const cleanKickerText = req.body.kicker_text ? String(req.body.kicker_text).trim().slice(0, 100) : null;
  const cleanLayout     = ["minimal","grid"].includes(req.body.layout) ? req.body.layout : "default";
  // Only admins may change server assignments
  const server_ids = req.session.role === "admin" ? req.body.server_ids : undefined;
  if (!name) return res.status(400).json({ error: "Name is required" });
  const finalSlug = slugify(slug || name);
  if (!finalSlug) return res.status(400).json({ error: "Slug is required" });
  // Empty string from form means "clear the logo"; null/undefined means "leave alone"
  const isClearing = logo_image === "";
  let cleanLogo = null;
  if (!isClearing) {
    try { cleanLogo = validateLogoImage(logo_image); }
    catch(e) { return res.status(400).json({ error: e.message }); }
  }
  let cleanAccent, cleanBg, cleanDomain;
  try { cleanAccent = cleanHexColor(accent_color, { alpha: true }); }
  catch(e) { return res.status(400).json({ error: "Accent color: " + e.message }); }
  try { cleanBg = cleanHexColor(bg_color); }
  catch(e) { return res.status(400).json({ error: "Background color: " + e.message }); }
  try { cleanDomain = cleanCustomDomain(custom_domain); }
  catch(e) { return res.status(400).json({ error: "Custom domain: " + e.message }); }
  const cleanTheme = (default_theme === "light") ? "light" : "dark";
  const cleanLogoSize = Math.max(20, Math.min(120, parseInt(logo_size) || 42));
  try {
    const [result] = await db.query(
      "UPDATE status_groups SET slug=?, name=?, description=?, logo_text=?, logo_image=?, logo_size=?, accent_color=?, bg_color=?, default_theme=?, custom_domain=?, privacy_text=?, terms_text=?, public_enabled=?, custom_css=?, hero_title=?, kicker_text=?, layout=? WHERE id=?",
      [finalSlug, name, description || "", logo_text || "", cleanLogo, cleanLogoSize, cleanAccent || "#2a7fff", cleanBg, cleanTheme, cleanDomain, privacy_text || null, terms_text || null, public_enabled, cleanCustomCss, cleanHeroTitle, cleanKickerText, cleanLayout, gid]
    );
    if (result.affectedRows === 0) return res.status(404).json({ error: "Group not found" });
    if (Array.isArray(server_ids)) {
      // Replace THIS group's server set — remove any server from this group that's not in the new list,
      // add any new ones. Does NOT affect those servers' membership in OTHER groups.
      await db.query("DELETE FROM status_server_group_map WHERE group_id=?", [gid]);
      if (server_ids.length) {
        const rows = server_ids.map(sid => [sid, gid]);
        await db.query("INSERT INTO status_server_group_map (server_id, group_id) VALUES ?", [rows]);
      }
      await loadConfig();
    }
    addLog({ level:"info", server:"admin", message:`Group updated: ${name} (/${finalSlug})` });
    addAuditLog({ userId: req.session.userId, username: req.session.username, action:"group.update", resourceType:"group", resourceId: gid, resourceName: name, detail: `/${finalSlug}`, ip: req.ip });
    res.json({ ok:true, slug: finalSlug });
  } catch(err) {
    if (err.code === "ER_DUP_ENTRY") return res.status(409).json({ error: "Slug already in use" });
    res.status(500).json({ error: err.message });
  }
});

app.delete("/api/admin/groups/:id", requireAdmin, async (req, res) => {
  const gid = parseInt(req.params.id);
  try {
    const [rows] = await db.query("SELECT name FROM status_groups WHERE id=?", [gid]);
    if (!rows.length) return res.status(404).json({ error: "Group not found" });
    // Remove all server mappings to this group (many-to-many aware)
    await db.query("DELETE FROM status_server_group_map WHERE group_id=?", [gid]);
    await db.query("DELETE FROM status_groups WHERE id=?", [gid]);
    await loadConfig();
    addLog({ level:"warn", server:"admin", message:`Group deleted: ${rows[0].name}` });
    addAuditLog({ userId: req.session.userId, username: req.session.username, action:"group.delete", resourceType:"group", resourceId: gid, resourceName: rows[0].name, ip: req.ip });
    res.json({ ok:true });
  } catch(err) {
    res.status(500).json({ error: err.message });
  }
});

// -- Omada Controllers admin ---------------------------------------------------
// Helper: load group_ids array for a list of controller ids from the map table
async function omadaLoadGroupIds(controllerIds) {
  if (!controllerIds.length) return {};
  const [rows] = await db.query(
    "SELECT controller_id, group_id FROM status_omada_controller_groups WHERE controller_id IN (?)",
    [controllerIds]
  );
  const map = {};
  for (const r of rows) (map[r.controller_id] ||= []).push(r.group_id);
  return map;
}

// Helper: viewers can manage a controller iff any of its group_ids overlap with their allowed list.
async function userCanManageOmadaCtrl(req, ctrlGroupIds) {
  if (req.session.role === "admin") return true;
  if (!Array.isArray(ctrlGroupIds) || !ctrlGroupIds.length) return false;
  const allowed = await getUserAllowedGroupIds(req.session.userId, req.session.role);
  return Array.isArray(allowed) && ctrlGroupIds.some(gid => allowed.includes(gid));
}

// List controllers — admin sees all; viewer sees only those sharing at least one allowed group
app.get("/api/admin/omada-controllers", requireAuth, async (req, res) => {
  try {
    const [rows] = await db.query(
      "SELECT id, name, base_url, client_id, omadac_id, verify_tls, mode, last_error, created_at FROM status_omada_controllers ORDER BY created_at"
    );
    const groupMap = await omadaLoadGroupIds(rows.map(r => r.id));
    const withGroups = rows.map(r => ({ ...r, group_ids: groupMap[r.id] || [] }));
    const allowed = await getUserAllowedGroupIds(req.session.userId, req.session.role);
    const filtered = (allowed === null)
      ? withGroups
      : withGroups
          .filter(r => r.group_ids.some(gid => allowed.includes(gid)))
          .map(r => {
            const scoped = scopeGroupMappingsForViewer(r.group_ids, allowed);
            return { ...r, group_ids:scoped.groupIds, shared_outside_scope:scoped.sharedOutsideScope };
          });
    res.json(filtered);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Create controller — auto-discovers omadacId, tests auth, stores everything
app.post("/api/admin/omada-controllers", requireAuth, outboundLimiter, async (req, res) => {
  const { name, base_url, client_id, client_secret, verify_tls, group_ids } = req.body;
  if (!name || !base_url || !client_id || !client_secret) {
    return res.status(400).json({ error: "name, base_url, client_id and client_secret are required" });
  }
  // Normalize group_ids to a clean int array
  let cleanGroupIds = Array.isArray(group_ids) ? group_ids.map(Number).filter(Boolean) : [];
  // Viewers must scope to at least one of their allowed groups
  if (req.session.role !== "admin") {
    if (!cleanGroupIds.length) return res.status(400).json({ error: "Must assign at least one group" });
    const allowed = await getUserAllowedGroupIds(req.session.userId, req.session.role);
    if (!Array.isArray(allowed) || !cleanGroupIds.every(gid => allowed.includes(gid))) {
      return res.status(403).json({ error: "You don't have access to one or more of those groups" });
    }
  }
  const url = String(base_url).replace(/\/$/, "");
  const vtls = verify_tls !== false;
  try {
    const info = await omadaGetInfo(url, vtls);
    const omadacId = info.omadacId || info.omadacid;
    if (!omadacId) throw new Error("/api/info returned no omadacId");
    const [result] = await db.query(
      "INSERT INTO status_omada_controllers (name, base_url, client_id, client_secret, omadac_id, verify_tls) VALUES (?,?,?,?,?,?)",
      [name, url, client_id, client_secret, omadacId, vtls ? 1 : 0]
    );
    const newId = result.insertId;
    // Write group associations
    if (cleanGroupIds.length) {
      await db.query(
        "INSERT IGNORE INTO status_omada_controller_groups (controller_id, group_id) VALUES ?",
        [cleanGroupIds.map(gid => [newId, gid])]
      );
    }
    const ctrlForAuth = { id: newId, base_url: url, client_id, client_secret, omadac_id: omadacId, verify_tls: vtls };
    try {
      await omadaGetToken(ctrlForAuth);
      const mode = await detectOmadaMode(ctrlForAuth);
      await db.query("UPDATE status_omada_controllers SET mode=? WHERE id=?", [mode, newId]);
      addLog({ level:"info", server:"omada", message:`Controller added: ${name} (${omadacId}, mode=${mode}) by ${req.session.username}` });
      res.json({ ok:true, id:newId, omadac_id:omadacId, mode, controllerVer: info.controllerVer });
    } catch(authErr) {
      await db.query("UPDATE status_omada_controllers SET last_error=? WHERE id=?", [authErr.message, newId]);
      addLog({ level:"warn", server:"omada", message:`Controller saved but auth failed: ${name} - ${authErr.message}` });
      res.json({ ok:true, id:newId, omadac_id:omadacId, warning:`Saved, but auth failed: ${authErr.message}` });
    }
  } catch(e) {
    addLog({ level:"warn", server:"omada", message:`Could not contact controller "${name}": ${e.message}` });
    res.status(400).json({ error: `Cannot reach controller: ${e.message}` });
  }
});

app.put("/api/admin/omada-controllers/:id", requireAuth, outboundLimiter, async (req, res) => {
  const id = parseInt(req.params.id);
  const { name, base_url, client_id, client_secret, verify_tls, group_ids } = req.body;
  if (!name || !base_url || !client_id) {
    return res.status(400).json({ error: "name, base_url and client_id are required" });
  }
  const url = String(base_url).replace(/\/$/, "");
  const vtls = verify_tls !== false;
  try {
    const [rows] = await db.query("SELECT * FROM status_omada_controllers WHERE id=?", [id]);
    if (!rows.length) return res.status(404).json({ error: "Controller not found" });
    const existing = rows[0];
    const existingGroupMap = await omadaLoadGroupIds([id]);
    const existingGroupIds = existingGroupMap[id] || [];
    if (!(await userCanManageOmadaCtrl(req, existingGroupIds))) {
      return res.status(403).json({ error: "You don't have access to this controller" });
    }
    let cleanGroupIds = Array.isArray(group_ids) ? group_ids.map(Number).filter(Boolean) : existingGroupIds;
    if (req.session.role !== "admin") {
      const allowed = await getUserAllowedGroupIds(req.session.userId, req.session.role);
      if (viewerHasInaccessibleGroupMappings(existingGroupIds, allowed)) {
        return res.status(403).json({ error:"Only an admin can edit a controller shared with other dashboards" });
      }
      const reconciled = reconcileViewerManagedGroupIds(existingGroupIds, group_ids, allowed, true);
      if (!reconciled.ok) return res.status(reconciled.status).json({ error:reconciled.error });
      cleanGroupIds = reconciled.groupIds;
    }
    const finalSecret = (client_secret && client_secret.length) ? client_secret : existing.client_secret;
    let omadacId = existing.omadac_id;
    try {
      const info = await omadaGetInfo(url, vtls);
      omadacId = info.omadacId || info.omadacid || omadacId;
    } catch(e) { /* keep old */ }
    await db.query(
      "UPDATE status_omada_controllers SET name=?, base_url=?, client_id=?, client_secret=?, omadac_id=?, verify_tls=?, last_error=NULL WHERE id=?",
      [name, url, client_id, finalSecret, omadacId, vtls ? 1 : 0, id]
    );
    // Replace group associations
    await db.query("DELETE FROM status_omada_controller_groups WHERE controller_id=?", [id]);
    if (cleanGroupIds.length) {
      await db.query(
        "INSERT IGNORE INTO status_omada_controller_groups (controller_id, group_id) VALUES ?",
        [cleanGroupIds.map(gid => [id, gid])]
      );
    }
    // Clear every cached per-controller state, not just the token: the admin may have
    // supplied new credentials, and a stale auth backoff from the old ones would make
    // the re-test below fail without attempting it.
    omadaForgetController(id);
    const ctrlForAuth = { id, base_url:url, client_id, client_secret:finalSecret, omadac_id:omadacId, verify_tls:vtls };
    try {
      await omadaGetToken(ctrlForAuth);
      const mode = await detectOmadaMode(ctrlForAuth);
      await db.query("UPDATE status_omada_controllers SET mode=? WHERE id=?", [mode, id]);
      addLog({ level:"info", server:"omada", message:`Controller updated: ${name} (mode=${mode}) by ${req.session.username}` });
      res.json({ ok:true, mode });
    } catch(authErr) {
      await db.query("UPDATE status_omada_controllers SET last_error=? WHERE id=?", [authErr.message, id]);
      res.json({ ok:true, warning:`Saved, but auth failed: ${authErr.message}` });
    }
  } catch(e) {
    res.status(500).json({ error: e.message });
  }
});

app.delete("/api/admin/omada-controllers/:id", requireAuth, async (req, res) => {
  const id = parseInt(req.params.id);
  try {
    const [rows] = await db.query("SELECT name FROM status_omada_controllers WHERE id=?", [id]);
    if (!rows.length) return res.status(404).json({ error: "Controller not found" });
    const groupMap = await omadaLoadGroupIds([id]);
    const controllerGroupIds = groupMap[id] || [];
    if (!(await userCanManageOmadaCtrl(req, controllerGroupIds))) {
      return res.status(403).json({ error: "You don't have access to this controller" });
    }
    if (req.session.role !== "admin") {
      const allowed = await getUserAllowedGroupIds(req.session.userId, req.session.role);
      if (viewerHasInaccessibleGroupMappings(controllerGroupIds, allowed)) {
        return res.status(403).json({ error:"Only an admin can delete a controller shared with other dashboards" });
      }
    }
    await db.query("DELETE FROM status_omada_controller_groups WHERE controller_id=?", [id]);
    await db.query("DELETE FROM status_omada_controllers WHERE id=?", [id]);
    omadaForgetController(id);   // token, backoff, unreadable-state and variant cache
    addLog({ level:"warn", server:"omada", message:`Controller removed: ${rows[0].name} by ${req.session.username}` });
    res.json({ ok:true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// List sites for a controller — viewers can browse only their own controllers' sites
app.get("/api/admin/omada-controllers/:id/sites", requireAuth, outboundLimiter, async (req, res) => {
  const id = parseInt(req.params.id);
  try {
    const [rows] = await db.query("SELECT * FROM status_omada_controllers WHERE id=?", [id]);
    if (!rows.length) return res.status(404).json({ error: "Controller not found" });
    const groupMap = await omadaLoadGroupIds([id]);
    if (!(await userCanManageOmadaCtrl(req, groupMap[id] || []))) {
      return res.status(403).json({ error: "You don't have access to this controller" });
    }
    const sites = await omadaListSites(rows[0]);
    res.json(sites);
  } catch(e) {
    res.status(502).json({ error: e.message });
  }
});

// List APs and switches for a site (excludes gateways)
app.get("/api/admin/omada-controllers/:id/sites/:siteId/devices", requireAuth, outboundLimiter, async (req, res) => {
  const id = parseInt(req.params.id);
  try {
    const [rows] = await db.query("SELECT * FROM status_omada_controllers WHERE id=?", [id]);
    if (!rows.length) return res.status(404).json({ error: "Controller not found" });
    const groupMap = await omadaLoadGroupIds([id]);
    if (!(await userCanManageOmadaCtrl(req, groupMap[id] || []))) {
      return res.status(403).json({ error: "You don't have access to this controller" });
    }
    const { siteId } = req.params;
    const { customerId, siteName, customerName } = req.query;
    const devices = await omadaListDevices(rows[0], siteId, customerId||null, siteName||null, customerName||null);
    const isGateway = (d) => {
      const t = (d.type || d.deviceType || "").toString().toLowerCase();
      const m = (d.model || d.modelName || d.product || "").toString().toUpperCase();
      return t === "gateway" || t.includes("gateway") || t.includes("router") || /^ER\d/.test(m) || d.type === 0;
    };
    const subDevices = devices.filter(d => !isGateway(d)).map(d => ({
      mac:        d.mac,
      name:       d.name || d.deviceName || d.mac,
      model:      d.model || d.modelName || d.product || null,
      type:       d.type,
      deviceType: d.deviceType || null,
      status:     d.status,
      uptimeLong: d.uptimeLong || null,
      uptime:     d.uptime || null,
      clientNum:  d.clientNum ?? d.clients ?? d.numClient ?? d.numClients ?? null
    }));
    res.json(subDevices);
  } catch(e) {
    res.status(502).json({ error: e.message });
  }
});


// -- UniFi Controllers ---------------------------------------------------------
async function unifiLoadGroupIds(controllerIds) {
  if (!controllerIds.length) return {};
  const [rows] = await db.query(
    "SELECT controller_id, group_id FROM status_unifi_controller_groups WHERE controller_id IN (?)",
    [controllerIds]
  );
  const byId = {};
  for (const r of rows) (byId[r.controller_id] ||= []).push(r.group_id);
  return byId;
}

async function userCanManageUnifiCtrl(req, ctrlGroupIds) {
  if (req.session.role === "admin") return true;
  const allowed = await getUserAllowedGroupIds(req.session.userId, req.session.role);
  return Array.isArray(allowed) && ctrlGroupIds.some(gid => allowed.includes(gid));
}

app.get("/api/admin/unifi-controllers", requireAuth, async (req, res) => {
  try {
    const [rows] = await db.query("SELECT id, name, base_url, username, verify_tls, group_id, last_error, created_at FROM status_unifi_controllers ORDER BY created_at");
    if (!rows.length) return res.json([]);
    const groupMap = await unifiLoadGroupIds(rows.map(r => r.id));
    const withGroups = rows.map(r => ({ ...r, group_ids: groupMap[r.id] || [] }));
    if (req.session.role === "admin") return res.json(withGroups);
    const allowed = await getUserAllowedGroupIds(req.session.userId, req.session.role);
    const filtered = withGroups
      .filter(r => r.group_ids.some(gid => allowed.includes(gid)))
      .map(r => {
        const scoped = scopeGroupMappingsForViewer(r.group_ids, allowed);
        const viewerSafe = { ...r };
        delete viewerSafe.group_id;
        return { ...viewerSafe, group_ids:scoped.groupIds, shared_outside_scope:scoped.sharedOutsideScope };
      });
    res.json(filtered);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.post("/api/admin/unifi-controllers", requireAuth, outboundLimiter, async (req, res) => {
  const { name, base_url, username, password, api_key, verify_tls, group_ids } = req.body;
  if (!name || !base_url) return res.status(400).json({ error: "name and base_url are required" });
  if (!api_key && (!username || !password)) return res.status(400).json({ error: "Either api_key or username+password required" });
  let cleanGroupIds = Array.isArray(group_ids) ? group_ids.map(Number).filter(Boolean) : [];
  if (req.session.role !== "admin") {
    if (!cleanGroupIds.length) return res.status(400).json({ error: "Must assign at least one group" });
    const allowed = await getUserAllowedGroupIds(req.session.userId, req.session.role);
    if (!Array.isArray(allowed) || !cleanGroupIds.every(gid => allowed.includes(gid)))
      return res.status(403).json({ error: "You don't have access to one or more of those groups" });
  }
  const url = String(base_url).replace(/\/$/, "");
  const vtls = verify_tls !== false;
  try {
    const testCtrl = { id: 0, base_url: url, username: username || null, password: password || null, api_key: api_key || null, verify_tls: vtls };
    await unifiListSites(testCtrl);
    const [result] = await db.query(
      "INSERT INTO status_unifi_controllers (name, base_url, username, password, api_key, verify_tls) VALUES (?,?,?,?,?,?)",
      [name, url, username || null, password || null, api_key || null, vtls ? 1 : 0]
    );
    const newId = result.insertId;
    if (cleanGroupIds.length) {
      await db.query(
        "INSERT IGNORE INTO status_unifi_controller_groups (controller_id, group_id) VALUES ?",
        [cleanGroupIds.map(gid => [newId, gid])]
      );
    }
    addLog({ level:"info", server:"unifi", message:"Controller added: " + name + " by " + req.session.username });
    res.json({ ok:true, id:newId });
  } catch(e) {
    addLog({ level:"warn", server:"unifi", message:"Could not contact controller \"" + name + "\": " + e.message });
    res.status(400).json({ error: "Cannot reach controller: " + e.message });
  }
});

app.put("/api/admin/unifi-controllers/:id", requireAuth, outboundLimiter, async (req, res) => {
  const id = parseInt(req.params.id);
  const { name, base_url, username, password, api_key, verify_tls, group_ids } = req.body;
  if (!name || !base_url) return res.status(400).json({ error: "name and base_url are required" });
  try {
    const [rows] = await db.query("SELECT * FROM status_unifi_controllers WHERE id=?", [id]);
    if (!rows.length) return res.status(404).json({ error: "Controller not found" });
    const existing = rows[0];
    const groupMap = await unifiLoadGroupIds([id]);
    const existingGroupIds = groupMap[id] || [];
    if (!(await userCanManageUnifiCtrl(req, existingGroupIds)))
      return res.status(403).json({ error: "You don't have access to this controller" });
    let cleanGroupIds = Array.isArray(group_ids) ? group_ids.map(Number).filter(Boolean) : existingGroupIds;
    if (req.session.role !== "admin") {
      const allowed = await getUserAllowedGroupIds(req.session.userId, req.session.role);
      if (viewerHasInaccessibleGroupMappings(existingGroupIds, allowed)) {
        return res.status(403).json({ error:"Only an admin can edit a controller shared with other dashboards" });
      }
      const reconciled = reconcileViewerManagedGroupIds(existingGroupIds, group_ids, allowed, true);
      if (!reconciled.ok) return res.status(reconciled.status).json({ error:reconciled.error });
      cleanGroupIds = reconciled.groupIds;
    }
    const url = String(base_url).replace(/\/$/, "");
    const vtls = verify_tls !== false;
    const finalPw  = (password && password.length)  ? password  : existing.password;
    const finalKey = (api_key  && api_key.length)   ? api_key   : existing.api_key;
    await db.query(
      "UPDATE status_unifi_controllers SET name=?, base_url=?, username=?, password=?, api_key=?, verify_tls=?, last_error=NULL WHERE id=?",
      [name, url, username || null, finalPw, finalKey, vtls ? 1 : 0, id]
    );
    await db.query("DELETE FROM status_unifi_controller_groups WHERE controller_id=?", [id]);
    if (cleanGroupIds.length) {
      await db.query(
        "INSERT IGNORE INTO status_unifi_controller_groups (controller_id, group_id) VALUES ?",
        [cleanGroupIds.map(gid => [id, gid])]
      );
    }
    delete unifiSessions[id];
    addLog({ level:"info", server:"unifi", message:"Controller updated: " + name + " by " + req.session.username });
    res.json({ ok:true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.delete("/api/admin/unifi-controllers/:id", requireAuth, async (req, res) => {
  const id = parseInt(req.params.id);
  try {
    const [rows] = await db.query("SELECT name FROM status_unifi_controllers WHERE id=?", [id]);
    if (!rows.length) return res.status(404).json({ error: "Controller not found" });
    const groupMap = await unifiLoadGroupIds([id]);
    const controllerGroupIds = groupMap[id] || [];
    if (!(await userCanManageUnifiCtrl(req, controllerGroupIds)))
      return res.status(403).json({ error: "You don't have access to this controller" });
    if (req.session.role !== "admin") {
      const allowed = await getUserAllowedGroupIds(req.session.userId, req.session.role);
      if (viewerHasInaccessibleGroupMappings(controllerGroupIds, allowed)) {
        return res.status(403).json({ error:"Only an admin can delete a controller shared with other dashboards" });
      }
    }
    await db.query("DELETE FROM status_unifi_controller_groups WHERE controller_id=?", [id]);
    await db.query("DELETE FROM status_unifi_controllers WHERE id=?", [id]);
    delete unifiSessions[id];
    addLog({ level:"warn", server:"unifi", message:"Controller removed: " + rows[0].name + " by " + req.session.username });
    res.json({ ok:true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.get("/api/admin/unifi-controllers/:id/sites", requireAuth, outboundLimiter, async (req, res) => {
  const id = parseInt(req.params.id);
  try {
    const [rows] = await db.query("SELECT * FROM status_unifi_controllers WHERE id=?", [id]);
    if (!rows.length) return res.status(404).json({ error: "Controller not found" });
    const groupMap = await unifiLoadGroupIds([id]);
    if (!(await userCanManageUnifiCtrl(req, groupMap[id] || [])))
      return res.status(403).json({ error: "You don't have access to this controller" });
    const sites = await unifiListSites(rows[0]);
    res.json(sites.map(s => ({ id: s.name, name: s.desc || s.name })));
  } catch(e) { res.status(502).json({ error: e.message }); }
});

app.get("/api/admin/unifi-controllers/:id/sites/:site/devices", requireAuth, outboundLimiter, async (req, res) => {
  const id = parseInt(req.params.id);
  try {
    const [rows] = await db.query("SELECT * FROM status_unifi_controllers WHERE id=?", [id]);
    if (!rows.length) return res.status(404).json({ error: "Controller not found" });
    const groupMap = await unifiLoadGroupIds([id]);
    if (!(await userCanManageUnifiCtrl(req, groupMap[id] || [])))
      return res.status(403).json({ error: "You don't have access to this controller" });
    const devices = await unifiListDevices(rows[0], req.params.site);
    const nonGw = devices.filter(d => !UNIFI_GW_TYPES.has((d.type||"").toLowerCase()));
    res.json(nonGw.map(d => ({
      mac:     d.mac,
      name:    d.name || d.mac,
      model:   d.model || null,
      type:    d.type || null,
      state:   d.state,
      uptime:  d.uptime || null,
      ip:      d.ip || null,
      version: d.version || null,
      clients: d.num_sta != null ? d.num_sta : null
    })));
  } catch(e) { res.status(502).json({ error: e.message }); }
});

// ── UniFi Controller Health ─────────────────────────────────────────────────
app.get('/api/admin/unifi-controllers/:id/health', requireAuth, async (req, res) => {
  const id = parseInt(req.params.id);
  try {
    const [rows] = await db.query('SELECT * FROM status_unifi_controllers WHERE id=?', [id]);
    if (!rows.length) return res.status(404).json({ ok: false, error: 'not found' });
    const groupMap = await unifiLoadGroupIds([id]);
    if (!(await userCanManageUnifiCtrl(req, groupMap[id] || [])))
      return res.status(403).json({ ok: false, error: 'forbidden' });
    const ctrl = rows[0];
    ctrl.group_ids = groupMap[id] || [];
    const sites = await unifiListSites(ctrl);
    res.json({ ok: true, site_count: sites.length });
  } catch(e) {
    res.json({ ok: false, error: e.message });
  }
});

// ── Square Accounts ───────────────────────────────────────────────────────────
// Helper: load group_ids array for a list of Square account ids from the map table.
async function loadGroupIdsForSquareAccounts(accountIds) {
  if (!accountIds.length) return {};
  const [rows] = await db.query(
    "SELECT account_id, group_id FROM status_square_account_groups WHERE account_id IN (?)",
    [accountIds]
  );
  const byId = {};
  for (const r of rows) (byId[r.account_id] ||= []).push(r.group_id);
  return byId;
}

// Permission model:
//   • Admins see every account.
//   • Viewers see accounts they created OR accounts mapped to a group they have access to.
app.get("/api/admin/square-accounts", requireAuth, async (req, res) => {
  try {
    const isAdmin = req.session.role === "admin";
    let rows;
    let allowed = null;
    if (isAdmin) {
      [rows] = await db.query(
        "SELECT id, name, application_id, environment, created_by, created_at FROM status_square_accounts ORDER BY created_at"
      );
    } else {
      allowed = await getUserAllowedGroupIds(req.session.userId, req.session.role);
      const params  = [req.session.userId];
      let sql = `SELECT DISTINCT sa.id, sa.name, sa.application_id, sa.environment, sa.created_by, sa.created_at
                 FROM status_square_accounts sa
                 LEFT JOIN status_square_account_groups sag ON sag.account_id = sa.id
                 WHERE sa.created_by = ?`;
      if (Array.isArray(allowed) && allowed.length) {
        sql += ` OR sag.group_id IN (?)`;
        params.push(allowed);
      }
      sql += ` ORDER BY sa.created_at`;
      [rows] = await db.query(sql, params);
    }
    const groupMap = await loadGroupIdsForSquareAccounts(rows.map(r => r.id));
    if (isAdmin) {
      return res.json(rows.map(r => ({ ...r, group_ids: groupMap[r.id] || [] })));
    }
    const scopedRows = rows.map(r => {
      const scoped = scopeGroupMappingsForViewer(groupMap[r.id] || [], allowed);
      return { ...r, group_ids:scoped.groupIds, shared_outside_scope:scoped.sharedOutsideScope };
    });
    res.json(scopedRows);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Any authenticated user can create a Square account (stored under their userId).
// Viewers can only assign the account to groups they themselves have access to.
app.post("/api/admin/square-accounts", requireAuth, async (req, res) => {
  const { name, application_id, access_token, environment, group_ids } = req.body;
  if (!name || !access_token) return res.status(400).json({ error: "Name and access token are required" });
  const env = environment === "sandbox" ? "sandbox" : "production";
  try {
    const [result] = await db.query(
      "INSERT INTO status_square_accounts (name, application_id, access_token, environment, created_by) VALUES (?,?,?,?,?)",
      [name.trim(), (application_id||"").trim(), access_token.trim(), env, req.session.userId]
    );
    const newId = result.insertId;
    if (Array.isArray(group_ids) && group_ids.length) {
      // Scope viewer selections to their allowed groups
      let ids = group_ids.map(Number).filter(Boolean);
      if (req.session.role !== "admin") {
        const allowed = await getUserAllowedGroupIds(req.session.userId, req.session.role);
        ids = ids.filter(gid => (allowed || []).includes(gid));
      }
      if (ids.length) {
        await db.query(
          "INSERT IGNORE INTO status_square_account_groups (account_id, group_id) VALUES ?",
          [ids.map(gid => [newId, gid])]
        );
      }
    }
    addLog({ level:"info", server:"square", message:`Square account added: ${name} by ${req.session.username}` });
    res.json({ ok:true, id: newId });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Admins can edit any account. Viewers can edit accounts they created OR accounts mapped
// to any of their allowed groups (same visibility rule as the GET endpoint).
app.put("/api/admin/square-accounts/:id", requireAuth, async (req, res) => {
  const id = parseInt(req.params.id);
  const { name, application_id, access_token, environment, group_ids } = req.body;
  if (!name) return res.status(400).json({ error: "Name is required" });
  const env = environment === "sandbox" ? "sandbox" : "production";
  try {
    const [rows] = await db.query("SELECT access_token, created_by FROM status_square_accounts WHERE id=?", [id]);
    if (!rows.length) return res.status(404).json({ error: "Account not found" });
    const groupMap = await loadGroupIdsForSquareAccounts([id]);
    const accountGroupIds = groupMap[id] || [];
    let replacementGroupIds = Array.isArray(group_ids) ? group_ids.map(Number).filter(Boolean) : null;
    // Viewer permission check
    if (req.session.role !== "admin") {
      const allowed = await getUserAllowedGroupIds(req.session.userId, req.session.role) || [];
      const sharesGroup = accountGroupIds.some(gid => allowed.includes(gid));
      if (rows[0].created_by !== req.session.userId && !sharesGroup) {
        return res.status(403).json({ error: "You can only edit Square accounts in your allowed dashboards" });
      }
      if (viewerHasInaccessibleGroupMappings(accountGroupIds, allowed)) {
        return res.status(403).json({ error:"Only an admin can edit an account shared with other dashboards" });
      }
      const reconciled = reconcileViewerManagedGroupIds(
        accountGroupIds,
        group_ids,
        allowed,
        rows[0].created_by !== req.session.userId
      );
      if (!reconciled.ok) return res.status(reconciled.status).json({ error:reconciled.error });
      if (group_ids !== undefined) replacementGroupIds = reconciled.groupIds;
    }
    const finalToken = (access_token && access_token !== "••••••") ? access_token.trim() : rows[0].access_token;
    await db.query("UPDATE status_square_accounts SET name=?, application_id=?, access_token=?, environment=? WHERE id=?",
      [name.trim(), (application_id||"").trim(), finalToken, env, id]);
    // Replace group mapping if provided
    if (replacementGroupIds !== null) {
      await db.query("DELETE FROM status_square_account_groups WHERE account_id=?", [id]);
      if (replacementGroupIds.length) {
        await db.query(
          "INSERT IGNORE INTO status_square_account_groups (account_id, group_id) VALUES ?",
          [replacementGroupIds.map(gid => [id, gid])]
        );
      }
    }
    addLog({ level:"info", server:"square", message:`Square account updated: ${name} by ${req.session.username}` });
    res.json({ ok:true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Admins can delete any account. Viewers can delete accounts they created OR in their groups.
app.delete("/api/admin/square-accounts/:id", requireAuth, async (req, res) => {
  const id = parseInt(req.params.id);
  try {
    const [rows] = await db.query("SELECT name, created_by FROM status_square_accounts WHERE id=?", [id]);
    if (!rows.length) return res.status(404).json({ error: "Account not found" });
    if (req.session.role !== "admin") {
      const allowed = await getUserAllowedGroupIds(req.session.userId, req.session.role) || [];
      const groupMap = await loadGroupIdsForSquareAccounts([id]);
      const accountGroupIds = groupMap[id] || [];
      const sharesGroup = accountGroupIds.some(gid => allowed.includes(gid));
      if (rows[0].created_by !== req.session.userId && !sharesGroup) {
        return res.status(403).json({ error: "You can only delete Square accounts in your allowed dashboards" });
      }
      if (viewerHasInaccessibleGroupMappings(accountGroupIds, allowed)) {
        return res.status(403).json({ error:"Only an admin can delete an account shared with other dashboards" });
      }
    }
    await db.query("DELETE FROM status_square_accounts WHERE id=?", [id]);
    addLog({ level:"warn", server:"square", message:`Square account removed: ${rows[0].name} by ${req.session.username}` });
    res.json({ ok:true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ── Maintenance Windows ────────────────────────────────────────────────────────
// Scheduled downtime that suppresses alerts. One window targets one server — to
// schedule across multiple servers, the POST endpoint accepts a server_ids array
// and creates one row per server.

// Helper: pull the list of server IDs the caller is allowed to touch.
// Admins see everything; viewers see servers in any of their granted dashboard groups.
async function allowedServerIdsFor(session) {
  if (session.role === "admin") {
    const [rows] = await db.query("SELECT id FROM status_servers");
    return rows.map(r => String(r.id));
  }
  const groupIds = await getUserAllowedGroupIds(session.userId, session.role) || [];
  if (!groupIds.length) return [];
  const [rows] = await db.query(
    "SELECT DISTINCT server_id FROM status_server_group_map WHERE group_id IN (?)",
    [groupIds]
  );
  return rows.map(r => String(r.server_id));
}

app.get("/api/admin/maintenance", requireAuth, async (req, res) => {
  try {
    const allowed = await allowedServerIdsFor(req.session);
    // Admins get everything; viewers get windows only for servers they can see
    let sql = `SELECT m.id, m.server_id, m.title, m.notes, m.start_time, m.end_time,
                      m.created_by, m.created_at, s.name AS server_name
               FROM status_maintenance_windows m
               LEFT JOIN status_servers s ON s.id = m.server_id`;
    const params = [];
    if (req.session.role !== "admin") {
      if (!allowed.length) return res.json([]);
      sql += ` WHERE m.server_id IN (?)`;
      params.push(allowed);
    }
    sql += ` ORDER BY m.start_time DESC`;
    const [rows] = await db.query(sql, params);
    res.json(rows);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post("/api/admin/maintenance", requireAuth, async (req, res) => {
  const { server_ids, title, notes, start_time, end_time } = req.body;
  if (!Array.isArray(server_ids) || !server_ids.length) return res.status(400).json({ error: "At least one server is required" });
  if (!title || !String(title).trim())                    return res.status(400).json({ error: "Title is required" });
  if (!start_time || !end_time)                           return res.status(400).json({ error: "Start and end times are required" });
  const startMs = new Date(start_time).getTime();
  const endMs   = new Date(end_time).getTime();
  if (!isFinite(startMs) || !isFinite(endMs))             return res.status(400).json({ error: "Invalid date format" });
  if (endMs <= startMs)                                   return res.status(400).json({ error: "End time must be after start time" });
  try {
    // Filter server_ids to only ones the caller can schedule against
    const allowed = new Set(await allowedServerIdsFor(req.session));
    const targets = server_ids.map(String).filter(id => allowed.has(id));
    if (!targets.length) return res.status(403).json({ error: "No accessible servers in selection" });

    const rows = targets.map(sid => [
      sid, String(title).trim(), notes || null,
      new Date(start_time), new Date(end_time), req.session.userId
    ]);
    await db.query(
      "INSERT INTO status_maintenance_windows (server_id, title, notes, start_time, end_time, created_by) VALUES ?",
      [rows]
    );
    await refreshMaintenanceCache();
    addLog({ level:"info", server:"system", message:`Maintenance scheduled: "${title}" for ${targets.length} server(s) by ${req.session.username}` });
    res.json({ ok:true, created: targets.length });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.put("/api/admin/maintenance/:id", requireAuth, async (req, res) => {
  const id = parseInt(req.params.id);
  const { title, notes, start_time, end_time } = req.body;
  if (!title || !start_time || !end_time) return res.status(400).json({ error: "Title, start and end are required" });
  const startMs = new Date(start_time).getTime();
  const endMs   = new Date(end_time).getTime();
  if (!isFinite(startMs) || !isFinite(endMs) || endMs <= startMs) return res.status(400).json({ error: "Invalid date range" });
  try {
    const [rows] = await db.query("SELECT server_id FROM status_maintenance_windows WHERE id=?", [id]);
    if (!rows.length) return res.status(404).json({ error: "Window not found" });
    if (req.session.role !== "admin") {
      const allowed = new Set(await allowedServerIdsFor(req.session));
      if (!allowed.has(String(rows[0].server_id))) return res.status(403).json({ error: "Not allowed" });
    }
    await db.query(
      "UPDATE status_maintenance_windows SET title=?, notes=?, start_time=?, end_time=? WHERE id=?",
      [String(title).trim(), notes || null, new Date(start_time), new Date(end_time), id]
    );
    await refreshMaintenanceCache();
    addLog({ level:"info", server:"system", message:`Maintenance window ${id} updated by ${req.session.username}` });
    res.json({ ok:true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.delete("/api/admin/maintenance/:id", requireAuth, async (req, res) => {
  const id = parseInt(req.params.id);
  try {
    const [rows] = await db.query("SELECT server_id, title FROM status_maintenance_windows WHERE id=?", [id]);
    if (!rows.length) return res.status(404).json({ error: "Window not found" });
    if (req.session.role !== "admin") {
      const allowed = new Set(await allowedServerIdsFor(req.session));
      if (!allowed.has(String(rows[0].server_id))) return res.status(403).json({ error: "Not allowed" });
    }
    await db.query("DELETE FROM status_maintenance_windows WHERE id=?", [id]);
    await refreshMaintenanceCache();
    addLog({ level:"warn", server:"system", message:`Maintenance window "${rows[0].title}" cancelled by ${req.session.username}` });
    res.json({ ok:true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Update own profile (first name, last name, email) — all authenticated users
app.put("/api/profile", requireAuth, async (req, res) => {
  const { first_name, last_name, email } = req.body;
  if (email && !isValidEmail(email)) {
    return res.status(400).json({ error: "Invalid email address" });
  }
  try {
    await db.query(
      "UPDATE status_users SET first_name=?, last_name=?, email=? WHERE id=?",
      [first_name?.trim() || null, last_name?.trim() || null, email?.trim() || null, req.session.userId]
    );
    addAuditLog({ userId: req.session.userId, username: req.session.username, action:"profile.update", resourceType:"user", resourceId: req.session.userId, resourceName: req.session.username, ip: req.ip });
    res.json({ ok:true });
  } catch(err) {
    res.status(500).json({ error: err.message });
  }
});

// Viewer change-password (viewers can change their own password)
app.post("/api/change-password", requireAuth, loginLimiter, async (req, res) => {
  const { currentPassword, newPassword } = req.body;
  if (!currentPassword || !newPassword) return res.status(400).json({ error:"Both fields required" });
  if (newPassword.length < 8) return res.status(400).json({ error:"Password must be at least 8 characters" });
  try {
    const [rows] = await db.query("SELECT * FROM status_users WHERE id = ?", [req.session.userId]);
    if (!rows.length) return res.status(404).json({ error:"User not found" });
    const valid = await bcrypt.compare(currentPassword, rows[0].password_hash);
    if (!valid) return res.status(401).json({ error:"Current password incorrect" });
    const hash = await bcrypt.hash(newPassword, 10);
    await db.query("UPDATE status_users SET password_hash = ? WHERE id = ?", [hash, req.session.userId]);
    // Keep this session, revoke the user's other sessions (see revalidateSessionUser).
    invalidateSessionUser(req.session.userId);
    req.session.pwv = passwordFingerprint(hash);
    addLog({ level:"info", server:"auth", message:`Password changed: ${rows[0].username}` });
    addAuditLog({ userId: req.session.userId, username: req.session.username, action:"password.change", resourceType:"user", resourceId: req.session.userId, resourceName: rows[0].username, ip: req.ip });
    res.json({ ok:true });
  } catch(err) {
    res.status(500).json({ error:err.message });
  }
});


// -- Public Status API ---------------------------------------------------------

// Group visibility, shared by the dashboard pages, feeds, icon, manifest,
// custom domains, badges, SSE stream and /api/public routes: a group with
// public_enabled=1 is readable by anyone, any other group only by admins and
// by the users it is granted to. Callers answer exactly as they do for a group
// that does not exist, so private groups cannot be discovered anonymously.
// The group row must include id and public_enabled. Per-server routes and the
// SSE stream use the publicGroupIds snapshot instead, which loadConfig()
// refreshes on every 5 s tick.
async function canReadGroup(req, group) {
  if (!group) return false;
  if (group.public_enabled) return true;
  if (!(req.session && req.session.userId)) return false;
  if (req.session.role === "admin") return true;
  const allowed = await getUserAllowedGroupIds(req.session.userId, req.session.role);
  return Array.isArray(allowed) && allowed.map(Number).includes(Number(group.id));
}

// Gate per-server endpoints with three tiers (many-to-many aware):
//   admin     → always allowed
//   viewer    → allowed iff the server's group set intersects their granted groups
//   anonymous → allowed iff the server belongs to at least one PUBLIC group;
//               otherwise 404, the same answer as for an unknown server id
async function allowGroupedOrAuth(req, res, next) {
  const id = req.params.id;
  const s  = serverStatus[id];
  // Admins: pass through
  if (req.session && req.session.role === "admin") return next();
  const serverGroupIds = (s && Array.isArray(s.group_ids)) ? s.group_ids : [];
  // Viewers: must share at least one group with the server
  if (req.session && req.session.userId) {
    if (!serverGroupIds.length) return res.status(403).json({ error: "Forbidden" });
    try {
      const allowed = await getUserAllowedGroupIds(req.session.userId, req.session.role);
      if (Array.isArray(allowed) && serverGroupIds.some(gid => allowed.includes(gid))) return next();
      return res.status(403).json({ error: "Forbidden" });
    } catch(e) {
      return res.status(500).json({ error: e.message });
    }
  }
  // Anonymous: server must be on at least one public dashboard
  if (serverGroupIds.some(gid => publicGroupIds.has(Number(gid)))) return next();
  res.status(404).json({ error: "Not found" });
}

// Private incident details are operator data. The per-server history endpoint is
// also used by public dashboards, so only an authenticated administrator may
// opt out of the public=1 filter below.
function canViewPrivateIncidents(req) {
  return !!(req.session && req.session.userId && req.session.role === "admin");
}

function canViewInternalProbeDetails(req) {
  return !!(req.session && req.session.userId);
}

// Uptime % for a server over a period
app.get("/api/public/uptime/:id", allowGroupedOrAuth, async (req, res) => {
  try {
    const id = req.params.id;
    // Treat each polling timestamp as one availability observation. A service
    // with ping + TCP + HTTP checks should not have triple the weighting of a
    // service with one check, and any failed check makes that poll cycle down.
    const calc = async (hours) => {
      const [rows] = await db.query(
        `SELECT COUNT(*) AS total, COALESCE(SUM(cycle_ok), 0) AS up_count
         FROM (
           SELECT MIN(ok) AS cycle_ok
           FROM status_history
           WHERE server_id=?
             AND checked_at >= DATE_SUB(NOW(), INTERVAL ? HOUR)
           GROUP BY checked_at
         ) AS poll_cycles`,
        [id, hours]
      );
      const total = rows[0].total || 0;
      const up    = rows[0].up_count || 0;
      return total === 0 ? null : Math.round((up / total) * 1000) / 10;
    };
    const [h24, d7, d30] = await Promise.all([calc(24), calc(168), calc(720)]);
    res.json({ h24, d7, d30 });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Response time history � last 24h bucketed by hour
app.get("/api/public/response/:id", allowGroupedOrAuth, async (req, res) => {
  try {
    const [rows] = await db.query(
      `SELECT
         DATE_FORMAT(checked_at, '%Y-%m-%d %H:00:00') as hour,
         ROUND(AVG(response_ms)) as avg_ms,
         MIN(response_ms) as min_ms,
         MAX(response_ms) as max_ms,
         COUNT(*) as checks,
         SUM(ok) as up_count
       FROM status_history
       WHERE server_id=? AND response_ms IS NOT NULL
       AND checked_at >= DATE_SUB(NOW(), INTERVAL 24 HOUR)
       GROUP BY hour
       ORDER BY hour ASC`,
      [req.params.id]
    );
    res.json(rows);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Heartbeat � last 90 check results (any check type)
app.get("/api/public/heartbeat/:id", allowGroupedOrAuth, async (req, res) => {
  try {
    const includeDetails = canViewInternalProbeDetails(req);
    // Group by poll cycle (checked_at) so servers with multiple check types
    // (ping + tcp + http etc.) still produce one dot per poll, not one per check.
    const [rows] = await db.query(
      `SELECT MIN(ok) AS ok, checked_at,
              GROUP_CONCAT(detail SEPARATOR ', ') AS detail,
              AVG(response_ms) AS response_ms
       FROM status_history
       WHERE server_id=?
       GROUP BY checked_at
       ORDER BY checked_at DESC LIMIT 180`,
      [req.params.id]
    );
    // MIN(ok): if any check failed (0), the dot is "down"
    // AVG(response_ms): average across check types for the tooltip
    res.json(rows.reverse().map(r => {
      const heartbeat = {
        ok: !!r.ok,
        checked_at: r.checked_at,
        response_ms: r.response_ms != null ? Math.round(r.response_ms) : null
      };
      if (includeDetails) heartbeat.detail = r.detail;
      return heartbeat;
    }));
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Incidents for a server — returns recent incidents with their full update timeline.
app.get("/api/public/incidents/:id", allowGroupedOrAuth, async (req, res) => {
  try {
    const includePrivate = canViewPrivateIncidents(req);
    const [rows] = await db.query(
      `SELECT * FROM status_incidents
       WHERE server_id=? AND (public=1 OR ?=1)
       ORDER BY started_at DESC LIMIT 20`,
      [req.params.id, includePrivate ? 1 : 0]
    );
    // Attach updates to each incident in one query (avoids N+1)
    const ids = rows.map(r => r.id);
    let updatesByIncident = {};
    if (ids.length) {
      const [uRows] = await db.query(
        `SELECT id, incident_id, status, message, created_at
         FROM status_incident_updates WHERE incident_id IN (?)
         ORDER BY created_at ASC`,
        [ids]
      );
      for (const u of uRows) {
        (updatesByIncident[u.incident_id] = updatesByIncident[u.incident_id] || []).push(u);
      }
    }
    const incidents = rows.map(r => ({ ...r, updates: updatesByIncident[r.id] || [] }));
    res.json(canViewInternalProbeDetails(req) ? incidents : incidents.map(serializePublicIncident));
  } catch(e) { res.status(500).json({ error: e.message }); }
});

async function getPublicIncidentFeed(groupId) {
  const [serverRows] = await db.query(
    "SELECT server_id FROM status_server_group_map WHERE group_id=?",
    [groupId]
  );
  const serverIds = serverRows.map(r => r.server_id);
  if (!serverIds.length) return { open: [], recent: [] };

  const [rows] = await db.query(
    `SELECT * FROM status_incidents
     WHERE server_id IN (?) AND public=1
     ORDER BY started_at DESC LIMIT 60`,
    [serverIds]
  );
  const ids = rows.map(r => r.id);
  const updatesByIncident = {};
  if (ids.length) {
    const [uRows] = await db.query(
      `SELECT id, incident_id, status, message, created_at
       FROM status_incident_updates WHERE incident_id IN (?)
       ORDER BY created_at ASC`,
      [ids]
    );
    for (const update of uRows) {
      (updatesByIncident[update.incident_id] = updatesByIncident[update.incident_id] || []).push(update);
    }
  }
  const enriched = rows.map(row => serializePublicIncident({ ...row, updates: updatesByIncident[row.id] || [] }));
  return {
    open: enriched.filter(row => !row.ended_at),
    recent: enriched.filter(row => row.ended_at),
  };
}

async function getPublicMaintenance(groupId, { includeRecent = false } = {}) {
  const [rows] = await db.query(
    `SELECT m.id, m.server_id, m.title, m.notes, m.start_time, m.end_time, m.created_at,
            s.name AS server_name
     FROM status_maintenance_windows m
     JOIN status_server_group_map gm ON gm.server_id = m.server_id
     JOIN status_servers s ON s.id = m.server_id
     WHERE gm.group_id=?
       AND m.end_time >= CASE
         WHEN ? = 1 THEN DATE_SUB(NOW(), INTERVAL 30 DAY)
         ELSE NOW()
       END
       AND m.start_time <= DATE_ADD(NOW(), INTERVAL 90 DAY)
     ORDER BY m.start_time ASC, m.id ASC
     LIMIT 500`,
    [groupId, includeRecent ? 1 : 0]
  );
  return groupMaintenanceRows(rows);
}

// Public incident feed for a group dashboard. Returns incidents for every server
// in the group (filtered to public=1) with their update timelines. Used by the
// /dashboard/:slug/incidents page and can be polled by external integrations.
app.get("/api/public/group/:slug/incidents", async (req, res) => {
  try {
    const [groups] = await db.query("SELECT id, public_enabled FROM status_groups WHERE slug=?", [req.params.slug]);
    if (!(await canReadGroup(req, groups[0]))) return res.status(404).json({ error: "Group not found" });
    res.json(await getPublicIncidentFeed(groups[0].id));
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Public upcoming/active maintenance feed. Rows created together for multiple
// services are grouped into one visitor-facing event with an affected-services list.
app.get("/api/public/group/:slug/maintenance", async (req, res) => {
  try {
    const [groups] = await db.query("SELECT id, public_enabled FROM status_groups WHERE slug=?", [req.params.slug]);
    if (!(await canReadGroup(req, groups[0]))) return res.status(404).json({ error: "Group not found" });
    const includeRecent = req.query.include === "recent";
    res.json(await getPublicMaintenance(groups[0].id, { includeRecent }));
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ── Dashboard timeline and daily uptime ─────────────────────────────────────
// Problem periods for every service the caller can see, for the admin dashboard.
// Reads the small incident and maintenance tables, never status_history: a scan
// of raw checks per dashboard load is what exhausted the pool before v3.16.3.
const TIMELINE_HOURS = new Set([24, 168]);
app.get("/api/admin/timeline", requireAuth, async (req, res) => {
  const hours = req.query.hours === undefined ? 24 : Number(req.query.hours);
  if (!TIMELINE_HOURS.has(hours)) return res.status(400).json({ error: "hours must be 24 or 168" });
  try {
    const isAdminUser = req.session.role === "admin";
    const allowed = isAdminUser ? null : (await getUserAllowedGroupIds(req.session.userId, req.session.role) || []);
    if (allowed && !allowed.length) return res.json({ hours, now: new Date(), services: {} });
    // Same visibility as GET /api/admin/incidents: non-admins see public
    // incidents, and only for services on a status page they are assigned to.
    const scope = allowed ? " AND EXISTS (SELECT 1 FROM status_server_group_map m WHERE m.server_id = t.server_id AND m.group_id IN (?))" : "";
    const scopeParams = allowed ? [allowed] : [];
    const [incidents] = await db.query(
      `SELECT t.id, t.server_id, t.started_at, t.ended_at FROM status_incidents t
       WHERE t.started_at <= NOW() AND (t.ended_at IS NULL OR t.ended_at >= DATE_SUB(NOW(), INTERVAL ? HOUR))
       ${allowed ? "AND t.public=1" : ""}${scope}
       ORDER BY t.started_at DESC LIMIT 5000`, [hours, ...scopeParams]);
    const [windows] = await db.query(
      `SELECT t.id, t.server_id, t.start_time, t.end_time FROM status_maintenance_windows t
       WHERE t.start_time <= NOW() AND t.end_time >= DATE_SUB(NOW(), INTERVAL ? HOUR)${scope}
       ORDER BY t.start_time DESC LIMIT 5000`, [hours, ...scopeParams]);
    const services = Object.create(null);
    const push = (id, span) => (services[id] ||= []).push(span);
    for (const w of windows)   push(w.server_id, { kind: "maintenance", from: w.start_time, to: w.end_time });
    for (const i of incidents) push(i.server_id, { kind: "problem", from: i.started_at, to: i.ended_at, incident: i.id });
    res.json({ hours, now: new Date(), services });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Uptime per calendar day from the daily rollup:
//   { today: "2026-12-25", services: { "<server id>": { "2026-12-24": 99.93 } } }
// Days are the app's, so pages count back from `today` and not from the
// visitor's own date. Days with no checks are left out, to show "no data".
const DAILY_UPTIME_DAYS = 90;
async function getDailyUptime(serverIds) {
  const today = localDay(new Date());
  const services = Object.create(null);
  if (serverIds.length) {
    const [rows] = await db.query(
      `SELECT server_id, DATE_FORMAT(day, '%Y-%m-%d') AS day, total, up FROM status_uptime_daily
       WHERE server_id IN (?) AND day > DATE_SUB(?, INTERVAL ? DAY) AND day > ?
       ORDER BY day`, [serverIds, today, DAILY_UPTIME_DAYS, await getUptimeFloorDay()]);
    for (const row of rows) {
      const total = Number(row.total);
      if (total > 0) (services[row.server_id] ||= {})[row.day] = Math.floor((Number(row.up) / total) * 10000) / 100;
    }
  }
  return { today, services };
}
const enabledServerIds = keep => Object.values(serverStatus).filter(s => s.enabled !== false && keep(s)).map(s => String(s.id));

app.get("/api/public/days/:id", allowGroupedOrAuth, async (req, res) => {
  try { res.json(await getDailyUptime([String(req.params.id)])); }
  catch(e) { res.status(500).json({ error: e.message }); }
});

app.get("/api/public/group/:slug/days", async (req, res) => {
  try {
    const [groups] = await db.query("SELECT id, public_enabled FROM status_groups WHERE slug=?", [req.params.slug]);
    if (!(await canReadGroup(req, groups[0]))) return res.status(404).json({ error: "Group not found" });
    const groupId = Number(groups[0].id);
    res.json(await getDailyUptime(enabledServerIds(s => Array.isArray(s.group_ids) && s.group_ids.map(Number).includes(groupId))));
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// The same for the signed-in master view, limited to the caller's pages.
app.get("/api/admin/days", requireAuth, async (req, res) => {
  try {
    const allowed = await getUserAllowedGroupIds(req.session.userId, req.session.role);
    const set = allowed === null ? null : new Set(allowed.map(Number));
    res.json(await getDailyUptime(enabledServerIds(s => !set || (Array.isArray(s.group_ids) && s.group_ids.some(g => set.has(Number(g)))))));
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ── Admin incident management ───────────────────────────────────────────────
// List all incidents (open + recent) across every server the caller can see.
// Viewers are filtered by allowed_group_ids; admins see everything.
// Manually create an incident for any monitored server.
app.post("/api/admin/incidents", requireAdmin, async (req, res) => {
  const { server_id, title, status = "investigating", impact = "minor", message, is_public = 1 } = req.body;
  if (!server_id) return res.status(400).json({ error: "server_id required" });
  const def = serverConfig.find(s => s.id === server_id);
  if (!def) return res.status(404).json({ error: "Server not found" });
  if (!["investigating","identified","monitoring"].includes(status)) return res.status(400).json({ error: "status must be investigating|identified|monitoring" });
  if (!["minor","major","critical"].includes(impact)) return res.status(400).json({ error: "impact must be minor|major|critical" });
  const cleanTitle   = String(title   || "").slice(0, 200) || null;
  const cleanMessage = String(message || "Incident opened by operator").slice(0, 1000);
  try {
    const [result] = await db.query(
      "INSERT INTO status_incidents (server_id, server_name, started_at, cause, title, status, impact, public) VALUES (?,?,NOW(),?,?,?,?,?)",
      [server_id, def.name, MANUAL_INCIDENT_CAUSE, cleanTitle, status, impact, is_public ? 1 : 0]
    );
    const incidentId = result.insertId;
    await db.query(
      "INSERT INTO status_incident_updates (incident_id, status, message) VALUES (?,?,?)",
      [incidentId, status, cleanMessage]
    );
    addAuditLog({ userId: req.session.userId, username: req.session.username, action:"incident.create", resourceType:"incident", resourceId: String(incidentId), resourceName: def.name, ip: req.ip });
    res.json({ ok: true, id: incidentId });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Bulk-resolve all open incidents in one action.
app.post("/api/admin/incidents/resolve-all", requireAdmin, async (req, res) => {
  try {
    const [open] = await db.query(
      "SELECT id FROM status_incidents WHERE ended_at IS NULL"
    );
    if (!open.length) return res.json({ ok: true, resolved: 0 });
    let resolved = 0;
    for (const inc of open) {
      // ended_at and duration_s both DB-side, from one clock, and claimed on
      // `ended_at IS NULL` — see autoResolveIncidents() (T-0836). ended_at was
      // already NOW() here while duration_s came from this process's `new Date()`,
      // so the two could disagree by the length of the loop; and with no claim
      // predicate a concurrent poll-path resolve could be overwritten.
      const [upd] = await db.query(
        `UPDATE status_incidents
            SET ended_at=NOW(),
                duration_s=GREATEST(0, TIMESTAMPDIFF(SECOND, started_at, NOW())),
                status='resolved'
          WHERE id=? AND ended_at IS NULL`,
        [inc.id]
      );
      if (!upd.affectedRows) continue;
      resolved += 1;
      await db.query(
        "INSERT INTO status_incident_updates (incident_id, status, message) VALUES (?,?,?)",
        [inc.id, "resolved", "Resolved by operator via bulk resolve"]
      );
    }
    addAuditLog({ userId: req.session.userId, username: req.session.username, action:"incident.resolve-all", resourceType:"incident", resourceId:"bulk", resourceName: `${resolved} incidents`, ip: req.ip });
    res.json({ ok: true, resolved });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.get("/api/admin/incidents", requireAuth, async (req, res) => {
  try {
    let sql = `SELECT i.* FROM status_incidents i`;
    const params = [];
    if (req.session.role !== "admin") {
      const allowed = await getUserAllowedGroupIds(req.session.userId, req.session.role) || [];
      if (!allowed.length) return res.json([]);
      sql += ` JOIN status_server_group_map m ON m.server_id = i.server_id
               WHERE i.public=1 AND m.group_id IN (?)`;
      params.push(allowed);
    }
    sql += ` GROUP BY i.id ORDER BY i.started_at DESC LIMIT 200`;
    const [rows] = await db.query(sql, params);
    const ids = rows.map(r => r.id);
    let updatesByIncident = {};
    if (ids.length) {
      const [uRows] = await db.query(
        `SELECT id, incident_id, status, message, created_at
         FROM status_incident_updates WHERE incident_id IN (?)
         ORDER BY created_at ASC`,
        [ids]
      );
      for (const u of uRows) {
        (updatesByIncident[u.incident_id] = updatesByIncident[u.incident_id] || []).push(u);
      }
    }
    res.json(rows.map(r => ({ ...r, updates: updatesByIncident[r.id] || [] })));
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Edit incident metadata — title, impact, public flag. status is driven by
// the update timeline (see POST .../updates below).
app.put("/api/admin/incidents/:id", requireAdmin, async (req, res) => {
  try {
    const { title, impact, public: isPublic } = req.body;
    const fields = [];
    const params = [];
    if (title !== undefined)   { fields.push("title=?");  params.push(String(title).slice(0,200) || null); }
    if (impact !== undefined)  {
      if (!["minor","major","critical"].includes(impact)) return res.status(400).json({ error:"impact must be minor|major|critical" });
      fields.push("impact=?"); params.push(impact);
    }
    if (isPublic !== undefined){ fields.push("public=?"); params.push(isPublic ? 1 : 0); }
    if (!fields.length) return res.status(400).json({ error: "No fields to update" });
    params.push(req.params.id);
    await db.query(`UPDATE status_incidents SET ${fields.join(", ")} WHERE id=?`, params);
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Post a new update to an incident. Changing status="resolved" closes the incident.
app.post("/api/admin/incidents/:id/updates", requireAdmin, async (req, res) => {
  const { status, message } = req.body;
  if (!["investigating","identified","monitoring","resolved"].includes(status)) {
    return res.status(400).json({ error: "status must be investigating|identified|monitoring|resolved" });
  }
  const msg = (message || "").toString().trim();
  if (!msg) return res.status(400).json({ error: "Message required" });
  if (msg.length > 4000) return res.status(400).json({ error: "Message too long (4000 max)" });
  try {
    const [rows] = await db.query("SELECT * FROM status_incidents WHERE id=?", [req.params.id]);
    if (!rows.length) return res.status(404).json({ error: "Incident not found" });
    const inc = rows[0];

    await db.query(
      "INSERT INTO status_incident_updates (incident_id, status, message, created_by) VALUES (?,?,?,?)",
      [inc.id, status, msg, req.session.userId || null]
    );
    // Mirror the latest status onto the parent row + close if resolved
    if (status === "resolved" && !inc.ended_at) {
      // ended_at and duration_s both DB-side, from one clock, and claimed on
      // `ended_at IS NULL` — see autoResolveIncidents() (T-0836). Binding a JS
      // Date through the `timezone: "local"` pool against a started_at written by
      // NOW() is the skew this avoids, and the claim stops this operator action
      // from overwriting an ended_at a concurrent poll-path resolve just wrote.
      await db.query(
        `UPDATE status_incidents
            SET status='resolved',
                ended_at=NOW(),
                duration_s=GREATEST(0, TIMESTAMPDIFF(SECOND, started_at, NOW()))
          WHERE id=? AND ended_at IS NULL`,
        [inc.id]
      );
    } else {
      await db.query("UPDATE status_incidents SET status=? WHERE id=?", [status, inc.id]);
    }
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Delete an update (typo fix). Never allow deleting the last update — there
// should always be at least one entry in the timeline.
app.delete("/api/admin/incident-updates/:id", requireAdmin, async (req, res) => {
  try {
    const [rows] = await db.query("SELECT incident_id FROM status_incident_updates WHERE id=?", [req.params.id]);
    if (!rows.length) return res.status(404).json({ error: "Update not found" });
    const [count] = await db.query("SELECT COUNT(*) AS n FROM status_incident_updates WHERE incident_id=?", [rows[0].incident_id]);
    if (count[0].n <= 1) return res.status(400).json({ error: "Cannot delete the only update on an incident" });
    await db.query("DELETE FROM status_incident_updates WHERE id=?", [req.params.id]);
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Delete an entire incident (admin only, for spurious flaps or test data).
app.delete("/api/admin/incidents/:id", requireAdmin, async (req, res) => {
  try {
    await db.query("DELETE FROM status_incident_updates WHERE incident_id=?", [req.params.id]);
    await db.query("DELETE FROM status_incidents WHERE id=?", [req.params.id]);
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ── Dashboard banners ───────────────────────────────────────────────────────
// Public feed — returns active banners for this group (group-scoped + global),
// filtered to the current time window. Anonymous visitors hit this endpoint
// when loading a public dashboard. Does not require auth.
app.get("/api/public/group/:slug/banners", async (req, res) => {
  try {
    const [groups] = await db.query("SELECT id, public_enabled FROM status_groups WHERE slug=?", [req.params.slug]);
    if (!(await canReadGroup(req, groups[0]))) return res.status(404).json({ error: "Group not found" });
    const groupId = groups[0].id;
    // NOW() BETWEEN starts_at AND ends_at, but NULL on either end = unbounded.
    const [rows] = await db.query(
      `SELECT id, group_id, title, message, severity, link_url, link_text, dismissible,
              starts_at, ends_at
       FROM status_banners
       WHERE active=1
         AND (group_id=? OR group_id IS NULL)
         AND (starts_at IS NULL OR starts_at <= NOW())
         AND (ends_at   IS NULL OR ends_at   >= NOW())
       ORDER BY
         FIELD(severity,'critical','warning','info','success'),
         created_at DESC`,
      [groupId]
    );
    res.json(rows);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// A manager's banners belong to one of their own pages. Banners for every page
// (group_id NULL) are for admins.
async function managesBannerGroup(session, groupId) {
  if (session.role === "admin") return true;
  const allowed = await getUserAllowedGroupIds(session.userId, session.role) || [];
  return groupId !== null && groupId !== undefined && allowed.map(Number).includes(Number(groupId));
}

// List banners regardless of active/time window: all for admins, their own pages' for managers.
app.get("/api/admin/banners", requireManager, async (req, res) => {
  try {
    const allowed = await getUserAllowedGroupIds(req.session.userId, req.session.role);
    if (allowed && !allowed.length) return res.json([]);
    const [rows] = await db.query(
      `SELECT b.*, g.name AS group_name, g.slug AS group_slug
       FROM status_banners b
       LEFT JOIN status_groups g ON g.id = b.group_id
       ${allowed ? "WHERE b.group_id IN (?)" : ""}
       ORDER BY b.active DESC, b.created_at DESC`, allowed ? [allowed] : []
    );
    res.json(rows);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Admin — create banner.
// Banner links render as <a href> on public dashboards that admins also open.
// Allow http(s), mailto and same-site paths only, so a manager cannot store a
// "javascript:" (or data:) link that runs script when clicked.
function cleanBannerLink(s) {
  const v = String(s == null ? "" : s).trim();
  if (!v) return null;
  if (v.length <= 2048 && /^(?:https?:\/\/|mailto:|\/(?![\/\\]))[^\s\p{Cc}]*$/iu.test(v)) return v;
  throw new Error("link_url must be an http(s)://, mailto: or /path URL");
}

app.post("/api/admin/banners", requireManager, async (req, res) => {
  const { group_id, title, message, severity = "info", link_url, link_text,
          active = 1, dismissible = 1, starts_at, ends_at } = req.body;
  if (!message || !String(message).trim()) return res.status(400).json({ error: "Message is required" });
  if (!["info","warning","critical","success"].includes(severity)) {
    return res.status(400).json({ error: "severity must be info|warning|critical|success" });
  }
  let cleanLink;
  try { cleanLink = cleanBannerLink(link_url); }
  catch(e) { return res.status(400).json({ error: e.message }); }
  try {
    if (!(await managesBannerGroup(req.session, group_id ? parseInt(group_id) : null))) return res.status(403).json({ error: OUTSIDE_PAGES });
    const [r] = await db.query(
      `INSERT INTO status_banners
         (group_id, title, message, severity, link_url, link_text,
          active, dismissible, starts_at, ends_at, created_by)
       VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
      [
        group_id ? parseInt(group_id) : null,
        (title || "").trim() || null,
        String(message).trim().slice(0, 2000),
        severity,
        cleanLink,
        (link_text || "").trim() || null,
        active ? 1 : 0,
        dismissible ? 1 : 0,
        starts_at || null,
        ends_at || null,
        req.session.userId || null
      ]
    );
    addAuditLog({ userId: req.session.userId, username: req.session.username, action:"banner.create", resourceType:"banner", resourceId:String(r.insertId), detail:severity, ip:req.ip });
    res.json({ ok: true, id: r.insertId });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Admin — update banner.
app.put("/api/admin/banners/:id", requireManager, async (req, res) => {
  const { group_id, title, message, severity, link_url, link_text,
          active, dismissible, starts_at, ends_at } = req.body;
  try {
    const [rows] = await db.query("SELECT id, group_id FROM status_banners WHERE id=?", [req.params.id]);
    if (!rows.length) return res.status(404).json({ error: "Banner not found" });
    if (!(await managesBannerGroup(req.session, rows[0].group_id))
      || (group_id !== undefined && !(await managesBannerGroup(req.session, group_id ? parseInt(group_id) : null)))) {
      return res.status(403).json({ error: OUTSIDE_PAGES });
    }
    if (severity && !["info","warning","critical","success"].includes(severity)) {
      return res.status(400).json({ error: "Invalid severity" });
    }
    const fields = [];
    const params = [];
    if (group_id !== undefined)    { fields.push("group_id=?");    params.push(group_id ? parseInt(group_id) : null); }
    if (title !== undefined)       { fields.push("title=?");       params.push((title||"").trim() || null); }
    if (message !== undefined)     { fields.push("message=?");     params.push(String(message).trim().slice(0,2000)); }
    if (severity !== undefined)    { fields.push("severity=?");    params.push(severity); }
    if (link_url !== undefined) {
      let cleanLink;
      try { cleanLink = cleanBannerLink(link_url); }
      catch(e) { return res.status(400).json({ error: e.message }); }
      fields.push("link_url=?");
      params.push(cleanLink);
    }
    if (link_text !== undefined)   { fields.push("link_text=?");   params.push((link_text||"").trim() || null); }
    if (active !== undefined)      { fields.push("active=?");      params.push(active ? 1 : 0); }
    if (dismissible !== undefined) { fields.push("dismissible=?"); params.push(dismissible ? 1 : 0); }
    if (starts_at !== undefined)   { fields.push("starts_at=?");   params.push(starts_at || null); }
    if (ends_at !== undefined)     { fields.push("ends_at=?");     params.push(ends_at   || null); }
    if (!fields.length) return res.status(400).json({ error: "No fields to update" });
    params.push(req.params.id);
    await db.query(`UPDATE status_banners SET ${fields.join(", ")} WHERE id=?`, params);
    addAuditLog({ userId:req.session.userId, username:req.session.username, action:"banner.update", resourceType:"banner", resourceId:req.params.id, ip:req.ip });
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Admin — delete banner.
app.delete("/api/admin/banners/:id", requireAdmin, async (req, res) => {
  try {
    const [r] = await db.query("DELETE FROM status_banners WHERE id=?", [req.params.id]);
    if (!r.affectedRows) return res.status(404).json({ error: "Banner not found" });
    addAuditLog({ userId:req.session.userId, username:req.session.username, action:"banner.delete", resourceType:"banner", resourceId:req.params.id, ip:req.ip });
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ── Danger Zone: wipe all historical data ───────────────────────────────────
// Deletes:
//   • status_history           (uptime dots / check history)
//   • status_uptime_daily      (daily totals behind the 90-day bars and 30-day uptime)
//   • status_incidents + status_incident_updates
//   • status_audit_log
// Keeps:
//   • servers, groups, users, webhooks, omada, square, settings, maintenance
// Requires the body to carry confirmation: "DELETE ALL HISTORY" — matches the
// string the UI prompts the operator to type. Belt-and-suspenders safeguard
// against a rogue /api/admin/clear-history call being triggered accidentally.
app.post("/api/admin/clear-history", requireAdmin, async (req, res) => {
  const confirm = (req.body && req.body.confirm) || "";
  if (confirm !== "DELETE ALL HISTORY") {
    return res.status(400).json({ error: "Confirmation phrase required" });
  }
  try {
    const [h] = await db.query("SELECT COUNT(*) AS n FROM status_history");
    const [i] = await db.query("SELECT COUNT(*) AS n FROM status_incidents");
    const [a] = await db.query("SELECT COUNT(*) AS n FROM status_audit_log");
    await db.query("DELETE FROM status_incident_updates");
    await db.query("DELETE FROM status_incidents");
    await db.query("DELETE FROM status_history");
    await db.query("DELETE FROM status_uptime_daily");
    await saveUptimeFloorDay(NO_FLOOR);
    uptime30Cache.map = {};
    await db.query("DELETE FROM status_audit_log");
    addAuditLog({
      userId: req.session.userId,
      username: req.session.username,
      action: "history.wipe",
      resourceType: "system",
      detail: `Cleared ${h[0].n} history, ${i[0].n} incidents, ${a[0].n} audit entries`,
      ip: req.ip
    });
    addLog({ level:"warn", server:"system", message:`[DANGER] ${req.session.username} cleared all history (${h[0].n} history, ${i[0].n} incidents, ${a[0].n} audit rows)` });
    res.json({ ok: true, deleted: { history: h[0].n, incidents: i[0].n, audit: a[0].n } });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Master server list — auth required.
// Admins see ALL servers (including any without group membership). Viewers see only servers
// whose group set intersects with their allowed groups.
app.get("/api/public/servers", requireAuth, async (req, res) => {
  try {
    const allowed = await getUserAllowedGroupIds(req.session.userId, req.session.role);
    let list = Object.values(serverStatus).filter(s => s.enabled !== false);
    if (allowed !== null) {
      const allowedSet = new Set(allowed);
      list = list.filter(s => Array.isArray(s.group_ids) && s.group_ids.some(gid => allowedSet.has(gid)));
    }
    const servers = list.map(s => ({
      id: s.id, name: s.name, host: s.host,
      description: s.description, category: s.category || "", sub_category: s.sub_category || "", tags: s.tags, group_ids: s.group_ids || [],
      checks: s.checks || [],                  // includes cert info for HTTPS checks
      overall: s.overall, lastChecked: s.lastChecked,
      uptimeHistory: s.uptimeHistory,
      flapping: s.flapping || false,
      lat: s.lat != null ? s.lat : null,
      lng: s.lng != null ? s.lng : null,
      // Runbook: on-call playbook shown on the detail panel. Authenticated viewers only —
      // may contain sensitive ops info (SSH hosts, vendor contacts, credential rotation steps).
      runbook: s.runbook || ""
    }));
    res.json(servers);
  } catch(e) {
    res.status(500).json({ error: e.message });
  }
});

// Single dashboard (group) — public, returns group meta + filtered servers
// (servers whose group_ids array CONTAINS this group)
app.get("/api/public/group/:slug", async (req, res) => {
  try {
    const [groups] = await db.query("SELECT * FROM status_groups WHERE slug=?", [req.params.slug]);
    if (!groups.length) return res.status(404).json({ error: "Group not found" });
    const g = groups[0];
    const isAuthed = !!(req.session && req.session.userId);
    let canViewInternal = false;
    if (isAuthed && req.session.role === "admin") {
      canViewInternal = true;
    } else if (isAuthed) {
      const allowed = await getUserAllowedGroupIds(req.session.userId, req.session.role);
      canViewInternal = Array.isArray(allowed) && allowed.map(Number).includes(Number(g.id));
    }
    // Same rule as canReadGroup(): a private group exists only for its admins and members.
    if (!g.public_enabled && !canViewInternal) return res.status(404).json({ error: "Group not found" });
    const matchingServers = Object.values(serverStatus)
      .filter(s => s.enabled !== false && Array.isArray(s.group_ids) && s.group_ids.includes(g.id));
    const servers = canViewInternal
      ? matchingServers.map(s => ({
        id: s.id, name: s.name, host: s.host,
        description: s.description, category: s.category || "", sub_category: s.sub_category || "", tags: s.tags, group_ids: s.group_ids,
        checks: s.checks || [],              // includes cert info for HTTPS checks
        overall: s.overall, lastChecked: s.lastChecked,
        uptimeHistory: s.uptimeHistory,
        flapping: s.flapping || false,
        // Coords are shown on the topbar map button (logged-in users only) — anonymous
        // visitors on a public dashboard don't need them and shouldn't see locations.
        lat: s.lat != null ? s.lat : null,
        lng: s.lng != null ? s.lng : null,
        // Runbook is for on-call only — don't surface to anonymous visitors.
        runbook: s.runbook || ""
      }))
      : serializePublicServers(matchingServers, { groupId: g.id });
    res.json({ group: canViewInternal ? g : serializePublicGroup(g), servers });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// -- Badge API -----------------------------------------------------------------
// Shields.io-style SVG badges for embedding in READMEs, docs, dashboards, etc.
// Auth: same gate as other public endpoints — server must be in a group (public),
//       or the request must be from a logged-in viewer/admin.

function makeBadge(label, value, color, style) {
  const l = String(Array.isArray(label) ? label[0] : (label ?? ""));
  const v = String(Array.isArray(value) ? value[0] : (value ?? ""));
  const s = String(style || "flat").toLowerCase();
  const esc = x => String(x).replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;").replace(/"/g,"&quot;");

  if (s === "for-the-badge") {
    const L = l.toUpperCase(), V = v.toUpperCase();
    const charW = 7.5, pad = 16;
    const lw = Math.ceil(L.length * charW) + pad * 2;
    const vw = Math.ceil(V.length * charW) + pad * 2;
    const tw = lw + vw;
    const lx = (lw / 2).toFixed(1);
    const vx = (lw + vw / 2).toFixed(1);
    return `<svg xmlns="http://www.w3.org/2000/svg" width="${tw}" height="28" role="img" aria-label="${esc(L)}: ${esc(V)}">
<title>${esc(L)}: ${esc(V)}</title>
<g>
  <rect width="${lw}" height="28" fill="#555"/>
  <rect x="${lw}" width="${vw}" height="28" fill="${color}"/>
</g>
<g fill="#fff" text-anchor="middle" font-family="DejaVu Sans,Verdana,Geneva,sans-serif" font-size="11" font-weight="bold" letter-spacing="1">
  <text x="${lx}" y="18">${esc(L)}</text>
  <text x="${vx}" y="18">${esc(V)}</text>
</g>
</svg>`;
  }

  if (s === "flat-square") {
    const charW = 6.5, pad = 10;
    const lw = Math.ceil(l.length * charW) + pad * 2;
    const vw = Math.ceil(v.length * charW) + pad * 2;
    const tw = lw + vw;
    const lx = (lw / 2 + 1).toFixed(1);
    const vx = (lw + vw / 2).toFixed(1);
    return `<svg xmlns="http://www.w3.org/2000/svg" width="${tw}" height="20" role="img" aria-label="${esc(l)}: ${esc(v)}">
<title>${esc(l)}: ${esc(v)}</title>
<g>
  <rect width="${lw}" height="20" fill="#555"/>
  <rect x="${lw}" width="${vw}" height="20" fill="${color}"/>
</g>
<g fill="#fff" text-anchor="middle" font-family="DejaVu Sans,Verdana,Geneva,sans-serif" font-size="11">
  <text x="${lx}" y="15" fill="#010101" fill-opacity=".3">${esc(l)}</text><text x="${lx}" y="14">${esc(l)}</text>
  <text x="${vx}" y="15" fill="#010101" fill-opacity=".3">${esc(v)}</text><text x="${vx}" y="14">${esc(v)}</text>
</g>
</svg>`;
  }

  if (s === "plastic") {
    const charW = 6.5, pad = 10;
    const lw = Math.ceil(l.length * charW) + pad * 2;
    const vw = Math.ceil(v.length * charW) + pad * 2;
    const tw = lw + vw;
    const lx = (lw / 2 + 1).toFixed(1);
    const vx = (lw + vw / 2).toFixed(1);
    return `<svg xmlns="http://www.w3.org/2000/svg" width="${tw}" height="18" role="img" aria-label="${esc(l)}: ${esc(v)}">
<title>${esc(l)}: ${esc(v)}</title>
<linearGradient id="p" x2="0" y2="100%">
  <stop offset="0"  stop-color="#fff" stop-opacity=".25"/>
  <stop offset=".4" stop-color="#fff" stop-opacity=".08"/>
  <stop offset=".6" stop-color="#000" stop-opacity=".08"/>
  <stop offset="1"  stop-color="#000" stop-opacity=".18"/>
</linearGradient>
<clipPath id="r"><rect width="${tw}" height="18" rx="4" fill="#fff"/></clipPath>
<g clip-path="url(#r)">
  <rect width="${lw}" height="18" fill="#444"/>
  <rect x="${lw}" width="${vw}" height="18" fill="${color}"/>
  <rect width="${tw}" height="18" fill="url(#p)"/>
</g>
<g fill="#fff" text-anchor="middle" font-family="DejaVu Sans,Verdana,Geneva,sans-serif" font-size="11">
  <text x="${lx}" y="13" fill="#010101" fill-opacity=".4">${esc(l)}</text><text x="${lx}" y="12">${esc(l)}</text>
  <text x="${vx}" y="13" fill="#010101" fill-opacity=".4">${esc(v)}</text><text x="${vx}" y="12">${esc(v)}</text>
</g>
</svg>`;
  }

  // Default: flat (with subtle gradient — same as current)
  const charW = 6.5, pad = 10;
  const lw = Math.ceil(l.length * charW) + pad * 2;
  const vw = Math.ceil(v.length * charW) + pad * 2;
  const tw = lw + vw;
  const lx = (lw / 2 + 1).toFixed(1);
  const vx = (lw + vw / 2).toFixed(1);
  return `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="${tw}" height="20" role="img" aria-label="${esc(l)}: ${esc(v)}">
<title>${esc(l)}: ${esc(v)}</title>
<linearGradient id="s" x2="0" y2="100%">
  <stop offset="0" stop-color="#bbb" stop-opacity=".1"/>
  <stop offset="1" stop-opacity=".1"/>
</linearGradient>
<clipPath id="r"><rect width="${tw}" height="20" rx="3" fill="#fff"/></clipPath>
<g clip-path="url(#r)">
  <rect width="${lw}" height="20" fill="#555"/>
  <rect x="${lw}" width="${vw}" height="20" fill="${color}"/>
  <rect width="${tw}" height="20" fill="url(#s)"/>
</g>
<g fill="#fff" text-anchor="middle" font-family="DejaVu Sans,Verdana,Geneva,sans-serif" font-size="11">
  <text x="${lx}" y="15" fill="#010101" fill-opacity=".3">${esc(l)}</text><text x="${lx}" y="14">${esc(l)}</text>
  <text x="${vx}" y="15" fill="#010101" fill-opacity=".3">${esc(v)}</text><text x="${vx}" y="14">${esc(v)}</text>
</g>
</svg>`;
}

function sendBadge(res, label, value, color, req) {
  const style = req && req.query && req.query.style ? req.query.style : "flat";
  res.set("Content-Type",  "image/svg+xml");
  res.set("Cache-Control", "no-cache, no-store, must-revalidate");
  res.send(makeBadge(label, value, color, style));
}

// ── PWA support ──────────────────────────────────────────────────────────────

// Minimal service worker — satisfies Chrome/Android installability requirement.
// Does not cache anything; all requests pass through to the network so live
// status data is never stale. The SW exists purely to unlock the browser's
// "Add to Home Screen" / install prompt.
app.get("/sw.js", (req, res) => {
  res.setHeader("Content-Type", "application/javascript");
  res.setHeader("Cache-Control", "no-cache");
  // No fetch handler = SW does not intercept anything. Browser still treats the
  // page as installable (install + activate + manifest satisfy the PWA criteria),
  // but API calls, SSE streams, and navigations hit the network directly with
  // zero SW involvement — so a network glitch never surfaces as a "service
  // worker rejected the promise" error in the console.
  res.send(`self.addEventListener("install",  e => self.skipWaiting());
self.addEventListener("activate", e => e.waitUntil(clients.claim()));`);
});

// Escape a value for XML/SVG text content or a quoted attribute.
function escXml(s) {
  return String(s == null ? "" : s).replace(/[&<>"']/g, c =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" })[c]);
}

// Group icon — used by manifest.json and as apple-touch-icon.
// Always returns image/svg+xml so manifest sizes:"any" is valid for Chrome PWA
// install. Raster logo_images are embedded inside an SVG <image> wrapper.
app.get("/api/icon/:slug", async (req, res) => {
  try {
    const [rows] = await db.query(
      "SELECT id, public_enabled, logo_image, logo_text, name, accent_color, bg_color FROM status_groups WHERE slug=?",
      [req.params.slug]
    );
    if (!(await canReadGroup(req, rows[0]))) return res.status(404).send("Not found");
    const g = rows[0];
    res.setHeader("Content-Type", "image/svg+xml");
    // A private group's icon was served to a signed-in member: keep it out of shared caches.
    res.setHeader("Cache-Control", g.public_enabled ? "public, max-age=3600" : "private, max-age=3600");
    // Opened directly, an SVG is a document that can run script; it never needs to.
    res.setHeader("Content-Security-Policy", "default-src 'none'; img-src data:; style-src 'unsafe-inline'");
    // Every value is XML-escaped: rows saved before group input validation
    // existed can hold markup, e.g. accent_color '#f" data-a="1'.
    if (g.logo_image && g.logo_image.startsWith("data:")) {
      // Wrap raster in an SVG envelope — keeps the image, forces SVG MIME type
      // so manifest sizes:"any" is correct and Chrome PWA validation passes.
      const svg = `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" viewBox="0 0 512 512" width="512" height="512">
  <image href="${escXml(g.logo_image)}" width="512" height="512" preserveAspectRatio="xMidYMid meet"/>
</svg>`;
      return res.end(svg);
    }
    // Fallback: generate SVG from initials
    const initials = (g.logo_text || g.name || "?").substring(0, 2).toUpperCase();
    const accent   = g.accent_color || "#2a7fff";
    const bg       = g.bg_color     || "#060c18";
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512" width="512" height="512">
  <rect width="512" height="512" rx="96" fill="${escXml(bg)}"/>
  <rect x="24" y="24" width="464" height="464" rx="72" fill="${escXml(accent)}" opacity="0.18"/>
  <text x="256" y="348" font-family="-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif" font-size="240" font-weight="700" fill="${escXml(accent)}" text-anchor="middle">${escXml(initials)}</text>
</svg>`;
    res.end(svg);
  } catch(e) { res.status(500).send("Error"); }
});

// Per-group Web App Manifest — powers the "Add to Home Screen" / install prompt
// on both Android (Chrome) and iOS (Safari). Branding matches the group's theme.
app.get("/dashboard/:slug/manifest.json", pageLimiter, async (req, res) => {
  try {
    const [rows] = await db.query("SELECT * FROM status_groups WHERE slug=?", [req.params.slug]);
    if (!(await canReadGroup(req, rows[0]))) return res.status(404).json({ error: "Not found" });
    const g = rows[0];
    const shortName = g.name.length > 14 ? g.name.substring(0, 14).trimEnd() + "…" : g.name;
    res.setHeader("Content-Type", "application/manifest+json");
    res.setHeader("Cache-Control", g.public_enabled ? "public, max-age=300" : "private, max-age=300");
    res.json({
      name:             g.name,
      short_name:       shortName,
      description:      g.description || `${g.name} status dashboard`,
      start_url:        `/dashboard/${g.slug}`,
      scope:            `/dashboard/${g.slug}`,
      display:          "standalone",
      orientation:      "portrait-primary",
      theme_color:      g.accent_color || "#2a7fff",
      background_color: g.bg_color     || "#060c18",
      icons: [
        { src: `/api/icon/${g.slug}`, sizes: "any", type: "image/svg+xml", purpose: "any"      },
        { src: `/api/icon/${g.slug}`, sizes: "any", type: "image/svg+xml", purpose: "maskable" }
      ]
    });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Status badge: up / down / degraded
app.get("/api/badge/:id/status", allowGroupedOrAuth, (req, res) => {
  const s = serverStatus[req.params.id];
  if (!s) return res.status(404).json({ error: "Server not found" });
  const overall = s.overall || "unknown";
  const colorMap = { up:"#44cc11", down:"#e05d44", degraded:"#dfb317", pending:"#9f9f9f", unknown:"#9f9f9f" };
  const label = overall === "up"
    ? (req.query.upLabel   || "status")
    : (req.query.downLabel || "status");
  const value = overall === "up"
    ? (req.query.upValue   || "up")
    : (req.query.downValue || overall);
  sendBadge(res, label, value, colorMap[overall] || "#9f9f9f", req);
});

// Uptime badge: percentage over a time window (?duration=24h|7d|30d)
app.get("/api/badge/:id/uptime", allowGroupedOrAuth, async (req, res) => {
  try {
    const raw   = req.query.duration || "24h";
    const hours = raw === "7d" ? 168 : raw === "30d" ? 720 : 24;
    const label = req.query.label || `uptime ${raw}`;
    const [rows] = await db.query(
      `SELECT COUNT(*) AS total, SUM(ok) AS up_count
       FROM status_history
       WHERE server_id=? AND checked_at >= DATE_SUB(NOW(), INTERVAL ? HOUR)`,
      [req.params.id, hours]
    );
    const total = parseInt(rows[0].total) || 0;
    const up    = parseInt(rows[0].up_count) || 0;
    if (total === 0) return sendBadge(res, label, "N/A", "#9f9f9f", req);
    const pct   = Math.round((up / total) * 1000) / 10;
    const color = pct >= 99 ? "#44cc11" : pct >= 95 ? "#dfb317" : "#e05d44";
    sendBadge(res, label, `${pct}%`, color, req);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Response time badge: latest ping or HTTP check result
app.get("/api/badge/:id/ping", allowGroupedOrAuth, (req, res) => {
  const s = serverStatus[req.params.id];
  if (!s) return res.status(404).json({ error: "Server not found" });
  const label  = req.query.label || "response";
  const check  = s.checks.find(c => c.response_ms != null);
  const ms     = check?.response_ms;
  const value  = ms != null ? `${ms}ms` : "N/A";
  const color  = ms == null ? "#9f9f9f" : ms < 150 ? "#44cc11" : ms < 400 ? "#dfb317" : "#e05d44";
  sendBadge(res, label, value, color, req);
});

// SSL cert expiry badge: days until certificate expires
app.get("/api/badge/:id/cert-exp", allowGroupedOrAuth, (req, res) => {
  const s = serverStatus[req.params.id];
  if (!s) return res.status(404).json({ error: "Server not found" });
  const label    = req.query.label || "cert exp";
  const httpChk  = s.checks.find(c => (c.type === "http" || c.type === "https") && c.cert?.valid_to);
  if (!httpChk) return sendBadge(res, label, "N/A", "#9f9f9f", req);
  const days  = Math.ceil((new Date(httpChk.cert.valid_to) - Date.now()) / 86400000);
  const value = days < 0 ? "expired" : `${days}d`;
  const warnDays = parseInt(req.query.warnDays) || 14;
  const downDays = parseInt(req.query.downDays) || 7;
  const color = days < 0 ? "#e05d44" : days <= downDays ? "#e05d44" : days <= warnDays ? "#dfb317" : "#44cc11";
  sendBadge(res, label, value, color, req);
});

// ── Beta: Email subscriptions ────────────────────────────────────────────────
app.post("/api/public/subscribe", pageLimiter, async (req, res) => {
  try {
    const { email, group_id, notify_down, notify_recovery } = req.body;
    if (!email || !group_id) return res.status(400).json({ error: "email and group_id required" });
    if (!isValidEmail(email))
      return res.status(400).json({ error: "Invalid email address" });
    // Verify the group exists and the caller may read it: alert emails name the
    // group's services, so a private group cannot take anonymous subscribers.
    const [gRows] = await db.query("SELECT id, name, public_enabled FROM status_groups WHERE id=?", [group_id]);
    if (!(await canReadGroup(req, gRows[0])))
      return res.status(404).json({ error: "Group not found" });
    const token = crypto.randomBytes(32).toString("hex");
    await db.query(
      `INSERT INTO status_email_subscriptions (email, group_id, notify_down, notify_recovery, unsubscribe_token)
       VALUES (?,?,?,?,?)
       ON DUPLICATE KEY UPDATE
         notify_down=VALUES(notify_down),
         notify_recovery=VALUES(notify_recovery),
         unsubscribe_token=VALUES(unsubscribe_token)`,
      [email.trim().toLowerCase(), group_id,
       notify_down !== false ? 1 : 0,
       notify_recovery !== false ? 1 : 0,
       token]
    );
    addLog({ level:"info", server:"subscriptions", message:`New email subscription: ${email} → group ${gRows[0].name}` });
    res.json({ ok: true, message: "Subscribed successfully" });
  } catch(e) {
    addLog({ level:"error", server:"subscriptions", message:`Subscribe error: ${e.message}` });
    res.status(500).json({ error: "Server error" });
  }
});

app.get("/api/public/unsubscribe", pageLimiter, async (req, res) => {
  try {
    const { token } = req.query;
    if (!token) return res.status(400).send("Missing token");
    const [rows] = await db.query(
      "SELECT s.id, s.email, g.name AS group_name FROM status_email_subscriptions s JOIN status_groups g ON g.id=s.group_id WHERE s.unsubscribe_token=?",
      [token]
    );
    if (!rows.length) return res.status(404).send("Subscription not found or already removed");
    await db.query("DELETE FROM status_email_subscriptions WHERE unsubscribe_token=?", [token]);
    addLog({ level:"info", server:"subscriptions", message:`Unsubscribed: ${rows[0].email} from ${rows[0].group_name}` });
    res.send(`<!DOCTYPE html><html><head><meta charset="utf-8"><title>Unsubscribed</title>
      <style>body{font-family:sans-serif;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;background:#060c18;color:#94b8d8}
      .box{text-align:center;padding:40px;background:#0d1829;border-radius:12px;border:1px solid rgba(30,100,200,.15)}
      h2{color:#10e88a;margin:0 0 12px}p{margin:0;color:#5e8aad}</style></head>
      <body><div class="box"><h2>&#x2705; Unsubscribed</h2><p>You have been removed from alerts for <strong>${rows[0].group_name}</strong>.</p></div></body></html>`);
  } catch(e) {
    res.status(500).send("Server error");
  }
});

app.get("/api/public/subscription-status", pageLimiter, async (req, res) => {
  try {
    const { email, group_id } = req.query;
    if (!email || !group_id) return res.json({ subscribed: false });
    const [rows] = await db.query(
      "SELECT notify_down, notify_recovery FROM status_email_subscriptions WHERE email=? AND group_id=?",
      [email.trim().toLowerCase(), group_id]
    );
    if (!rows.length) return res.json({ subscribed: false });
    res.json({ subscribed: true, notify_down: !!rows[0].notify_down, notify_recovery: !!rows[0].notify_recovery });
  } catch(e) {
    res.json({ subscribed: false });
  }
});

// Modal-based unsubscribe — no token needed, user is voluntarily removing themselves
app.delete("/api/public/subscribe", pageLimiter, async (req, res) => {
  try {
    const { email, group_id } = req.body;
    if (!email || !group_id) return res.status(400).json({ error: "email and group_id required" });
    const [result] = await db.query(
      "DELETE FROM status_email_subscriptions WHERE email=? AND group_id=?",
      [email.trim().toLowerCase(), group_id]
    );
    if (result.affectedRows === 0) return res.status(404).json({ error: "Subscription not found" });
    addLog({ level:"info", server:"subscriptions", message:`Unsubscribed (modal): ${email} from group ${group_id}` });
    res.json({ ok: true });
  } catch(e) {
    res.status(500).json({ error: "Server error" });
  }
});

// All EJS page responses: tell the browser not to cache the HTML (CSS is inlined
// in the template, so stale HTML = stale CSS). Prevents "my fix isn't showing up"
// after a rebuild when the browser re-uses a cached page.
app.use((req, res, next) => {
  if (req.method === "GET" && !req.path.startsWith("/api/")) {
    res.set("Cache-Control", "no-cache, no-store, must-revalidate");
    res.set("Pragma", "no-cache");
    res.set("Expires", "0");
  }
  next();
});

// -- Page routes (EJS templates) ----------------------------------------------
function dashboardUrlForGroup(req, group) {
  if (group.custom_domain) return `https://${group.custom_domain}`;
  const dashboardPath = `/dashboard/${encodeURIComponent(group.slug)}`;
  if (EXTERNAL_URL) return `${EXTERNAL_URL}${dashboardPath}`;

  const host = String(req.get("host") || "").replace(/[^A-Za-z0-9.:[\]-]/g, "");
  const protocol = req.protocol === "https" ? "https" : "http";
  return host ? `${protocol}://${host}${dashboardPath}` : dashboardPath;
}

function incidentDisplayTitle(incident) {
  if (incident.title) return incident.title;
  const cause = incident.cause ? ` — ${String(incident.cause).split(",")[0].trim()}` : "";
  return `${incident.server_name}${cause}`;
}

async function sendStatusRss(req, res, group) {
  const [incidentFeed, maintenance] = await Promise.all([
    getPublicIncidentFeed(group.id),
    getPublicMaintenance(group.id, { includeRecent: true }),
  ]);
  const dashboardUrl = dashboardUrlForGroup(req, group).replace(/\/$/, "");
  const historyUrl = `${dashboardUrl}/incidents`;
  const feedUrl = `${dashboardUrl}/feed.rss`;
  const items = [];

  for (const incident of [...incidentFeed.open, ...incidentFeed.recent]) {
    const updates = incident.updates.length
      ? incident.updates
      : [{ id: "initial", status: incident.status, message: incident.cause || "Incident reported.", created_at: incident.started_at }];
    for (const update of updates) {
      const status = update.status || incident.status || (incident.ended_at ? "resolved" : "investigating");
      const statusLabel = status.replace(/_/g, " ").replace(/^./, char => char.toUpperCase());
      const link = `${historyUrl}#incident-${incident.id}`;
      items.push({
        title: `[${statusLabel}] ${incidentDisplayTitle(incident)}`,
        description: `${update.message}\n\nService: ${incident.server_name}\nImpact: ${incident.impact || "minor"}`,
        link,
        guid: `${link}-update-${update.id}`,
        pubDate: update.created_at || incident.started_at,
      });
    }
  }

  for (const event of maintenance) {
    const statusLabel = event.status === "in_progress"
      ? "Maintenance in progress"
      : event.status === "completed"
        ? "Maintenance completed"
        : "Scheduled maintenance";
    const link = `${historyUrl}#maintenance-${event.id}`;
    const affected = event.services.map(service => service.name).join(", ");
    items.push({
      title: `[${statusLabel}] ${event.title}`,
      description: `${event.notes || "Planned maintenance window."}\n\nAffected services: ${affected}\nWindow: ${new Date(event.start_time).toUTCString()} – ${new Date(event.end_time).toUTCString()}`,
      link,
      guid: `${link}-${event.status}`,
      pubDate: event.status === "completed" ? event.end_time : event.status === "in_progress" ? event.start_time : event.created_at,
    });
  }

  const rss = buildStatusRss({
    title: `${group.name} status updates`,
    description: `Incidents and scheduled maintenance for ${group.name}.`,
    link: dashboardUrl,
    feedUrl,
    items,
  });
  res.set("Cache-Control", group.public_enabled ? "public, max-age=60" : "private, max-age=60");
  res.type("application/rss+xml").send(rss);
}

const DEFAULT_BRANDING = {
  groupSlug:    null,
  groupName:    "Applegate Monitor",
  groupSubtitle: "",
  accentColor:  "#2a7fff",
  bgColor:      null,
  logoText:     "",
  logoImage:    null,
  logoSize:     42,
  defaultTheme: "dark",
  pageTitle:    "System Status",
  privacyUrl:   "/privacy",
  termsUrl:     "/terms",
};

// Custom-domain middleware: if the request's Host header matches any group's custom_domain,
// render that dashboard as if /dashboard/<slug> was requested. Runs BEFORE the auth gates
// so visitors to e.g. status.myanthemcoffee.com see the Anthem dashboard without a login redirect.
// A private group's domain is served only to its admins and members (canReadGroup); anyone
// else falls through to normal routing, exactly like a host with no custom domain.
app.use(async (req, res, next) => {
  // Only intercept top-level page GETs — never API routes, never /dashboard/<slug> (already works),
  // never /admin / /login / /static.
  if (req.method !== "GET") return next();
  if (req.path.startsWith("/api/") || req.path.startsWith("/admin") || req.path.startsWith("/login") || req.path.startsWith("/dashboard/")) return next();
  const host = (req.hostname || "").toLowerCase();
  if (!host) return next();
  try {
    const [rows] = await db.query("SELECT * FROM status_groups WHERE LOWER(custom_domain)=?", [host]);
    if (await canReadGroup(req, rows[0])) {
      const g = rows[0];
      // Serve group-specific privacy/terms pages on the custom domain.
      // Must render directly (not redirect) — redirecting to /privacy on the same custom
      // domain would re-enter this middleware and loop infinitely.
      if (req.path === "/privacy") {
        return g.privacy_text
          ? res.render("group-legal", { g, type: "privacy", content: g.privacy_text })
          : res.render("privacy");
      }
      if (req.path === "/terms") {
        return g.terms_text
          ? res.render("group-legal", { g, type: "terms", content: g.terms_text })
          : res.render("terms");
      }
      if (req.path === "/feed.rss") {
        return await sendStatusRss(req, res, g);
      }
      if (req.path === "/incidents") {
        return res.render("incidents", {
          groupSlug:    g.slug,
          groupName:    g.name,
          accentColor:  g.accent_color || "#2a7fff",
          bgColor:      g.bg_color || null,
          logoText:     g.logo_text || "",
          logoImage:    g.logo_image || null,
          logoSize:     g.logo_size || 42,
          defaultTheme: g.default_theme || "dark",
          pageTitle:    `${g.name} — Status History`,
          privacyUrl:   g.privacy_text ? "/privacy" : null,
          termsUrl:     g.terms_text   ? "/terms"   : null,
          dashboardUrl: "/",
          feedUrl:      "/feed.rss",
        });
      }
      return res.render("index", {
        // Relative /admin — keeps the viewer on their own custom domain (e.g.
        // status.myanthemcoffee.com/admin) so they can log in and manage without
        // being bounced to the gateway host.
        adminHref:    "/admin",
        groupSlug:    g.slug,
        groupName:    g.name,
        groupSubtitle: g.description || "",
        accentColor:  g.accent_color || "#2a7fff",
        bgColor:      g.bg_color || null,
        logoText:     g.logo_text || "",
        logoImage:    g.logo_image || null,
        logoSize:     g.logo_size || 42,
        defaultTheme: g.default_theme || "dark",
        pageTitle:    `${g.name} — Status`,
        privacyUrl:   g.privacy_text ? "/privacy" : null,
        termsUrl:     g.terms_text   ? "/terms"   : null,
        customCss:    g.custom_css   || null,
        heroTitle:    g.hero_title   || null,
        kickerText:   g.kicker_text  || null,
        pageLayout:   g.layout       || "default",
      });
    }
  } catch(e) { /* silent — fall through to normal routing */ }
  next();
});

// Authed master views: show all servers (across all groups + ungrouped)
app.get("/",       requireAuthPage, (req, res) => res.render("index", { adminHref: "/admin", ...DEFAULT_BRANDING }));
app.get("/status", requireAuthPage, (req, res) => res.render("index", { adminHref: "/", ...DEFAULT_BRANDING }));
app.get("/admin",  requireAuthPage, (req, res) => res.render("admin"));
// Every admin section, service and incident has its own address. They all serve
// the same page; public/js/admin-pages.js shows the one the address names.
app.get("/admin/{*page}", requireAuthPage, (req, res) => res.render("admin"));
app.get("/login",   (req, res) => res.render("login", { googleEnabled: !!googleOAuth }));
app.get("/invite/:token", pageLimiter, async (req, res) => {
  if (!isValidInviteToken(req.params.token)) {
    return res.render("login", { googleEnabled: !!googleOAuth, inviteError: "This invite is invalid, expired, or already used." });
  }
  try {
    const [rows] = await db.query(
      "SELECT role, note, expires_at, used_at FROM status_invite_tokens WHERE token=?",
      [req.params.token]
    );
    if (!rows.length || rows[0].used_at || new Date(rows[0].expires_at) < new Date()) {
      return res.render("login", { googleEnabled: !!googleOAuth, inviteError: "This invite is invalid, expired, or already used." });
    }
    res.render("invite-claim", { role: rows[0].role, note: rows[0].note || "", token: req.params.token });
  } catch(e) {
    res.render("login", { googleEnabled: !!googleOAuth, inviteError: "Failed to load invite." });
  }
});
app.get("/privacy", (req, res) => res.render("privacy"));
app.get("/terms",   (req, res) => res.render("terms"));

app.get("/dashboard/:slug/feed.rss", pageLimiter, async (req, res) => {
  try {
    const [rows] = await db.query("SELECT * FROM status_groups WHERE slug=?", [req.params.slug]);
    if (!(await canReadGroup(req, rows[0]))) return res.status(404).type("text/plain").send("Dashboard not found");
    return await sendStatusRss(req, res, rows[0]);
  } catch(e) {
    req.log.error({ err: e }, "Failed to build status RSS feed");
    return res.status(500).type("text/plain").send("Failed to build status feed");
  }
});

// Beta: Public status page — only accessible when group has public_enabled=1
app.get("/status/:slug", pageLimiter, async (req, res) => {
  try {
    const [rows] = await db.query("SELECT * FROM status_groups WHERE slug=?", [req.params.slug]);
    if (!rows.length || !rows[0].public_enabled) return res.status(404).render("404", { slug: req.params.slug });
    const g = rows[0];
    res.render("index", {
      adminHref:     "/admin",
      groupSlug:     g.slug,
      groupName:     g.name,
      groupSubtitle: g.description || "",
      accentColor:   g.accent_color || "#2a7fff",
      bgColor:       g.bg_color || null,
      logoText:      g.logo_text || "",
      logoImage:     g.logo_image || null,
      logoSize:      g.logo_size || 42,
      defaultTheme:  g.default_theme || "dark",
      pageTitle:     `${g.name} — Status`,
      privacyUrl:    g.privacy_text ? `/dashboard/${g.slug}/privacy` : "/privacy",
      termsUrl:      g.terms_text   ? `/dashboard/${g.slug}/terms`   : "/terms",
      isPublicPage:  true,
      customCss:     g.custom_css || null,
      heroTitle:     g.hero_title  || null,
      kickerText:    g.kicker_text || null,
      pageLayout:    g.layout      || "default",
    });
  } catch(e) {
    res.status(500).send("Server error");
  }
});

// Per-group dashboard
app.get("/dashboard/:slug", pageLimiter, async (req, res) => {
  try {
    const [rows] = await db.query("SELECT * FROM status_groups WHERE slug=?", [req.params.slug]);
    if (!(await canReadGroup(req, rows[0]))) return res.status(404).render("404", { slug: req.params.slug });
    const g = rows[0];
    res.render("index", {
      // Same-domain dashboard: relative /admin works (shared cookie scope with /admin)
      adminHref:    "/admin",
      groupSlug:    g.slug,
      groupName:    g.name,
      groupSubtitle: g.description || "",
      accentColor:  g.accent_color || "#2a7fff",
      bgColor:      g.bg_color || null,
      logoText:     g.logo_text || "",
      logoImage:    g.logo_image || null,
      logoSize:     g.logo_size || 42,
      defaultTheme: g.default_theme || "dark",
      pageTitle:    `${g.name} — Status`,
      privacyUrl:   g.privacy_text ? `/dashboard/${g.slug}/privacy` : "/privacy",
      termsUrl:     g.terms_text   ? `/dashboard/${g.slug}/terms`   : "/terms",
      customCss:    g.custom_css   || null,
      heroTitle:    g.hero_title   || null,
      kickerText:   g.kicker_text  || null,
      pageLayout:   g.layout       || "default",
    });
  } catch(e) {
    res.status(500).send("Server error");
  }
});

// Per-group privacy and terms pages
app.get("/dashboard/:slug/privacy", pageLimiter, async (req, res) => {
  try {
    const [rows] = await db.query("SELECT * FROM status_groups WHERE slug=?", [req.params.slug]);
    if (!(await canReadGroup(req, rows[0]))) return res.status(404).render("404", { slug: req.params.slug });
    const g = rows[0];
    return g.privacy_text
      ? res.render("group-legal", { g, type: "privacy", content: g.privacy_text })
      : res.render("privacy");
  } catch(e) { res.status(500).send("Server error"); }
});

// Public incident history page — lists every public incident for servers in this group
// with the operator-authored update timeline. Uses the same branding as the dashboard.
app.get("/dashboard/:slug/incidents", pageLimiter, async (req, res) => {
  try {
    const [rows] = await db.query("SELECT * FROM status_groups WHERE slug=?", [req.params.slug]);
    if (!(await canReadGroup(req, rows[0]))) return res.status(404).render("404", { slug: req.params.slug });
    const g = rows[0];
    res.render("incidents", {
      groupSlug:    g.slug,
      groupName:    g.name,
      accentColor:  g.accent_color || "#2a7fff",
      bgColor:      g.bg_color || null,
      logoText:     g.logo_text || "",
      logoImage:    g.logo_image || null,
      logoSize:     g.logo_size || 42,
      defaultTheme: g.default_theme || "dark",
      pageTitle:    `${g.name} — Status History`,
      privacyUrl:   g.privacy_text ? `/dashboard/${g.slug}/privacy` : "/privacy",
      termsUrl:     g.terms_text   ? `/dashboard/${g.slug}/terms`   : "/terms",
      dashboardUrl: `/dashboard/${g.slug}`,
      feedUrl:      `/dashboard/${g.slug}/feed.rss`,
    });
  } catch(e) { res.status(500).send("Server error"); }
});

app.get("/dashboard/:slug/terms", pageLimiter, async (req, res) => {
  try {
    const [rows] = await db.query("SELECT * FROM status_groups WHERE slug=?", [req.params.slug]);
    if (!(await canReadGroup(req, rows[0]))) return res.status(404).render("404", { slug: req.params.slug });
    const g = rows[0];
    return g.terms_text
      ? res.render("group-legal", { g, type: "terms", content: g.terms_text })
      : res.render("terms");
  } catch(e) { res.status(500).send("Server error"); }
});

// Legacy .html URLs → permanent redirect to clean paths
app.get("/status.html", (req, res) => res.redirect(301, "/status"));
app.get("/admin.html",  (req, res) => res.redirect(301, "/admin"));
app.get("/login.html",  (req, res) => res.redirect(301, "/login"));

// -- Boot ----------------------------------------------------------------------
// ── Import / Export ────────────────────────────────────────────────────────────
app.get("/api/admin/export", requireAdmin, async (req, res) => {
  try {
    const [servers] = await db.query("SELECT * FROM status_servers ORDER BY sort_order, created_at");
    const [groupMap] = await db.query("SELECT server_id, group_id FROM status_server_group_map");
    const gByServer = {};
    for (const row of groupMap) {
      if (!gByServer[row.server_id]) gByServer[row.server_id] = [];
      gByServer[row.server_id].push(row.group_id);
    }
    const exported = servers.map(s => ({
      name:              s.name,
      host:              s.host,
      description:       s.description || "",
      category:          s.category || "",
      sub_category:      s.sub_category || "",
      tags:              (() => { try { return JSON.parse(s.tags||"[]"); } catch(e) { return []; } })(),
      checks:            (() => { try { return JSON.parse(s.checks||"[]"); } catch(e) { return [{type:"ping"}]; } })(),
      poll_interval_sec: s.poll_interval_sec || 30,
      failure_threshold: s.failure_threshold || 1,
      lat:               s.lat || null,
      lng:               s.lng || null,
      group_ids:         gByServer[s.id] || []
    }));
    const date = new Date().toISOString().slice(0, 10);
    res.setHeader("Content-Disposition", `attachment; filename="servers-export-${date}.json"`);
    res.json({ version: "1.0", exported_at: new Date().toISOString(), servers: exported });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.post("/api/admin/import", requireAdmin, async (req, res) => {
  const { servers, mode = "skip" } = req.body;
  if (!Array.isArray(servers)) return res.status(400).json({ error: "Expected { servers: [...] }" });
  let added = 0, skipped = 0, errors = [];
  for (const s of servers) {
    if (!s.name || !s.host) { errors.push(`Skipped: missing name or host`); continue; }
    try {
      const [existing] = await db.query("SELECT id FROM status_servers WHERE name=?", [s.name]);
      const interval  = Math.max(10, Math.min(3600, parseInt(s.poll_interval_sec)||30));
      const threshold = Math.max(1,  Math.min(10,   parseInt(s.failure_threshold)||1));
      const tags    = JSON.stringify(Array.isArray(s.tags) ? s.tags : []);
      const checks  = JSON.stringify(Array.isArray(s.checks) && s.checks.length ? s.checks : [{type:"ping"}]);
      const lat     = s.lat ? parseFloat(s.lat) : null;
      const lng     = s.lng ? parseFloat(s.lng) : null;
      const cat     = (s.category||"").trim() || null;
      const subCat  = (s.sub_category||"").trim() || null;
      if (existing.length) {
        if (mode === "skip") { skipped++; continue; }
        const id = existing[0].id;
        await db.query(
          "UPDATE status_servers SET host=?,description=?,category=?,sub_category=?,tags=?,checks=?,poll_interval_sec=?,failure_threshold=?,lat=?,lng=?,location_address=?,updated_at=NOW() WHERE id=?",
          [s.host, s.description||"", cat, subCat, tags, checks, interval, threshold, lat, lng, s.location_address||null, id]
        );
        if (Array.isArray(s.group_ids) && s.group_ids.length) await setServerGroupIds(id, s.group_ids);
        added++;
      } else {
        const id = s.name.toLowerCase().replace(/[^a-z0-9]+/g,"-").replace(/^-|-$/g,"") + "-" + Date.now() + "-" + Math.floor(Math.random()*9999);
        await db.query(
          "INSERT INTO status_servers (id,name,host,description,category,sub_category,tags,checks,poll_interval_sec,failure_threshold,lat,lng,location_address) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)",
          [id, s.name, s.host, s.description||"", cat, subCat, tags, checks, interval, threshold, lat, lng, s.location_address||null]
        );
        if (Array.isArray(s.group_ids) && s.group_ids.length) await setServerGroupIds(id, s.group_ids);
        added++;
      }
    } catch(e) { errors.push(`${s.name}: ${e.message}`); }
  }
  await loadConfig();
  addAuditLog({ userId: req.session.userId, username: req.session.username, action:"servers.import", resourceType:"server", detail:`imported ${added}, skipped ${skipped}`, ip: req.ip });
  res.json({ ok:true, added, skipped, errors });
});

// ── API Key Authentication ──────────────────────────────────────────────────────
// Key format: ssk_<64 hex chars>. Stored as HMAC-SHA256(SESSION_SECRET, rawKey).
// HMAC (not plain SHA) means a leaked DB alone can't be used to validate keys — the
// attacker also needs the server-side SESSION_SECRET pepper. Deterministic lookup
// is preserved (same key always hashes the same), unlike bcrypt/scrypt.
function hashApiKey(rawKey) {
  return require("crypto").createHmac("sha256", SESSION_SECRET).update(rawKey).digest("hex");
}
function requireApiKey(scope = "read") {
  return async (req, res, next) => {
    const auth  = (req.headers["authorization"] || "").trim();
    const xKey  = (req.headers["x-api-key"] || "").trim();
    const rawKey = auth.startsWith("Bearer ") ? auth.slice(7).trim() : xKey;
    if (!rawKey) return res.status(401).json({ error: "API key required. Pass Authorization: Bearer <key> or X-API-Key: <key>" });
    try {
      const hash  = hashApiKey(rawKey);
      const [rows] = await db.query("SELECT * FROM status_api_keys WHERE key_hash=?", [hash]);
      if (!rows.length) return res.status(401).json({ error: "Invalid API key" });
      const key = rows[0];
      if (scope === "write" && key.scope !== "write") return res.status(403).json({ error: "This key has read-only scope" });
      db.query("UPDATE status_api_keys SET last_used_at=NOW() WHERE id=?", [key.id]).catch(() => {});
      req.apiKey = key;
      next();
    } catch(e) { res.status(500).json({ error: e.message }); }
  };
}

// v1 read endpoint — returns current status of all visible servers
app.get("/api/v1/status", requireApiKey("read"), (req, res) => {
  const out = Object.entries(serverStatus).map(([id, s]) => ({
    id,
    name:         s.name,
    status:       s.overall,
    last_checked: s.lastChecked,
    checks:       (s.checks||[]).map(c => ({ type:c.type, ok:c.ok, indeterminate:!!c.indeterminate, detail:c.detail||null, response_ms:c.response_ms||null }))
  }));
  res.json(out);
});

// v1 read endpoint — single server
app.get("/api/v1/status/:id", requireApiKey("read"), (req, res) => {
  const s = serverStatus[req.params.id];
  if (!s) return res.status(404).json({ error: "Server not found" });
  res.json({ id: req.params.id, name: s.name, status: s.overall, last_checked: s.lastChecked,
    checks: (s.checks||[]).map(c => ({ type:c.type, ok:c.ok, indeterminate:!!c.indeterminate, detail:c.detail||null, response_ms:c.response_ms||null })) });
});

// v1 write endpoint — CI/CD pipelines push external status
app.post("/api/v1/servers/:id/push-status", requireApiKey("write"), async (req, res) => {
  const { status, detail } = req.body;
  if (!["up","down","degraded"].includes(status)) return res.status(400).json({ error:"status must be up|down|degraded" });
  const def = serverConfig.find(s => s.id === req.params.id);
  if (!def) return res.status(404).json({ error:"Server not found" });
  const result = { type:"external", ok: status==="up", detail: (detail||`pushed via API: ${status}`).slice(0,255), response_ms:null };
  serverStatus[def.id] = { ...(serverStatus[def.id]||{}), overall:status, checks:[result], lastChecked: new Date().toISOString() };
  await recordHistory(def, [result], status).catch(() => {});
  broadcastToSseClients();
  res.json({ ok:true });
});

// Admin API key management
app.get("/api/admin/api-keys", requireAdmin, async (req, res) => {
  try {
    const [rows] = await db.query("SELECT id,name,key_prefix,scope,last_used_at,created_at FROM status_api_keys ORDER BY created_at DESC");
    res.json(rows);
  } catch(e) { res.status(500).json({ error:e.message }); }
});

app.post("/api/admin/api-keys", requireAdmin, async (req, res) => {
  const { name, scope = "read" } = req.body;
  if (!name) return res.status(400).json({ error:"Name is required" });
  if (!["read","write"].includes(scope)) return res.status(400).json({ error:"scope must be read or write" });
  try {
    const rawKey   = "ssk_" + require("crypto").randomBytes(32).toString("hex");
    const hash     = hashApiKey(rawKey);
    const prefix   = rawKey.slice(0, 12);
    await db.query("INSERT INTO status_api_keys (name,key_hash,key_prefix,scope,created_by) VALUES (?,?,?,?,?)",
      [name, hash, prefix, scope, req.session.userId]);
    addAuditLog({ userId:req.session.userId, username:req.session.username, action:"api_key.create", resourceType:"api_key", resourceName:name, detail:scope, ip:req.ip });
    res.json({ ok:true, key: rawKey }); // shown once only
  } catch(e) { res.status(500).json({ error:e.message }); }
});

app.delete("/api/admin/api-keys/:id", requireAdmin, async (req, res) => {
  try {
    const [rows] = await db.query("SELECT name FROM status_api_keys WHERE id=?", [req.params.id]);
    if (!rows.length) return res.status(404).json({ error:"API key not found" });
    await db.query("DELETE FROM status_api_keys WHERE id=?", [req.params.id]);
    addAuditLog({ userId:req.session.userId, username:req.session.username, action:"api_key.delete", resourceType:"api_key", resourceName:rows[0].name, ip:req.ip });
    res.json({ ok:true });
  } catch(e) { res.status(500).json({ error:e.message }); }
});

// Catch-all: redirect any non-API non-page route to /login (authed users will then bounce to /)
// MUST be registered after ALL routes — Express matches in order, so any route declared
// below this point would be shadowed by this catch-all.
app.get("/{*path}", (req, res) => {
  if (req.path.startsWith("/api/")) {
    return res.status(404).json({ error: "Not found" });
  }
  res.redirect("/login");
});

// -- Error handler (last resort) ---------------------------------------------
// Express 4: the 4-arg signature is what marks this as an error handler.
// Any `next(err)` or thrown error that bubbles out of a route lands here.
// We log server-side and return a generic message so stack traces never
// leak to the browser.
app.use((err, req, res, next) => {
  const msg = (err && err.message) || String(err);
  addLog({ level:"error", server:"system", message:`Unhandled error on ${req.method} ${req.path}: ${msg}` });
  if (res.headersSent) return next(err);
  if (req.path && req.path.startsWith("/api/")) {
    return res.status(500).json({ error: "Internal server error" });
  }
  res.status(500).send("Internal server error");
});

(async () => {
  await initDB();
  await loadConfig();
  await seedStatusFromOpenIncidents();
  await refreshMaintenanceCache();
  // Start serving as soon as core state is ready; slow first-poll checks should
  // not block the health endpoint or the dashboard from binding its port.
  const httpServer = app.listen(PORT, "::", () => {
    addLog({ level:"info", server:"system", message:`Server started on :${PORT} (dual-stack), interval ${CHECK_INTERVAL/1000}s` });
  });
  pollAll(true).catch((error) => {
    addLog({ level:"error", server:"system", message:`Initial poll failed: ${error.message}` });
  });
  // Tick every 5 seconds — pollAll() picks only servers that are DUE based on their
  // own poll_interval_sec. This lets fast servers (20s) and slow ones (5 min) coexist.
  const TICK = 5000;
  setInterval(async () => { await loadConfig(); await pollAll(); }, TICK);
  // Hourly check: fire the weekly uptime report on Monday ≥09:00 UTC (once per week)
  setInterval(() => { maybeSendScheduledWeeklyReport().catch(() => {}); }, 60 * 60 * 1000);
  // Also attempt shortly after startup so a restart right at the trigger window still fires
  setTimeout(() => { maybeSendScheduledWeeklyReport().catch(() => {}); }, 30 * 1000);
  // Refresh maintenance cache every 60s — CRUD endpoints also refresh inline;
  // this is a safety net for windows that become active/inactive purely by time passing.
  setInterval(() => { refreshMaintenanceCache().catch(() => {}); }, 60 * 1000);
  // DB self-healing probe (see dbWatchdog) and the background 30-day uptime
  // aggregate. The first uptime pass waits for the initial poll to settle.
  setInterval(() => { dbWatchdog().catch(() => {}); }, DB_WATCHDOG_INTERVAL_MS);
  setTimeout(() => { refreshUptime30Cache(); }, 5 * 1000);
  setInterval(() => { refreshUptime30Cache(); }, UPTIME30_REFRESH_MS);
  setTimeout(() => { runHistoryMaintenance().catch(() => {}); }, 20 * 1000);
  setInterval(() => { runHistoryMaintenance().catch(() => {}); }, HISTORY_MAINTENANCE_RETRY_MS);
  // History retention: batched prune shortly after boot, then hourly.
  setTimeout(() => { pruneHistoryBatched().catch(() => {}); }, 90 * 1000);
  setInterval(() => { pruneHistoryBatched().catch(() => {}); }, 60 * 60 * 1000);
  // Graceful shutdown. Container orchestrators send SIGTERM; Ctrl-C sends
  // SIGINT. We stop accepting new connections, end SSE streams, close the
  // DB pool, then exit. A 10s hard-kill guards against hung drains.
  let shuttingDown = false;
  function shutdown(signal) {
    if (shuttingDown) return;
    shuttingDown = true;
    addLog({ level:"info", server:"system", message:`Shutdown requested (${signal}); draining...` });
    // End long-lived SSE / log streams FIRST. httpServer.close() only fires its
    // callback once every open connection has closed, and these streams never
    // close on their own — so if we wait for close() before ending them, the
    // drain never completes and we always hit the 10s hard-kill below (exit 1,
    // cutting in-flight DB writes). Ending + destroying them lets close() finish.
    for (const r of [...sseClients, ...logClients]) {
      try { r.end(); } catch(_) {}
      try { r.socket && r.socket.destroy(); } catch(_) {}
    }
    sseClients = [];
    logClients = [];
    httpServer.close(() => {
      const dbClose = db ? db.end().catch(() => {}) : Promise.resolve();
      dbClose.finally(() => process.exit(0));
    });
    setTimeout(() => {
      logger.error("Shutdown timeout reached — forcing exit");
      process.exit(1);
    }, 10_000).unref();
  }
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT",  () => shutdown("SIGINT"));
})().catch((err) => {
  // A failed boot (schema error, DB still unreachable after initDB's retries)
  // must exit so the container restart policy retries it. The global
  // unhandledRejection handler only logs, which left the process running
  // without ever binding its port.
  logger.fatal({ err }, "Startup failed");
  process.exit(1);
});
