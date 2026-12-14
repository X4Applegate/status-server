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
  const re = /await (?:undiciFetch|fetch)\(/g;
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
  const { Agent, fetch } = require("undici");
  return new Function("sanitizeRequestUrl", "UndiciAgent", "undiciFetch", "metadataLookup",
    `${code}\nreturn postWebhook;`)(u => new URL(u).toString(), Agent, fetch, require("node:dns").lookup);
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
  const rc = slice("async function runChecks", "\n}\n");
  assert.match(rc, /const originals = list\.map\(c => runOneCheck\(def, c\)\)/);
  assert.match(rc, /withCheckWatchdog\(list\[i\], p\)/);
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


// ---- review round 1 of v3.16.18 ------------------------------------------------

function loadAddressGuards() {
  const code = slice("const CONTROLLER_BLOCKLIST", "async function assertAllowedControllerHost");
  return new Function("net", "require", `${code}\nreturn { isPrivateOrLocalIp, ipInList, METADATA_BLOCKLIST, guardedLookup, controllerLookup, metadataLookup };`)(require("node:net"), require);
}

test("controller address check covers all of loopback, CGNAT, 0/8 and IPv4-mapped forms", () => {
  const { isPrivateOrLocalIp } = loadAddressGuards();
  for (const bad of ["2002:7f00:1::1", "2001:0:1::1", "192.88.99.1", "127.0.0.1", "127.0.0.2", "127.255.255.254", "0.1.2.3", "10.8.0.1", "100.64.1.1",
                     "169.254.169.254", "172.16.0.1", "192.168.1.1", "224.0.0.1",
                     "::1", "::", "::ffff:7f00:1", "::ffff:127.0.0.1", "::ffff:a9fe:a9fe", "fd00::1", "fe80::1", "[::1]"]) {
    assert.strictEqual(isPrivateOrLocalIp(bad), true, bad);
  }
  for (const ok of ["8.8.8.8", "1.1.1.1", "50.191.208.171", "2606:4700:4700::1111", "network.example.com"]) {
    assert.strictEqual(isPrivateOrLocalIp(ok), false, ok);
  }
});

test("sanitizeRequestUrl blocks metadata in every normalised form but keeps LAN monitoring", () => {
  const code = slice("const CONTROLLER_BLOCKLIST", "async function assertAllowedControllerHost")
    + slice("const BLOCKED_METADATA_HOSTS", "function sanitizePathSegment");
  const { sanitizeRequestUrl } = new Function("net", "require", `${code}\nreturn { sanitizeRequestUrl };`)(require("node:net"), require);
  for (const bad of ["http://169.254.169.254/latest/", "http://[::ffff:169.254.169.254]/", "http://[::ffff:a9fe:a9fe]/",
                     "http://metadata.google.internal./computeMetadata/v1/", "http://169.254.170.2/", "http://[fd00:ec2::254]/", "http://100.100.100.200/latest/meta-data/"]) {
    assert.throws(() => sanitizeRequestUrl(bad), /metadata/, bad);
  }
  for (const ok of ["http://10.8.0.1:9108/", "http://192.168.1.10/", "http://100.100.100.100/", "https://example.com/x?y=1"]) {
    assert.doesNotThrow(() => sanitizeRequestUrl(ok), ok);
  }
});

test("guardedLookup refuses a blocked resolution in both call shapes and passes others", async () => {
  const { guardedLookup } = loadAddressGuards();
  const isLoop = a => a === "127.0.0.1" || a === "::1";
  const blocked = guardedLookup(isLoop, "test");
  const open = guardedLookup(() => false, "test");
  const call = (fn, opts) => new Promise(r => fn("localhost", opts, (err, addr, fam) => r({ err, addr, fam })));
  for (const opts of [{}, { all: true }, 0]) {
    const r = await call(blocked, opts);
    assert.ok(r.err, `expected refusal for ${JSON.stringify(opts)}`);
    assert.strictEqual(r.err.code, "EADDRBLOCKED");
  }
  const one = await call(open, {});
  assert.ok(isLoop(one.addr), JSON.stringify(one));
  const all = await call(open, { all: true });
  assert.ok(Array.isArray(all.addr) && all.addr.length >= 1);
});

test("a controller socket that resolves to a blocked address never connects (real undici)", async () => {
  const { guardedLookup } = loadAddressGuards();
  const { Agent, fetch } = require("undici");
  let hits = 0;
  const srv = await listen((req, res) => { hits++; res.end("{}"); });
  const port = srv.server.address().port;
  try {
    const agent = new Agent({ connect: { lookup: guardedLookup(a => a === "127.0.0.1" || a === "::1", "controller") } });
    await assert.rejects(fetch(`http://localhost:${port}/api/info`, { dispatcher: agent, redirect: "manual" }));
    assert.strictEqual(hits, 0);
    const okAgent = new Agent({ connect: { lookup: guardedLookup(() => false, "controller") } });
    const r = await fetch(`http://localhost:${port}/api/info`, { dispatcher: okAgent, redirect: "manual" });
    assert.strictEqual(r.status, 200);
    await agent.close(); await okAgent.close();
  } finally { srv.server.close(); }
});

test("requests that pass a dispatcher use undici's own fetch", () => {
  assert.match(src, /const \{ Agent: UndiciAgent, fetch: undiciFetch \} = require\("undici"\);/);
  const re = /await (undiciFetch|fetch)\(/g; let m;
  while ((m = re.exec(src))) {
    const rest = src.slice(m.index, m.index + 900);
    const call = rest.slice(0, rest.search(/\}\s*\)\s*;|\)\s*;/) + 3);
    if (call.includes("dispatcher:")) assert.strictEqual(m[1], "undiciFetch", call);
  }
});

test("webhooks and HTTP checks refuse metadata addresses at connect time", () => {
  const pw = slice("async function postWebhook", "async function sendEmailAlert");
  assert.strictEqual((pw.match(/dispatcher: webhookAgent\(\)/g) || []).length, 2);
  assert.match(src, /new UndiciAgent\(\{ connect: \{ lookup: metadataLookup \} \}\)/);
  assert.match(slice("function httpCheck", "\nfunction udpCheck"), /const reqOpts = \{ timeout, lookup: metadataLookup \};/);
});

test("Omada token redirect is a base-URL error, not an auth failure", () => {
  const tok = slice("async function omadaGetToken", "async function omadaAuthedGet");
  const i = tok.indexOf("r.status >= 300 && r.status < 400");
  const j = tok.indexOf("omadaNoteAuthFailure(controller.id, `token HTTP");
  assert.ok(i > 0 && j > i, "redirect branch must come before the auth-failure branch");
  assert.match(tok.slice(i, j), /OmadaPlaneError\([^)]*fix the base URL[^)]*"http"\)/);
});

test("outbound-heavy admin routes are rate limited per user", () => {
  for (const r of ['post("/api/admin/webhooks/:id/test"', 'get("/api/admin/omada-controllers/:id/sites"',
                   'get("/api/admin/omada-controllers/:id/sites/:siteId/devices"', 'get("/api/admin/unifi-controllers/:id/sites"',
                   'get("/api/admin/unifi-controllers/:id/sites/:site/devices"', 'post("/api/admin/omada-controllers"',
                   'put("/api/admin/omada-controllers/:id"', 'post("/api/admin/unifi-controllers"', 'put("/api/admin/unifi-controllers/:id"']) {
    assert.ok(src.includes(`app.${r}, requireAuth, outboundLimiter,`), r);
  }
  assert.ok(src.includes('app.get("/api/admin/geocode", requireAuth, geocodeLimiter,'));
  // No limiter keys on req.ip without ipKeyGenerator (express-rate-limit ERR_ERL_KEY_GEN_IPV6).
  for (const m of src.matchAll(/keyGenerator:\s*([^\n]*)/g)) assert.doesNotMatch(m[1], /req\.ip/);
});

test("/api/refresh answers within a bounded wait", () => {
  const route = slice('app.post("/api/refresh"', "\n});\n");
  assert.match(route, /setTimeout\(\(\) => r\(true\), 15_000\)/);
  assert.match(route, /pending:true/);
  assert.match(route, /_forcedRefresh\.catch\(e => addLog\(/);
});

test("runChecks reports the in-flight release only after the real checks settle", async () => {
  const code = slice("async function runChecks", "\nasync function runOneCheck");
  let release;
  const hung = new Promise(r => { release = r; });
  const runOneCheck = (def, c) => c.type === "hang" ? hung : Promise.resolve({ type: c.type, ok: true });
  const withCheckWatchdog = (c, p) => c.type === "hang" ? Promise.resolve({ type: "hang", ok: false, detail: "watchdog" }) : p;
  const runChecks = new Function("runOneCheck", "withCheckWatchdog", `${code}\nreturn runChecks;`)(runOneCheck, withCheckWatchdog);
  let settled = false;
  const res = await runChecks({ checks: [{ type: "ping" }, { type: "hang" }] }, () => { settled = true; });
  assert.strictEqual(res[1].detail, "watchdog");
  await new Promise(r => setTimeout(r, 20));
  assert.strictEqual(settled, false, "must stay in flight while the hung check is still running");
  release({ type: "hang", ok: true });
  await new Promise(r => setTimeout(r, 20));
  assert.strictEqual(settled, true);
});

test("scriptCheck kills what the script left running in the background", { skip: !haveSh && "no /bin/sh", timeout: 10000 }, async () => {
  const p = tmpScript("sleep 30 &\necho $!");
  const r = await scriptCheck(p, 3000);
  const pid = Number(r.detail);
  assert.ok(pid > 1, JSON.stringify(r));
  await new Promise(res => setTimeout(res, 300));
  // Gone, or a zombie waiting to be reaped: inside a container whose PID 1 is a
  // plain shell (the test harness), a killed orphan stays a zombie. In the
  // image, tini reaps it.
  const alive = () => {
    try { process.kill(pid, 0); } catch (e) { if (e.code === "ESRCH") return false; throw e; }
    try { return !/^\d+ \(.*\) Z/.test(fs.readFileSync(`/proc/${pid}/stat`, "utf8")); } catch { return false; }
  };
  assert.strictEqual(alive(), false, "background child must be gone");
});

test("scriptCheck caps the total output it keeps", () => {
  const body = slice("function scriptCheck", "\n// TLS certificate expiry check");
  assert.match(body, /if \(stdout\.length < 500\) stdout = \(stdout \+ d\.toString\(\)\)\.slice\(0, 500\)/);
  assert.match(body, /detached: true/);
  assert.match(body, /process\.kill\(-child\.pid, "SIGKILL"\)/);
});

test("api-keys load error is escaped too", () => {
  assert.ok(admin.includes('Failed to load: ${_escHtml(d.error || r.statusText)}'));
  assert.ok(!admin.includes('Failed to load: ${d.error || r.statusText}'));
});
