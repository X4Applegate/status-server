// v3.16.18 (T-1349): follow-ups from the v3.16.17 security review.
//  - controller / webhook requests never follow redirects
//  - /api/refresh is rate limited per user and concurrent clicks share one run
//  - scriptCheck settles even when a background child keeps stdout open,
//    and a script that ignores SIGTERM is SIGKILLed
//  - every check has a watchdog; a hung Omada read stays indeterminate
//  - admin "Failed to load" messages are escaped
const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");

const root = path.join(__dirname, "..");
const src = fs.readFileSync(path.join(root, "server.js"), "utf8");
const admin = fs.readFileSync(path.join(root, "views", "admin.ejs"), "utf8");

function slice(startMarker, endMarker) {
  const a = src.indexOf(startMarker);
  const b = src.indexOf(endMarker, a);
  assert.ok(a >= 0 && b > a, `could not locate ${startMarker}`);
  return src.slice(a, b);
}

// ---- redirects ---------------------------------------------------------------

// Fixed, hard-coded third-party hosts may keep the default; anything whose URL
// comes from configuration (controllers, webhooks) must not follow redirects.
const FIXED_HOST_FETCHES = [
  "challenges.cloudflare.com", "${baseUrl}/v2/", "api.github.com", "nominatim.openstreetmap.org", "photon.komoot.io",
];

test("every fetch to a configured host uses redirect: \"manual\"", () => {
  const re = /await fetch\(/g;
  let m, checked = 0;
  while ((m = re.exec(src))) {
    // The call's options end at the first "});" or ");" after the call.
    const rest = src.slice(m.index, m.index + 900);
    const end = rest.search(/\}\s*\)\s*;|\)\s*;/);
    const call = rest.slice(0, end + 3);
    if (FIXED_HOST_FETCHES.some(h => call.includes(h))) continue;
    checked++;
    assert.match(call, /redirect:\s*"manual"/, `fetch without redirect:"manual":\n${call}`);
  }
  assert.ok(checked >= 7, `expected >= 7 configured-host fetches, saw ${checked}`);
});

function loadPostWebhook() {
  const code = slice("function encodeHeaderValue", "async function sendEmailAlert");
  return new Function("sanitizeRequestUrl", `${code}\nreturn postWebhook;`)(u => new URL(u).toString());
}

async function listen(handler) {
  const server = http.createServer(handler);
  await new Promise(r => server.listen(0, "127.0.0.1", r));
  return { server, url: `http://127.0.0.1:${server.address().port}` };
}

for (const kind of ["json", "ntfy"]) {
  test(`webhook (${kind}) does not follow a redirect to another host`, async () => {
    let internalHits = 0;
    const internal = await listen((req, res) => { internalHits++; res.end("secret"); });
    const hook = await listen((req, res) => {
      res.writeHead(307, { Location: `${internal.url}/latest/meta-data/` });
      res.end();
    });
    try {
      const postWebhook = loadPostWebhook();
      const body = kind === "ntfy" ? { _ntfy: true, title: "t", message: "m" } : { text: "hello" };
      await assert.rejects(postWebhook(`${hook.url}/hook`, body), /HTTP 307 redirect not followed/);
      assert.strictEqual(internalHits, 0, "the redirect target must never be contacted");
    } finally { hook.server.close(); internal.server.close(); }
  });
}

test("webhook delivery to a non-redirecting endpoint still works", async () => {
  let got = null;
  const hook = await listen((req, res) => {
    let b = ""; req.on("data", d => b += d); req.on("end", () => { got = b; res.end("ok"); });
  });
  try {
    const r = await loadPostWebhook()(`${hook.url}/hook`, { text: "hello" });
    assert.strictEqual(r.status, 200);
    assert.deepStrictEqual(JSON.parse(got), { text: "hello" });
  } finally { hook.server.close(); }
});

// ---- /api/refresh -------------------------------------------------------------

test("/api/refresh is rate limited per user and coalesces concurrent runs", () => {
  const route = slice('app.post("/api/refresh"', "\n});\n");
  assert.match(route, /requireAuth,\s*refreshLimiter,/);
  assert.match(route, /if \(!_forcedRefresh\)/);
  assert.match(route, /\.finally\(\(\) => \{ _forcedRefresh = null; \}\)/);
  const lim = slice("const refreshLimiter = rateLimit(", "});");
  assert.match(lim, /windowMs:\s*60 \* 1000/);
  assert.match(lim, /max:\s*6\b/);
  assert.match(lim, /req\.session\.userId/);
});

// ---- scriptCheck ----------------------------------------------------------------

const scriptCheck = new Function("require", `${slice("function scriptCheck", "\n// TLS certificate expiry check")}\nreturn scriptCheck;`)(require);

const tmpDirs = [];
test.after(() => { for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true }); });
function tmpScript(body) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ss-script-"));
  tmpDirs.push(dir);
  const p = path.join(dir, "check.sh");
  fs.writeFileSync(p, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  return p;
}

const haveSh = fs.existsSync("/bin/sh");

test("scriptCheck settles when a background child keeps stdout open", { skip: !haveSh && "no /bin/sh", timeout: 10000 }, async () => {
  const p = tmpScript("sleep 4 &\necho healthy");
  const t0 = Date.now();
  const r = await scriptCheck(p, 3000);
  assert.ok(Date.now() - t0 < 2000, `took ${Date.now() - t0} ms`);
  assert.strictEqual(r.ok, true, JSON.stringify(r));
  assert.strictEqual(r.detail, "healthy");
});

test("scriptCheck SIGKILLs a script that ignores SIGTERM", { skip: !haveSh && "no /bin/sh", timeout: 10000 }, async () => {
  const p = tmpScript("trap '' TERM\nwhile :; do sleep 1; done");
  const t0 = Date.now();
  const r = await scriptCheck(p, 500);
  const took = Date.now() - t0;
  assert.ok(took < 4000, `took ${took} ms`);
  assert.strictEqual(r.ok, false);
});

test("scriptCheck still reports exit codes and output normally", { skip: !haveSh && "no /bin/sh" }, async () => {
  assert.deepStrictEqual(
    (({ ok, detail }) => ({ ok, detail }))(await scriptCheck(tmpScript("echo fine"), 3000)),
    { ok: true, detail: "fine" });
  const bad = await scriptCheck(tmpScript("echo nope >&2\nexit 3"), 3000);
  assert.strictEqual(bad.ok, false);
  assert.strictEqual(bad.detail, "nope");
  const missing = await scriptCheck("/nonexistent/definitely-not-here", 3000);
  assert.strictEqual(missing.ok, false);
});

// ---- watchdog ------------------------------------------------------------------

function loadWatchdog(ms) {
  const code = slice("function withCheckWatchdog", "\nasync function runChecks");
  class OmadaPlaneError extends Error { constructor(m, k) { super(m); this.kind = k; this.omadaPlane = true; } }
  const omadaCheckFailure = (type, e) => ({ type, ok: null, indeterminate: true, detail: e.message });
  return new Function("CHECK_WATCHDOG_MS", "OmadaPlaneError", "omadaCheckFailure",
    `${code}\nreturn withCheckWatchdog;`)(ms, OmadaPlaneError, omadaCheckFailure);
}

test("runChecks wraps every check in the watchdog", () => {
  assert.match(src, /const CHECK_WATCHDOG_MS = 90_000;/);
  assert.match(slice("async function runChecks", "\n}\n"), /withCheckWatchdog\(c, runOneCheck\(def, c\)\)/);
  assert.match(slice("async function runOneCheck", "\n}\n"), /c = \{ \.\.\.c, timeout: clampCheckTimeout\(c\.timeout\) \}/);
});

test("a hung check fails; a hung Omada check stays indeterminate; a fast one is untouched", async () => {
  const wd = loadWatchdog(50);
  const never = new Promise(() => {});
  const r1 = await wd({ type: "square_pos" }, never);
  assert.strictEqual(r1.ok, false);
  assert.match(r1.detail, /did not finish/);
  const r2 = await wd({ type: "omada_device", controller_id: 4 }, never);
  assert.strictEqual(r2.indeterminate, true);
  const r3 = await wd({ type: "ping" }, Promise.resolve({ type: "ping", ok: true }));
  assert.deepStrictEqual(r3, { type: "ping", ok: true });
});

// ---- admin error sinks -----------------------------------------------------------

test("admin 'Failed to load' messages are escaped", () => {
  assert.doesNotMatch(admin, /innerHTML[^;\n]*\$\{e\.message\}/);
  const n = (admin.match(/empty-state">[^`]*\$\{_escHtml\(e\.message\)\}/g) || []).length;
  assert.ok(n >= 9, `expected >= 9 escaped error sinks, saw ${n}`);
});
