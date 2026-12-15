// T-1208: ntfy titles carry emoji; sending them raw as the Title header made
// Node's fetch throw "Cannot convert argument to a ByteString". Runs the real
// postWebhook ntfy branch with a real fetch against a local HTTP server.
const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");
const http = require("node:http");

const src = fs.readFileSync(path.join(__dirname, "..", "server.js"), "utf8");
function slice(startMarker, endMarker) {
  const a = src.indexOf(startMarker);
  const b = src.indexOf(endMarker, a);
  assert.ok(a >= 0 && b > a, `could not locate ${startMarker}`);
  return src.slice(a, b);
}
const code = slice("function encodeHeaderValue", "async function sendEmailAlert");
// sanitizeRequestUrl is SSRF hardening that blocks loopback; stub it for the test.
const { Agent: UndiciAgent, fetch: undiciFetch } = require("undici");
const { encodeHeaderValue, postWebhook } = new Function(
  "sanitizeRequestUrl", "UndiciAgent", "undiciFetch", "metadataLookup",
  `${code}\nreturn { encodeHeaderValue, postWebhook };`
)((u) => new URL(u).toString(), UndiciAgent, undiciFetch, require("node:dns").lookup);

function decode(v) {
  const m = /^=\?UTF-8\?B\?([A-Za-z0-9+/=]+)\?=$/.exec(v);
  return m ? Buffer.from(m[1], "base64").toString("utf8") : v;
}

test("encodeHeaderValue leaves ASCII alone and RFC 2047-encodes the rest", () => {
  assert.strictEqual(encodeHeaderValue("web1 is DOWN"), "web1 is DOWN");
  const enc = encodeHeaderValue("🚨 web1 is DOWN");
  assert.match(enc, /^=\?UTF-8\?B\?/);
  assert.strictEqual(decode(enc), "🚨 web1 is DOWN");
  assert.doesNotMatch(encodeHeaderValue("a\r\nX-Evil: 1"), /[\r\n]/);
});

test("ntfy delivery with emoji/non-Latin-1 title succeeds over real fetch", async () => {
  let got;
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => { got = { headers: req.headers, body }; res.end("ok"); });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  try {
    const url = `http://127.0.0.1:${server.address().port}/alerts`;
    const r = await postWebhook(url, {
      _ntfy: true, title: "🚨 Café-Сервер is DOWN", message: "Host: x\n❌ PING: timeout",
      priority: "urgent", tags: ["rotating_light"], click: "https://example.test/d",
    });
    assert.strictEqual(r.status, 200);
    assert.strictEqual(decode(got.headers.title), "🚨 Café-Сервер is DOWN");
    assert.strictEqual(got.headers.priority, "urgent");
    assert.strictEqual(got.headers.tags, "rotating_light");
    assert.strictEqual(got.body, "Host: x\n❌ PING: timeout");
  } finally { server.close(); }
});
