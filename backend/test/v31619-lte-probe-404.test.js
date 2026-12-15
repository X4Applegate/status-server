// T-1355: the LTE check aborted on the FIRST probe path that 404'd, so on a
// controller whose firmware lacks that path (Cafe Calaveras, controller 4 in MSP
// mode) the check was indeterminate forever even though the controller was readable.
const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");

const src = fs.readFileSync(path.join(__dirname, "..", "server.js"), "utf8");
const start = src.indexOf("async function omadaLteCheck(");
const code = src.slice(start, src.indexOf("\n}\n", start) + 2);

class OmadaPlaneError extends Error {
  constructor(m, kind) { super(m); this.omadaPlane = true; this.kind = kind || "api"; }
}

function load(probe) {
  const calls = [];
  const get = mode => async (ctrl, p) => { calls.push(`${mode} ${p}`); return probe(mode, p); };
  const fn = new Function(
    "db", "omadaListDevices", "omadaMspApiGet", "omadaApiGet", "addLog", "_lteShapeLogged",
    "isOmadaPlaneError", "pingCheck", "omadaCheckFailure",
    `${code}\nreturn omadaLteCheck;`
  )(
    { query: async () => [[{ id: 4 }]] },
    async () => [{ mac: "D8-44-89-CE-0B-8E", model: "ER706W-4G", type: "gateway", status: 1 }],
    get("msp"), get("std"), () => {}, new Set(),
    e => !!(e && e.omadaPlane),
    async () => ({ ok: true }),
    (type, e) => ({ type, ok: null, indeterminate: true, detail: `Controller unreadable (${e.kind}) - ${e.message}` }),
  );
  return { fn, calls };
}

test("a 404 on the first probe path falls through to the next paths", async () => {
  const { fn, calls } = load((mode, p) => {
    if (p.endsWith("/gateways/D8-44-89-CE-0B-8E")) throw new OmadaPlaneError(`MSP ${p} HTTP 404`, "http");
    if (mode === "msp" && p.includes("gateways?")) {
      return [{ mac: "D8-44-89-CE-0B-8E", wanPortStatus: [{ portName: "LTE", online: true, isp: "T-Mobile" }] }];
    }
    throw new OmadaPlaneError(`${p} HTTP 404`, "http");
  });
  const r = await fn(4, "site", "cust", "Cafe Calaveras", "Cafe Calaveras", null);
  assert.strictEqual(r.indeterminate, undefined, JSON.stringify(r));
  assert.strictEqual(r.ok, true);
  assert.match(r.detail, /connected/);
  assert.ok(calls.length >= 3, calls.join("\n"));
});

test("all probe paths 404 -> falls back to gateway state, not indeterminate", async () => {
  const { fn } = load((mode, p) => { throw new OmadaPlaneError(`${p} HTTP 404`, "http"); });
  const r = await fn(4, "site", "cust", "Cafe Calaveras", "Cafe Calaveras", null);
  assert.strictEqual(r.indeterminate, undefined);
  assert.strictEqual(r.ok, true);
  assert.match(r.detail, /gateway up/);
});

for (const kind of ["auth", "timeout"]) {
  test(`a ${kind} fault still aborts at once and stays indeterminate`, async () => {
    const { fn, calls } = load(() => { throw new OmadaPlaneError("controller says no", kind); });
    const r = await fn(4, "site", "cust", "x", "x", null);
    assert.strictEqual(r.indeterminate, true);
    assert.strictEqual(calls.length, 1, "no further probes after an auth/transport fault");
  });
}
