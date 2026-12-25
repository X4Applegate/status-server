/*
 * Gives every admin section, service, incident and form its own web address,
 * and draws the dashboard timeline and the services table.
 *
 * Loaded after the inline script in views/admin.ejs, whose functions do the
 * loading, saving and rendering. This file decides which of them runs for the
 * address in the browser, and keeps the address right when they are called
 * from a button. Addresses:
 *
 *   /admin                         dashboard
 *   /admin/<section>               list
 *   /admin/<section>/<id>          one record
 *   /admin/<section>/<id>/edit     form
 *   /admin/<section>/new           empty form
 */
(function () {
  "use strict";
  const $ = id => document.getElementById(id);
  const esc = _escHtml;
  const enc = encodeURIComponent;

  // Sections made of management records: address <-> tab name used by the forms.
  const TAB_PATHS = {
    groups: "status-pages", banners: "announcements", webhooks: "alerts",
    omada: "integrations/omada", unifi: "integrations/unifi", square: "integrations/square",
    users: "people", apikeys: "api-keys", audit: "activity", settings: "settings", sla: "uptime",
  };
  const PATH_TABS = Object.fromEntries(Object.entries(TAB_PATHS).map(([tab, path]) => [path, tab]));
  const NAV_FAMILY = { omada: "integrations", unifi: "integrations", square: "integrations", users: "people", apikeys: "people" };
  const EDITORS = {
    groups: "showGroupForm", banners: "showBannerForm", webhooks: "showWebhookForm", omada: "showOmadaForm",
    unifi: "showUnifiForm", square: "showSquareForm", users: "showUserForm", apikeys: "showApiKeyForm",
  };
  // One page per settings section, in the order loadSettings() renders them.
  const SETTINGS = [
    ["email", "Email"], ["sign-in", "Sign-in protection"], ["google", "Google sign-in"], ["maps", "Maps"],
    ["reports", "Weekly report"], ["quiet-hours", "Quiet hours"], ["history", "Clear history"],
  ];

  // ── Addresses ──────────────────────────────────────────────────────────────
  function parse(pathname) {
    const parts = pathname.replace(/^\/admin\/?/, "").split("/").filter(Boolean).map(part => {
      try { return decodeURIComponent(part); } catch (_) { return part; }
    });
    if (!parts.length) return { page: "dashboard", base: "/admin", level: "list" };
    let section = parts.shift();
    if (section === "integrations") section += `/${parts.shift() || "omada"}`;
    const base = `/admin/${section}`;
    const tab = Object.hasOwn(PATH_TABS, section) ? PATH_TABS[section] : undefined;
    if (!tab && !["services", "incidents", "maintenance"].includes(section)) return null;
    const route = { page: tab || section, tab, base, level: "list", id: null };
    if (tab === "settings") return { ...route, id: parts[0] || SETTINGS[0][0], level: "detail" };
    if (tab === "sla") return { ...route, level: "detail" };
    if (parts[0] === "new" && parts.length === 1) return { ...route, level: "edit" };
    if (parts.length) route.id = parts[0];
    if (route.id !== null) route.level = parts[1] === "edit" ? "edit" : "detail";
    return parts.length > 2 || (parts.length === 2 && parts[1] !== "edit") ? null : route;
  }
  const current = () => parse(location.pathname);
  const parentPath = () => {
    const route = current();
    if (!route) return "/admin";
    return route.level === "edit" && route.id !== null ? `${route.base}/${enc(route.id)}` : route.base;
  };

  let quiet = 0;          // > 0 while the router itself calls the inline functions
  let routing = 0;        // > 0 while render() is loading a page
  let formTouched = false;
  let renderToken = 0;

  let shownPath = location.pathname;
  function push(path, replace) {
    shownPath = path;
    if (location.pathname === path) return;
    history[replace ? "replaceState" : "pushState"](null, "", path);
  }
  function go(path, { replace = false } = {}) {
    if (formTouched && !confirm("Leave without saving your changes?")) return;
    formTouched = false;
    push(path, replace);
    return render();
  }
  function quietly(fn) {
    quiet += 1;
    try { return fn(); } finally { quiet -= 1; }
  }

  // ── What the page shows ────────────────────────────────────────────────────
  function setPage(page, level) {
    document.body.dataset.page = page;
    document.body.dataset.level = level;
    setNavOpen(false);
    const family = NAV_FAMILY[page];
    document.querySelectorAll(".admin-nav-family").forEach(el => el.classList.toggle("open", el.dataset.navFamily === family));
    $("adminEditorHost").hidden = level !== "edit";
  }
  function setTitle() {
    const heading = document.body.dataset.level === "edit" ? $("adminDrawerTitleText")
      : [...document.querySelectorAll(".admin-workspace h1, .admin-workspace h2.record-detail-title")].find(el => el.getClientRects().length);
    const text = heading?.textContent.trim();
    document.title = text ? `${text} | Applegate Monitor` : "Applegate Monitor";
  }

  async function render() {
    routing += 1;
    try { await renderRoute(); } finally { routing -= 1; }
  }
  async function renderRoute() {
    const token = ++renderToken;
    const route = current();
    if (!sessionRole) return;                        // initSession() calls start()
    if (!route) { push("/admin", true); return render(); }
    const stale = () => token !== renderToken;
    if (activeDrawer === "adminDrawer") quietly(() => closeDrawer("adminDrawer"));
    formTouched = false;
    setPage(route.page, route.level);
    window.scrollTo(0, 0);

    if (route.page === "dashboard") {
      quietly(() => showAdminOverview());
      hydrateAdminOverview();
      loadLanes();
    } else if (route.level === "edit") {
      await openEditor(route, stale);
    } else if (route.page === "services") {
      await showServices(route, stale);
    } else if (route.page === "incidents") {
      await quietly(() => showAdminIncidents(route.id));
      if (!stale() && route.id !== null && String(selectedIncidentId) !== route.id) return gone("incident", route.base);
    } else if (route.page === "maintenance") {
      await quietly(() => showAdminMaintenance(route.id));
      if (!stale() && route.id !== null && String(selectedMaintenanceId) !== route.id) return gone("maintenance window", route.base);
    } else {
      await showTab(route, stale);
    }
    if (!stale()) setTitle();
  }

  function gone(what, base) {
    toast(`That ${what} no longer exists`, "error");
    push(base, true);
    return render();
  }

  async function showTab(route, stale) {
    const { tab } = route;
    if (!mayOpenTab(tab)) {
      toast("Only admins can open that page", "error");
      push("/admin", true);
      return render();
    }
    if (route.id !== null && tab !== "settings") managementSelectedIds[tab] = route.id;
    await quietly(() => openManagementTab(tab));
    if (stale()) return;
    const crumb = $("managementCrumb");
    crumb.href = route.base;
    crumb.textContent = `← ${MANAGEMENT_TABS[tab].title}`;
    crumb.hidden = tab === "settings" || tab === "sla";
    if (tab === "settings") showSetting(route.id);
    else if (tab === "users" && route.level === "list") { managementSelectedIds.users = null; quietly(() => resetManagementDetail()); }
    else if (route.level === "detail" && tab !== "sla" && String(managementSelectedIds[tab]) !== route.id) return gone("record", route.base);
  }

  function showSetting(slug) {
    const index = Math.max(0, SETTINGS.findIndex(([key]) => key === slug));
    $("adminPanelBody").innerHTML = `<nav class="settings-nav" aria-label="Settings">${SETTINGS.map(([key, label], i) =>
      `<a href="/admin/settings/${key}"${i === index ? ' aria-current="page"' : ""}>${label}</a>`).join("")}</nav>`;
    // loadSettings() renders the sections one after another with 1px rules between them.
    const box = document.querySelector("#adminManagementDetailContent > div");
    if (!box || box.classList.contains("empty-state")) return;
    let part = 0;
    [...box.children].forEach(child => {
      const rule = child.style.height === "1px";
      if (rule) part += 1;
      child.hidden = rule || part !== index;
    });
  }

  // Saving or clearing reloads every settings section; show only this page's again.
  const loadAllSettings = loadSettings;
  loadSettings = async function (...args) {
    await loadAllSettings(...args);
    if (document.body.dataset.page === "settings") showSetting(current()?.id);
  };

  // ── Forms ──────────────────────────────────────────────────────────────────
  async function openEditor(route, stale) {
    const missing = what => { if (!stale()) return gone(what, route.base); };
    if (route.page === "services") {
      showWorkspace("services");
      if (route.id === null) return quietly(() => showServerForm(null));
      await loadServers();
      const server = findAdminServer(route.id);
      return stale() ? undefined : server ? quietly(() => showServerForm(server)) : missing("service");
    }
    if (route.page === "maintenance") {
      showWorkspace("maintenance");
      if (route.id === null) return quietly(() => showMaintForm(null));
      await quietly(() => loadMaintenanceWorkspace(route.id));
      const window_ = adminMaint.find(item => String(item.id) === route.id);
      return stale() ? undefined : window_ ? quietly(() => showMaintForm(window_)) : missing("maintenance window");
    }
    if (route.page === "incidents") { push(route.id === null ? route.base : `${route.base}/${enc(route.id)}`, true); return render(); }
    const { tab } = route;
    if (!EDITORS[tab]) { push(route.base, true); return render(); }
    if (!mayOpenTab(tab)) return showTab(route, stale);
    if (route.id !== null) managementSelectedIds[tab] = route.id;
    await quietly(() => openManagementTab(tab));
    if (stale()) return;
    const record = route.id === null ? null : findManagementRecord(tab, route.id);
    if (route.id !== null && !record) return missing("record");
    setPage(route.page, "edit");
    return quietly(() => window[EDITORS[tab]](record));
  }
  function showWorkspace(name) { quietly(() => showAdminWorkspace(name)); }

  // The form markup lives in one container; show it as a page in the main column.
  function placeEditor() {
    const host = $("adminEditorHost"), editor = $("adminDrawer");
    if (editor.parentElement !== host) host.appendChild(editor);
    ["adminOverview", "adminServiceWorkspace", "adminIncidentWorkspace", "adminMaintenanceWorkspace", "adminManagementWorkspace"]
      .forEach(id => { $(id).hidden = true; });
    host.hidden = false;
    const back = $("editorCrumb");
    back.href = parentPath();
    back.textContent = "← Back";
    document.body.dataset.level = "edit";
    window.scrollTo(0, 0);
    setTitle();
    $("adminDrawerTitleText").focus({ preventScroll: true });
  }

  // ── Keep the address right when the inline code moves around ───────────────
  // Each wrapper updates the address first, then runs the original.
  function follow(name, pathFor) {
    const original = window[name];
    window[name] = function (...args) {
      if (!quiet) {
        const path = pathFor(...args);
        if (path) {
          push(path);
          const route = current();
          if (route) setPage(route.page, route.level);
          window.scrollTo(0, 0);
          setTimeout(setTitle, 0);
        }
      }
      return quietly(() => original.apply(this, args));
    };
  }
  const formPath = base => record => record?.id !== null && record?.id !== undefined ? `/admin/${base}/${enc(record.id)}/edit` : `/admin/${base}/new`;
  follow("showServerForm", formPath("services"));
  follow("showMaintForm", formPath("maintenance"));
  Object.entries(EDITORS).forEach(([tab, name]) => follow(name, formPath(TAB_PATHS[tab])));
  follow("showAdminOverview", () => "/admin");
  follow("showAdminService", id => id !== null && id !== undefined ? `/admin/services/${enc(id)}` : "/admin/services");
  follow("showAdminIncidents", id => id !== null && id !== undefined ? `/admin/incidents/${enc(id)}` : "/admin/incidents");
  follow("showAdminMaintenance", id => id !== null && id !== undefined ? `/admin/maintenance/${enc(id)}` : "/admin/maintenance");
  follow("openManagementTab", tab => TAB_PATHS[tab] && `/admin/${TAB_PATHS[tab]}`);
  follow("selectManagementRecord", (tab, id) => `/admin/${TAB_PATHS[tab]}/${enc(id)}`);
  follow("selectIncident", id => `/admin/incidents/${enc(id)}`);
  follow("selectMaintenanceWindow", id => `/admin/maintenance/${enc(id)}`);

  const openEditorDrawer = openAdminEditorDrawer;
  openAdminEditorDrawer = function (viewId, title) {
    quietly(() => openEditorDrawer(viewId, title));
    formTouched = false;
    placeEditor();
  };
  const closeEditor = closeAdmin;
  closeAdmin = function () {
    const editing = activeDrawer === "adminDrawer" && document.body.dataset.level === "edit";
    const parent = parentPath();
    quietly(() => closeEditor());
    formTouched = false;
    if (editing && !quiet) return go(parent);
  };
  // Cancel and Save both end here. Adding a device from a controller's browser
  // returns to that browser; everything else goes back to the record or list.
  const showOriginalList = showList;
  showList = async function () {
    formTouched = false;
    if (serverFormReturn) {
      const integration = serverFormReturn.type.startsWith("unifi") ? "unifi" : "omada";
      const controller = serverFormReturn.controller?.id ?? serverFormReturn.controllerId;
      push(`/admin/${TAB_PATHS[integration]}/${enc(controller)}`);
      setPage(integration, "detail");
      quietly(() => showAdminWorkspace("management"));
      return quietly(() => showOriginalList());
    }
    adminEditorReturn = null;
    return closeAdmin();
  };
  // Deleting leaves no record page to go back to. The lists below reload after a
  // delete and select another record, so return to the list instead.
  const deleteServer = doDelete;
  doDelete = function () { push("/admin/services", true); return deleteServer(); };
  function leaveIfGone(page, selectedId) {
    const route = current();
    if (routing || !route || route.page !== page || route.level !== "detail") return;
    if (String(selectedId()) !== route.id) go(route.base, { replace: true });
  }
  [["renderIncidentWorkspaceDirectory", () => "incidents", () => selectedIncidentId],
   ["renderMaintenanceWorkspaceDirectory", () => "maintenance", () => selectedMaintenanceId],
   ["syncManagementSelection", tab => tab, tab => managementSelectedIds[tab]]].forEach(([name, page, selected]) => {
    const original = window[name];
    window[name] = function (...args) {
      const result = original.apply(this, args);
      // The People list has the invite panel below it, not the first person.
      if (args[0] === "users" && document.body.dataset.page === "users" && document.body.dataset.level === "list") {
        managementSelectedIds.users = null;
        resetManagementDetail();
      }
      setTimeout(() => leaveIfGone(page(...args), () => selected(...args)), 0);
      return result;
    };
  });

  $("adminDrawer").addEventListener("input", () => { formTouched = true; });
  window.addEventListener("beforeunload", event => { if (formTouched) event.preventDefault(); });
  window.addEventListener("popstate", () => {
    if (formTouched && !confirm("Leave without saving your changes?")) { history.pushState(null, "", shownPath); return; }
    formTouched = false;
    shownPath = location.pathname;
    render();
  });

  // Links inside the admin area switch pages without reloading. Anything with a
  // modifier key, a new-tab target or another address keeps normal behaviour.
  document.addEventListener("click", event => {
    const link = event.target.closest?.("a[href]");
    if (!link || event.defaultPrevented || event.button || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    if (link.target || link.hasAttribute("download") || link.origin !== location.origin) return;
    if (link.pathname !== "/admin" && !link.pathname.startsWith("/admin/")) return;
    event.preventDefault();
    event.stopPropagation();
    go(link.pathname);
  }, true);

  // ── Dashboard timeline ─────────────────────────────────────────────────────
  const lanes = { hours: 24, only: false, data: null, closed: new Set(), failed: false };
  const groupNames = () => (adminGroups || []).map(group => ({ id: Number(group.id), name: group.name }));

  async function loadLanes() {
    const hours = lanes.hours;
    try {
      const [timeline] = await Promise.all([
        fetch(`/api/admin/timeline?hours=${hours}`).then(r => { if (!r.ok) throw new Error(r.status); return r.json(); }),
        ensureGroupsLoaded(), loadServers(),
      ]);
      if (hours !== lanes.hours) return;
      lanes.data = timeline;
      lanes.failed = false;
    } catch (_) { lanes.failed = true; }
    drawLanes();
  }

  function sections(list) {
    // A service can be on several status pages; show it once, under the first.
    const groups = groupNames(), used = new Set(), out = [];
    for (const group of groups) {
      const services = list.filter(s => !used.has(s.id) && (s.group_ids || []).map(Number).includes(group.id));
      services.forEach(s => used.add(s.id));
      if (services.length) out.push({ key: String(group.id), name: group.name, services });
    }
    const rest = list.filter(s => !used.has(s.id));
    if (rest.length) out.push({ key: "none", name: out.length ? "Not on a status page" : "Services", services: rest });
    return out;
  }
  const isPaused = s => s.enabled === false || s.enabled === 0;
  const isProblem = s => !isPaused(s) && !s.maintenance && (s.overall === "down" || s.overall === "degraded");
  const responseOf = s => {
    const times = (s.checks || []).map(c => Number(c.response_ms)).filter(v => Number.isFinite(v) && v > 0);
    return times.length ? Math.round(times.reduce((a, b) => a + b, 0) / times.length) : null;
  };
  const uptime30 = s => { const v = findAdminServer(s.id)?.uptime_30d; return v === null || v === undefined ? "–" : `${v}%`; };
  const clockText = (date, hours) => date.toLocaleString(undefined, hours === 24 ? { hour: "numeric", minute: "2-digit" } : { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });

  function drawLanes() {
    const host = $("adminLanes");
    if (!host || document.body.dataset.page !== "dashboard") return;
    if (!liveServers.length) { host.innerHTML = `<p class="quiet-note">No services yet.</p>`; return; }
    const { hours } = lanes, span = hours * 36e5, now = Date.now(), start = now - span;
    const spans = lanes.data?.services || {};
    const focused = document.activeElement?.dataset?.lane;
    const ticks = hours === 24 ? [0, .25, .5, .75, 1] : [0, 2 / 7, 4 / 7, 6 / 7, 1];
    const tick = f => f === 1 ? "Now" : new Date(start + span * f).toLocaleString(undefined, hours === 24 ? { hour: "numeric" } : { month: "short", day: "numeric" });

    const body = sections(liveServers).map(section => {
      const down = section.services.filter(s => isProblem(s) && s.overall === "down").length;
      const slow = section.services.filter(s => isProblem(s) && s.overall === "degraded").length;
      const list = lanes.only ? section.services.filter(s => isProblem(s) || (spans[s.id] || []).some(x => x.kind === "problem")) : section.services;
      if (!list.length) return "";
      const open = !lanes.closed.has(section.key);
      const state = down || slow ? `${[down && `${down} down`, slow && `${slow} degraded`].filter(Boolean).join(", ")} of ${section.services.length}` : `${section.services.length} service${section.services.length === 1 ? "" : "s"}, no problems now`;
      return `<div class="lane-group"><button type="button" class="lane-head" data-lane="g${esc(section.key)}" data-lane-group="${esc(section.key)}" aria-expanded="${open}"><b>${chevron}${esc(section.name)}</b><em>${state}</em></button>${open ? list.map(s => {
        const cls = isPaused(s) ? "paused" : s.maintenance ? "" : s.overall === "down" ? "down" : s.overall === "degraded" ? "slow" : "";
        const marks = (spans[s.id] || []).map(x => {
          const from = Math.max(start, +new Date(x.from)), to = Math.min(now, x.to ? +new Date(x.to) : now);
          if (to < start || from > now) return "";
          const kind = x.kind === "maintenance" ? "plan" : !x.to && s.overall === "degraded" ? "slow" : "";
          const label = `${x.kind === "maintenance" ? "Maintenance" : "Problem"} from ${clockText(new Date(x.from), hours)}, ${x.to ? `lasted ${coarseDuration((new Date(x.to) - new Date(x.from)) / 1000)}` : "still open"}`;
          return `<u class="${kind}" style="left:${((from - start) / span * 100).toFixed(3)}%;width:${((to - from) / span * 100).toFixed(3)}%" title="${esc(label)}"></u>`;
        }).join("");
        const count = (spans[s.id] || []).filter(x => x.kind === "problem").length;
        const ms = responseOf(s);
        const value = cls === "paused" ? "Paused" : cls === "down" ? "Down" : ms === null ? (cls === "slow" ? "Degraded" : "–") : `${ms} ms`;
        return `<a class="lane-row ${cls}" href="/admin/services/${enc(s.id)}" data-lane="s${esc(s.id)}"><span class="nm">${esc(s.name)}</span><span class="lane">${marks}<span class="enterprise-visually-hidden">${count ? `${count} problem${count === 1 ? "" : "s"}` : "No problems"}</span></span><span class="n ms">${value}</span><span class="n">${uptime30(s)}</span></a>`;
      }).join("") : ""}</div>`;
    }).join("");

    host.innerHTML = `${lanes.failed ? `<p class="quiet-note">The timeline could not be loaded. Live status below is still current.</p>` : ""}
      <div class="axis"><span></span><div class="ticks" aria-hidden="true">${ticks.map(f => `<span style="left:${f * 100}%">${tick(f)}</span>`).join("")}</div><span class="ms">Response</span><span>30 days</span></div>
      ${body || `<p class="quiet-note">No problems in the last ${hours === 24 ? "24 hours" : "7 days"}.</p>`}<div class="cursor" aria-hidden="true"><span></span></div>`;
    if (focused) host.querySelector(`[data-lane="${CSS.escape(focused)}"]`)?.focus({ preventScroll: true });
  }
  const chevron = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg>';

  const press = (button, selector) => document.querySelectorAll(selector).forEach(b => b.setAttribute("aria-pressed", String(b === button)));
  document.addEventListener("click", event => {
    const button = event.target.closest?.("button");
    if (!button) return;
    if (button.dataset.lanesHours) { lanes.hours = Number(button.dataset.lanesHours); lanes.data = null; press(button, "[data-lanes-hours]"); loadLanes(); }
    else if (button.dataset.lanesOnly) { lanes.only = button.dataset.lanesOnly === "1"; press(button, "[data-lanes-only]"); drawLanes(); }
    else if (button.dataset.laneGroup) { const key = button.dataset.laneGroup; lanes.closed.has(key) ? lanes.closed.delete(key) : lanes.closed.add(key); drawLanes(); }
    else if (button.dataset.serviceState !== undefined) { filters.state = button.dataset.serviceState; press(button, "[data-service-state]"); drawServices(); }
    else if (button.dataset.clearFilters !== undefined) clearFilters();
  });
  // A line that follows the pointer, to read one moment across every service.
  $("adminLanes").addEventListener("pointermove", event => {
    const host = $("adminLanes"), cursor = host.querySelector(".cursor"), ticks = host.querySelector(".ticks")?.getBoundingClientRect();
    if (!cursor || !ticks) return;
    const inside = event.pointerType !== "touch" && event.clientX >= ticks.left && event.clientX <= ticks.right;
    cursor.classList.toggle("on", inside);
    if (!inside) return;
    cursor.style.left = `${event.clientX - host.getBoundingClientRect().left}px`;
    cursor.firstElementChild.textContent = clockText(new Date(Date.now() - lanes.hours * 36e5 * (1 - (event.clientX - ticks.left) / ticks.width)), lanes.hours);
  });
  $("adminLanes").addEventListener("pointerleave", () => $("adminLanes").querySelector(".cursor")?.classList.remove("on"));

  // ── Services ───────────────────────────────────────────────────────────────
  const filters = { q: "", state: "", page: "" };
  let serversLoading = null;
  function loadServers(force) {
    if (adminServers.length && !force) return Promise.resolve();
    serversLoading ||= fetch("/api/admin/servers").then(r => r.ok ? r.json() : Promise.reject(new Error(r.status)))
      .then(list => { adminServers = list; cacheSet("admin-servers", list); buildTagFilterBar(); })
      .catch(() => {}).finally(() => { serversLoading = null; });
    return serversLoading;
  }

  async function showServices(route, stale) {
    showWorkspace("services");
    if (route.id !== null) {
      if (!liveServers.length) { $("mainArea").innerHTML = `<p class="quiet-note">Loading…</p>`; waiting = true; return; }
      if (!liveServers.some(s => String(s.id) === route.id)) return gone("service", route.base);
      await quietly(() => selectServer(route.id));
      return;
    }
    drawServices();
    await Promise.all([loadServers(true), ensureGroupsLoaded()]);
    if (stale()) return;
    const select = $("servicePageFilter");
    select.innerHTML = `<option value="">Every status page</option>${groupNames().map(g => `<option value="${g.id}">${esc(g.name)}</option>`).join("")}`;
    select.value = filters.page;
    drawServices();
  }

  const CHECK_NAMES = { ping: "Ping", tcp: "Port", udp: "Port", http: "Website", dns: "DNS", script: "Script", square_pos: "Square" };
  const checkKinds = s => [...new Set((s.checks || []).map(c => CHECK_NAMES[c.type] || (String(c.type).startsWith("omada") ? "Omada" : String(c.type).startsWith("unifi") ? "UniFi" : c.type)))].join(", ");

  function drawServices() {
    const host = $("serviceTable");
    if (!host || document.body.dataset.page !== "services" || document.body.dataset.level !== "list") return;
    const q = filters.q.trim().toLowerCase();
    const rank = s => isPaused(s) ? 4 : s.maintenance ? 2 : { down: 0, degraded: 1, up: 3 }[s.overall] ?? 2;
    const list = liveServers.filter(s =>
      (!q || [s.name, s.host, s.category, s.sub_category, s.description, ...(s.tags || [])].some(v => String(v || "").toLowerCase().includes(q))) &&
      (!filters.state || (filters.state === "paused" ? isPaused(s) : isProblem(s))) &&
      (!filters.page || (s.group_ids || []).map(String).includes(filters.page)) &&
      (!_activeTagFilter || (s.tags || []).includes(_activeTagFilter)));
    const order = new Map(liveServers.map((s, i) => [s.id, i]));
    list.sort((a, b) => rank(a) - rank(b) || order.get(a.id) - order.get(b.id));
    $("serviceListSummary").textContent = !liveServers.length ? "Waiting for live status…" : list.length === liveServers.length ? `${list.length} services` : `${list.length} of ${liveServers.length} services`;
    if (!list.length) {
      host.innerHTML = `<p class="quiet-note">${liveServers.length ? `No services match. <button class="btn btn-sm" type="button" data-clear-filters>Clear filters</button>` : "No services yet. Add one to start monitoring."}</p>`;
      return;
    }
    const pageName = new Map(groupNames().map(g => [g.id, g.name]));
    const pick = isAdmin();
    const focused = document.activeElement?.closest?.("#serviceTable") ? document.activeElement.dataset.key : null;
    host.innerHTML = `<div class="scroll"><table class="grid"><thead><tr>${pick ? `<th class="pick"><span class="enterprise-visually-hidden">Select</span></th>` : ""}<th>Service</th><th>Status</th><th class="wide">Status page</th><th class="wide">Checks</th><th class="num">Response</th><th class="num wide">Uptime, 30 days</th></tr></thead><tbody>${list.map(s => {
      const pages = (s.group_ids || []).map(id => pageName.get(Number(id))).filter(Boolean);
      const ms = responseOf(s);
      return `<tr>${pick ? `<td class="pick"><input type="checkbox" class="srv-select-cb" data-id="${esc(s.id)}" data-key="c${esc(s.id)}" aria-label="Select ${esc(s.name)}"${bulkSelected.has(String(s.id)) ? " checked" : ""}></td>` : ""}<td class="name-cell"><a href="/admin/services/${enc(s.id)}" data-key="a${esc(s.id)}">${esc(s.name)}</a><small>${esc(s.host)}</small></td><td>${serviceStateMarkup(s)}</td><td class="wide quiet">${esc(pages.join(", ") || "None")}</td><td class="wide quiet">${esc(checkKinds(s) || "None")}</td><td class="num">${ms === null || isPaused(s) ? "–" : `${ms} ms`}</td><td class="num wide">${uptime30(s)}</td></tr>`;
    }).join("")}</tbody></table></div>`;
    if (focused) host.querySelector(`[data-key="${CSS.escape(focused)}"]`)?.focus({ preventScroll: true });
  }
  function clearFilters() {
    Object.assign(filters, { q: "", state: "", page: "" });
    _activeTagFilter = null;
    $("serviceSearch").value = "";
    $("servicePageFilter").value = "";
    press(document.querySelector('[data-service-state=""]'), "[data-service-state]");
    buildTagFilterBar();
    drawServices();
  }
  $("serviceSearch").addEventListener("input", event => { filters.q = event.target.value; drawServices(); });
  $("servicePageFilter").addEventListener("change", event => { filters.page = event.target.value; drawServices(); });
  $("serviceTable").addEventListener("change", event => {
    if (event.target.matches(".srv-select-cb")) toggleBulkSelect(event.target.dataset.id, event.target.checked);
  });
  $("serviceTagSlot").appendChild($("tagFilterBar"));
  $("serviceBulkSlot").appendChild($("bulkBar"));

  // The list used by the bulk actions reloads through here after each change.
  const reloadServerList = loadServerList;
  loadServerList = async function () {
    if (document.body.dataset.page !== "services") return reloadServerList();
    await loadServers(true);
    // Pausing takes effect on the next check; show it straight away.
    adminServers.forEach(saved => { const live = liveServers.find(s => String(s.id) === String(saved.id)); if (live) live.enabled = !!saved.enabled; });
    drawServices();
  };
  const toggleTag = filterTagToggle;
  filterTagToggle = tag => { toggleTag(tag); drawServices(); };

  // ── 90 days, one bar per day ───────────────────────────────────────────────
  const dayCache = new Map();
  function dayBars(byDay, today) {
    const out = [], [year, month, day] = today.split("-").map(Number);
    for (let i = 89; i >= 0; i--) {
      const date = new Date(year, month - 1, day - i);
      const key = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
      const up = byDay?.[key];
      const cls = up === undefined ? "none" : up >= 99.9 ? "" : up >= 98 ? "slow" : "down";
      out.push(`<i class="${cls}" title="${date.toLocaleDateString(undefined, { month: "short", day: "numeric" })}: ${up === undefined ? "no checks" : `${up}% up`}"></i>`);
    }
    return out.join("");
  }
  async function serviceShown(service) {
    setTitle();
    const id = String(service.id), draw = () => {
      const host = $("serviceDays");
      if (!host || String(selectedServerId) !== id) return;
      const { byDay, today } = dayCache.get(id);
      const known = Object.values(byDay || {});
      host.innerHTML = `<div class="days" role="img" aria-label="${known.length} of the last 90 days have checks">${dayBars(byDay, today)}</div><div class="days-l"><span class="days-90">90 days ago</span><span class="days-45">45 days ago</span><span>${known.length < 90 ? `Checks on ${known.length} of 90 days` : ""}</span><span>Today</span></div>`;
    };
    if (dayCache.has(id)) return draw();
    try {
      const response = await fetch(`/api/public/days/${enc(id)}`);
      if (!response.ok) throw new Error(response.status);
      const data = await response.json();
      dayCache.set(id, { today: data.today, byDay: data.services[id] || {} });
      setTimeout(() => dayCache.delete(id), 10 * 60 * 1000);
      draw();
    } catch (_) { const host = $("serviceDays"); if (host) host.innerHTML = `<p class="quiet-note">Daily history could not be loaded.</p>`; }
  }

  // ── Live updates ───────────────────────────────────────────────────────────
  let waiting = false;
  // The stream can send several updates a second. Redraw at most every 3 seconds,
  // and never while a button or link is being pressed, or the click is lost.
  const renderLive = renderServers;
  let latest = null, drawnAt = 0, timer = null, pressing = false;
  document.addEventListener("pointerdown", () => { pressing = true; }, true);
  ["pointerup", "pointercancel"].forEach(type => window.addEventListener(type, () => setTimeout(() => { pressing = false; }, 50), true));
  function drawLive() {
    timer = null;
    if (pressing) { timer = setTimeout(drawLive, 200); return; }
    drawnAt = Date.now();
    renderLive(latest);
    if (waiting) { waiting = false; render(); return; }
    drawLanes();
    drawServices();
    if (document.body.dataset.page === "dashboard") setTitle();
  }
  renderServers = function (servers) {
    latest = servers;
    timer ||= setTimeout(drawLive, Math.max(0, 3000 - (Date.now() - drawnAt)));
  };
  setInterval(() => { if (document.body.dataset.page === "dashboard" && !document.hidden) { loadServers(true); loadLanes(); } }, 60000);

  // Search results open the page of what was picked.
  spotlightSelect = function (index) {
    const item = $("spotlightResults")?._items?.[index];
    if (!item) return;
    closeSpotlight();
    go({ server: `/admin/services/${enc(item.id)}`, group: `/admin/status-pages/${enc(item.id)}`, user: `/admin/people/${enc(item.id)}` }[item.type]);
  };
  const openSearch = openSpotlight;
  openSpotlight = function () {
    openSearch();
    Promise.all([loadServers(), ensureGroupsLoaded()]).then(() => renderSpotlight());
  };

  // Called by initSession() once the signed-in user's role is known. The old
  // ?edit=, ?newGroup= and ?welcome= links from the status pages still work.
  function start() {
    const params = new URLSearchParams(location.search);
    if (params.get("edit")) push(`/admin/services/${enc(params.get("edit"))}/edit`, true);
    else if (params.get("newGroup")) push("/admin/status-pages/new", true);
    else if (location.search) history.replaceState(null, "", location.pathname);
    return render();
  }
  window.AdminPages = { go, start, serviceShown, dayBars, parse };
  setPage(current()?.page || "dashboard", current()?.level || "list");
  if (sessionRole) start();
})();
