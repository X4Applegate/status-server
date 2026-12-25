"use strict";
// Live tests for the redesign's routes: who can open the admin addresses, and
// what the dashboard timeline and daily uptime return to each kind of user.
// Skipped unless TEST_DB_HOST is set; see scripts/test-with-db.sh.
const { describe, test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { skip, startApp, client, setupAdmin, login, query } = require("../test-support/live-app");

describe("live: admin addresses, timeline and daily uptime", { skip }, () => {
  let app, admin, viewer, manager, a, b, pageA, managerId;
  before(async () => {
    app = await startApp();
    admin = await setupAdmin(app);
    const make = async name => (await admin.post("/api/admin/servers", { name, host: "127.0.0.1", poll_interval_sec: 3600, checks: [{ type: "tcp", port: 9, timeout: 500 }] })).json.id;
    a = await make("Seen"); b = await make("Hidden");
    pageA = (await admin.post("/api/admin/groups", { name: "Page A", slug: "a", public_enabled: 1, server_ids: [a] })).json.id;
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
      assert.deepEqual(Object.keys((await who.get("/api/admin/days")).json), [String(a)]);
    }
  });

  test("days: rounds down, skips days without checks, stops at 90 days", async () => {
    const days = (await admin.get("/api/admin/days")).json;
    assert.deepEqual(Object.values(days[a]), [99.9]);
    assert.deepEqual(Object.values(days[b]), [99.99], "one failed check must not round up to 100");
    const anon = client(app);
    assert.deepEqual(Object.keys((await anon.get("/api/public/group/a/days")).json), [String(a)]);
    assert.equal((await anon.get(`/api/public/days/${b}`)).status, 404, "a service on no public page stays hidden");
    assert.equal((await viewer.get(`/api/public/days/${b}`)).status, 403);
  });

  test("clearing history clears the daily bars too, and an old clear hides earlier days", async () => {
    await query(app.dbName, "INSERT INTO status_audit_log (action, ts) VALUES ('history.wipe', DATE_SUB(NOW(), INTERVAL 2 DAY))");
    let days = (await admin.get("/api/admin/days")).json;
    assert.equal(days[a], undefined, "three days ago is before the clear");
    assert.deepEqual(Object.values(days[b]), [99.99], "yesterday is after it");
    const r = await admin.post("/api/admin/clear-history", { confirm: "DELETE ALL HISTORY" });
    assert.equal(r.status, 200, r.text);
    assert.equal(Number((await query(app.dbName, "SELECT COUNT(*) AS n FROM status_uptime_daily"))[0].n), 0);
    days = (await admin.get("/api/admin/days")).json;
    assert.deepEqual(days, {});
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
});
