"use strict";
// Redesign: every admin section, service and incident has its own address.
// Runs the address parser from the real script with a minimal page around it.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const root = path.join(__dirname, "..");
const read = file => fs.readFileSync(path.join(root, file), "utf8");
const pages = read("public/js/admin-pages.js");
const admin = read("views/admin.ejs");
const index = read("views/index.ejs");
const server = read("server.js");

function between(source, start, end) {
  const a = source.indexOf(start), b = source.indexOf(end, a);
  assert.ok(a >= 0 && b > a, `could not find ${start}`);
  return source.slice(a, b);
}
const parse = vm.runInNewContext(`${between(pages, "const TAB_PATHS = {", "const NAV_FAMILY")}
  ${between(pages, "const SETTINGS = [", "// ── Addresses")}
  ${between(pages, "function parse(pathname) {", "const current = ")}; parse`);
const at = p => { const r = parse(p); return r && [r.page, r.level, r.id ?? null].join(" "); };

test("addresses name the page, the record and the form", () => {
  assert.equal(at("/admin"), "dashboard list ");
  assert.equal(at("/admin/"), "dashboard list ");
  assert.equal(at("/admin/services"), "services list ");
  assert.equal(at("/admin/services/web-1"), "services detail web-1");
  assert.equal(at("/admin/services/web-1/edit"), "services edit web-1");
  assert.equal(at("/admin/services/new"), "services edit ");
  assert.equal(at("/admin/incidents/42"), "incidents detail 42");
  assert.equal(at("/admin/status-pages/3/edit"), "groups edit 3");
  assert.equal(at("/admin/integrations"), "omada list ");
  assert.equal(at("/admin/integrations/unifi/7"), "unifi detail 7");
  assert.equal(at("/admin/settings"), "settings detail email");
  assert.equal(at("/admin/settings/quiet-hours"), "settings detail quiet-hours");
});

test("ids are decoded, and a bad escape does not throw", () => {
  assert.equal(parse("/admin/services/a%20b").id, "a b");
  assert.equal(parse("/admin/services/%E0%A4%A").id, "%E0%A4%A");
});

test("unknown addresses are refused, not guessed", () => {
  for (const p of ["/admin/nope", "/admin/services/a/b", "/admin/services/a/edit/x", "/admin/constructor", "/admin/__proto__"]) {
    assert.equal(parse(p), null, p);
  }
});

test("every section in the menu has an address the parser knows", () => {
  const rail = between(admin, 'id="adminPrimaryNav"', "</aside>");
  const links = [...rail.matchAll(/href="(\/admin[^"]*)"/g)].map(m => m[1]);
  assert.ok(links.length >= 14, `expected the whole menu, saw ${links.length}`);
  for (const link of links) assert.ok(parse(link), `${link} leads nowhere`);
});

test("a service page escapes everything a check or an editor can set", () => {
  const evil = '"><img src=x onerror=alert(1)>';
  const nodes = {};
  const document = { getElementById: id => (nodes[id] ||= { innerHTML: "" }) };
  const code = between(admin, "function serviceStateMarkup(s){", "// Refresh selected server detail every 30s");
  const escape = between(admin, "function _escHtml(s){", "\n");
  const run = vm.runInNewContext(`${escape}
    const fmtTime = String, fmtTimeFull = String, coarseDuration = String, window = {};
    ${code}; (...args) => renderDetail(...args)`, { document });
  const service = {
    id: evil, name: evil, host: evil, description: evil, runbook: evil, tags: [evil], overall: evil, lastChecked: null,
    checks: [{ type: evil, detail: evil, ok: false, response_ms: evil }, { type: "tcp", port: evil, ok: null }],
  };
  run(service, {}, [{ ok: 1, checked_at: evil, response_ms: evil }],
    [{ id: evil, title: evil, cause: evil, started_at: evil }],
    [{ avg_ms: 5, hour: evil }, { avg_ms: 9, hour: evil }]);
  const html = nodes.mainArea.innerHTML + nodes.responseChart.innerHTML;
  assert.ok(html.length > 1500, "the page should have rendered");
  assert.doesNotMatch(html, /<img/);
  assert.match(html, /&lt;img/);
});

test("sub-section names, which managers set, are escaped in the all-services view", () => {
  assert.doesNotMatch(index, /subgroup-name">\$\{key\}/);
});

test("admin pages, all of them, need a signed-in user", () => {
  assert.match(server, /app\.get\("\/admin\/\{\*page\}", requireAuthPage,/);
});

test("the dashboard timeline never reads raw check history", () => {
  const route = between(server, 'app.get("/api/admin/timeline"', "\n});\n");
  assert.doesNotMatch(route, /status_history/);
  assert.match(route, /requireAuth/);
  assert.match(route, /TIMELINE_HOURS\.has\(hours\)/);
});

test("pages load no fonts from Google", () => {
  for (const file of fs.readdirSync(path.join(root, "views")).filter(f => f.endsWith(".ejs"))) {
    assert.doesNotMatch(read(`views/${file}`), /fonts\.googleapis/, file);
  }
  assert.doesNotMatch(read("views/partials/head.ejs"), /fonts\.googleapis/);
  assert.ok(fs.statSync(path.join(root, "public/fonts/public-sans.woff2")).size > 10000);
});

test("tag buttons carry the tag as data, never as code in the click handler", () => {
  const code = between(admin, "function buildTagFilterBar() {", "function filterTagToggle(");
  assert.doesNotMatch(code, /onclick="[^"]*\$\{/);
  assert.match(code, /data-tag="\$\{_escHtml\(t\)\}"/);
});
