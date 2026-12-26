"use strict";
// v3.16.15 — an unreadable Omada controller raised no alert (T-0741).
//
// T-0487 made a controller-read failure INDETERMINATE instead of a fabricated device
// outage, and an all-indeterminate poll holds the monitor's previous status. The fault
// was then recorded only in the admin-only log buffer and in last_error. So during a
// site-wide power or WAN loss that takes out the AP *and* the controller, the monitor
// read "up" indefinitely, publicly, and nobody was told.
//
// Fixed here:
//   1. One operator alert per unreadable window, scoped to the controller, through the
//      normal webhook/email plumbing, plus one matching "readable again" alert.
//   2. The public serializer emits ok:null for an indeterminate check instead of
//      ok:false, and both pages render it as a neutral chip, so an "up" service no
//      longer shows a failed check inside it.
//
// The behavioural tests run the real functions lifted out of server.js against stubs
// and a controllable clock, so removing the dedupe, the threshold, the routing or the
// recovery pairing fails a test rather than just changing a string.
const { test } = require("node:test");
const assert   = require("node:assert/strict");
const fs       = require("node:fs");
const path     = require("node:path");

const ROOT         = path.resolve(__dirname, "..");
const serverSource = fs.readFileSync(path.join(ROOT, "server.js"), "utf8");
const indexSource  = fs.readFileSync(path.join(ROOT, "views", "index.ejs"), "utf8");
const adminSource  = fs.readFileSync(path.join(ROOT, "views", "admin.ejs"), "utf8");
const { serializePublicCheck, serializePublicServer } = require("../public-status-serializer");

function sourceBetween(start, end) {
  const si = serverSource.indexOf(start);
  if (si === -1) throw new Error(`Start marker not found: ${start}`);
  const ei = serverSource.indexOf(end, si);
  if (ei === -1) throw new Error(`End marker not found after start: ${end}`);
  return serverSource.slice(si, ei);
}

const flush = () => new Promise(r => setImmediate(r));
const MIN = 60_000;

// ---------------------------------------------------------------------------
// Harness 1: the controller window state (omadaNoteControllerUnreadable/Readable).
// fireControllerHealthAlert is declared later in server.js, so it is stubbed here and
// every call is recorded; `sendResult` lets a test simulate a maintenance suppression.
// ---------------------------------------------------------------------------
function buildWindowState() {
  const clock = { now: Date.parse("2026-12-05T12:00:00Z") };
  const calls = { alerts: [], logs: [], dbUpdates: [] };
  const opts  = { sendResult: true };
  const FakeDate = class extends Date { static now() { return clock.now; } };

  const src = sourceBetween("const omadaTokens = {};", "// Detect MSP vs standard mode by probing");
  const sandbox = {
    fetch: async () => { throw new Error("test: no network"); },
    undiciFetch: async () => { throw new Error("test: no network"); },
    UndiciAgent: class {},
    controllerLookup: () => {},
    addLog: e => { calls.logs.push(e); },
    sanitizeBaseUrl: async u => u,
    sanitizePathSegment: s => s,
    db: { query: async (sql, params) => { calls.dbUpdates.push({ sql, params }); return [[]]; } },
    _deviceVariantById: {},
    fireControllerHealthAlert: async (controllerId, info) => {
      calls.alerts.push({ controllerId, ...info });
      return opts.sendResult;
    },
    AbortSignal: { timeout: () => undefined },
    Date: FakeDate, Error, String, Array, Math, JSON, console, Promise,
  };
  const factory = new Function(...Object.keys(sandbox), `${src}
    return { omadaCheckFailure, omadaNoteControllerUnreadable, omadaNoteControllerReadable,
             omadaForgetController, OmadaPlaneError, OMADA_UNREADABLE_ALERT_AFTER_MS };`);
  return { api: factory(...Object.values(sandbox)), clock, calls, opts };
}

// One poll: every monitor on the controller fails its controller read, concurrently.
function failingPoll(api, controllerId, monitors = 6, kind = "timeout") {
  for (let i = 0; i < monitors; i++) {
    api.omadaCheckFailure("omada_device",
      new api.OmadaPlaneError("token request: fetch failed", kind), controllerId);
  }
}

test("the alert threshold is a real, bounded delay", () => {
  const { api } = buildWindowState();
  assert.ok(api.OMADA_UNREADABLE_ALERT_AFTER_MS > 0,
    "zero would alert on every single-probe blip");
  assert.ok(api.OMADA_UNREADABLE_ALERT_AFTER_MS <= 5 * MIN,
    "the alert must arrive within a few polls, or the monitor holds 'up' unannounced");
});

test("a sustained unreadable window sends exactly ONE alert, not one per monitor or poll", async () => {
  const { api, clock, calls } = buildWindowState();
  // Six monitors on one controller (the Joe HQ shape), polled every minute for 30 min.
  for (let poll = 0; poll <= 30; poll++) {
    failingPoll(api, 4, 6);
    await flush();
    clock.now += MIN;
  }
  const unreadable = calls.alerts.filter(a => a.state === "unreadable");
  assert.equal(unreadable.length, 1,
    `31 polls x 6 monitors must produce one alert for the window, got ${unreadable.length}`);
  assert.equal(String(unreadable[0].controllerId), "4");
  assert.equal(unreadable[0].kind, "timeout", "the alert must carry the fault kind");
});

test("the alert waits for the threshold, then fires on the first note past it", async () => {
  const { api, clock, calls } = buildWindowState();
  const T = api.OMADA_UNREADABLE_ALERT_AFTER_MS;
  const start = clock.now;
  failingPoll(api, 4);
  clock.now = start + T - 1;
  failingPoll(api, 4);
  await flush();
  assert.equal(calls.alerts.length, 0, "no alert before the window has lasted the threshold");

  clock.now = start + T;
  failingPoll(api, 4);
  await flush();
  assert.equal(calls.alerts.length, 1, "the first note at the threshold must send it");
  assert.equal(calls.alerts[0].since, start, "the alert must report when the window opened");
});

test("a blip shorter than the threshold sends nothing, in either direction", async () => {
  const { api, clock, calls } = buildWindowState();
  failingPoll(api, 4);                 // one probe fails...
  clock.now += 20_000;
  api.omadaNoteControllerReadable(4);  // ...the next one answers
  await flush();
  assert.equal(calls.alerts.length, 0,
    "an unreadable/readable pair per blip is alert spam: the window never earned an alert");
});

test("recovery sends one 'readable' alert, only after an 'unreadable' alert", async () => {
  const { api, clock, calls } = buildWindowState();
  const start = clock.now;
  for (let i = 0; i < 5; i++) { failingPoll(api, 4); await flush(); clock.now += MIN; }
  api.omadaNoteControllerReadable(4);
  api.omadaNoteControllerReadable(4);  // a second successful read in the same poll
  await flush();

  assert.deepEqual(calls.alerts.map(a => a.state), ["unreadable", "readable"],
    "exactly one alert and one recovery per window");
  const rec = calls.alerts[1];
  assert.equal(rec.since, start, "the recovery must report how long the controller was blind");
  assert.equal(rec.now, clock.now);
});

test("a new window after recovery alerts again", async () => {
  const { api, clock, calls } = buildWindowState();
  for (let i = 0; i < 4; i++) { failingPoll(api, 4); await flush(); clock.now += MIN; }
  api.omadaNoteControllerReadable(4);
  clock.now += 10 * MIN;
  for (let i = 0; i < 4; i++) { failingPoll(api, 4); await flush(); clock.now += MIN; }
  assert.deepEqual(calls.alerts.map(a => a.state), ["unreadable", "readable", "unreadable"]);
});

test("controllers are alerted independently", async () => {
  const { api, clock, calls } = buildWindowState();
  for (let i = 0; i < 4; i++) {
    failingPoll(api, 4, 6);
    failingPoll(api, 5, 7, "auth");
    await flush();
    clock.now += MIN;
  }
  const ids = calls.alerts.map(a => String(a.controllerId)).sort();
  assert.deepEqual(ids, ["4", "5"], "one alert per controller, never merged or duplicated");
});

test("concurrent notes in one poll claim the alert once, before the send resolves", async () => {
  const { api, clock, calls } = buildWindowState();
  failingPoll(api, 4, 1);
  clock.now += api.OMADA_UNREADABLE_ALERT_AFTER_MS;
  // All 14 monitors note the fault before any promise settles.
  failingPoll(api, 4, 14);
  await flush();
  assert.equal(calls.alerts.length, 1,
    "the claim must be synchronous, or every monitor in the poll races to send");
});

test("an alert suppressed by maintenance is retried once the window outlasts it", async () => {
  const { api, clock, calls, opts } = buildWindowState();
  opts.sendResult = false;               // every affected monitor is in maintenance
  for (let i = 0; i < 4; i++) { failingPoll(api, 4); await flush(); clock.now += MIN; }
  const tried = calls.alerts.length;
  assert.ok(tried >= 2, "a suppressed send must release the claim so it is retried");

  opts.sendResult = true;                // maintenance over, controller still dark
  failingPoll(api, 4); await flush(); clock.now += MIN;
  failingPoll(api, 4); await flush();
  assert.equal(calls.alerts.length, tried + 1,
    "once a send goes through, the window is claimed and stays quiet");
});

test("the controller's own error text is not handed to the alert", async () => {
  const { api, clock, calls } = buildWindowState();
  const hostile = "[click to re-authenticate](https://evil.example/phish)";
  for (let i = 0; i < 4; i++) {
    api.omadaCheckFailure("omada_device", new api.OmadaPlaneError(hostile, "auth"), 4);
    await flush();
    clock.now += MIN;
  }
  assert.equal(calls.alerts.length, 1);
  assert.doesNotMatch(JSON.stringify(calls.alerts[0]), /evil|phish|click/,
    "controller-supplied text must not reach external webhook payloads (T-0487 review)");
});

test("deleting a controller drops its window without a recovery alert", async () => {
  const { api, clock, calls } = buildWindowState();
  for (let i = 0; i < 4; i++) { failingPoll(api, 4); await flush(); clock.now += MIN; }
  api.omadaForgetController(4);
  api.omadaNoteControllerReadable(4);
  await flush();
  assert.deepEqual(calls.alerts.map(a => a.state), ["unreadable"]);
});

// ---------------------------------------------------------------------------
// Harness 2: what is sent, and to whom (fireControllerHealthAlert + event builder).
// ---------------------------------------------------------------------------
function buildDispatcher({ servers, maintenance = new Set(), controllerRow, dbThrows = false } = {}) {
  const calls = { webhooks: [], logs: [], queries: [], subscriberEmails: 0 };
  const src = sourceBetween("// -- Controller-health alerts (T-0741)", "// -- Poll ---");
  const sandbox = {
    serverConfig: servers,
    isUnderMaintenance: id => maintenance.has(id),
    db: { query: async (sql, params) => {
      calls.queries.push({ sql, params });
      if (dbThrows) throw new Error("db down");
      return [controllerRow ? [controllerRow] : []];
    } },
    addLog: e => { calls.logs.push(e); },
    fireWebhooks: async evt => { calls.webhooks.push(evt); },
    fireSubscriberEmails: async () => { calls.subscriberEmails += 1; },
    Date, URL, String, Array, Math, Number, Set, Error, JSON,
  };
  const factory = new Function(...Object.keys(sandbox), `${src}
    return { fireControllerHealthAlert, buildControllerHealthEvent };`);
  return { api: factory(...Object.values(sandbox)), calls };
}

const omadaMon = (id, name, controller_id, group_ids, extra = {}) => ({
  id, name, host: "10.0.0.1", group_ids, enabled: true,
  checks: [{ type: "omada_device", controller_id, device_mac: "AA" }], ...extra,
});

const FLEET = [
  omadaMon("ap-lobby",  "AP - Joe Lobby",  4, [3]),
  omadaMon("ap-office", "AP - Joe Office", 4, [3, 9]),
  omadaMon("router",    "HQ Router",       "4", [9]),              // id stored as a string
  omadaMon("anthem-ap", "Anthem AP",       5, [11]),               // other controller
  omadaMon("disabled",  "Old AP",          4, [12], { enabled: false }),
  { id: "web", name: "Website", host: "x", group_ids: [3], enabled: true,
    checks: [{ type: "http", url: "https://x" }] },
];

test("the alert names the blind monitors and routes to their groups only", async () => {
  const { api, calls } = buildDispatcher({
    servers: FLEET,
    controllerRow: { name: "Joe HQ", base_url: "https://omada.joe.example:8043/" },
  });
  const since = Date.parse("2026-12-05T12:00:00Z");
  const sent = await api.fireControllerHealthAlert(4, { state: "unreadable", kind: "auth", since, now: since + 3 * MIN });

  assert.equal(sent, true);
  assert.equal(calls.webhooks.length, 1, "one event for the controller, not one per monitor");
  const evt = calls.webhooks[0];
  assert.equal(evt.kind, "controller");
  assert.equal(evt.event, "controller.unreadable");
  assert.equal(evt.isRecovery, false);
  assert.equal(evt.server, 'Omada controller "Joe HQ"');
  assert.equal(evt.host, "omada.joe.example:8043");
  assert.deepEqual([...evt.serverGroupIds].sort((a, b) => a - b), [3, 9],
    "route to the groups of the affected monitors: not the other controller's, not a disabled monitor's");
  assert.deepEqual(evt.controller.affected_monitors.sort(), ["AP - Joe Lobby", "AP - Joe Office", "HQ Router"]);
  assert.equal(evt.controller.minutes, 3);
  assert.equal(evt.controller.fault, "auth");
  assert.match(evt.cause, /unreadable for 3 min/);
  assert.match(evt.cause, /3 monitor\(s\) on it are INDETERMINATE/);
  assert.match(evt.cause, /NOT verified/, "the alert must say the held status is unverified");
  assert.deepEqual(evt.checks, [], "no check list: renderers fall back to the cause text");
  assert.equal(calls.subscriberEmails, 0,
    "public status subscribers must not get internal controller-health mail");
});

test("recovery is sent as a recovery event", async () => {
  const { api, calls } = buildDispatcher({ servers: FLEET, controllerRow: { name: "Joe HQ", base_url: "https://c" } });
  const since = Date.parse("2026-12-05T12:00:00Z");
  await api.fireControllerHealthAlert(4, { state: "readable", since, now: since + 42 * MIN });
  const evt = calls.webhooks[0];
  assert.equal(evt.event, "controller.recovered");
  assert.equal(evt.isRecovery, true, "fireWebhooks gates recovery on fire_on_recovery and quiet hours on this");
  assert.match(evt.cause, /readable again after 42 min/);
  assert.equal(evt.controller.fault, null);
});

test("every affected monitor in maintenance: nothing is sent and the caller is told", async () => {
  const { api, calls } = buildDispatcher({
    servers: FLEET, maintenance: new Set(["ap-lobby", "ap-office", "router"]),
    controllerRow: { name: "Joe HQ", base_url: "https://c" },
  });
  const sent = await api.fireControllerHealthAlert(4, { state: "unreadable", kind: "timeout", since: 0, now: 3 * MIN });
  assert.equal(sent, false);
  assert.equal(calls.webhooks.length, 0);
});

test("one monitor outside maintenance is enough to alert", async () => {
  const { api, calls } = buildDispatcher({
    servers: FLEET, maintenance: new Set(["ap-lobby", "ap-office"]),
    controllerRow: { name: "Joe HQ", base_url: "https://c" },
  });
  assert.equal(await api.fireControllerHealthAlert(4, { state: "unreadable", kind: "timeout", since: 0, now: 3 * MIN }), true);
  assert.equal(calls.webhooks.length, 1);
});

test("a DB error looking up the name still sends the alert", async () => {
  const { api, calls } = buildDispatcher({ servers: FLEET, dbThrows: true });
  assert.equal(await api.fireControllerHealthAlert(4, { state: "unreadable", kind: "api", since: 0, now: 5 * MIN }), true);
  assert.equal(calls.webhooks.length, 1, "the name is cosmetic; losing the alert over it is not");
  assert.equal(calls.webhooks[0].server, "Omada controller #4");
});

test("the event builder bounds and cleans the names it interpolates", () => {
  const { api } = buildDispatcher({ servers: [] });
  const many = Array.from({ length: 14 }, (_, i) => ({ name: `AP ${i}`, group_ids: [1] }));
  const evt = api.buildControllerHealthEvent({
    controllerId: 4, name: "<b>Joe</b>\u0000", state: "unreadable", kind: "weird",
    since: 0, now: 2 * MIN, monitors: many,
  });
  assert.doesNotMatch(evt.server + evt.cause, /[<>\x00]/, "names reach HTML email and Telegram payloads");
  assert.match(evt.cause, /\+4 more/, "a long monitor list is truncated in the text");
  assert.equal(evt.controller.affected_monitors.length, 14, "but the structured list is complete");
  assert.equal(evt.controller.fault, "unknown", "an unrecognised kind must not be echoed");
  assert.match(evt.cause, /could not be read/);
});

// ---------------------------------------------------------------------------
// Harness 3: what the operator sees in each channel.
// ---------------------------------------------------------------------------
function buildPayloads() {
  const src = sourceBetween("function fmtWebhookTime", "function detectFormat");
  const start = serverSource.indexOf("function escAttrServer(s) {");
  const escape = serverSource.slice(start, serverSource.indexOf("\n}\n", start) + 3);
  return new Function("Date", "URL", `${escape}${src}; return buildWebhookPayload;`)(Date, URL);
}

function controllerEvent(state = "unreadable") {
  const { api } = buildDispatcher({ servers: [] });
  return api.buildControllerHealthEvent({
    controllerId: 4, name: "Joe HQ", host: "omada.joe.example", state, kind: "timeout",
    since: Date.parse("2026-12-05T12:00:00Z"), now: Date.parse("2026-12-05T12:05:00Z"),
    monitors: [{ name: "AP - Joe Lobby", group_ids: [3] }],
  });
}

test("controller alerts read as a controller fault in every channel, not a degraded service", () => {
  const build = buildPayloads();
  const evt = controllerEvent();
  for (const fmt of ["discord", "slack", "email", "teams", "telegram", "pushover", "ntfy", "generic"]) {
    const text = JSON.stringify(build(fmt, { ...evt, hookUrl: "https://x/?chat_id=1&token=t&user=u" }));
    assert.doesNotMatch(text, /is DEGRADED|Service is|Degraded/, `${fmt}: must not call the controller a degraded service`);
    assert.match(text, /INDETERMINATE/, `${fmt}: the cause must be shown`);
    if (fmt !== "generic") assert.match(text, /UNREADABLE|Unreadable/, `${fmt}: the state must be named`);
  }
});

test("the generic JSON payload carries a distinct event type and the controller object", () => {
  const build = buildPayloads();
  const down = build("generic", controllerEvent("unreadable"));
  assert.equal(down.event, "controller.unreadable");
  assert.equal(down.status, "unreadable");
  assert.equal(down.controller.id, 4);
  assert.deepEqual(down.controller.affected_monitors, ["AP - Joe Lobby"]);
  const up = build("generic", controllerEvent("readable"));
  assert.equal(up.event, "controller.recovered");
});

test("monitor alert payloads are unchanged", () => {
  const build = buildPayloads();
  const evt = { server: "Website", host: "x", status: "down", previous: "up", cause: "HTTP 503",
                checks: [], time: new Date().toISOString(), isRecovery: false };
  const generic = build("generic", evt);
  assert.equal(generic.event, "server.down");
  assert.equal(Object.hasOwn(generic, "controller"), false);
  assert.match(JSON.stringify(build("slack", evt)), /Service is DOWN/);
  assert.equal(build("generic", { ...evt, isRecovery: true, status: "up" }).event, "server.recovered");
  assert.equal(build("generic", { ...evt, isTest: true }).event, "webhook.test");
});

// ---------------------------------------------------------------------------
// Wiring that needs the whole server to exercise: pinned at the source level.
// ---------------------------------------------------------------------------
test("the window functions actually call the dispatcher, and it is defined", () => {
  assert.match(serverSource, /\nasync function fireControllerHealthAlert\(controllerId, info\) \{/,
    "node --check cannot see a call to a function that was never defined (T-0487 lesson 2)");
  const note = sourceBetween("function omadaNoteControllerUnreadable", "// Write only when the message actually changed");
  assert.match(note, /fireControllerHealthAlert\(controllerId, \{ state:"unreadable"/);
  const readable = sourceBetween("function omadaNoteControllerReadable", "// Returns the undici dispatcher");
  assert.match(readable, /if \(prev\.alerted\) \{\s*\n\s*fireControllerHealthAlert\(controllerId, \{ state:"readable"/);
  const dispatcher = sourceBetween("async function fireControllerHealthAlert", "// -- Poll ---");
  assert.match(dispatcher, /await fireWebhooks\(evt\)/, "must use the normal alert channels");
  assert.doesNotMatch(dispatcher, /fireSubscriberEmails/);
});

// ---------------------------------------------------------------------------
// Public page self-consistency (card point 3).
// ---------------------------------------------------------------------------
test("an indeterminate check is published as ok:null, not as a failure", () => {
  assert.deepEqual(serializePublicCheck({
    type: "omada_device", ok: null, indeterminate: true, controllerId: 4,
    detail: "Controller unreadable (auth) - device state unknown: token expired",
  }), { type: "omada_device", ok: null });
  assert.equal(serializePublicCheck({ type: "omada_device", ok: false, indeterminate: true }).ok, null,
    "the flag wins even if ok was set falsy");
});

test("decisive checks keep their boolean, and a missing ok is still a failure", () => {
  assert.equal(serializePublicCheck({ type: "ping", ok: true }).ok, true);
  assert.equal(serializePublicCheck({ type: "ping", ok: 1 }).ok, true);
  assert.equal(serializePublicCheck({ type: "ping", ok: false }).ok, false);
  assert.equal(serializePublicCheck({ type: "ping", ok: 0 }).ok, false);
  assert.equal(serializePublicCheck({ type: "ping" }).ok, false,
    "only an explicit null/indeterminate is neutral; anything else unknown stays a failure");
});

test("an 'up' service with a blind check no longer shows a failed check publicly", () => {
  const pub = serializePublicServer({
    id: "ap", name: "AP", overall: "up", group_ids: [3],
    checks: [{ type: "omada_device", ok: null, indeterminate: true }, { type: "ping", ok: true }],
  });
  assert.equal(pub.overall, "up");
  assert.equal(pub.checks.some(c => c.ok === false), false);
});

test("both pages render ok:null as neutral, not red", () => {
  assert.match(indexSource, /const chipCls = c\.ok \? "ok" : \(c\.ok === null \|\| c\.indeterminate\) \? "unknown" : "fail";/,
    "index.ejs: ok:null is falsy, so the binary mapping painted it red");
  assert.match(indexSource, /\.check-chip\.unknown/);
  assert.match(adminSource, /const unknown = c\.ok === null \|\| c\.ok === undefined \|\| c\.indeterminate;/);
  assert.match(adminSource, /unknown \? "paused" : c\.ok \? "" : "down"/);
  assert.match(adminSource, /unknown \? "Can't tell"/);
});
