"use strict";
// Text visitors get (public incidents, RSS, subscriber emails) carries no
// network addresses, and alert emails escape what service editors can set.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { hideAddresses, serializePublicIncident } = require("../public-status-serializer");
const server = fs.readFileSync(path.join(__dirname, "..", "server.js"), "utf8");
const fn = (start, end) => { const a = server.indexOf(start), b = server.indexOf(end, a); assert.ok(a >= 0 && b > a, start); return server.slice(a, b); };

test("addresses are removed from check errors", () => {
  assert.equal(hideAddresses("port 9108 refused, connect ECONNREFUSED 10.8.0.1:9108"), "port 9108 refused, connect ECONNREFUSED");
  assert.equal(hideAddresses("58-D8-12-27-3C-74 offline (status 0)"), "device offline (status 0)");
  for (const address of ["10.0.0.1", "203.0.113.9:443", "fd00:10:8::1", "[2001:db8::1]:443", "::1", "aa:bb:cc:dd:ee:ff"]) {
    assert.equal(hideAddresses(`connect ${address} failed`).replace("device ", ""), "connect failed", address);
  }
});

test("ordinary text, times and line breaks stay as written", () => {
  for (const text of ["Back at 10:30:15, all good", "Thu, 24 Dec 2026 18:54:18 GMT.", "version 1.2.3.4.5", "First line\n\n  indented", "", null, undefined]) {
    assert.equal(hideAddresses(text), text);
  }
});

test("a public incident is cleaned everywhere, and the original is not changed", () => {
  const row = { id: 1, title: "10.0.0.1 down", cause: "connect 10.0.0.1:80", updates: [{ id: 2, message: "Automated check failed: 10.0.0.1:80 timeout" }] };
  assert.doesNotMatch(JSON.stringify(serializePublicIncident(row)), /10\.0\.0\.1/);
  assert.equal(row.updates[0].message, "Automated check failed: 10.0.0.1:80 timeout");
});

test("the public feed always cleans; the per-service route only for visitors", () => {
  assert.match(fn("async function getPublicIncidentFeed", "\n}\n"), /serializePublicIncident\(/);
  assert.match(fn('app.get("/api/public/incidents/:id"', "\n});\n"), /canViewInternalProbeDetails\(req\) \? incidents : incidents\.map\(serializePublicIncident\)/);
});

test("subscriber emails escape names and leave addresses out", async () => {
  const evil = '<img src=x onerror=alert(1)>';
  const sent = [];
  const context = {
    smtpTransport: {}, EXTERNAL_URL: "https://status.example.com", isInQuietHours: () => false, addLog: () => {}, hideAddresses,
    db: { query: async () => [[{ email: "a@example.com", unsubscribe_token: "t", group_name: evil, slug: "s" }]] },
    sendEmailAlert: async (to, message) => { sent.push(message); },
  };
  const helper = fn("function escAttrServer(s) {", "\n}\n") + "\n}\n";
  const run = vm.runInNewContext(`${helper}\n${fn("async function fireSubscriberEmails", "async function autoResolveIncidents")}; fireSubscriberEmails`, context);
  await run({ server: evil, host: "10.8.0.1", cause: `connect 10.8.0.1:9108 ${evil}`, time: Date.now(), isRecovery: false, serverGroupIds: [1] });
  assert.equal(sent.length, 1);
  assert.doesNotMatch(sent[0].html, /<img/);
  assert.match(sent[0].html, /&lt;img/);
  assert.doesNotMatch(sent[0].html + sent[0].text, /10\.8\.0\.1/);
});

test("operator alert emails escape names and check output", () => {
  const evil = '"><img src=x onerror=alert(1)>';
  const build = vm.runInNewContext(`${fn("function escAttrServer(s) {", "\n}\n")}\n}
    ${fn("function fmtWebhookTime(", "\n}\n")}\n}
    ${fn("function buildWebhookPayload(", "\n}\n")}\n}; buildWebhookPayload`, { URL, Date });
  for (const checks of [[{ type: "tcp", port: 1, ok: false, detail: evil }], []]) {
    const mail = build("email", { server: evil, host: evil, status: "down", previous: "up", cause: evil, checks, time: new Date().toISOString(), dashboardUrl: `https://status.example.com/${evil}`, webhookName: evil });
    assert.doesNotMatch(mail.html, /<img/);
    assert.equal(mail.html.split("&lt;img").length - 1, 5, "service, address, detail, link and channel name");
    assert.ok(mail.text.includes(evil), "the plain-text part stays readable");
  }
});
