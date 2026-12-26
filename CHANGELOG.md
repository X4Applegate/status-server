# Applegate Monitor — Changelog

All notable changes to this project are documented here.

> **AI Assistance:** This project was designed, directed, and is maintained by **Richard Applegate**. AI coding assistants, including Anthropic Claude and OpenAI Codex, support implementation, testing, review, documentation, and security hardening. Product decisions and release authority remain with the author.

---

## [4.0.1] — 2026-12-26

### Security
- **Incidents on public pages, in the RSS feed and in subscriber emails no longer show network addresses.** A failed check writes its raw error into the incident, such as `connect ECONNREFUSED 10.0.0.5:9108`. Visitors now see the text without IP and MAC addresses. Signed-in users still see everything.
- **Alert emails escape service and page names.** People who can edit services set them, so they could put their own HTML into emails sent to subscribers.
- Subscriber emails no longer include the service's address.

## [4.0.0] — 2026-12-26

A redesign of every page. Settings, data, addresses of status pages and the API stay the same.

### Added
- **Every admin section, service, incident, form and settings section has its own address**, such as `/admin/services/<id>` or `/admin/incidents/42`. Refresh, back, bookmarks and "open in new tab" work. Old `/admin?edit=` links still work.
- **New dashboard.** The top line names what is down and for how long. Below it, every service is a line on one shared 24-hour or 7-day timeline, so failures with the same cause line up.
- **Services page** with search, status and status-page filters, tags, and bulk pause, resume, status and delete.
- **90 days of daily uptime** on each service page and on the public status pages, and recent past incidents on public pages.
- **Uptime targets** and **Quiet hours** have pages. Both features existed, but had no working link.

### Changed
- One sidebar replaces the top bar and its buttons. Omada, UniFi and Square are under Integrations; people and API keys are together.
- Forms open as pages instead of drawers, and warn before you leave with unsaved changes.
- Public pages are simpler and work better on phones. Page branding, layouts, custom domains and custom CSS still apply. Custom CSS that targeted small details of the old cards may need a look.
- The font is served by the app. Pages no longer contact Google Fonts.
- A service's history is loaded only on its own page, and live updates redraw at most every 3 seconds.

### Fixed
- **Creating an incident by hand failed**, because the form read its title from the wrong element.
- **Saving a person as Manager was refused**, although the form offered it.
- **Managers can open Announcements** for their own pages. The menu showed it, but it always failed.
- **"Clear all history" left the daily uptime totals behind**, so days from before a clear still counted in the 30-day figure. They are now cleared too, and days before an earlier clear are ignored.

### Security
- Tags and sub-section names could run script in the admin and all-services pages. Both are set by people who can edit services. They are now escaped.
- Managers could change, pause, delete or move services outside their assigned status pages, put such services on a new page, and post announcements on every page. Each of these now checks the manager's pages. Deleting and moving in bulk is for admins.

## [3.16.20] — 2026-12-24

### Changed
- Updated the database driver `mysql2` from 3.26.6 to 3.27.0 (#83). No app code or database changes.

## [3.16.19] — 2026-12-14

### Fixed
- **An Omada LTE check could stay "device state unknown" forever on a readable controller (T-1355).** The LTE check tries up to eight API paths to find the one this controller's firmware exposes. Since 3.16.13 it stopped at the first error that looked like a controller fault, and an HTTP 404 counted as one. So when the first path didn't exist (Cafe Calaveras, Joe controller in MSP mode: `/gateways/{mac}` → 404), the check never tried the other seven and showed a grey "Controller unreadable" chip on every poll, even though the gateway check on the same controller was reading fine. Now only authentication and connection failures stop the search. A missing path moves on to the next one, and if none exposes cellular data the check falls back to the gateway's own state, as it was designed to.

### Notes
- 4 tests in `test/v31619-lte-probe-404.test.js` run the real `omadaLteCheck`. The two 404 cases fail against 3.16.18; the auth/timeout cases are controls that still stop at the first fault.

## [3.16.18] — 2026-12-14

Follow-ups from the 3.16.17 security review (T-1349) and the two remaining major dependency upgrades (T-1350).

### Security
- **Controller and webhook requests no longer follow redirects.** `sanitizeBaseUrl()` / `sanitizeRequestUrl()` only check the first URL. A followed redirect could land on an internal or cloud-metadata address, and `fetch` re-sends a POST body on a 307/308, so the Omada `client_secret` or UniFi password would follow it too. Every request to a configured Omada/UniFi controller or webhook now uses `redirect: "manual"`, and a 3xx is reported as an error. A webhook that answers with a redirect fails with `HTTP 3xx redirect not followed - use the final webhook URL`. Both live controllers answer directly, so nothing changes for them.
- **`/api/refresh` is rate limited.** Force-polling every monitor was the most expensive request any logged-in user could send, with no limit. It is now 6 per minute per user, and clicks that arrive while a refresh is running wait for that run instead of starting another.
- **Admin "Failed to load" messages are escaped** (10 places that put the error text into `innerHTML`).
- **Controllers can no longer be pointed at internal addresses through DNS.** The controller address check matched only `127.0.0.1` exactly, so `127.0.0.2`, IPv4-mapped IPv6 (`::ffff:7f00:1`), 100.64/10 and most of 0/8 passed. The host was also checked once and then resolved again by the HTTP client, so a short-TTL DNS record could answer public for the check and internal for the connection. Ranges are now matched with `net.BlockList`, which covers the mapped forms, and the check runs inside the connection's own DNS lookup, so the address that is checked is the address that is used.
- **Cloud-metadata block closed for monitor HTTP checks and webhooks.** It compared hostnames to a fixed list, so `[::ffff:169.254.169.254]`, `metadata.google.internal.` (trailing dot) and any name resolving to 169.254.169.254 got through. Any logged-in user can add an HTTP check, and its `contains` option could read a response one guess at a time. Metadata ranges (169.254/16, AWS IPv6, Alibaba's 100.100.100.200) are now refused both in the URL and at connect time. LAN and VPN targets are still allowed.
- **Per-user limits on endpoints that call external services:** webhook tests, Omada/UniFi site and device lookups, and controller add/edit (60/min), plus address lookup (20/min, to respect Nominatim's usage policy).

### Fixed
- **A script check could hang forever.** It settled only when the script's output pipes closed, so a script that left a background process running never finished, and since 3.16.17 its monitor would then be skipped indefinitely. It now also settles when the script exits (after a short grace period for remaining output), and a script that ignores the timeout's SIGTERM is killed with SIGKILL.
- **Script checks clean up after themselves.** A script now runs in its own process group, and the whole group is killed when the check ends, so `daemon &` no longer leaves an orphan behind on every poll. Kept output is capped in total, not per chunk.
- **Refresh answers within 15 s.** All users' Refresh clicks share one run, so one slow monitor made everyone's Refresh hang for its full timeout. The poll keeps running, and its results still arrive live.
- **Omada/UniFi requests failed on Node 22 and 24 whenever a custom agent was used** (`invalid onRequestStart method`). The global `fetch` there bundles an older undici than the `undici` package this app ships. Requests that pass an agent now use the package's own `fetch`. The published image runs Node 26, whose bundled undici matches, so production was not affected.
- **An Omada token redirect is reported as a base-URL problem**, not a login failure, so it no longer starts the authentication backoff.
- **Every check now has a 90 s watchdog.** A check that never finishes is reported as failed instead of blocking its monitor. An Omada check that hangs stays *indeterminate*, like any other controller read failure, so it can't create a false outage. The monitor stays "in flight" until the hung check really finishes, so the next poll can't start a second copy on top of it. If a check never finishes, the monitor is released after 270 s with a warning in the log, so it is never silently left unpolled.

### Dependencies
- ejs 6.0.1 → **7.0.2** and helmet 8.3.1 → **9.0.0** (T-1350). ejs 7 stops reading template options from the data object (the app never passed any), and helmet 9's breaking changes don't touch this app's configuration. A side-by-side boot of 3.16.17 and 3.16.18 against fresh databases rendered `/`, `/login`, `/admin`, a group dashboard and `/status/:slug` identically, security headers included. The only differences were the escaping changes above. `npm audit`: 0.

### Notes
- 26 new tests in `test/v31618-review-followups.test.js`, using real HTTP servers, a real undici agent and real shell scripts. Each fix was checked by running its tests against the code before it: they fail there. Live-MariaDB suite: **451 pass, 0 fail**. The built image boots healthy, reaches both live Omada controllers through the new guarded agent, refuses `127.0.0.2.nip.io` and `169.254.169.254.nip.io`, and Trivy reports 0.
- Reviewed by one independent code reviewer and two independent security reviewers, then re-reviewed.

## [3.16.17] — 2026-12-14

A CVE cleanup of the container image plus three hardening fixes found in review.

### Security
- **The image no longer ships the npm CLI — all 28 Trivy findings cleared (25 high, 3 medium).** A Trivy scan of the published `v3.16.16` image found 0 issues in Alpine and 0 in the app's own packages, but 28 in the copy of npm bundled with the Node base image (its vendored `tar`, `glob` and `minimatch`). The app never runs npm at runtime, so the Dockerfile now removes `npm`, `npx` and `corepack` right after `npm ci`. A rebuilt image scans clean: 0 OS and 0 Node.js findings.
- **Ping checks no longer go through a shell, and a host can't be read as a ping option.** The ping check ran `exec(\`ping -c 2 -W 2 ${host}\`)`. The host filter already blocked shell metacharacters, but it allowed a leading `-`, so a host like `-c99999999` was parsed by `ping` as an option and the check never exited. It now uses `execFile` with `--` before the host and a 10-second hard timeout, and hosts starting with `-` are rejected.
- **The admin log viewer escapes server names and messages (T-0739).** Log rows were built with `innerHTML` from raw `e.server` and `e.message`. Messages can carry upstream text (Omada/UniFi controller error strings) and server names are user-editable, so markup could run in an admin's browser. Both now go through the existing `_escHtml()` helper.
- **Address picker escapes OpenStreetMap place names.** When a geocode lookup returned several matches, each `display_name` went into `innerHTML` raw. Anyone can edit an OpenStreetMap place name, so a crafted name could run script in the browser of an admin looking up an address. It now goes through `_escHtml()`.
- **A monitor can no longer hold a check open indefinitely.** Three gaps let anyone who can edit a monitor tie up sockets and memory:
  - an HTTP content check kept reading (and discarding) after its 1 MB cap, so an endless response never finished. It now closes the response at the cap, and every HTTP check has a hard deadline (its timeout + 10 s), because the socket timeout only fires on silence and a slow drip never trips it;
  - a status-only HTTP check drained the body after returning, with no limit. The drain now stops after 10 s;
  - check timeouts came straight from the monitor's JSON (`timeout: 2147483647` ≈ 25 days). They are now clamped to 0.5–60 s, and a monitor whose previous checks are still running is skipped instead of started again on top of them.
- **Image hardening.** `/bin/ping` is no longer setuid-root (it was the only SUID file in the image); iputils uses unprivileged ICMP sockets instead, which Docker 20.10+ allows by default, and it still works under `--cap-drop NET_RAW`. **Upgrade note:** with `network_mode: host`, ping now depends on the host's `net.ipv4.ping_group_range` (open by default on systemd hosts); see the README's ICMP requirement. GNU `wget` is no longer installed (BusyBox `wget` runs the healthcheck). App code is owned by root and read-only to the `node` user it runs as.
- **`verify_tls` now fails closed.** Omada and UniFi controllers skipped TLS verification whenever `verify_tls` was falsy, so a `NULL` value (a restored dump or a manual `INSERT`) turned verification **off**. Verification is now skipped only when it was explicitly set to `0`/`false`.

### Fixed
- **Socket and memory leak for controllers with `verify_tls=0` (T-0742).** Every Omada/UniFi request built a new undici `Agent` that was never closed, so each poll leaked a connection pool. One shared agent per process is now reused. Verifying controllers still use the default dispatcher and never touch it.
- **`express-rate-limit` deprecation warning at boot.** Switched to the named `rateLimit` export ahead of the default export's removal.

### Dependencies
- In-range updates (supersedes Dependabot PR #77): express 5.3.0, express-session 1.19.0, express-rate-limit 8.7.6, google-auth-library 11.4.1, helmet 8.3.1, mysql2 3.26.6, nodemailer 10.6.7, pino 10.4.0, pino-pretty 13.2.0, undici 8.14.1. `npm audit`: 0 vulnerabilities. Major bumps (ejs 7, helmet 9) are deliberately left for a separate change.

### Notes
- 15 new tests in `test/v31617-cve-hardening.test.js`, including a real `ping` against loopback and real HTTP servers that stream forever or drip slowly. Each fix was mutation-tested: removing it turns its test red.
- Reviewed by one independent code reviewer and two independent security reviewers before release.

---

## [3.16.16] — 2026-12-07

### Fixed
- **ntfy webhooks deliver again (T-1208).** Since 3.6.0 every ntfy alert put an emoji in its title (🚨/🟠/✅/🧪), which was sent as the HTTP `Title` header. Node's `fetch` rejects non-Latin-1 header values ("Cannot convert argument to a ByteString"), so every ntfy alert — down, recovery, test, controller — was dropped. Non-ASCII `Title`/`Tags`/`Click` values are now sent as RFC 2047 encoded-words (`=?UTF-8?B?…?=`), which ntfy decodes; CR/LF is stripped. A regression test posts through the real `fetch` to a local HTTP server.

## [3.16.15] — 2026-12-07

One monitoring-plane alerting fix (T-0741): an Omada controller we could not read raised no alert, so a monitor could hold "up" indefinitely with nobody told.

### Fixed
- **An unreadable Omada controller now sends one operator alert per unreadable window.** Since 3.16.13 a controller-read failure is *indeterminate* rather than a fabricated device outage, and a monitor whose every check is indeterminate holds its previous status. That is right for a dead token, but the fault was then recorded only in the admin-only event log and in the controller's last error — no webhook, no email. During a site-wide power or WAN loss, which takes out the access point *and* the controller together, the monitor read "up" on the public page indefinitely and no alert was sent. Once a controller has been unreadable for **2 minutes**, one alert now goes out through the configured webhooks (email-format webhooks included), scoped to the **controller**: six monitors on one controller produce one alert that names all six and says their held status is **not verified**. A matching "readable again" alert follows when a read succeeds. The alert is routed to the groups of the affected monitors, exactly as their own alerts would be, and follows the existing quiet-hours and `fire_on_down` / `fire_on_recovery` settings. The 2-minute wait stops a controller that fails one probe and answers the next from sending an alert/recovery pair per blip — the same reason monitors carry a failure threshold.
- **An indeterminate check no longer renders as a failed check under an "up" service.** The public serializer mapped `ok: source.ok === true || source.ok === 1`, so an indeterminate check (`ok: null`) was published as `ok: false` — a red check inside a green service. It is now published as `ok: null`, and both the status page and the admin detail view show it as a neutral grey chip.

### Notes
- The alert carries our own description of the fault (`authentication to the controller is failing`, `the controller is not reachable`, …), **not** the controller's error text. That text is controller-supplied, and external payloads (Slack/Discord markdown, Telegram and email HTML) are the sink the 3.16.13 security review kept it out of. The exact error remains in Manage → Omada controllers.
- Public email subscribers are **not** sent controller-health alerts: they subscribe to service status, and controller health is internal.
- If every monitor on the controller is inside a maintenance window the alert is held, and it is sent once the window ends if the controller is still unreadable.
- The generic JSON webhook format reports these as `event: "controller.unreadable"` / `"controller.recovered"` with a `controller` object (`id`, `name`, `state`, `fault`, `unreadable_since`, `minutes`, `affected_monitors`), so a consumer can tell them apart from `server.down`.
- Whether the public page should stop showing a held "up" after N blind polls is a separate product decision (T-0982); this release does not change public overall status.
- 25 tests in `test/v31615-controller-health-alert.test.js`, run against the real functions with a controllable clock. Mutation-tested: removing the synchronous claim fails 9 tests, the 2-minute threshold 2, the recovery pairing 2, the recovery alert 3, the maintenance hold 1, the claim release 1, the disabled-monitor filter 2, the controller wording 1, the generic event type 1, adding subscriber mail 2, the serializer change 2, the neutral chip 1. Baseline 0.

---

## [3.16.14] — 2026-11-25

One incident data-quality fix (T-0836): two resolve paths raced on the same poll, each with its own clock, and could store an incident whose `ended_at` was **before** its `started_at`.

### Fixed
- **An incident could be stored with a negative `duration_s`.** Six rows in production hold `-35`, `-34`, `-5`, `-5`, `-10` and `-10` seconds. A recovery is closed by **two** writers launched from the same poll — `recordHistory()` and `autoResolveIncidents()` — and each supplied its own timestamp for `ended_at`: `pollAll()` read the clock once *before* any check ran and passed that value to `autoResolveIncidents()`, while `recordHistory()` read the clock *again*, after that monitor's checks had finished. Their claim predicates were on **different columns** (`ended_at IS NULL` vs `status <> 'resolved'`), so they did not mutually exclude and both could "win"; whichever landed second overwrote `ended_at` with its own value. When `autoResolveIncidents()` landed second it pushed `ended_at` backwards by exactly the time that monitor's checks had taken — which is why the skew is seconds rather than hours, and why the largest values (`-34`/`-35`) come from a poll where an Omada controller was timing out. `duration_s` was then computed in JS from the same disagreeing clocks, with no floor. All five writers of `ended_at` now take their timestamp from the **database** (`ended_at=NOW()`), compute `duration_s` **DB-side and floored** (`GREATEST(0, TIMESTAMPDIFF(SECOND, started_at, NOW()))`), and claim the row on the **same** predicate (`ended_at IS NULL`, the column being written), so only one writer can ever close a given incident and no ordering of them can produce a backwards interval. Incident `started_at` is now also stamped by the database, so both ends of the interval come from one clock.
- **A resolved incident could have its `ended_at` silently rewritten weeks later.** `autoResolveIncidents()` selected open incidents with `status NOT IN ('resolved')` and no `ended_at` term, but `POST /api/admin/incidents/:id/updates` writes `status` **without** clearing `ended_at`. So an operator posting a `monitoring` or `identified` update on an already-closed incident made it eligible again, and the next successful poll for that monitor re-stamped `ended_at` to *now* — silently stretching a finished incident's duration to span the whole gap. It now selects on `ended_at IS NULL`, so closing an incident is final and idempotent.
- **`POST /api/admin/incidents/resolve-all` could overwrite a close the poller had just written, and over-reported its count.** The bulk resolve had no claim predicate at all, so it re-closed incidents the poll path had already closed and stretched their durations to the moment the operator clicked; its `duration_s` also came from this process's clock while `ended_at` was already `NOW()`, so the two could disagree by the length of the loop. It now claims each row and reports the number of incidents it **actually closed** rather than the number it selected.

### Notes
- 11 tests in `test/live-incident-resolve-race.test.js`. Six are behavioural, driving the **real poller** against a throwaway MariaDB: open an incident with a genuinely failing monitor, let it run for several polls, flip it to passing, and assert on the stored row — `duration_s >= 0`, `ended_at >= started_at`, `duration_s` equal to `TIMESTAMPDIFF(started_at, ended_at)`, and exactly **one** `resolved` timeline entry per recovery (two writers both claiming the row shows the recovery twice on the public page). One widens the race deliberately with four monitors whose checks burn a 2500 ms timeout against a blackholed address, which is a far larger window between the two clock reads than the production rows needed. Five are structural, asserting that *every* writer of the column uses `NOW()`, floors `duration_s` DB-side, and claims on `ended_at IS NULL` — so a future edit reintroducing a second clock or a divergent guard fails even on a run where the timing does not reproduce.
- Mutation-tested: each of the eight mechanisms was broken in turn and the suite caught every one — rebinding `autoResolveIncidents` to `pollAll`'s older clock fails 3 tests, rebinding `recordHistory` to its own later clock 3, rebinding the operator resolve path 3, moving `started_at` back to a JS `Date` 2, restoring the divergent `status <> 'resolved'` guard 1, restoring the status-based SELECT 1, removing the `GREATEST(0, ...)` floor 1, and dropping `resolve-all`'s claim 1. Baseline 0 failures.
  ⚠️ One mutation initially read as a **false pass**: the string it replaced appears twice, and a single-occurrence replace landed on `closeIncidentsForDeletedServer()` instead of `autoResolveIncidents()`, mutating a function these tests do not cover. Scope a mutation to the function under test, and treat an uncaught mutation as a question about the mutation before concluding anything about the test.
- **This was NOT the timezone skew fixed in v3.16.12,** although that release's comment describes this failure mode convincingly. A `timezone: "local"` driver offset predicts a **uniform ~28800 s (8 h)** error; these rows are 5–35 s and all different. v3.16.12 moved `closeIncidentsForDeletedServer()` to DB-side time — the **monitor-delete path**, which never produced these rows — and left both poll-path writers binding JS `Date` values. The `duration_s = 0` symptom reported alongside them came from a throwaway-MariaDB reproduction where `GREATEST(0, …)` floored the value; **no live row has `duration_s = 0`.** Before accepting a stated cause, check that its predicted magnitude matches the data, and that the fix and the failing path are the same path.
- **Two existing source-assertion tests were updated, not deleted:** `v312-features.test.js` pinned `autoResolveIncidents()`'s `status NOT IN ('resolved')` SELECT and `v316-design-features.test.js` pinned `resolve-all`'s `resolved: open.length`. Both asserted the old *implementation* of an intent this release corrects, so each now asserts the intent itself — that the function selects incidents that are still open, and that the route reports what it actually closed.
- **Existing rows are not corrected by this release.** The code stops new ones; the six negative-duration incidents remain in the data. The true recovery time for each is recoverable from `status_history` (`MIN(checked_at) WHERE ok=1 AND checked_at > started_at`), so correcting them is a measurement rather than a guess — tracked separately in T-0837.

---

## [3.16.13] — 2026-11-12

One monitoring-plane fix (T-0487): an Omada controller we could not read was reported as the monitored devices being down, three times, inflating the weekly uptime report.

### Fixed
- **An expired Omada access token logged false AP and router outages.** `omadaGetToken()` cached a token with an expiry it computed itself from the controller's `expiresIn`, and neither `omadaApiGet()` nor `omadaMspApiGet()` retried on an auth rejection — each called the token helper once and threw on any error. When the controller invalidated a token *earlier* than that cached expiry (controller restart, server-side revocation, clock skew), the cache still looked valid, so every subsequent poll resent the dead token. Recovery only happened when our own timer finally lapsed, which is why six monitors sharing one cache entry recovered at the *identical second*, and why the stall lasted 30 min and 37 min in October but **114 min** on 2026-11-06: the duration is whatever remained of the cached lifetime. Both clients now share one `omadaAuthedGet()` that, on an auth rejection, force-clears the cache and re-authenticates **exactly once** before retrying — treating the controller as the authority on token validity instead of our own clock. The rejection is detected from an HTTP 401/403 *and* from an `errorCode` body returned with HTTP 200, which is how the real bursts presented. Tokens are also now renewed proactively at 75% of their lifetime (minimum 60 s margin) rather than in their last 30 seconds, which removes the clock-skew window; the retry, not the proactive refresh, is what fixes early server-side invalidation.
- **A failure to read the controller opened one "outage" per monitor.** An Omada API error says nothing about the monitored device, but every such error was returned as `ok:false` with a device-shaped detail, so one unreadable controller fanned out into N device incidents — six on the Joe HQ cluster, with identical `started_at` and `duration_s`, in a report read as a site health summary. Controller-read failures (expired token, HTTP 4xx/5xx, request timeout, TLS failure, malformed response) are now classified as **indeterminate** (`ok: null`) rather than failed: they are excluded from the monitor's overall status, from the uptime rollup, from `status_history`, and from incident open *and* close. A monitor whose every check is indeterminate keeps its previous status instead of inventing one, and its fail streak neither escalates nor resets. The fault is instead recorded against the controller — one warning per unreadable window per controller (not one per monitor per poll), with the reason and the elapsed time, plus `status_omada_controllers.last_error` so it is visible in the admin UI, and an explicit "readable again" entry on recovery. A successful controller read that reports a device offline is unchanged: that is real evidence and still opens an incident.

### Fixed (follow-up, from the pre-go-live review of the first commit)
- **An unreadable controller was still shown to operators as a failed check.** The incident path was corrected, but the `checks` array passed into every alert event was not filtered and dropped the `indeterminate` flag. Each alert renderer rebuilds its own detail block with `filter(c => !c.ok)` and `c.ok ? "OK" : "FAIL"` — and `ok: null` is falsy — so all five alert channels (webhook, Slack, Discord, Telegram, email) displayed a red failed-check line reading `Controller unreadable ...`. That is the operator-facing half of the bug this release exists to fix, so it was only half fixed. All four alert payload sites now exclude indeterminate checks, which also stops controller-supplied text reaching external webhook payloads.
- **`omadaListDevices()` could lose the plane classification.** Its final fallback threw a plain `Error("All MSP device path variants failed")`, which classifies as a *device* failure — on the one code path that runs only when no device list could be read at all. It now throws an `OmadaPlaneError`.
- **The error-text matchers could match inside a device name.** `isOmadaPlaneError()` matched the bare substrings `certificate` and `self.signed`, and the token pattern matched `token.*(expired|invalid)` and `unauthoriz` anywhere in a string. A device named `Certificate-Office-AP` or `Unauthorized-Zone-AP` would have had a genuine outage reclassified as indeterminate and dropped from status, history, incidents and alerting. No `throw` site in the codebase interpolates a device name today, so this was latent rather than live, but the design depends on text matching and the next such `throw` would have silently disabled alerting for those devices. The matchers now require error-code-shaped tokens and phrase boundaries.
- **Deleting a controller left its cached unreadable-state entry behind.** The DELETE handler pruned `omadaTokens` but not `_omadaUnreadable`, so a removed controller could retain a permanent warning entry. It is now pruned.
- **An unreadable controller could cause up to 16 token requests per LTE poll.** `omadaLteCheck()` probes 8 candidate paths to discover which one a firmware exposes, swallowing each failure — and each probe now carries its own re-auth retry. Against a controller already rejecting us that is 16 authentication POSTs per poll. The loop now aborts on the first monitoring-plane fault; ordinary per-path probe failures are still tolerated, since that is what the probes are for.

### Fixed (second review round)
- **An unreadable controller still painted its monitors red in the event log.** The per-check log line levelled any failing check as `error`, and `ok: null` is falsy, so every affected monitor logged an error on every poll — the per-monitor-per-poll fan-out that the single controller warning exists to replace. It now logs at `warn` and carries the `indeterminate` flag.
- **The public `/api/v1/status` contract published `ok: null` with no way to read it.** Both check projections now include `indeterminate`, so an external consumer doing `if (!check.ok)` can tell a controller fault from an outage instead of silently counting it as downtime.
- **`last_error` was written on every failing check and could overwrite the admin UI.** The write sat outside the dedupe guard that gates the logging — up to 24 writes per poll through the LTE probe loop — and unconditionally clobbered a value the admin had just written on save/test. It is now one write per unreadable window, with `WHERE ... last_error <> ?` so an identical or newer value is left alone.
- **A controller rejecting authentication caused credential replay.** The retry is bounded at one re-auth per call, but calls compose: `omadaLteCheck()` runs 9 discovery probes and `omadaListDevices()` up to 3 MSP variants, each with its own retry — about 26 `client_credentials` POSTs per poll against a controller that is already refusing, enough to trip rate limiting or an IPS in front of it, and one more capture opportunity per POST for a `verify_tls=0` controller. A per-controller exponential backoff (2 s doubling to a 5 min cap, cleared on success) reduces that to **one** POST while it holds. A still-valid cached token keeps serving reads during a backoff; only new authentications are suppressed.
- **A token with `expiresIn <= 60` defeated the cache entirely.** Subtracting a flat 60 s margin put the refresh point at `now`, so every single call re-authenticated and the "cached token" the retry replaces was never cached. The margin is now floored at half the lifetime. The 7200 s tokens Omada actually issues are unchanged at a 75% refresh point.
- **Controller-supplied text is now sanitized and bounded at ingress.** The controller's own JSON `msg` reaches the log stream, outbound alert payloads and a `TEXT` column. Control characters and angle brackets are stripped and the string is capped at 300 characters where it enters the system, so no single downstream sink has to be the only defence and a hostile controller cannot post an unbounded string into the database.
- **Deleting or re-saving a controller left cached state behind.** `omadaForgetController()` now clears the token, the auth backoff, the unreadable-window entry and the MSP device-variant cache, and the save path calls it before re-testing authentication — otherwise a backoff from the *old* credentials would fail the re-test of newly entered ones without attempting it. The caches use different key types, which is pinned by a test because deleting with the wrong type silently no-ops.

### Notes
- 45 tests in `test/v31613-omada-token-plane.test.js`. The token and classification tests run the real client against a stubbed controller, asserting that the retry uses a *newly issued* token (resending the same one was the original bug), that exactly one re-auth occurs, that the retry is capped, and that a valid cached token is still reused. Mutation-tested: each of the six mechanisms was broken in turn and the suite caught every one — capping the retry loop at one attempt fails 8 tests, resending the cached token on retry 1, removing the plane classification 2, counting indeterminate checks in the status calculation 1, letting an indeterminate poll open an incident 1, and counting them in the uptime rollup 1. Baseline 0 failures, and `server.js` restored byte-identical afterwards. All twelve review fixes were mutation-tested the same way and each is caught by at least one test. Full suite including the live-MariaDB harness: **374 pass, 0 fail, 0 cancelled**.
- `status_history.ok` is `NOT NULL` and both of its values are wrong for an indeterminate check — `0` manufactures the uptime deficit this release fixes, `1` would hide a real outage behind an unreadable controller — so the row is skipped entirely. The uptime window simply has fewer samples, keeping the denominator honest.
- **The exposure was wider than the six monitors that showed it.** 13 Omada-backed monitors run across two controllers: controller 4 (Joe, MSP mode) carries the six that failed — four APs, the HQ router and Cafe Calaveras — and controller 5 (Anthem, standard mode) carries seven more (DownTown Tacoma, Old Town, Point Ruston, DownTown Puyallup, Sunrise Medical, Sunrise Village). Anthem simply never happened to have a token killed early. Both the MSP and standard paths now share the one retry, and all three check types (`omada_gateway`, `omada_device`, `omada_lte` — Cafe Calaveras uses two) classify their errors.
- **Existing false incidents are not cleaned up by this release.** The code prevents new ones; the six incidents from each of the 2026-10-26, 2026-10-28 and 2026-11-06 bursts remain in the data and still count against historical uptime. Review them before deciding whether to annotate or close them.

---

## [3.16.12] — 2026-11-03

Two incident data-quality fixes, both found while triaging the 2026-10-26 → 2026-11-02 weekly uptime report.

### Fixed
- **Deleting a monitor left its in-flight incident open forever.** The incident auto-resolve path is driven by a *successful check* from the monitor, so a deleted monitor could never produce one: its open incident stayed `investigating` indefinitely, showing on the public status page and in every subsequent weekly report as an active outage for a service that no longer existed. Both monitor-delete paths (`DELETE /api/admin/servers/:id` and the `delete` action of `POST /api/admin/servers/bulk`) now call a new `closeIncidentsForDeletedServer()` *before* removing the monitor row. Incidents are **resolved and annotated, not deleted** — the historical record of a real outage survives the monitor — and the timeline gets an explicit "Monitor removed" update naming the monitor and how long the incident had been open. A regression test asserts that every `DELETE FROM status_servers` site is covered, so a future third delete path cannot silently reintroduce the orphan.
- **A service at 0.00% uptime for a whole week could render as "0 incidents · longest 0s".** The weekly report counted incidents by `started_at` falling inside the window, so an outage that began *before* the window was invisible — one service showed 1,899 consecutive failed checks, 0.00% uptime and zero incidents in the same row, which makes a total outage read as a non-event. Incidents are now counted by **overlap** (`started_at < window_end AND (ended_at IS NULL OR ended_at > window_start)`), so an ongoing outage keeps being reported until it actually resolves.

### Changed
- **The weekly report calls out still-open incidents.** Per-server `openIncidents` / `openAgeS` / `openSince` and a report-wide `totalOpenIncidents` are now computed; the HTML report shows a red "● Still open — *N* and counting" line under the server name plus an "*N* still open" note on the Incidents tile, and the text report appends "· STILL OPEN (*N* and counting)". A long-running outage now reads as "open, 16 d and counting" instead of a quiet zero — the signal that would have prompted someone to look much sooner.
- **"Longest outage" is clamped to the reporting window.** `longest_s` is measured between `GREATEST(started_at, window_start)` and `LEAST(COALESCE(ended_at, NOW()), window_end)`, so a 16-day-old incident reports at most 7 days against a 7-day report instead of overstating the window's outage time.

- **A closed incident could be stamped with a duration of 0.** `ended_at` was written from a JS `Date` through the `timezone: "local"` connection pool while `started_at` had been written by the database, so the two values did not share a clock: with `TZ=America/Los_Angeles` the stored `ended_at` landed ~8 hours *before* `started_at`, making the duration negative and the stored `duration_s` meaningless. `ended_at` and `duration_s` are now both computed by the database (`NOW()` / `GREATEST(0, TIMESTAMPDIFF(SECOND, started_at, NOW()))`), so the arithmetic happens in one clock. Found by the live-database test, which a source-level test could not have caught.

### Notes
- 12 new unit tests in `test/v31612-incident-data-quality.test.js` plus 4 live-database tests in `test/live-delete-monitor-incidents.test.js`, including the exact 0.00%-with-0-incidents scenario that motivated the fix and an end-to-end `DELETE /api/admin/servers/:id` against real MariaDB.
- **Existing orphaned incidents are not cleaned up by this release.** The code change prevents new orphans; any incident already stranded by a past monitor deletion must be closed manually. Review the matching rows first:
  `SELECT i.id, i.server_name, i.started_at FROM status_incidents i WHERE i.ended_at IS NULL AND i.server_id NOT IN (SELECT id FROM status_servers);`
  then close them with
  `UPDATE status_incidents SET status='resolved', ended_at=NOW(), duration_s=GREATEST(0, TIMESTAMPDIFF(SECOND, started_at, NOW())) WHERE ended_at IS NULL AND server_id NOT IN (SELECT id FROM status_servers);`
- **Incidents resolved before this release may carry a wrong `duration_s`.** The timezone fix above applies to new closures only; historical rows are left as they are. To find affected rows: `SELECT id, server_name, started_at, ended_at, duration_s FROM status_incidents WHERE ended_at IS NOT NULL AND ended_at < started_at;`

## [3.16.11] — 2026-10-07

### Fixed
- **Fresh installs never finished booting (since 3.1.8).** `initDB()` created `status_square_account_groups`, whose foreign key references `status_groups`, before `status_groups` existed — so on an empty database MariaDB/MySQL rejected it with errno 150 and the server never bound its port. Existing databases were unaffected because `status_groups` was already present. The table is now created after `status_groups`, and `v31611-fresh-install-boot.test.js` asserts that every `REFERENCES` target is created earlier in `initDB()`.
- **A failed boot left a running process that never served.** The startup sequence had no error handling and the global `unhandledRejection` handler only logs, so a schema error — or a database still unreachable after `initDB()`'s retries — left the container `Up (unhealthy)` indefinitely; Docker's restart policy only acts on exit. Startup failures now log at `fatal` and exit 1, so the restart policy retries and the server recovers on its own once a remote database comes back.
- **The image now runs `tini` as PID 1.** Node as PID 1 ignores SIGTERM until its own handler is installed — which only happens once startup completes — so `docker stop` during boot always waited out the grace period and was SIGKILLed. Node as PID 1 also never reaps orphaned children: healthcheck `wget`s killed on timeout (and `ping` children) were left as zombies — a production container was found holding 38. `tini` forwards signals to node (graceful shutdown is unchanged) and reaps orphans.
- **A restart falsely resolved open incidents and opened duplicates.** After a restart every server starts `pending`, and for monitors with a failure threshold ≥ 2 the first failing poll fell into the grace path that reports `up` — which auto-resolved the open incident with a public "Service restored" update, then opened a duplicate incident and re-sent the DOWN alert once the threshold was reached again. Incidents now resolve only when every check in a poll actually passed, and on boot servers with an open auto-incident resume as down (`seedStatusFromOpenIncidents()`), so a restart neither resolves, duplicates nor re-alerts.

### Security
- **Stored XSS leading to admin session takeover.** Group fields that non-admin group members can edit (`hero_title`, `name`, logo, accent colour) and server names reached pages as raw HTML — including inside an inline `<script>` on `/dashboard/:slug` and the unauthenticated `/api/icon/:slug` SVG. The CSP allows inline script, so it did not mitigate this. All of these are now escaped for their context (HTML, JSON-in-script, XML), client code uses `textContent`, the icon endpoint sends a restrictive CSP, and `accent_color` / `logo_image` are validated on input (hex colour; base64 `data:image/png|jpeg|gif|webp` or `https://`). Values already stored render safely.
- **The live event stream leaked internal server data to anonymous visitors.** Status overrides, bulk status changes and push-status wrote the full, unfiltered server list (hosts, runbooks) to every `/api/events` client. Every SSE write now goes through one per-client filter.
- **Private groups were readable without logging in.** Only `/status/:slug` honoured "Public Status Page"; `/dashboard/:slug`, `/api/public/group/:slug`, per-server uptime and related endpoints did not. A shared `canReadGroup()` check now guards all of them: anonymous visitors get 404 for non-public groups, signed-in users keep access to groups they can see. **Upgrade note:** groups default to private — turn on "Public Status Page" for any group whose dashboard, custom domain, badges or feed are viewed without logging in.
- **Sessions were never revoked.** A demoted or deleted user kept their old role for up to 24 h. Each request now re-checks the user (5 s per-user cache, cleared immediately on edit/delete): deleted users are logged out, role changes apply on the next request, and an admin password reset logs out that user's sessions.

### Changed
- **Live HTTP tests.** `test-support/live-app.js` boots the real server against a throwaway MariaDB so tests can drive it over HTTP; `scripts/test-with-db.sh` runs the suite that way locally and a new `live` CI job runs it against a MariaDB 11 service. 313 tests pass.
- **`npm audit fix` (lockfile only)** clears the `proxy-addr` advisory (not exploitable with `trust proxy` = 1, but it failed CI's audit gate) and two others.

## [3.16.10] — 2026-09-25

### Changed
- **Reverted the Omada WAN speed tests shipped in 3.16.8 and 3.16.9.** The feature was built against the wrong codebase — `itstatus.myanthemcoffee.com` is served by a separate application (`anthem-itstatus`, on the Anthem VPS), not by Applegate Monitor. The backend is byte-identical to its 3.16.7 state (plus the relicense and README work listed under 3.16.8). Removed: the `status_omada_speedtests`, `status_omada_speedtest_thresholds` and `status_omada_speedtest_alert_state` migrations; `omadaApiPost()`; the `omadaSpeedTest*` harvest/alert functions; the `/api/omada/speedtests` routes; the Speed topbar view; and `v3168-omada-speedtests.test.js`. Suite back to 272 passing.
- **The version moves forward to 3.16.10 rather than back to 3.16.7.** `applegater/status-server:v3.16.7` is already published with different content and must not be overwritten, so the revert ships as a new version instead of reusing a released tag.

### Upgrade note
- **Three tables are not dropped by this revert.** Their `CREATE TABLE` statements are simply gone, so on any install that already ran 3.16.8 or 3.16.9 they persist as orphaned tables holding only speed-test rows. They are harmless. To clean the schema manually:
  `DROP TABLE IF EXISTS status_omada_speedtest_alert_state, status_omada_speedtest_thresholds, status_omada_speedtests;`

## [3.16.9] — 2026-09-25

> Superseded by the 3.16.10 revert — retained here because `applegater/status-server:v3.16.9` is published and pullable.

### Fixed
- **Omada WAN speed tests collected nothing in production.** Port discovery used `GET /sites/{id}/wan-lan-status`, which returns `-1007` for a Viewer-role API client — and the status server's Omada credentials are deliberately read-only. Zero discovered ports meant the site was skipped, and the skip was silent, so the fault was indistinguishable from "the gateway never ran a test". Primary discovery moved to `GET /sites/{id}/internet/basic-info`, which the same credentials read fine and which is the better source anyway (`portMode` filters to real WAN ports — `0` = WAN, `1` = LAN, `-1` = absent, e.g. a USB modem slot — and it carries the human-readable port name), falling back to `/internet` and finally to `wan-lan-status`. A site whose gateway supports speed test but reports no WAN ports now logs a warning naming permissions as the likely cause, because a silent skip is exactly how this fault hid.

## [3.16.8] — 2026-09-25

> The speed-test feature below was superseded by the 3.16.10 revert. The relicense is permanent and unaffected.

### Changed
- **Relicensed to the Apache License 2.0** (previously proprietary source-available). Applegate Monitor is now free and open source — use, modify, and redistribute it (including commercially) under the Apache-2.0 terms, with attribution. See `LICENSE` and `NOTICE`. This landed after the `v3.16.7` tag was cut, so it is also present in the republished `applegater/status-server:v3.16.7` image (see the 3.16.7 note below).

### Added
- **Omada WAN speed tests per location**, behind login, with per-threshold alerting. Reverted in 3.16.10.

### Documentation
- README marketing pass — comparison table, live demo link, and product screenshots.

## [3.16.7] — 2026-09-17

> **Image/tag note:** the `applegater/status-server:v3.16.7` image was rebuilt and republished on 2026-09-25 from a `main` that already contained the Apache-2.0 relicense and the README marketing pass (both listed under 3.16.8). That image therefore does **not** match the `v3.16.7` git tag at `d684b27`. Code behaviour is identical; only licensing and documentation differ.

### Fixed
- **History retention no longer runs an unbounded delete on every poll.** `recordHistory` used to issue one `DELETE FROM status_history WHERE server_id=? AND checked_at < 90 days` per server on every 30 s poll cycle. On a large table on slow storage that delete could exceed the query timeout and be retried forever without completing — a constant write load that contributed to the pool exhaustion (query timeouts / watchdog pool recreations). Retention now runs as a **periodic, batched background job** (`pruneHistoryBatched`): shortly after boot and then hourly, deleting in small `LIMIT`ed batches per server (so the `(server_id, checked_at)` index is used) with a hard cap per run, single-flighted so it can never overlap itself or monopolise the pool.

### Operational (applied to the production database, not code)
- **InnoDB buffer pool raised from 128 MB (the default) to 2 GB.** The `status_history` table (~1 GB incl. indexes, 5.5M rows) could not fit the 128 MB cache, so nearly every history read hit disk — the underlying cause of the periodic DB stalls. Done online (no restart). Persist it in the MariaDB server config so it survives restarts (e.g. `--innodb-buffer-pool-size=2G`).
- **Retention backlog cleared.** History had grown past the 90-day policy (back to ~April) because the old inline prune was timing out; ~188k stale rows were removed in small batches so the table now holds exactly the intended 90-day window.

## [3.16.6] — 2026-09-16

### Security
- **Session fixation (fixed).** Login, first-time setup, and Google OAuth attached the authenticated identity to the *existing* pre-auth session id. A new `establishSession()` helper now calls `req.session.regenerate()` and issues a fresh session id on every successful authentication, so any cookie a victim's browser held beforehand is discarded.
- **Google OAuth account-takeover hardening.** The callback now requires `email_verified === true` before linking a Google identity to an existing account by email (an unverified/attacker-asserted address could otherwise hijack an account, including an admin) and before auto-provisioning a new viewer. Added an optional `GOOGLE_ALLOWED_DOMAINS` allowlist (comma-separated; matched against the email domain or the Google `hd` claim) — unset preserves the previous behaviour, set restricts sign-in to those domains.

### Fixed
- **SIGTERM never drained cleanly.** `httpServer.close()` only runs its callback once every connection has closed, but the long-lived SSE and log-stream responses never close on their own — so the drain never completed and shutdown always fell through to the 10 s hard `exit(1)`, cutting in-flight `recordHistory` writes and skipping the pool drain. Those streams are now ended and their sockets destroyed at the start of shutdown, so `close()` completes, the DB pool drains, and the process exits 0.
- 9 new tests in `v3166-auth-hardening.test.js` (session regeneration order, route wiring, OAuth verified-email/domain guards, shutdown ordering).

### Deferred
- Broader CSRF defence-in-depth (double-submit token / Origin checks, and moving the token-based unsubscribe off GET) is intentionally not in this release: `sameSite=lax` already blocks the cross-site cookie vector, and a global token/Origin gate needs a careful rollout. Tracked as a follow-up.

## [3.16.5] — 2026-09-14

### Security
- **Stored XSS via group Custom CSS (fixed).** The sanitizer only stripped the literal `</style>`, but the HTML tokenizer also closes a `<style>` element on `</style >`, `</style\n>`, etc., so a payload like `</style ><script>…</script>` slipped through and ran on the public status page (and in an admin's browser). Any *manager* could set it — a manager→admin escalation plus mass visitor compromise. The filter now strips every `<` (no valid CSS needs one), so the element can't be broken out of.
- **Stored XSS on the public status page (fixed).** Operator-authored service fields — name, description, host, category, sub-category, tags, incident cause, and the TLS-cert tooltip — were interpolated raw into `innerHTML` in the client render functions while an `escapeHtml` helper sat unused beside them. All of these fields are now escaped.
- **Authenticated SSRF hardening (targeted).** The poller and webhook sender now refuse requests to cloud instance-metadata endpoints (`169.254.169.254`, `169.254.170.2`, `fd00:ec2::254`, `metadata.google.internal`). LAN/internal monitoring (10.x, 192.168.x, LTE probe IPs, controllers) is deliberately left working. The webhook sender also no longer reflects the upstream response body back to the caller, removing a read-SSRF/exfil primitive from the "test webhook" flow.
- **nodemailer upgraded to 9.1.1** — clears the high-severity advisory GHSA-2x7j-588g-ccc2 (`resolveContent()` file/URL-access bypass) plus three moderate advisories. `npm audit` reports 0 vulnerabilities.

### Fixed
- **SLA dashboard could re-trigger the v3.16.3 pool-exhaustion outage.** `GET /api/admin/sla` ran a 30-day `status_history` aggregate across all servers inline on every request — the same "scan the whole history table in the request path" pattern that the v3.16.3 fix removed from `/api/admin/servers`, just on an endpoint that fix never touched. It now serves from a single-flight in-memory cache (concurrent loads share one query and can never pile up), and the join casts `s.id` so the `(server_id, checked_at)` index is actually usable.
- **History writes defeated their own index.** `status_history.server_id` is `VARCHAR` but the id was bound as a number, so `WHERE server_id = ?` in `recordHistory` (incident lookup + 90-day prune) compared VARCHAR to INT and forced a scan instead of an index lookup. The id is now bound as a string.
- 12 new/updated tests in `v3165-security-hardening.test.js` (SSRF block with LAN preserved, custom_css strip, public-page escaping, SLA single-flight cache, webhook non-reflection, nodemailer floor).

## [3.16.4] — 2026-09-04

### Fixed
- **History maintenance could stall the poller after the v3.16.3 upgrade.** Two issues seen on the first production boot:
  - The online index build waited for a metadata lock behind long-running scans left over from the previous container. While it waited, MariaDB queued every new statement on `status_history` (including the poller's INSERTs) behind its pending lock request, so the pool filled up again. Maintenance statements now run with a 10 s lock wait (`lock_wait_timeout` / `innodb_lock_wait_timeout`), give up quickly if the table is busy, and retry every 10 minutes until they succeed.
  - The backfill used `INSERT ... SELECT`, which takes shared next-key locks on the history rows it reads and blocked the poller's INSERTs for the minute-plus each day's scan took ("Lock wait timeout exceeded" in `recordHistory`). The backfill now does a plain non-locking SELECT and writes the ~50 rollup rows in a separate small INSERT.
  - The backfill only starts once the covering index exists, so each day's slice is an index-only read instead of random I/O over the whole table.
- Operational note: if the previous container was mid-scan when you updated, its orphaned `SELECT ... FROM status_history ... INTERVAL 30 DAY` statements keep running in MariaDB until they finish. `SHOW FULL PROCESSLIST` lists them; `KILL QUERY <id>` releases the lock immediately.

## [3.16.3] — 2026-09-03

### Fixed
- **Admin API hung after a few minutes of use (could not edit servers, `/api/me` and `/healthz` never answered, then recovered when the admin sat idle).** The 30-day uptime aggregate added in v3.16.0 ran inline on every `GET /api/admin/servers`. Its `WHERE checked_at >= ...` filter cannot use the history table's `(server_id, checked_at)` index, so each call scanned the entire `status_history` table — measured at 156 s on a 5.4M-row table. The admin page requests that endpoint on load, on every tab switch and every 60 s, so the scans overlapped until all 10 pool connections were busy and every other query queued forever. Only the session store kept working because it has its own pool.
  - New `status_uptime_daily` rollup (server, day, total, up) is maintained by `recordHistory` with one tiny upsert per poll. The 30-day figure is summed from that rollup in the background (every 60 s, `UPTIME_CACHE_MS`) and the route only reads memory.
  - Once per startup, in the background and without blocking startup: a covering index `status_history(server_id, checked_at, ok)` is built online (`ALGORITHM=INPLACE, LOCK=NONE`) if missing, then the last 31 days are backfilled into the rollup newest-first, one day per statement with a 10 s pause between days. Progress is stored in `status_settings` so a restart resumes instead of repeating. The 30-day badge shows "—" until the first days land.
  - Every pool query is now capped at 60 s (`DB_QUERY_TIMEOUT_MS`) and rejects instead of hanging; MariaDB also kills statements server-side after 300 s (`DB_STATEMENT_CAP_S`, MySQL `MAX_EXECUTION_TIME` fallback) so a wedged connection is eventually returned to the pool. Maintenance statements run on a dedicated connection with that cap lifted.
  - A watchdog probes the pool every 30 s and replaces it after three consecutive failures, so the app recovers from an exhausted or black-holed pool without a container restart. `/healthz` answers 503 within 5 s when the pool is stuck and reports `db_query_timeouts` / `db_pool_recreations`.
  - Pool connections use TCP keepalive and a 10 s connect timeout; `DB_POOL_SIZE` is configurable.
- 10 new tests in v3163-db-resilience.test.js, including a live check of the timeout wrapper and pool factory against mysql2's in-process fake MySQL server.

## [3.16.2] — 2026-09-02

### Fixed
- **Admin UI unclickable — every `onclick=` handler was blocked by CSP.** Helmet's default Content-Security-Policy includes `script-src-attr 'none'`, and because the app only overrode the directives it listed, that default was merged into the live header. Browsers that enforce `script-src-attr` (Chrome, Edge, Firefox 108+) then refuse to compile inline event-handler attributes, so the sidebar, topbar buttons, service rows, and modals all did nothing when clicked (the page rendered normally and logged no console errors, only CSP violation reports). The helmet config now sets `scriptSrcAttr: ["'unsafe-inline'"]` explicitly, matching the `'unsafe-inline'` already granted to `script-src`.
- 4 new tests in v3162-csp-inline-handlers.test.js render the real helmet config to a header and assert `script-src-attr 'none'` never comes back.

## [3.16.1] — 2026-09-02

### Security
- **mysql2 upgraded to 3.24.3** — resolves Dependabot alert GHSA-3f6p-5ww8-9rcr (auth plugin downgrade leaking plaintext credentials) and GHSA-rgwj-5xj2-c3m3 (decompression-bomb DoS). `express-mysql-session` pinned an old `mysql2@3.10.2` internally; the `overrides` block now forces the whole tree onto the patched release. `qs` bumped to 6.16.0 via `npm audit fix`. `npm audit` reports 0 vulnerabilities.
- **Prototype pollution guard on bulk server actions** — `POST /api/admin/servers/bulk` now drops ids named `__proto__`, `constructor`, or `prototype` and uses `Object.hasOwn` before mutating entries in the in-memory `serverStatus` map. Closes CodeQL alerts js/prototype-polluting-assignment (#100–#103).
- **Invite claim no longer builds a request URL from page data** — `invite-claim.ejs` posts to the fixed `/api/invite/claim` URL with the token in the JSON body (read from a hidden input) instead of interpolating the token into the fetch URL. The legacy `/api/invite/:token/claim` route is kept for already-open pages. Closes CodeQL alert js/request-forgery (#104).
- **Invite token format validation** — all invite routes reject tokens that are not 64 lowercase hex characters before touching the database.
- **Rate limiting on the invite page** — `GET /invite/:token` now runs behind `pageLimiter` like the other public DB-backed pages. Closes CodeQL alert js/missing-rate-limiting (#105).
- **Invite note is HTML-escaped** — the admin-supplied invite note was rendered unescaped (`<%-`) on the claim page; it now uses `<%=`.

### Added
- **9 new tests** — v3161-security-hardening.test.js covers the dependency floor, prototype-pollution guard, fixed claim URL, token validation, and invite-page rate limiting.

## [3.16.0] — 2026-08-18

### Added
- **Manual incident creation** — "New incident" button in the Incident operations toolbar opens a modal to create an incident for any monitored service. Supports title, status (Investigating / Identified / Monitoring), impact (Minor / Major / Critical), an initial message, and a public/private toggle. Powered by a new `POST /api/admin/incidents` endpoint (admin only) that inserts the incident record, posts the first update, and writes an audit log entry.
- **Resolve all open incidents** — "Resolve all" button bulk-closes every open incident in one action after a confirmation prompt. Powered by a new `POST /api/admin/incidents/resolve-all` endpoint (admin only) that sets `ended_at`, records `duration_s`, inserts a "Resolved by operator" update on each, and logs the action.
- **Tag filter pills** — after a server list loads, a scrollable row of tag pills appears above the service sidebar. Clicking a pill filters the sidebar to only show services with that tag; clicking again clears the filter. Works in combination with the text search.
- **30-day uptime badge on sidebar rows** — each service row in the admin sidebar now shows a small `XX% 30d` badge below the hostname. Color-coded: green ≥ 99%, neutral 95–98.9%, orange 90–94.9%, red < 90%. Value comes from the same batch query already added for the SLA dashboard; no extra requests needed.
- **Open incidents KPI tile** — a fifth tile added to the admin overview KPI row showing the current count of open (unresolved) incidents. Updates in real time whenever the incident list is refreshed. The "Resolve all" button hides itself automatically when the count reaches zero.
- **Animated all-up banner** — the public status page `::before` glow layer now breathes (opacity 10–20%) when all services are operational via `@keyframes allUpGlow`. The live-dot indicator also pulses continuously with a ring-expand animation, stopping on degraded/outage states so the animation conveys genuine health only.
- **Service card status accent border** — each service card on the public page now carries a 3 px left border colored by its current status (green = up, orange = degraded, red = down, gray = maintenance), giving operators an instant at-a-glance status read across a dense grid.
- **39 new tests** — v316-design-features.test.js covers backend uptime query, incident create/resolve-all endpoints and audit logs, admin CSS/HTML/JS additions (tag pills, KPI tile, modal, toolbar buttons), and index.ejs animation/card changes. Total test count: 189 → 228.

### Changed
- `GET /api/admin/servers` response now includes a `uptime_30d` field (float or null) per server — computed in a single batch SQL query, not N+1 requests.
- `renderSidebarList` in admin.ejs now applies tag filter state and renders an uptime badge. Tag search is also included in the text-search filter so typing a tag name in the search box surfaces matching services.

## [3.15.0] — 2026-08-18

### Added
- **⌘K / Ctrl+K global search** — spotlight-style modal that searches all loaded servers (by name, host, tags, category), status page groups, and users (admin only). Keyboard-navigable with arrow keys and Enter; pressing Enter or clicking a result jumps directly to that record's edit form or management tab. A search icon in the topbar provides a mouse-accessible entry point.
- **Inline status change** — click the status dot on any server row in the admin panel to open a small popover with Operational / Degraded / Down options. Sets the status immediately without opening the full edit form. Powered by a new `PATCH /api/admin/servers/:id/status` endpoint (manager or admin auth); status is recorded in history and emitted to SSE subscribers. Available for manager and admin roles.
- **Bulk status change** — "Set status" dropdown button added to the bulk-selection bar. Select multiple servers and bulk-set them all to Operational, Degraded, or Down in one click. Uses a new `status` action on the existing `POST /api/admin/servers/bulk` endpoint.
- **24 new tests** — v315-admin-workflow.test.js covers PATCH endpoint auth/validation/history/audit, bulk status action, spotlight HTML/JS/keyboard shortcut, inline status popover, and bulk status submenu. Total test count: 165 → 189.

### Changed
- `POST /api/admin/servers/bulk` now accepts a `status` action in addition to the existing `enable`, `disable`, `delete`, and `move` actions.

## [3.14.0] — 2026-08-18

### Added
- **Custom hero title** — per-group setting that replaces "All systems operational" when all services are healthy. Configured in the group edit form → "Status Page Design" section; stored as `hero_title VARCHAR(200)` on `status_groups`.
- **Custom kicker text** — replaces "Live service health" above the status headline. Stored as `kicker_text VARCHAR(100)` on `status_groups`.
- **Layout presets** — three service-list layouts selectable per group: `Default` (existing sidebar + scrollable list), `Grid` (2-column service cards), `Minimal` (full-width service list, no sidebar). Stored as `layout ENUM('default','minimal','grid')` on `status_groups`. Body receives a matching `layout-<value>` class.
- **Design fields in public serializer** — `hero_title`, `kicker_text`, and `layout` are now included in `serializePublicGroup()` output.
- **18 new tests** — v314-status-page-design.test.js covers schema columns, INSERT/UPDATE SQL, render locals, serializer, index.ejs rendering, and admin form fields. Total test count: 147 → 165.

### Changed
- `status_groups` table gains three new columns via `ALTER TABLE` with `try/catch` (safe on existing installs).
- Group POST and PUT API bodies accept `hero_title`, `kicker_text`, and `layout`; all three are sanitized before persistence.

## [3.13.0] — 2026-08-18

### Added
- **Manager role** — new `manager` role sits between `viewer` and `admin`. Managers can create, edit, and reorder services; manage incidents, banners, and status page groups; and use bulk service actions. User/account management, settings, audit log, and API keys remain admin-only. Schema: `status_users.role` ENUM extended to `admin | manager | viewer`.
- **User invite system** — admins can generate time-limited, one-use invite links (`POST /api/admin/invites`). Recipients open the link (`/invite/:token`) and create their own account without admin involvement. Invite links carry a role (`manager` or `viewer`), an optional note, and an expiry (24 h / 3 days / 7 days). After the account is created the token is permanently consumed. Active invites are listed and revocable in the Users tab.
- **Invite claim view** — standalone `/invite/:token` page (`invite-claim.ejs`) with username, password, and confirm-password fields. Validates token validity, sets role from token, redirects to login on success.
- **Invite management UI** — the Users tab right panel now shows an Invite Links section when no user is selected: generate a new invite (role + note + expiry), copy the link to clipboard, and revoke unused invites. Invite panel restores automatically when user selection is cleared.
- **Manager tab access** — manager sessions can access Servers, Groups, Banners, Incidents, Webhooks, and SLA tabs. Admin-only tabs (Users, Settings, Audit, API Keys) stay hidden for managers.
- **29 new tests** — v313-enterprise.test.js covers requireManager middleware, role schema, invite token table, all invite API endpoints, invite-claim view, and admin UI. Total test count: 118 → 147.

### Changed
- Reorder and bulk server action endpoints now accept `manager` role (previously admin-only).
- Group create and banner create/update endpoints now accept `manager` role.
- `body.classList.toggle("admin-role")` now triggers on manager OR admin (was admin-only), enabling operational nav items for both roles.

## [3.12.0] — 2026-08-18

### Added
- **Response time badges** — each poll records the fastest `response_ms` across all checks for a service. The admin server list now shows a color-coded latency badge (green <150ms, amber <500ms, red ≥500ms). The field is also exposed via the public API through the anonymous serializer.
- **Incident auto-resolution** — when a service transitions from down → up, any open incidents linked to it are automatically resolved. A system recovery update is inserted into the incident timeline with the exact UTC timestamp, and the incident status is set to `resolved`.
- **Alert quiet hours** — admins can configure a daily time window (start hour → end hour, 0–23 server local time, including overnight spans) during which downward alerts are suppressed for both webhook and subscriber email channels. Recovery alerts always fire regardless. Configured in the Settings panel; stored in `status_settings`.
- **Service reorder** — ↑↓ arrow buttons on each admin server list row let admins reorder services within the global sort. `POST /api/admin/servers/reorder` swaps `sort_order` values so the change persists across restarts.
- **20 new tests** — v312-features.test.js covers all four features. Total test count: 98 → 118.

## [3.11.1] — 2026-08-18

### Fixed
- Removed non-functional **Manage** button from the admin top bar. The button called `showAdminOverview()` on a page that is already the admin overview, making it appear to do nothing. The button element and its show-on-login logic have been removed.

## [3.11.0] — 2026-08-18

### Added
- **Uptime sparklines (90 checks)** — the public status page now shows the last 90 probe results per service as up/down dots (was 20). The seed query expanded from 1 hour to 2 days of history. Both the poll loop accumulator and the index.ejs renderer updated consistently.
- **Monitoring pause** — admin can toggle a per-service `enabled` flag from the server edit form. Paused services are excluded from polling, show a "Paused" badge in the admin list, and are hidden from public status pages without being deleted. Schema: `enabled TINYINT(1) NOT NULL DEFAULT 1` added to `status_servers`.
- **Flap detection** — `countFlips()` helper counts up↔down alternations in the tail of the uptime history. A service with ≥4 alternations in its last 10 checks is flagged `flapping`. Public status page shows "Unstable" badge; downward webhook/email alerts are suppressed while flapping (recovery alerts still fire).
- **Bulk server actions** — admin server list now has per-row checkboxes and a "Bulk actions" toolbar. Supported actions: Enable, Pause (disable), Delete. A `POST /api/admin/servers/bulk` endpoint (admin-only) handles all three. Selection is cleared when switching tabs.
- **23 new tests** in `v311-operational.test.js`. Test count: 75 → 98.

### Changed
- Both public server serializers (`/api/public/servers` and `/api/public/group/:slug`) filter out `enabled=false` servers.
- `serializePublicServer` in `public-status-serializer.js` now exposes `flapping` field.

## [3.10.3] — 2026-08-18

### Added
- **Phase 2 test coverage** — 15 new static-analysis tests in `phase2-enterprise.test.js` covering SLA Target (INSERT/UPDATE SQL, 0–100 clamping), SLA Dashboard endpoint (requireAdmin guard, conditional aggregation SQL), Custom CSS (sanitization, INSERT/UPDATE SQL, public-page render pass-through), delete-from-form navigation, and the new CSP configuration.

### Changed
- **Content Security Policy enabled** — `helmet` now enforces a real CSP (previously `contentSecurityPolicy: false`). `default-src 'self'`; `object-src 'none'`; `frame-ancestors 'none'`; `base-uri 'self'`; all known external origins explicitly allowlisted (Turnstile, MapLibre, Google Fonts, Mapbox, Carto). Inline scripts/styles retained via `'unsafe-inline'` to avoid a major template refactor.

## [3.10.2] — 2026-08-18

### Added
- **SLA Dashboard** — new admin-only tab shows per-service uptime % across rolling 24 h, 7 d, and 30 d windows. Left panel summarises breach/meeting/no-target counts with quick breach cards; right panel shows a full sortable table with colour-coded cells (green = meeting target, red = breaching).
- **SLA Target per service** — each service now has an optional SLA Target (%) field (e.g. `99.9`). Set it from the Servers tab edit form; it appears as the comparison baseline in the SLA Dashboard.
- **Delete button in service edit form** — when editing an existing service in the admin drawer the form footer now shows a red Delete button (admin-only) that triggers the existing confirmation dialog before removal.
- **Per-group Custom CSS** — status-page groups now support a Custom CSS textarea in the group edit form. CSS is injected into that group's public dashboard as a `<style id="group-custom-css">` block after the enterprise theme, allowing full visual overrides per client/brand. `</style>` tags are stripped server-side before storage.

### Changed
- `POST /api/admin/groups` and `PUT /api/admin/groups/:id` include `custom_css` in INSERT/UPDATE.
- `POST /api/admin/servers` and `PUT /api/admin/servers/:id` include `sla_target` in INSERT/UPDATE.
- `GET /api/admin/sla` new endpoint returns uptime stats for all services across three time windows.
- Schema: `status_servers.sla_target DECIMAL(5,2)` and `status_groups.custom_css MEDIUMTEXT` added via safe `ALTER TABLE … IF NOT EXISTS` migrations on startup.

## [3.10.1] — 2026-08-18

### Added
- Expanded enterprise design system (`enterprise.css`) with 20+ new reusable components: data table, form group/label/select/textarea/toggle, tab strip (filled and underline variants), chip/tag, avatar, divider with optional label, page header, timeline, empty state, skeleton loader, toast notification, progress bar, uptime bar, sidebar nav, status summary bar, data-fact grid, and custom scrollbar styles.
- Added `enterprise-page-header`, `enterprise-page-title`, `enterprise-page-kicker`, `enterprise-page-description`, and `enterprise-page-actions` layout helpers for consistent admin and public-page headings.
- Added `enterprise-timeline` for incident update timelines and `enterprise-uptime-bar` for heartbeat sparklines.
- Added `enterprise-toast-stack` and `enterprise-toast` for in-page success, warning, danger, and info notifications.

### Improved
- Redesigned the login page to use Inter (matching the rest of the app), enterprise blue (`#2563eb`) as the accent colour (replacing the unrelated indigo), and unified CSS custom-property tokens for consistent light and dark theming.
- Unified the dark-mode `:root` fallback palette in the public status dashboard (`index.ejs`) and admin workspace (`admin.ejs`) with the enterprise design system values — removes the legacy neon-blue and neon-green raw hex values used as pre-theme-script fallbacks.

## [3.10.0] — 2026-08-13

### Added
- Added permanent searchable list-and-detail workspaces for Status Pages, Announcements, Alert Channels, Omada, UniFi, Square, Users and Access, API Keys, Activity and Audit, and Settings.
- Added responsive mobile layouts that stack each directory above its selected record while keeping focused create and edit tasks in accessible drawers.
- Added regression coverage for on-page management navigation, stale-request handling, keyboard focus, integration onboarding, shared-resource permissions, webhook formats, and public status-page settings.

### Improved
- Reworked every Communication and Platform destination to stay within the main admin page, matching the Services, Incidents, and Maintenance workspace model.
- Improved API-key creation, controller site and device browsing, UniFi service onboarding, settings search, empty states, keyboard focus restoration, explicit form labels, and live workspace badges.
- Updated the README to document the unified on-page admin experience and current viewer capabilities.

### Security
- Restricted viewer integration responses to assigned dashboard mappings and made resources shared outside a viewer's scope browse-only.
- Prevented viewers from editing or deleting Omada, UniFi, and Square resources that retain inaccessible group mappings.
- Escaped dynamic management values and guarded asynchronous workspace loads so stale responses cannot replace the active view.

## [3.9.0] — 2026-08-13

### Added
- Added permanent searchable and filterable Incidents and Maintenance directories beside inline record details, matching the on-page Services workspace across desktop and mobile layouts.
- Added regression coverage for responsive record workspaces, viewer-scoped maintenance actions, incident privacy, safe rendering, keyboard focus, selection persistence, and stale-request handling.

### Improved
- Moved incident editing and timeline updates into the Incidents workspace while retaining the focused Schedule/Edit drawer for maintenance changes.
- Improved multi-service maintenance clarity, live maintenance badges, empty-filter states, date serialization, accessible field labels, and focus restoration between workspaces and drawers.
- Rewrote the README with an accurate Docker Compose quick start, current feature and access-control reference, deployment and health guidance, API and feed examples, and database backup/restore instructions.

### Security
- Restricted viewer incident data to public incidents in assigned dashboards and kept private operator incidents visible only to administrators.
- Escaped dynamic incident and maintenance values before rendering them in the admin workspace.

## [3.8.1] — 2026-08-13

### Improved
- Replaced popup-based service browsing in the admin workspace with a permanent searchable service directory beside the selected service's observability details.
- Stacked the service directory above service details on smaller screens while keeping add and edit tasks in the focused configuration drawer.
- Improved sticky workspace scrolling, keyboard selection, empty states, and stale-request handling when operators move quickly between services.

### Security
- Scoped authenticated browser caches to the active user and group grants, cleared legacy shared cache entries, escaped service-managed values before rendering, and encoded service identifiers used in API and badge URLs.

## [3.8.0] — 2026-08-13

### Added
- Added a unified enterprise operations overview to the admin workspace with service-health totals, attention and incident queues, grouped maintenance windows, quick actions, and operator resources.
- Added shared enterprise theme assets for consistent light and dark presentation across the public dashboard, admin workspace, service observability view, and status-history page.
- Added visitor-facing status resources for incident history, maintenance, RSS updates, email alerts, and service-health navigation.
- Added regression coverage for enterprise UI contracts, theme persistence, anonymous payload redaction, private incident visibility, and uptime aggregation.

### Improved
- Reworked the public dashboard, admin workspace, service details, and status history with responsive layouts, clearer information hierarchy, accessible dialogs, keyboard controls, and focus restoration.
- Restored complete per-service observability in the admin workspace, including uptime, heartbeat history, incident history, and real 24-hour response-time charts.
- Corrected uptime calculations to count polling cycles instead of weighting services by their number of checks, and made response-time averages null-safe.

### Security
- Replaced anonymous live-status payloads with an allowlisted, dashboard-scoped serializer that excludes infrastructure addresses, coordinates, runbooks, failure state, credentials, and internal probe details.
- Restricted private per-service incidents to authenticated administrators and removed internal heartbeat detail from anonymous responses.
- Protected legacy live-status, event-log, and forced-refresh endpoints with operator authentication, and limited viewer access to internal group data by assigned dashboard grants.

## [3.7.1] — 2026-08-10

### Fixed
- Fixed the Network Controller submenu appearing off-screen on desktop displays wider than the 1080px admin drawer.
- Kept the submenu aligned while the window resizes or the tab strip scrolls, and exposed its open state to assistive technology.

## [3.7.0] — 2026-08-10

### Added
- Added a public upcoming-maintenance summary to each dashboard, with active/scheduled state, visitor-local dates, operator notes, affected services, and a link to full details.
- Expanded the public status history page to show active, upcoming, and recently completed maintenance alongside incident timelines.
- Added an RSS 2.0 feed at `/dashboard/<slug>/feed.rss` that combines incident updates, resolutions, and scheduled/in-progress/completed maintenance events, including browser feed-discovery metadata and public RSS links.
- Added unit coverage for maintenance grouping and RSS generation, and made the unit suite part of CI on Node 22 and Node 26.

### Improved
- Grouped multi-service maintenance rows into one visitor-facing event instead of repeating the same maintenance window once per server.
- Corrected the status-history back link so regular and custom-domain dashboards return visitors to the dashboard they came from.

### Security
- Updated `express-rate-limit` to `8.6.2` and pinned transitive `ip-address` to `10.4.0` to clear the current npm high-severity SSRF/trust-boundary advisory in CI.

### Dependencies
- Updated `google-auth-library` from `10.9.1` to `11.0.0`.
- Updated `nodemailer` from `9.0.3` to `9.0.5`.
- Updated `undici` from `8.9.0` to `8.10.0`.

## [3.6.7] — 2026-08-04

### Fixed
- Stopped one-hour uptime-history seeding from blocking startup by moving it into a background task and limiting it to servers that still need cached history after a restart.

## [3.6.6] — 2026-08-04

### Fixed
- Started the HTTP server before the initial monitoring poll so slow or stalled first-check runs cannot block the dashboard and health endpoint from binding to port `3000` during container startup.

## [3.6.5] — 2026-08-04

### Added
- Added a public-first system-health overview with live operational, degraded, outage, and pending states.
- Added clearly labeled summary metrics for monitored services, operational services, active issues, and average response time.
- Added service search, All/Online/Issues filters, a visible status key, and plain-language health summaries for every dashboard area and subgroup.
- Added a white/black theme control that starts from the dashboard default and persists each visitor's choice in the browser.

### Improved
- Reworked the status dashboard into a restrained enterprise visual system with neutral page surfaces, flat component panels, thin borders, compact controls, and color reserved for operational meaning.
- Redesigned service cards to identify current status, response time, certificate lifetime, 24-hour latency trend, and recent probe history without relying on color alone.
- Reworked phone and tablet layouts with larger touch targets, compact two-column summary metrics, clearer area headers, single-column service cards, responsive menus, and safer detail/incident wrapping.
- Added keyboard controls and expanded-state semantics to collapsible dashboard areas.
- Prevented server detail pages from remaining on loading placeholders when history requests time out, return an error, or encounter stale browser cache data; affected pages now recover and offer an explicit retry.

## [3.6.4] — 2026-07-27

### Dependencies
- Updated `ejs` from `5.0.2` to `6.0.1`, including upstream prototype-poisoning hardening and packaging improvements.
- Updated `express-rate-limit` from `8.6.0` to `8.6.1`.
- Updated `google-auth-library` from `10.9.0` to `10.9.1`.
- Updated `mysql2` from `3.23.1` to `3.23.2`.
- Updated `undici` from `8.8.0` to `8.9.0`.

### Changed
- Updated CI runtime coverage to test the declared Node 22 minimum and the Node 26 Docker runtime, with an EJS template-compilation smoke test.
- Updated README runtime and deployment-version references for the `v3.6.4` release.

## [3.6.3] — 2026-07-21

### Security
- Added rate limiting to the unauthenticated `/health` endpoint to satisfy CodeQL's public-route abuse check.
- Hardened UniFi controller API URL construction by sanitizing controller paths before outbound fetches.
- Changed the TLS certificate expiry check to keep normal certificate validation enabled instead of disabling TLS verification.
- Reworked UniFi site/device admin rendering to build DOM nodes with `textContent` and event listeners instead of interpolating controller data into `innerHTML` handlers.

### Documentation
- Updated the README Docker image version example to `v3.6.3`.

### Dependencies
- Updated the backend Docker runtime base image from `node:24-alpine` to `node:26-alpine`.

## [3.6.2] — 2026-07-21

### Security
- Updated `nodemailer` to `9.0.3`, resolving current high and moderate npm advisories.
- Updated `undici` to `8.8.0`, resolving current high, moderate, and low npm advisories.
- Updated transitive `body-parser` to `2.3.0`, clearing the remaining npm audit alert.

### Changed
- Updated backend dependency set: `express-rate-limit` `8.6.0`, `google-auth-library` `10.9.0`, `helmet` `8.3.0`, and `mysql2` `3.23.1`.
- Raised the declared Node runtime minimum to `22.19.0` because current `undici` releases no longer load correctly on Node 18.
- Updated CI to test Node 22 and Node 24, matching the declared minimum and Docker runtime.
- Updated GitHub Actions checkout to v7.

## [3.6.1] — 2026-06-03

### Security
- Updated transitive `qs` dependency to `6.15.2`, resolving the moderate npm advisory reported by `npm audit` for production installs.

### Changed
- Moved the Docker runtime image back onto the Node 24 LTS Alpine line (`node:24-alpine`) instead of the short-lived Node 25 line.
- Updated CI to test Node 18 (declared minimum) and Node 24 (Docker runtime), so release checks match the supported runtime envelope.

### Fixed
- Refreshed `backend/package-lock.json` metadata from `3.4.0` to `3.6.1` so package, lockfile, Docker tags, and release notes stay aligned.
- Updated README stack details to reflect the current Express 5 runtime.

## [3.6.0] — 2026-05-25

### Added
- **ntfy.sh webhook format** — send push alerts to any ntfy topic (self-hosted or ntfy.sh cloud). Auto-detected from URLs matching `ntfy.sh/` or `ntfy.`. Uses header-based delivery (`Title`, `Priority`, `Tags`, `Click`) for rich notifications. Priority maps automatically: `urgent` for down, `default` for degraded/test, `low` for recovery. Admin UI shows placeholder URL and the format is available in the webhook format dropdown.
- **TLS/SSL Certificate Expiry check type** — new `tls_cert` check that connects directly via TLS and reports days until certificate expiry. Fails (red) when expired or expiring within the configurable warn threshold (default 14 days); shows `CERT valid Nd · subject` on pass. Port and warn-days threshold are configurable in the admin check editor.
- **Response-time sparklines on sidebar cards** — each server card in the sidebar now shows a mini 24h response-time sparkline (blue gradient line chart) lazy-loaded from the existing `/api/public/response/:id` endpoint. Cards with no response time history hide the sparkline automatically. Sparklines are cached for 5 minutes and redrawn on every sidebar refresh.

### Fixed
- Auto-detect for ntfy webhook URLs now correctly identifies `ntfy.sh/` and `ntfy.` patterns.

---

## [3.5.3] — 2026-05-15

### Added
- **Version badge in topbar** — the running app version is now shown in the admin topbar so you can quickly tell which build is deployed without hitting `/health`.

### Improved
- **UniFi WAN health checks** — dedicated check type that monitors WAN uplink status, carrier, and link speed on UniFi gateways; reports `degraded` rather than a binary up/down when the WAN is connected but unhealthy.
- **UniFi client count checks** — new check type that reports the current connected client count for a site as a detail field; alerts when the site has zero clients (useful for detecting AP/controller split-brain).
- **Richer UniFi device detail** — device check results now include model name, firmware version, uptime, and adoption state in the detail string.
- **Controller health badges** — UniFi controller cards in the admin panel now show a live connectivity badge (green = API reachable, red = unreachable) so you can spot misconfigured controllers at a glance.

---

## [3.5.0] — 2026-05-10 — UniFi Network Controller Support

### Added
- **UniFi Network Application integration** — monitor UniFi controllers alongside existing Omada support.
  - DB tables: `status_unifi_controllers` + `status_unifi_controller_groups`.
  - Auth: API key (v8+) **or** username/password session-cookie flow.
  - Check types: `unifi_gateway` (gateway/USG health) and `unifi_device` (individual device up/down).
  - Full CRUD API at `/api/admin/unifi-controllers` with sites and devices sub-endpoints.
  - Admin UI: dedicated **UniFi** tab with controller form, site/device browser, and one-click add-to-server workflow.
- **Network Controller submenu** — Omada and UniFi tabs are grouped under a collapsible **Network Controller** dropdown in the admin tab bar to keep the UI tidy as more integrations land.

### Fixed
- UniFi cancel button now correctly calls `showList()` and hides the form/sites panel.
- UniFi form/sites views replace the undefined `hideAllSections()` call with explicit hide calls.
- UniFi list rendering uses `adminPanelBody` instead of the missing `aList` element.
- Network Controller dropdown no longer clipped by `overflow-x: auto` on the tab bar.

### Dependencies
- `ip-address` → 10.2.0
- `express-rate-limit` → 8.5.1
- `mysql2` → 3.22.3
- `nodemailer` → 8.0.7
- `undici` → 8.2.0
- Node base image: `node:25-alpine3.21` (was 24)
- CI: `docker/setup-buildx-action` → v4, `docker/build-push-action` → v7, `docker/setup-qemu-action` → v4, `actions/checkout` → v6, `docker/login-action` → v4

---

## [3.4.0] — HA / automatic failover feature removed

The high-availability auto-failover work tracked in [issue #13](https://github.com/X4Applegate/status-server/issues/13) has been **fully removed** from the project. The code worked end-to-end — an end-to-end CF-driven failover drill did successfully promote the standby — but the operational complexity (bidirectional MariaDB replication, the promote webhook service, split-brain guard, Cloudflare Load Balancer + Notification policy, the post-failover resync procedure) is genuinely out of proportion to the uptime gains for a self-hosted status monitor.

For most deployments the right model is a **single-server + hourly off-box backup** pattern: one primary running the full stack, plus a cron job somewhere that pulls `mysqldump` snapshots to a second machine (or cloud object storage). Recovery from a hard primary loss becomes "restore the latest dump, swing DNS" — a 15–30 minute manual operation — instead of a 30-second automatic promotion, at roughly 10% of the day-to-day complexity cost.

### Removed
- **`backend/server.js`** — `REPLICA_MODE` / `IS_REPLICA` env flag, the `@@global.read_only` probe in `initDB()`, the `createDatabaseTable`/`clearExpired` gating on `MySQLStore`, and the `if (!IS_REPLICA)` guard around the check loop + scheduled weekly report. The server now unconditionally initialises its schema, runs the check loop, and fires the weekly report — exactly how it behaved before the HA work started.
- **`scripts/promote-replica.sh`** — the promote/failover script.
- **`scripts/promote-webhook.js`**, **`scripts/promote-webhook.service`**, **`scripts/promote-webhook.env.example`** — the standalone host-side HTTP trigger service and its systemd unit + config template.
- **`docs/HIGH_AVAILABILITY.md`** — the full HA operator runbook.
- **`docker-compose.replica.example.yml`** — the replica-mode compose example.
- **`docker-compose.example.yml`** — stripped of the HA-specific commented blocks (replication `command:` flags on the mariadb service, inbound 3306 port exposure, and the "same SESSION_SECRET across both boxes" note).
- **`README.md`** — removed the "Active Development Notice — HA / Automatic Failover Work In Progress" banner.

### What you need to do if you were running the HA pair
- **Standby box** (typically the one with `REPLICA_MODE=1` in its `.env`) — stop `promote-webhook.service`, `systemctl disable --now` it, delete `/etc/systemd/system/promote-webhook.service`, delete `/etc/status-server/promote-webhook.env`. `STOP SLAVE; RESET SLAVE ALL;` on its MariaDB to cut replication. The rest of the box can be powered off, repurposed, or kept as a backup-dump target.
- **Primary box** — remove the replication `command:` flags from the mariadb service in your local compose, remove the `ports:` 3306 exposure if you added it, `RESET MASTER;` on MariaDB if you want the binlogs gone (optional; purely housekeeping).
- **Cloudflare** — delete the Load Balancer(s) and their pools, delete the Notification policy + webhook destination. Point the hostname that was fronting the LB at a plain A/CNAME record pointing to the primary's tunnel. This frees up the LB endpoint quota — if you were on a paid pool you can downgrade.
- **`.env` files** — delete any `REPLICA_MODE=…` line if present. Safe to leave; the code no longer reads it, but tidiness helps.

Interactive single-box operation is identical to pre-HA behaviour. No schema migration, no image rebuild strictly required (the server.js change is purely code-cleanup — the removed flag was opt-in), though a rebuild is recommended so the running image reflects main.

---

## [3.3.5] — 2026-04-18 *(update-checker semver fix)*

### Bug fix
- **`/api/version` was flagging downgrades as "update available."** The check was `latest !== APP_VERSION`, which is true whenever the two differ — including when the running version is *newer* than the latest published GitHub release (e.g. running a just-built 3.3.4 against a repo where the latest tagged release is still 3.3.3). Visible as an "Applegate Monitor v3.3.3 is available — you're running v3.3.4" banner in the admin UI. Replaced with a proper numeric semver comparison (`isNewerVersion(latest, current)` — returns true iff latest is strictly newer). Unit-tested against the 9 obvious edge cases (equal, higher, lower, missing segments, null, pre-release suffix, two-digit minor).

### Why an image rebuild
Pure bug fix to the admin-only version check endpoint. Upgrade whenever convenient — the banner just misleads admins, it doesn't affect monitoring.

---

## [3.3.4] — 2026-04-18 *(HA failover test — scripts/docs/compose fixes)*

Ran a full end-to-end failover + failback drill against the reference deployment and folded everything that misbehaved back into the repo. The app itself didn't need any code changes, but the automation around it surfaced several real sharp edges.

### `scripts/promote-replica.sh` — hardening
- **Auto-comments `--read-only=1` in the mariadb compose file** post-promotion. The runtime `SET GLOBAL read_only = 0` worked, but was silently reverted on the next compose-up because the flag was still in `command:`. Script now auto-detects the mariadb compose file via container labels and edits it in place with a `.pre-promote.bak` backup.
- **Detects separate compose projects.** Most real deployments run mariadb in a different compose project than status-server (shared with Nextcloud, Cloudron, etc.). Script now uses `docker inspect --format '{{ index .Config.Labels "com.docker.compose.project.config_files" }}'` instead of assuming one directory.
- **Detects Portainer-managed `status-server`.** When `$COMPOSE_DIR` has no compose file (because the real one is under `/data/compose/<id>/`), the script prints the detected path and tells you to start the container via Portainer, instead of failing with `no configuration file provided: not found`.
- **Verifies `RESET SLAVE ALL` actually cleared state.** On some MariaDB versions a stale `Master_Host` lingers in `multi-master.info` or `relay-log.info` and causes `error 1236 Could not find first log file` on the next restart. Script re-runs cleanup and removes those files if it sees leftover state.
- **More robust cloudflared unit detection.** Switched from `systemctl list-unit-files | grep` (which misses drop-in and override units on some layouts) to `systemctl cat`.
- **Port auto-detection for `/health` check.** Reads the actual mapped port from `docker port` instead of hard-coding `3000`, so the sanity check works on setups using `127.0.0.1:3200:3000` to avoid Cloudron conflicts.
- **Documents the IDEMPOTENT catch-up dance** in the printed next-steps block — needed when failback hits `Duplicate entry for key 'PRIMARY'` during the bootstrap overlap window.

### `docker-compose.replica.example.yml` — default for Cloudflare Tunnel + Cloudron hosts
- **status-server port defaults to `"127.0.0.1:3200:3000"`** (was `"3000:3000"`). Loopback-only because Cloudflare Tunnel connects outbound and doesn't need external ports. Port 3200 avoids collision with Cloudron (and Grafana, Next.js, Gitea, and others that want 3000). Inline comment explains when to change it back to 3000.
- **Expanded 3306 comments** with the failback scenario — when this box is promoted and the old primary comes back as a replica, that old box needs inbound 3306 on this one. Includes the 3307 alternative for hosts where Cloudron already owns 3306.

### `docs/HIGH_AVAILABILITY.md` — new "Known gotchas" section
Seven real failure modes hit during the drill, each with verbatim error messages and fixes:
1. **Duplicate-key errors during bootstrap catch-up** — the `--flush-logs` + live-writes race. Fix: `slave_exec_mode=IDEMPOTENT` for the overlap window, then back to `STRICT`.
2. **`--read-only=1` not durable.** Runtime `SET GLOBAL` alone silently reverts on compose restart.
3. **DB and app in separate compose projects.** Promote script breaks without the label-based compose detection.
4. **Port 3000 collision with Cloudron.** Use 3200 on loopback.
5. **`RESET SLAVE ALL` leaving stale `.info` files.**
6. **Running destructive SQL on the wrong SSH session** — hostname guards on every destructive command.
7. **Bash history expansion eating passwords with `!` or `#`.** `set +H` + single-quoted env vars.

### Why an image rebuild for a config/docs release
`/health` logic is unchanged, but the `3.3.2` / `3.3.3` images were tagged `:latest` and several deployments are pinning `:latest`. Rebuilding as `3.3.4` refreshes the Alpine base layer (picks up CVE fixes that have landed since 3.3.2 was built) and keeps the version string in `/health` responses aligned with the compose/docs bundle. No runtime behavior change.

---

## [3.3.3] — 2026-04-18 *(HA playbook refinements — docs/compose only)*

Battle-tested the 3.3.2 HA setup against a real second box and folded every sharp edge back into the docs and the replica compose example. **No image changes** — existing `applegater/status-server:3.3.2` and `:latest` are unaffected. Pull the repo if you're following `docs/HIGH_AVAILABILITY.md` to set up your own standby.

### Doc fixes
- **`MASTER_SSL = 0` is now the default** in the `CHANGE MASTER TO` example. Previously the doc had `MASTER_SSL = 1`, which silently fails with a confusing `'bogus data in log event'` 1236 error because the default MariaDB container doesn't ship with SSL certs. Added a sidebar explaining when to actually enable SSL (and recommending WireGuard/Tailscale over MariaDB self-signed TLS).
- **Added `--max_allowed_packet=1G` to Primary's binlog flags** with an explanation of why (binlog events >16 MB crash replication with error 1236). A container restart is required — `SET GLOBAL` at runtime doesn't affect the existing binlog dump thread.
- **Added `--replicate-wild-do-table=status_monitor.%` guidance** for Primaries that host multiple databases on the same MariaDB instance. Without the filter, replica crashes with 1146 on events for tables it doesn't have.
- **Expanded Troubleshooting section** with verbatim error messages and fixes for: 1236/max_allowed_packet, 1236/bogus-data (SSL), 1236/impossible-position (stale coords), duplicate server-id, 1146/missing-table (multi-DB).

### `docker-compose.replica.example.yml`
- Adds `--max_allowed_packet=1G` and `--slave-max-allowed-packet=1G` to match Primary.
- Adds `--log-slave-updates=1` (needed for chained replication / failback scenarios).
- Adds commented-out `--replicate-wild-do-table=status_monitor.%` line with inline guidance on when to uncomment it.
- All command flags now have explanatory inline comments.

### Why no image rebuild
This release is purely configuration/documentation. The runtime code in `backend/` is identical to 3.3.2. If you're not running HA, there's nothing to do.

---

## [3.3.2] — 2026-04-18 *(high-availability support)*

Adds a liveness endpoint and a full active/passive failover playbook so you can run a second box as a hot standby behind a load balancer.

### New
- **`GET /health`** — unauthenticated probe for Cloudflare LB, AWS ALB, or any HTTP uptime monitor. Returns `200` when the DB is reachable and the poll loop ran within the last 2 minutes; `503` otherwise. Body: `{ok, version, uptime_s, db, last_poll_s, servers, reason?}`. Never cached, never rate-limited. Pass `?strict=1` to additionally require `serverConfig.length > 0` — useful for keeping a replica out of rotation until it has finished loading config.
- **HA playbook** — new `docs/HIGH_AVAILABILITY.md` walks through the complete active/passive setup: MariaDB binlog replication, Replica bootstrap with `mariadb-dump --master-data=2`, Cloudflare Load Balancing pool config, promotion, and post-failover rebuild. Covers the "don't split-brain" footguns explicitly.
- **`scripts/promote-replica.sh`** — one-command Replica promotion: `STOP SLAVE; RESET SLAVE ALL; SET GLOBAL read_only=0;` then starts the app container and sanity-checks `/health`. Confirms with a typed `promote` prompt before running.
- **`docker-compose.replica.example.yml`** — reference compose file for the Replica host. MariaDB has `--server-id=2 --read-only=1`; status-server is gated behind a `promoted` profile so it stays stopped until you run the promotion script (prevents write errors against a read-only replica).

### Internal
- `lastPollAt` state variable updated at the end of every `pollAll()` pass; used by `/health` to detect a stalled poll loop
- `startedAt` captured at module load for `uptime_s` reporting

### Why active/passive, not active/active?
Automatic failover with a single-writer DB (MariaDB classic replication) requires fencing to avoid split-brain. For a self-hosted monitor, a 60-second Cloudflare health-probe + a 10-second manual promotion is the right trade-off — much simpler than Galera/Orchestrator and safer than trying to auto-promote on a network blip. See the playbook for the full rationale.

---

## [3.3.1] — 2026-04-17 *(security patch)*

Resolves three CodeQL high-severity alerts surfaced against 3.3.0.

### Security fixes
- **CodeQL #79 — Polynomial regex on uncontrolled data** (`js/polynomial-redos`). `POST /api/public/subscribe` was validating emails with an unbounded-quantifier regex (`^[^\s@]+@[^\s@]+\.[^\s@]+$`), vulnerable to ReDoS via crafted inputs. Now uses the existing `isValidEmail()` helper with bounded quantifiers (local ≤64, domain ≤253, TLD ≤63).
- **CodeQL #78 — Incomplete string escaping** (`js/incomplete-sanitization`). The API Keys table was interpolating `k.name` into an `onclick="askDelApiKey(id,'<name>')"` attribute with only single-quote escaping, missing backslashes and HTML metacharacters. Rewritten to pass only the key id; the name is looked up client-side from `_apiKeyStore`. All name/prefix fields in the table are now HTML-escaped via `_escHtml()`.
- **CodeQL #77 — Insufficient password hash computational effort** (`js/insufficient-password-hash`). API key storage switched from `SHA-256(rawKey)` to `HMAC-SHA256(SESSION_SECRET, rawKey)`. Deterministic lookup is preserved, but a DB dump alone is no longer sufficient to validate keys — the server-side pepper (`SESSION_SECRET`) is also required.

### Breaking (minor)
- **API keys created under 3.3.0 must be regenerated.** The new HMAC scheme produces a different hash; old keys will fail validation with `Invalid API key`. Regenerate in Admin → API Keys. (Keys created ≥3.3.1 are portable across restarts as long as `SESSION_SECRET` is stable.)

---

## [3.3.0] — 2026-04-17 *(stable)*

Major release consolidating the 3.3.0-beta line into stable, plus three new production-ready features.

### Highlights — New in 3.3.0 stable
- **🔍 Keyword / content check (HTTP)** — every HTTP check now accepts optional **Body must contain** and **Body must NOT contain** substrings. Useful for catching soft-failures where a service returns `200 OK` with an error page, a maintenance banner, or a missing marker string. The response body is buffered (up to 1 MB) only when one of the fields is set, so the hot path is unchanged for existing checks.
- **📓 Runbook notes per server** — every server now has a **Runbook** field (markdown) in the admin form. When a server is **down** or **degraded**, the runbook appears at the top of its detail panel with a pulsing "follow these steps" flag. Supports `#/##/###` headings, bullet/numbered lists, **bold**, *italic*, `code`, fenced ``` blocks, and `[links](https://…)`. Runbook content is **logged-in-only** — stripped from anonymous SSE and anonymous group dashboards, since playbooks may contain internal ops detail.
- **📬 Weekly uptime report email** — new admin **Settings → Weekly Uptime Report** section. Enable the toggle, enter recipients, and every **Monday at 09:00 UTC** an HTML summary email is sent: overall uptime %, incident count, total checks run, top-5 worst-uptime servers (with longest outage), and top-5 slowest services by avg response time. Includes a **Send Now** button for ad-hoc sends or testing.

### Consolidated from 3.3.0-beta + 3.4.0-beta
- **📷 Public status pages** — per-group `/status/<slug>` URL with no login required (toggle in Groups tab).
- **📧 Email alert subscriptions** — visitors can subscribe to down/recovery notifications for a group from the 🔔 Alerts button; one-click unsubscribe links in every email.
- **📌 Pin / favourite servers** — star button on every card; pins sync to DB for logged-in users, fall back to `localStorage` for anonymous visitors.
- **🎨 Dashboard UI refresh** — full-width health banner ("All N systems operational"), response-time pill on every card (green/yellow/red tier), card redesign with 2-line name/description clamp.
- **🎨 Badge `?style=` parameter** — `flat`, `flat-square`, `plastic`, `for-the-badge`.
- **🗺️ Map view (MapLibre GL JS)** — 🗺️ Map button switches to a full-width map when any server has coordinates. Dark CARTO style by default; native Mapbox dark-v11 when a Mapbox token is configured. Co-located servers are grouped into one combined marker. Map is **hidden for anonymous visitors** and lat/lng are stripped from their SSE feed.
- **📍 Address geocoding** — free-text address field + **Look up** button. Resolves via Nominatim with Photon fallback; address text is persisted alongside lat/lng.
- **🔑 API key authentication** — Admin → API Keys tab. `read` scope (`GET /api/v1/status`, `GET /api/v1/status/:id`) and `write` scope (`POST /api/v1/servers/:id/push-status` for CI/CD). Keys stored as SHA-256 hashes; shown once at creation.
- **📤 Import / Export** — Servers tab toolbar: **⬇ Export** (JSON snapshot of all servers + checks), **⬆ Import** (bulk-create, with skip-or-overwrite for conflicts).
- **📦 Script check type** — admin-only. Enter any shell command (no shell metacharacters); exit 0 = up, non-zero = down. Uses `spawn`, not `exec`.
- **📅 Maintenance windows** — schedule alert suppression per-server with title + notes. Windows are cached in memory and refreshed every 60s; CRUD writes refresh inline.
- **🧯 Public incident page** — per-incident `/incident/<id>` page with an operator-driven **update timeline** (investigating → identified → monitoring → resolved). Manual "post update" textarea; auto-posts `restored after 2m 14s` on recovery.
- **📢 Dashboard banner system** — admin-scheduled banners render above all dashboards with dismiss + expiry.
- **⚠️ Danger Zone** — Settings → Clear All History behind a two-gate confirmation (browser dialog + typed phrase `DELETE ALL HISTORY`). Wipes history, incidents, and audit log only — servers, users, groups, webhooks, settings are preserved.
- **🌙 Dark theme only** — the light-theme branch was removed. Dark across all views.
- **🛡️ Scout hardening** — Docker image rebuilt for Docker Scout health-score compliance.

### Security & privacy
- Map lat/lng, runbook, and other logged-in-only fields are filtered out of every public/anonymous SSE frame and public group endpoint.
- `/api/public/servers` is now consistent with the SSE payload for the same auth level (fixes prior race where REST would overwrite SSE-populated fields like `lat/lng`).
- Omada controller CRUD rejects private/loopback IPs and non-allowlisted hostnames; TLS fingerprint verified via DNS lookup before each fetch.
- Session auth on sensitive admin surfaces (`/api/admin/api-keys`, runbook CRUD, weekly-report routes) — admin role required.

### Internal
- New columns: `status_servers.runbook TEXT`
- New `status_settings` keys: `weekly_report_enabled`, `weekly_report_recipients`, `weekly_report_last_sent_at`
- New functions: `buildWeeklyReport()`, `sendWeeklyReport()`, `maybeSendScheduledWeeklyReport()` (hourly tick, Monday ≥09:00 UTC guard, once per ISO week)
- New routes: `GET/POST /api/admin/settings/weekly-report`, `POST /api/admin/settings/weekly-report/send`
- `httpCheck()` signature extended with optional `contains` / `notContains` params; bounded 1 MB body buffer only when either is set
- Admin `renderDetail()` gains a runbook section with safe markdown renderer (escape-then-unescape, allow-listed tags, http/https/mailto links only)

---

## [3.4.0-beta.1] — 2026-04-17 *(beta branch)*

### New Features
- **🔑 API key authentication** — generate named API keys in Admin → API Keys tab. Supports `read` scope (`GET /api/v1/status`, `GET /api/v1/status/:id`) and `write` scope (`POST /api/v1/servers/:id/push-status` for CI/CD pipelines). Pass keys via `Authorization: Bearer <key>` or `X-API-Key: <key>`. Keys are stored as SHA-256 hashes; the raw key is shown once at creation only.
- **📤 Import / Export** — two new buttons in the Servers tab toolbar (admin only). **⬇ Export** downloads all servers + checks as a timestamped JSON file. **⬆ Import** uploads a JSON file and bulk-creates servers, with a skip-or-overwrite choice for name conflicts.
- **📦 Script check type** — new check type available to admins: **Script (exit code)**. Enter any shell command (no shell metacharacters allowed); exit 0 = up, non-zero = down. stdout/stderr captured as the check detail. Uses `spawn` (not `exec`) to prevent shell injection.
- **🗺️ MapLibre GL JS** — replaced Leaflet + Mapbox raster-tile workaround with MapLibre GL JS (Mapbox GL–compatible open-source renderer). Mapbox dark-v11 now loads natively when a token is configured; free CARTO dark GL style is the fallback. Both the full map view and the server detail mini-map use the same engine.
- **📍 Address geocoding** — server location field replaced with a free-text address input + **Look up** button. Coordinates are resolved via OpenStreetMap Nominatim and stored automatically on save.
- **🔒 Map privacy** — map view and detail mini-map are hidden for logged-out users.

### Internal
- New DB table `status_api_keys` (`id`, `name`, `key_hash`, `key_prefix`, `scope`, `last_used_at`, `created_by`, `created_at`)
- New API routes: `GET /api/admin/api-keys`, `POST /api/admin/api-keys`, `DELETE /api/admin/api-keys/:id`, `GET /api/v1/status`, `GET /api/v1/status/:id`, `POST /api/v1/servers/:id/push-status`, `GET /api/admin/export`, `POST /api/admin/import`
- `requireApiKey(scope)` middleware factory for machine-to-machine auth
- `scriptCheck(command, timeout)` — uses `child_process.spawn`, validates no shell metacharacters at save time

---

## [3.3.0-beta.2] — 2026-04-16 *(beta branch)*

### New Features
- **📌 Pin servers (DB-backed)** — star button on every server card pins it to a permanent **⭐ Pinned** section at the top. Pins now sync to the database for logged-in users so they persist across devices and browsers. Non-logged-in visitors still use `localStorage`.
- **🎨 Dashboard UI refresh**
  - **Health banner** — full-width status strip below the topbar: green "All N systems operational", orange for degraded, red for down. Animates in real-time as SSE events arrive.
  - **Response time pill** — each server card now shows the latest round-trip time (green < 150 ms, yellow < 400 ms, red ≥ 400 ms) next to the status badge.
- **🎨 Badge styles** — all badge endpoints now accept a `?style=` parameter: `flat` (default), `flat-square`, `plastic`, `for-the-badge`. Example: `/api/badge/my-server/status?style=for-the-badge`
- **🗺️ Map view** — a **🗺️ Map** button appears in the topbar when any server has coordinates set. Clicking it switches from the list view to a full-width Leaflet map (dark CARTO tiles, no API key needed). Servers appear as coloured circle markers (green/orange/red/grey). Clicking a marker shows a popup with name, status, host, and response time. Set **Latitude** and **Longitude** on any server via Admin → Edit Server.

### Internal
- New DB table `status_pinned_servers` (`user_id`, `server_id`)
- New columns `status_servers.lat`, `status_servers.lng` (`DECIMAL(10,7)`)
- New API routes: `GET /api/pinned`, `POST /api/pinned/:serverId`
- Leaflet.js 1.9.4 loaded from CDN (unpkg) — only fetched when map view is opened

---

## [3.3.0-beta.1] — 2026-04-16 *(beta branch)*

### Beta Features
- **📷 Public status page per group** — admins can enable a `/status/<slug>` URL per dashboard that requires no login. Toggle the new **Public Status Page** switch in the Groups tab of the admin panel. When enabled, anyone with the link can view that group's servers without an account.
- **📧 Email alert subscriptions** — visitors on any group dashboard can click the 🔔 Alerts button in the topbar to subscribe their email address to down and/or recovery notifications for that group. Subscriptions are stored in a new `status_email_subscriptions` table; emails are sent via the existing SMTP configuration. An unsubscribe link is included in every alert email.
- **📌 Pin / favourite servers** — a star button on every server card lets users pin critical servers to the top of the sidebar in a permanent **⭐ Pinned** section. Pins are stored per-browser in `localStorage` — no account required.

### Internal
- New DB table: `status_email_subscriptions` (email, group_id, notify_down/recovery, unsubscribe_token)
- New column: `status_groups.public_enabled` (TINYINT, default 0)
- New API routes: `POST /api/public/subscribe`, `GET /api/public/unsubscribe`, `GET /api/public/subscription-status`
- New page route: `GET /status/:slug`
- `fireSubscriberEmails()` fires after every `fireWebhooks()` call to deliver subscription emails

---

## [3.2.1] — 2026-04-16

### Fixed
- **Omada integration restored** — GitHub Copilot's autofix made `sanitizeBaseUrl()` an `async` function but did not update the 4 call sites to use `await`, causing every Omada URL to resolve as `[object Promise]` and break all Omada checks. Added `await` to all call sites. Apologies for the disruption.

### Dependencies
- **undici** bumped from `7.24.8` → `8.1.0` (Dependabot)

---

## [3.2.0] — 2026-04-16

### Security
- **SSRF hardening — all 76 CodeQL alerts resolved** — zero open code scanning alerts on main
- Strengthened `sanitizeBaseUrl()`: protocol picked from fixed allow-list, each DNS label filtered through explicit character whitelist (`[a-zA-Z0-9-]`), port coerced to integer — breaks taint chain CodeQL traces through user-controlled controller URLs
- Sanitized `omadac_id` / `mspId` with `sanitizePathSegment()` before embedding in Omada API URL paths
- Path segments in `omadaApiGet()` and `omadaMspApiGet()` filtered through character whitelist, query string preserved separately
- Added `sanitizeRequestUrl()`, `sanitizePathSegment()`, and `sanitizeHost()` helpers used across all outgoing HTTP requests
- Square POS `locationId` sanitized before embedding in API URL path
- `postWebhook()` URL reconstructed from parsed components before fetch
- `pingCheck()` host validated against DNS/IP character whitelist before shell exec

### Changes
- Admin tab bar now fully visible on desktop with no scrolling required; scrollable on narrow/mobile screens
- Dashboards dropdown hidden from public visitors when not logged in
- Added Code of Conduct, Contributing guide, GitHub issue templates, and pull request template
- Added weekly Friday automated Docker Hub release via GitHub Actions
- Docker Hub image available: `applegater/status-server:v3.2.0`

---

## [3.1.9] — 2026-04-15

### Security
- **SSRF hardening on Omada controller URLs** — replaced URL validation with `sanitizeBaseUrl()` which reconstructs the outbound URL exclusively from parsed components (`protocol`, `hostname`, `port`). No raw user-supplied bytes ever reach the `fetch()` call. Closes 4 CodeQL `js/request-forgery` alerts.
- **ReDoS fix on email validation** — all email regex patterns replaced with `isValidEmail()` using bounded quantifiers (`{1,64}`, `{1,253}`, `{1,63}`), making matching linear regardless of input length. Closes 6 CodeQL `js/polynomial-redos` alerts.
- **General API rate limiter** — `express-rate-limit` now applied to all `/api/*` routes (500 req / 15 min). Closes 48 CodeQL `js/missing-rate-limiting` alerts.
- **Page route rate limiter** — `pageLimiter` (300 req / 15 min) applied to `/healthz`, `/dashboard/:slug`, `/dashboard/:slug/manifest.json`, `/dashboard/:slug/privacy`, and `/dashboard/:slug/terms`.
- **Google OAuth callback rate-limited** — `loginLimiter` now covers `/auth/google/callback` in addition to the login form.
- **Badge SVG injection fix** — `makeBadge()` now escapes `"` in XML attribute values and coerces `label`/`value` to strings, preventing type confusion when `req.query` params are arrays.
- **CI workflow permissions** — `.github/workflows/ci.yml` now declares `permissions: contents: read`, satisfying the `actions/missing-workflow-permissions` rule.
- **admin.ejs string escaping** — all 5 JavaScript string interpolations in the admin template now escape `\` before `'`, preventing incomplete sanitization when names contain backslashes. Closes 5 CodeQL `js/incomplete-sanitization` alerts.
- **Helmet CSP and CSRF alerts** dismissed as false positives: CSP is intentionally disabled pending an inline-script refactor; CSRF is mitigated by Cloudflare Turnstile and `sameSite=lax` session cookies.

---

## [3.1.8] — 2026-04-15

### Added
- **Square account group permissions** — Square accounts can now be assigned to one or more dashboard groups via a new "Allowed Dashboards" multi-checkbox in the Square form (mirrors the Omada group picker). Viewers who have access to any of those groups can see and use that Square account in their server checks. New `status_square_account_groups` many-to-many table with `ON DELETE CASCADE` so mappings clean up automatically when accounts or groups are removed.

### Changed
- **Square account visibility**: admins still see every account; **viewers** now see accounts they created **or** accounts mapped to any of their allowed dashboards (previously only their own).
- **Admin button on custom-domain dashboards** now links to `/admin` on the **same custom domain** (e.g. `status.myanthemcoffee.com/admin`) instead of bouncing visitors to the gateway host. Lets each customer log in and manage on their own branded domain.

---

## [3.1.7] — 2026-04-15

### Added
- **Admin button on group dashboards** — the topbar Admin button now appears on every group dashboard (both custom-domain dashboards like `status.myanthemcoffee.com` and regular `/dashboard/<slug>` routes). Custom-domain dashboards link to the absolute gateway URL (`EXTERNAL_URL/admin`) since the session cookie lives on the gateway, not on the customer's domain.

### Reverted
- Removed the multi-source hostname matching and `/api/admin/whoami-host` diagnostic endpoint introduced in 3.1.6. The real fix for Cloudflare-Tunnel custom domains is adding the domain to Turnstile's Hostname Management allowlist in the Cloudflare dashboard — the app-side hardening wasn't needed.

---

## [3.1.6] — 2026-04-15

### Changed
- **Custom-domain routing hardened** — the middleware that matches a request's hostname against each group's `custom_domain` now checks three sources (`req.hostname`, the `X-Forwarded-Host` header, and the raw `Host` header) and matches on any of them. Makes custom-domain dashboards work reliably behind Cloudflare Tunnel, Caddy, nginx, and other reverse proxies regardless of which header they forward.

### Added
- **`/api/admin/whoami-host` diagnostic endpoint** — admin-only JSON endpoint that echoes the hostname, raw Host header, `X-Forwarded-Host`, Cloudflare (`CF-*`) headers, and the resolved client IP. Useful for debugging why a custom-domain dashboard isn't routing.

### Note
- **Cloudflare Turnstile + custom domains**: if Turnstile is enabled, every custom domain must be added to the widget's **Hostname Management** list in the Cloudflare dashboard. Otherwise Turnstile refuses to render on that domain and the login page breaks.

---

## [3.1.5] — 2026-04-15

### Changed
- **Mobile-style hamburger menu** — at widths ≤ 1100 px all topbar-right buttons (Manage, Profile, Password, Logs, Refresh, Home, Logout, user badge) collapse into a single hamburger icon that opens a floating dropdown panel. Prevents buttons from wrapping onto multiple lines or squeezing awkwardly.
- **Dashboards dropdown menu** — dashboard pills collapse into a single "Dashboards ▾" dropdown at the same 1100 px breakpoint (previously horizontal scroll). Chevron rotates when open; click outside to close.
- **"Manage" renamed to "Admin"** on all group dashboard topbars (the admin panel itself keeps its internal "Manage" drawer title).
- **Removed legacy Manage star pill** from the main dashboard quick-nav — the existing Manage / Admin button next to the theme toggle is the single source of truth.

---

## [3.1.4] — 2026-04-15

### Fixed
- **Viewers can now create Square accounts** — the Square tab's "+ Add Account" button was incorrectly hidden from viewer-role users. Viewers can now add, edit, and delete their own Square accounts; they only see accounts they created while admins see all accounts.
- **Square delete endpoint** — corrected middleware from `requireAdmin` to `requireAuth` so viewers can delete their own accounts as intended.

---

## [3.1.3] — 2026-04-15

### Changed
- **Square POS alert debounce** — Square POS down/degraded alerts are now held for 5 minutes before firing. If the device comes back online within that window the alert is silently cancelled (no Slack ping). If it is still down after 5 minutes the alert fires and a recovery notification is sent when it comes back up. All other check types (ping, HTTP, TCP, DNS, Omada, etc.) continue to alert immediately as before.

---

## [3.1.2] — 2026-04-14

### Added
- **Server descriptions on dashboard cards** — server cards on the main dashboard now show the description (italic, muted) below the name when one is set, matching the admin sidebar display

---

## [3.1.1] — 2026-04-14

### Fixed
- **Server card names no longer truncated** — removed `text-overflow:ellipsis` so full names wrap instead of cutting off with `…`
- **Server cards widened** — minimum card width raised from 160 px to 210 px so long names like "Omada Controller - Puyallup" wrap onto fewer lines

---

## [3.1.0] — 2026-04-14

### Added
- **Square POS accounts tab** — centralized Square account management in the admin panel (mirrors the Omada tab). Store access tokens once; all Square POS checks reference an account by ID. Supports production and sandbox environments. Deletion is blocked while any server check still references the account.
- **Square POS check type** (`square_pos`) — polls the Square Locations and Devices APIs to verify a POS location is `ACTIVE` and at least one registered Terminal/device is online. Reports device count, online ratio, and "needs attention" state. Backwards-compatible with inline tokens if no `account_id` is set.
- **Heartbeat incident modal** — clicking a red (down) heartbeat dot opens a popup showing every matching incident from the server's history. Incidents are matched with a ±90-second tolerance so the exact poll time doesn't have to align perfectly with the incident start/end.

### Changed
- **Dashboard fills full viewport width** — removed the 1440 px cap and the 2-column maximum on the main dashboard columns layout. The grid now uses as many ~640 px columns as the viewport allows (3 on 1920 px, 4+ on ultrawide), filling the screen edge to edge.
- **Sub-section cards span full group width** — named sub-sections (e.g. "ACCESS POINT") now span all columns inside their parent group via `grid-column: 1 / -1`, preventing cards from stacking in a single narrow column.
- **Sub-section titles styled** — section heading rows now have a visible grey card background (`--surface2`), border, and bright uppercase text so they read clearly against the card grid.
- **Admin sidebar server descriptions** — server rows in the admin panel sidebar now show the server's description as a third line (italic, muted) when one is set.
- **Admin sidebar independent scroll** — the admin sidebar uses `position:sticky` with `overflow-y:auto` so it scrolls independently while the main content area scrolls with the page.

---

## [3.0.2] — 2026-04-14

### Changed
- **Collapsible group headers** — clicking a category group header (name, dot, count row) on the main dashboard now collapses or expands the group body with a smooth animation and chevron rotation. State is persisted in localStorage so groups stay collapsed across page reloads.

---

## [2.9.0] — 2026-04-12

### Added
- **Microsoft Teams webhook** — MessageCard format compatible with classic Incoming Webhook connectors; color-coded theme bar, facts table, and "View Dashboard" action button. Auto-detected from `webhook.office.com` URLs.
- **Telegram webhook** — HTML-formatted bot messages with bold labels, `<pre>` alert details, and a dashboard link. URL format: `https://api.telegram.org/bot{TOKEN}/sendMessage?chat_id={CHAT_ID}`. Auto-detected automatically.
- **Pushover webhook** — title + HTML message with priority levels: high (1) for down alerts, normal (0) for degraded/test, low (−1) for recovery. Dashboard link attached when available. URL format: `https://api.pushover.net/1/messages.json?token={APP_TOKEN}&user={USER_KEY}`. Auto-detected automatically.
- **Admin audit log** — new **Audit** tab in the admin panel tracks 17 event types: logins (success + failure), logouts, server create/update/delete, user create/update/delete, group create/update/delete, password changes, and initial admin setup. Filterable by category, paginated, admin-only.
- **CI via GitHub Actions** — runs on every push and pull request; tests Node 18 and Node 20, `npm audit`, syntax check, and Docker build. Green badge on README.
- **Dependabot** — weekly npm, Docker base-image, and monthly GitHub Actions pin updates. Patch/minor bumps grouped into one PR to keep noise low.
- **MariaDB backup script** (`backup.sh`) — timestamped `.sql.gz` dumps via `docker exec mysqldump --single-transaction`. Reads credentials from `.backup.env`, auto-prunes files older than `KEEP_DAYS` (default 7). Cron-ready.
- **Restore script** (`restore.sh`) — confirms before DROP + recreate, then pipes decompressed dump into the MariaDB container.
- **`SECURITY.md`** — responsible disclosure policy, 48h ack / 7-day fix-goal for critical issues, scope, and a summary of existing security controls. Surfaced automatically by GitHub's Security tab.

### Changed
- **Webhook `postWebhook`** migrated from raw `http/https` callbacks to native `fetch` + `AbortSignal.timeout(8000)` — properly aborts the full request on timeout, not just the socket.
- **Webhook format dropdown** updated: auto-detect label now mentions Teams, Telegram, and Pushover; each format shows its own URL placeholder in the form.
- **`buildWebhookPayload`** — removed a dead `lines` variable that was defined but never used.
- **DB ENUM** for webhook format extended to include `teams`, `telegram`, `pushover` (upgrade-safe migration).

### Security
- **Removed unauthenticated `/api/debug/raw-status` endpoint** — exposed full live server status (hosts, response times, cert data) to any caller without authentication.

---

## [2.8.0] — 2026-04-12

### Added
- **Persistent sessions** — sessions are now stored in MariaDB (`sessions` table auto-created on first boot). Container restarts and redeploys no longer log users out. Uses a dedicated small pool (2 connections) separate from the main monitoring pool.
- **Structured logging (pino)** — all app logs are now structured JSON in production, making them trivially ingestible by Loki, Grafana, Datadog, or any log aggregator. In development, pino-pretty outputs colorised human-readable lines automatically. Log level is overridable via `LOG_LEVEL` env var.
- **HTTP request logging (pino-http)** — every request is logged with method, path, status code, and latency. Noisy endpoints (`/healthz`, SSE streams, badge fetches) are filtered out automatically.

### Changed
- **Dropped `node-fetch`** — the app now uses Node's built-in `fetch` (available since Node 18) for all outbound HTTP: Cloudflare Turnstile verification, GitHub release checks, and all Omada Open API calls.
- **Omada TLS** — custom TLS handling for self-signed Omada controller certificates migrated from node-fetch's `agent:` option to native `fetch` with an undici `Agent` dispatcher (built into Node 18+). No functional change; one fewer third-party dependency.
- **Timeouts** — all outbound fetch calls now use `AbortSignal.timeout(8000)` (native Node 17.3+) instead of the deprecated node-fetch `timeout` option.

---

## [2.7.0] — 2026-04-12

### Added
- **PWA support** — per-group dashboards are now installable to iOS/Android home screens with branded icons, theme colors, and standalone display mode; new `/sw.js`, `/api/icon/:slug`, and `/dashboard/:slug/manifest.json` endpoints
- **Dynamic group icons** — `/api/icon/:slug` serves the group's stored logo, or generates a branded SVG from the group's initials + accent color as a fallback
- **`/healthz` endpoint** — lightweight liveness probe with DB ping (`SELECT 1`); returns `{ok, version, uptime, db}` on success, 503 on failure; used by the new Docker `HEALTHCHECK`
- **Security headers (helmet)** — HSTS, X-Frame-Options, X-Content-Type-Options, Referrer-Policy, and other baseline headers on every response
- **Rate limiting** — brute-force defense on `/api/login` (10 per 15 min), `/api/setup` (3 per hour), and `/api/change-password` (10 per 15 min), keyed on real client IP via `trust proxy`
- **Graceful shutdown** — `SIGTERM`/`SIGINT` now drains SSE streams and closes the DB pool cleanly before exit; 10-second hard-kill fallback guards against hung drains
- **Boot-time config validation** — refuses to start in `NODE_ENV=production` when `SESSION_SECRET` is still the default or `DB_PASSWORD` is unset; non-prod environments get warnings instead of a crash
- **Global error handler** — catches unhandled errors and returns a generic message (JSON under `/api/*`, plain text otherwise) so stack traces never leak to the browser

### Security
- **nodemailer 6.10.1 → 8.0.5** — closes 4 high-severity advisories: SMTP command injection via `envelope.size`, CRLF injection in transport name (EHLO/HELO), `addressparser` recursive-call DoS, and `addressparser` interpretation conflict that could deliver mail to unintended recipients
- **Session cookies** — `secure: "auto"` (Secure flag now set automatically on HTTPS via `X-Forwarded-Proto`), `sameSite: "lax"` added for CSRF defense
- `npm audit` now reports **0 vulnerabilities**

### Changed
- **Dockerfile hardened**:
  - Copies `package-lock.json` and uses `npm ci --omit=dev` for reproducible, deterministic builds
  - Runs as the non-root `node` user via `USER node`
  - Declares `HEALTHCHECK` polling `/healthz` every 30s
  - Sets `NODE_ENV=production`
  - Installs `wget` for the health probe; keeps `iputils` for ICMP checks
- **`package-lock.json` committed** — `docker compose build` now always installs the exact dependency tree that passed `npm audit`
- **`engines.node >= 18`** declared in `package.json` to make the minimum runtime explicit

---

## [2.6.0] — 2026-04-12

### Added
- **Cloudflare Turnstile login protection** — optional CAPTCHA-alternative that blocks bots and brute-force login attempts without user friction; uses Cloudflare's free Turnstile service (a privacy-friendly alternative to reCAPTCHA)
- **Turnstile settings in admin Settings tab** — enter your Cloudflare Site Key and Secret Key, toggle on/off; live status indicator shows enabled/disabled state
- **`/api/turnstile-config` public endpoint** — login page fetches this on load to know whether to render the widget; only exposes the site key (never the secret)
- **Auto-render Turnstile widget** — login page dynamically loads the Cloudflare script and renders the widget when enabled; skipped automatically during first-time setup (no admin configured yet)
- **Login verification** — `/api/login` verifies the Turnstile token against Cloudflare's siteverify API before checking credentials; failed verifications are logged and return a clear error
- **Widget auto-reset on failed login** — if login fails (bad password or captcha), the Turnstile widget resets so the user can try again without a page reload

### Changed
- **Settings tab header** updated from "SMTP & Email Notifications" to "Settings" to reflect the expanded scope

---

## [2.5.0] — 2026-04-12

### Added
- **First-time signup flow** — fresh installs prompt admin to create an account on `/login`; replaces hardcoded `ADMIN_USERNAME`/`ADMIN_PASSWORD` env vars
- **Email notifications via SMTP** — new "Email" webhook format sends rich HTML alerts (color-coded header, structured table, alert details, dashboard button)
- **Settings tab in admin** — manage SMTP host/port/user/password/from from the web UI; settings stored in DB, env vars work as fallback
- **Per-server Section/Category field** — group servers under named headings on dashboards (e.g. "Omada Network", "DNS Servers"); autocomplete suggests existing categories
- **Interactive response time chart** — hover shows a crosshair, dot snaps to nearest data point, and tooltip displays exact ms + timestamp
- **`SMTP_HOST`/`SMTP_PORT`/`SMTP_USER`/`SMTP_PASS`/`SMTP_FROM`/`SMTP_SECURE` env vars** — optional SMTP fallback for first-run

### Changed
- **Topbar grows vertically** when logo or dashboard pills overflow — wraps instead of clipping
- **Omada response time** now measures controller API latency instead of broken LAN ping (private IPs aren't routable from monitoring server)
- **Webhook URL field** accepts email addresses when format is set to Email; auto-detect recognizes email patterns
- **Caddy setup example** in group form — removed TLS cert paths

### Fixed
- **Admin user form** now fetches fresh group list every time so newly-created dashboards show up in the picker
- **Response time chart** filtered out 0ms values as falsy — now treats 0 and `<1ms` as valid data
- **Sub-1ms ping precision** — keeps one decimal (e.g. `0.3ms`) instead of rounding to 0
- **Dead `ADMIN_USERNAME`/`ADMIN_PASSWORD` env vars** removed from server.js, docker-compose example, and README

---

## [2.4.0] — 2026-04-12

### Added
- **Mini heartbeat bars on server cards** — last 20 checks shown as colored dots under each card; persists across container restarts by seeding from database
- **Welcome popup on fresh install** — admin is redirected to `/admin?welcome=1` with a guided onboarding popup to add their first server
- **Omada gateway WAN IP display** — gateway detail shows the public/WAN IP alongside model and uptime

### Changed
- **Heartbeat bar reduced to 180 checks** — fits on mobile screens without wrapping (~90 minutes at 30s intervals)
- **Omada gateway ping uses LAN IP** — WAN IPs often block ICMP; LAN IP is reachable over VPN/local network for accurate response time

### Fixed
- **Heartbeat not rendering on detail view** — added `requestAnimationFrame` delay so the DOM is painted before chart/heartbeat renders
- **Mini heartbeat bars reset on container restart** — now seeded from `status_history` table on startup
- **Omada false down alerts** — reverted WAN IP ping that caused false "unreachable" alerts when routers block ICMP
- **Removed TLS cert paths** from Caddy setup example in group form

---

## [2.3.0] — 2026-04-12

### Added
- **Full-screen server grid layout** — server list now displays as a responsive card grid instead of a narrow sidebar; cards show status dot, name, host, badge, and a mini heartbeat bar
- **Mini heartbeat bar on each card** — last 20 checks shown as colored dots under every server card (green = up, red = down, gray = pending); updates in real-time
- **Detail view with back button** — clicking a server opens a full-width detail view; "← All Servers" button returns to the grid
- **Welcome popup on admin page** — fresh installs redirect admin to `/admin?welcome=1` with a popup and auto-opened management drawer
- **Caddy example cleaned up** — removed TLS cert paths from the custom domain setup instructions

### Changed
- **Layout redesign** — replaced sidebar + main split with full-screen grid → detail toggle; mobile-friendly single-column on small screens
- **Server cards are clickable panels** — rounded corners, hover elevation, status badge, and heartbeat mini-bar

---

## [2.2.0] — 2026-04-12

### Added
- **Viewers can edit their own dashboards** — viewers assigned to a group can now modify its appearance (name, logo, colors, theme, custom domain, legal text) without admin access; server assignments remain admin-only
- **Rich Slack webhook notifications** — Block Kit layout with structured fields (Service, Status, Target, Time), alert details in code blocks, dashboard link, and footer showing webhook name
- **Rich Discord webhook notifications** — embed with inline fields, alert details code block, clickable dashboard link, and footer
- **Dashboard links in webhook alerts** — uses the group's custom domain when set (e.g. `https://status.myanthemcoffee.com`), falls back to `EXTERNAL_URL/dashboard/{slug}`
- **Custom domain links on topbar pills** — dashboard nav buttons now link to the custom domain when configured instead of the local `/dashboard/{slug}` path
- **Custom heartbeat tooltip** — hovering over heartbeat dots shows a large styled popup with full date/time in 12-hour AM/PM format and status
- **`EXTERNAL_URL` env var** — fallback base URL for webhook dashboard links when no custom domain is set
- **`TZ` env var** — container timezone support for correct timestamp display

### Changed
- **Heartbeat bar expanded to 360 checks** — covers ~3 hours of history (up from 90); dots use `flex:1` to fill the full width on any screen without wrapping
- **Brighter dark mode text** — `--text`, `--text-2`, and `--text-hi` CSS variables brightened for better readability on all labels, section headers, and legends
- **Brighter response time chart** — Y-axis labels, grid lines, and chart line all more visible
- **Omada devices poll every 10 seconds** — faster detection of router reboots and outages (down from 30s); minimum poll interval lowered to 5s
- **Incident dots always red** — resolved incidents show dimmed red instead of green to avoid confusion
- **Heartbeat start time hidden** — left-side timestamp only appears once the bar has a full 360 checks of data

### Fixed
- **Heartbeat bar only half full** — servers with multiple check types (ping + tcp + http) were inserting multiple rows per poll; heartbeat query now groups by `checked_at` so each poll = one dot
- **Duplicate "Manage" button** — legacy `topbarManageBtn` div removed; only the dashboard pills Manage button remains
- **Webhook test showed fake DOWN alert** — test webhooks now show `🧪 Test Alert` with blue color and "no actual issue detected" instead of misleading `🔴 is DOWN`
- **Database timezone mismatch** — added `timezone: "local"` to MySQL connection pool so timestamps match the container's `TZ` setting
- **Groups tab hidden from viewers** — viewers can now access the Groups tab (Users tab remains admin-only); Add/Remove buttons hidden for viewers

---

## [2.1.0] — 2026-04-11

### Added
- **Home button** in admin panel topbar — links to your status dashboard (configurable via `APP_HOME_URL` env var)
- **GitHub link** in the footer of every page — dashboard, admin, login, privacy, terms, and group legal pages
- **Per-group Privacy Policy and Terms of Service** — admins can paste custom legal text per dashboard group; shown in the group's footer; falls back to global pages when blank
- **Sign In / Sign Out button** on public dashboards — appears in the topbar next to the theme toggle; all protected features (host, IP, Edit button) reveal instantly on login without a page reload
- **Version update notification banner** in admin panel — checks GitHub releases once per hour and shows a dismissible banner when a newer version is available
- **Omada controllers: multi-group support** — controllers can now be assigned to multiple dashboard groups via a checkbox picker; replaces the old single `group_id` column with a many-to-many map table; existing data auto-migrated on boot
- **Self-hosting env vars**: `APP_OWNER`, `APP_CONTACT_EMAIL`, `APP_HOME_URL` — configure owner name, contact email on legal pages, and home button URL without code changes
- **Proprietary license** — source available for reference; modification, commercial use, distribution, and resale prohibited

### Changed
- **"Admin" renamed to "Manage"** everywhere — topbar button, nav pills, admin page title
- **Rebranded to Applegate Monitor** — all page titles, brand marks, and documentation updated
- **Manage pill** on group dashboards now correctly links to `/admin` (management panel) instead of `/` (master dashboard)
- Admin page footer updated from old "Status.Monitor" text to "Applegate Monitor"

### Fixed
- **Response time chart now works for all check types** — HTTP/HTTPS, TCP, and DNS checks were not recording `response_ms`; all now capture wall-clock timing
- **IP addresses hidden from public dashboard** — host/IP redacted on server list cards, detail view, check chip details (including Omada `WAN x.x.x.x`), and incident cause log for logged-out visitors
- **Privacy/terms infinite redirect loop on custom domains** — when a group had no custom legal text, `/privacy` on a custom domain re-entered the middleware and looped; now renders the global page directly
- **Privacy and terms pages bypassed by custom domain middleware** — `/privacy` and `/terms` routes were being intercepted and served as dashboards on custom domains

---

## [2.0.0] — 2026-04-11 (Initial Release)

### Added
- **Omada LTE / Cellular backup WAN check type** (`omada_lte`) — monitors the cellular/LTE backup WAN on Omada-managed gateways. Tries multiple Omada API endpoints to retrieve cellular link status; falls back gracefully to reporting gateway health when the controller API does not expose cellular details. Optional **LTE probe IP** field allows direct ICMP pinging of the cellular WAN address as an additional liveness signal.
- Admin form auto-inherits controller + site from an existing `omada_gateway` check on the same server when switching to `omada_lte`.
- `"Omada LTE"` chip label on the public dashboard detail view.

### Fixed
- Omada gateway uptime showing `NaNm` — the Omada API returns uptime as a string like `"11day(s) 21h 57m 13s"` rather than a numeric value. Added `parseOmadaUptime()` helper to parse this format correctly.
- Omada gateway WAN IP and uptime now appear in the chip detail string (e.g., `ER7206 connected · up 64d 11h · WAN 50.214.51.93`).
- Omada gateway check now pings the gateway's LAN IP after the API check to populate response time history.

---

## [2026-04-10]

### Added
- **Response time history chart** — 24-hour bucketed average/min/max response time chart in the server detail view. Data comes from `response_ms` stored per poll.
- `response_ms` now returned explicitly from `pingCheck()` (previously embedded only in the detail string).
- **SVG badge API** — four embeddable badge endpoints with no third-party dependency:
  - `/api/badge/:id/status` — Up / Down / Degraded
  - `/api/badge/:id/uptime?duration=24h|7d|30d` — uptime percentage
  - `/api/badge/:id/ping` — latest response time
  - `/api/badge/:id/cert-exp` — SSL certificate expiry countdown
- Badge URLs shown in the server edit form with live preview and one-click copy.
- **Edit Server button** on the public dashboard detail view (visible only when logged in).
- Full-width heartbeat bars (flex stretch instead of fixed-width dots).

### Fixed
- Mobile: health check form "+ Add Check" button and check rows no longer overflow off-screen. Fixed with CSS Grid `minmax(0, 1fr)` and `flex-wrap: wrap` / `min-width: 0` on check row inputs.
- TLS session caching prevented `getPeerCertificate()` from returning cert data on repeat polls. Fixed with a dedicated `httpsNoCacheAgent` (`maxCachedSessions: 0, keepAlive: false`).
- Admin drawer save button unreachable when the check list was long. Fixed `.admin-section` layout from `height: 100%` to `flex: 1; min-height: 0`.

---

## [2026-04-09]

### Added
- **Omada Gateway check type** (`omada_gateway`) — live WAN status, link speed, and uptime from TP-Link Omada SDN controllers via Open API v6. Supports on-premise controllers and Omada Cloud MSP accounts with automatic OAuth token refresh.
- Per-site and per-controller configuration in the admin panel (Omada tab).
- Graceful API degradation — if the Omada controller is unreachable the check reports down rather than crashing the poll loop.

---

## [2026-04-08] — Initial Release

### Added
- Multi-tenant status monitoring with per-group branded dashboards at `/dashboard/<slug>`
- Six check types: Ping, TCP, UDP, HTTP/HTTPS, DNS, Omada Gateway
- SSL certificate expiry tracking and warning (< 14 days)
- Role-based access control: Admin and Viewer roles
- Viewer per-group server CRUD permissions (add/edit within assigned groups, no delete)
- Server-Sent Events (SSE) for real-time push updates — no browser polling
- 90-entry heartbeat history bar per server
- Uptime percentages: 24h, 7d, 30d
- Incident log with timestamps and duration
- Webhook alerts (down / recovery) with configurable scope
- Dark / light theme toggle persisted per browser
- Slide-in admin drawer with Servers, Groups, Omada, Users, Webhooks tabs
- Live system log stream with error/info filtering and badge counter
- Deep-link server edit: `/admin?edit=<serverId>`
- Custom domain support per dashboard group (Caddy `Host` header detection)
- Docker + Docker Compose deployment with MariaDB
- Auto-creates database schema and initial admin user on first boot
