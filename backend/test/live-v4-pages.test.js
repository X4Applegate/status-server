"use strict";
// Live tests for the redesign's routes: who can open the admin addresses, and
// what the dashboard timeline and daily uptime return to each kind of user.
// Skipped unless TEST_DB_HOST is set; see scripts/test-with-db.sh.
const { describe, test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { skip, startApp, client, setupAdmin, login, query } = require("../test-support/live-app");

describe("live: admin addresses, timeline and daily uptime", { skip }, () => {
  let app, admin, viewer, manager, a, b, pageA, pageB, managerId;
  before(async () => {
    app = await startApp();
    admin = await setupAdmin(app);
    const make = async name => (await admin.post("/api/admin/servers", { name, host: "127.0.0.1", poll_interval_sec: 3600, checks: [{ type: "tcp", port: 9, timeout: 500 }] })).json.id;
    a = await make("Seen"); b = await make("Hidden");
    pageA = (await admin.post("/api/admin/groups", { name: "Page A", slug: "a", public_enabled: 1, server_ids: [a] })).json.id;
    pageB = (await admin.post("/api/admin/groups", { name: "Page B", slug: "b", public_enabled: 0, server_ids: [b] })).json.id;
    for (const role of ["viewer", "manager"]) {
      const r = await admin.post("/api/admin/users", { username: `${role}1`, password: `${role}1-password`, role, allowed_group_ids: [pageA] });
      assert.equal(r.status, 200, r.text);
    }
    viewer = await login(app, "viewer1", "viewer1-password");
    manager = await login(app, "manager1", "manager1-password");
    managerId = (await admin.get("/api/admin/users")).json.find(u => u.username === "manager1").id;
    await query(app.dbName, "DELETE FROM status_incidents");
    const add = (id, name, from, to, open = 1) => query(app.dbName,
      `INSERT INTO status_incidents (server_id, server_name, started_at, ended_at, public) VALUES (?,?,DATE_SUB(NOW(), INTERVAL ? HOUR),${to === null ? "NULL" : "DATE_SUB(NOW(), INTERVAL ? HOUR)"},?)`,
      [id, name, from, ...(to === null ? [] : [to]), open]);
    await add(a, "Seen", 3, 2); await add(a, "Seen", 100, 99); await add(a, "Seen", 5, 4, 0); await add(b, "Hidden", 1, null);
    await query(app.dbName, "INSERT INTO status_maintenance_windows (server_id,title,start_time,end_time) VALUES (?,?,DATE_SUB(NOW(), INTERVAL 10 HOUR),DATE_SUB(NOW(), INTERVAL 9 HOUR))", [b, "Work"]);
    await query(app.dbName, "DELETE FROM status_uptime_daily");
    await query(app.dbName, "INSERT INTO status_uptime_daily (server_id, day, total, up) VALUES (?,DATE_SUB(CURDATE(), INTERVAL 3 DAY),1000,999),(?,DATE_SUB(CURDATE(), INTERVAL 200 DAY),10,1),(?,DATE_SUB(CURDATE(), INTERVAL 2 DAY),0,0),(?,DATE_SUB(CURDATE(), INTERVAL 1 DAY),30000,29999)", [a, a, a, b]);
  });
  after(async () => { if (app) await app.destroy(); });

  test("signed out: every admin address goes to sign-in, and the data needs a session", async () => {
    const anon = client(app);
    for (const p of ["/admin", "/admin/services", "/admin/services/x/edit", "/admin/settings/email"]) {
      const r = await anon.get(p);
      assert.equal(r.status, 302, p);
      assert.match(r.headers.get("location"), /\/login/, p);
    }
    assert.equal((await anon.get("/api/admin/timeline")).status, 401);
    assert.equal((await anon.get("/api/admin/days")).status, 401);
  });

  test("signed in: deep addresses open the admin page", async () => {
    for (const p of ["/admin", "/admin/services/anything/edit", "/admin/integrations/omada"]) {
      const r = await admin.get(p);
      assert.equal(r.status, 200, p);
      assert.match(r.text, /admin-pages\.js/);
    }
  });

  test("timeline: only spans inside the range, with open ones left open", async () => {
    const day = (await admin.get("/api/admin/timeline?hours=24")).json.services;
    assert.equal(day[a].length, 2);
    assert.deepEqual(day[b].map(x => [x.kind, x.to === null]).sort(), [["maintenance", false], ["problem", true]]);
    assert.equal((await admin.get("/api/admin/timeline?hours=168")).json.services[a].length, 3);
    for (const bad of ["1", "100000", "24%20OR%201"]) assert.equal((await admin.get(`/api/admin/timeline?hours=${bad}`)).status, 400, bad);
  });

  test("timeline and days: a viewer gets only their pages, and no private incidents", async () => {
    for (const who of [viewer, manager]) {
      const spans = (await who.get("/api/admin/timeline?hours=24")).json.services;
      assert.deepEqual(Object.keys(spans), [String(a)]);
      assert.equal(spans[a].length, 1, "the private incident must stay hidden");
      assert.deepEqual(Object.keys((await who.get("/api/admin/days")).json.services), [String(a)]);
    }
  });

  test("days: rounds down, skips days without checks, stops at 90 days", async () => {
    const { today, services: days } = (await admin.get("/api/admin/days")).json;
    assert.equal(today, new Date().toLocaleDateString("en-CA", { timeZone: "America/Los_Angeles" }), "the app's own day");
    assert.deepEqual(Object.values(days[a]), [99.9]);
    assert.deepEqual(Object.values(days[b]), [99.99], "one failed check must not round up to 100");
    const anon = client(app);
    assert.deepEqual(Object.keys((await anon.get("/api/public/group/a/days")).json.services), [String(a)]);
    assert.equal((await anon.get(`/api/public/days/${b}`)).status, 404, "a service on no public page stays hidden");
    assert.equal((await viewer.get(`/api/public/days/${b}`)).status, 403);
  });

  test("a manager cannot act on services or pages they are not assigned to", async () => {
    const own = [["post", "/api/admin/servers/bulk", { ids: [a], action: "disable" }], ["post", "/api/admin/servers/bulk", { ids: [a], action: "enable" }],
      ["patch", `/api/admin/servers/${a}/status`, { status: "up" }], ["post", "/api/admin/servers/reorder", { id: a, direction: "down" }]];
    for (const [method, url, body] of own) assert.equal((await manager[method](url, body)).status, 200, `${url} ${JSON.stringify(body)}`);
    const refused = [
      ["post", "/api/admin/servers/bulk", { ids: [b], action: "disable" }], ["post", "/api/admin/servers/bulk", { ids: [a, b], action: "status", status: "down" }],
      ["post", "/api/admin/servers/bulk", { ids: [b], action: "delete" }], ["post", "/api/admin/servers/bulk", { ids: [a], action: "delete" }],
      ["post", "/api/admin/servers/bulk", { ids: [b], action: "move", group_id: pageA }],
      ["patch", `/api/admin/servers/${b}/status`, { status: "down" }], ["post", "/api/admin/servers/reorder", { id: b, direction: "up" }],
      ["post", "/api/admin/groups", { name: "Leak", slug: "leak", public_enabled: 1, server_ids: [b] }],
      ["post", "/api/admin/banners", { message: "everywhere" }], ["post", "/api/admin/banners", { message: "x", group_id: pageB }],
    ];
    for (const [method, url, body] of refused) assert.equal((await manager[method](url, body)).status, 403, `${url} ${JSON.stringify(body)}`);
    const rows = await query(app.dbName, "SELECT id, enabled FROM status_servers ORDER BY id");
    assert.ok(rows.length === 2 && rows.every(x => x.enabled === 1), JSON.stringify(rows));
  });

  test("a manager sees and edits only their own pages' announcements", async () => {
    const make = async (who, body) => { const r = await who.post("/api/admin/banners", body); assert.equal(r.status, 200, r.text); return r.json.id; };
    const everywhere = await make(admin, { message: "all" }), other = await make(admin, { message: "b", group_id: pageB }), mine = await make(manager, { message: "mine", group_id: pageA });
    assert.deepEqual((await manager.get("/api/admin/banners")).json.map(x => x.id), [mine]);
    assert.equal((await admin.get("/api/admin/banners")).json.length, 3);
    assert.equal((await manager.put(`/api/admin/banners/${mine}`, { message: "edited" })).status, 200);
    for (const [id, body] of [[everywhere, { message: "x" }], [other, { message: "x" }], [other, { group_id: pageA }], [mine, { group_id: pageB }], [mine, { group_id: null }]]) {
      assert.equal((await manager.put(`/api/admin/banners/${id}`, body)).status, 403, `${id} ${JSON.stringify(body)}`);
    }
    assert.equal((await viewer.get("/api/admin/banners")).status, 403);
  });

  test("an admin can save a manager with status pages; nobody else can", async () => {
    const row = (await admin.get("/api/admin/users")).json.find(u => u.id === managerId);
    assert.equal(row.role, "manager");
    assert.deepEqual(row.allowed_group_ids.map(Number), [Number(pageA)]);
    const r = await admin.put(`/api/admin/users/${managerId}`, { username: "manager1", role: "manager", allowed_group_ids: [] });
    assert.equal(r.status, 200, r.text);
    assert.deepEqual((await admin.get("/api/admin/users")).json.find(u => u.id === managerId).allowed_group_ids, []);
    assert.equal((await admin.put(`/api/admin/users/${managerId}`, { username: "manager1", role: "root" })).status, 400);
    for (const who of [viewer, manager]) {
      assert.equal((await who.post("/api/admin/users", { username: "x", password: "long-enough-1", role: "manager" })).status, 403);
    }
  });

  // Last: restarts the app and then clears everything.
  test("days before an old clear are ignored, and a new clear empties the daily totals", async () => {
    const { username, password } = admin;
    await query(app.dbName, "DELETE FROM status_settings WHERE key_name='uptime_daily_floor'");
    await query(app.dbName, "INSERT INTO status_audit_log (action, ts) VALUES ('history.wipe', DATE_SUB(NOW(), INTERVAL 2 DAY))");
    const dbName = app.dbName;
    await app.stop();
    const again = await startApp({ dbName });
    try {
      const boss = await login(again, username, password);
      let days = (await boss.get("/api/admin/days")).json.services;
      assert.ok(!Object.values(days[a] || {}).includes(99.9), "three days ago is before the clear");
      assert.ok(Object.values(days[b]).includes(99.99), "yesterday is after it");
      const r = await boss.post("/api/admin/clear-history", { confirm: "DELETE ALL HISTORY" });
      assert.equal(r.status, 200, r.text);
      assert.deepEqual((await boss.get("/api/admin/days")).json.services, {});
      await query(dbName, "INSERT INTO status_uptime_daily (server_id, day, total, up) VALUES (?,CURDATE(),10,10)", [a]);
      days = (await boss.get("/api/admin/days")).json.services;
      assert.deepEqual(Object.values(days[a]), [100], "checks later on the day of the clear count");
    } finally { await again.stop(); }
  });
});
