/**
 * Jevora — settings & governance UI.
 *
 * Opened from the profile chip: a Settings modal with three tabs —
 *   1. Usage & cost: token/cost dashboard (per-day bars, per-model table).
 *   2. Sandbox & VMs: WSL / Docker runtime detection with one-click
 *      download / start / enable actions (agents + terminal isolation).
 *   3. Appearance: IDE theme cards (same engine as the sidebar picker).
 * Also hosts the per-agent tool-permission editor (checkbox grid).
 */
(function () {
  "use strict";

  // app.js exposes the API client on window inside its own DOMContentLoaded
  // handler, which runs before the wire() below — capture it there, not at
  // script-parse time.
  let api = null;

  function el(tag, cls, text) {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text;
    return n;
  }

  /* ================= modal scaffold (shared with panels.js) ================= */

  let overlay = null;
  function openModal(title, build) {
    closeModal();
    overlay = el("div", "jv-modal-overlay");
    const box = el("div", "jv-modal jv-modal-wide");
    const head = el("div", "jv-modal-head");
    head.appendChild(el("strong", null, title));
    const close = el("button", "jv-modal-close", "×");
    close.addEventListener("click", closeModal);
    head.appendChild(close);
    const body = el("div", "jv-modal-body");
    overlay.appendChild(box);
    box.appendChild(head);
    box.appendChild(body);
    document.body.appendChild(overlay);
    overlay.addEventListener("click", (e) => { if (e.target === overlay) closeModal(); });
    build(body);
    return body;
  }
  function closeModal() { if (overlay) { overlay.remove(); overlay = null; } }
  document.addEventListener("keydown", (e) => { if (e.key === "Escape") closeModal(); });

  function fmt(n) { return (n ?? 0).toLocaleString("en-US"); }
  function fmtCost(v) { return "$" + (v ?? 0).toFixed(4); }
  async function tryGet(path) { return api.get(path); }

  function toast(msg) {
    const t = document.querySelector(".toast-container");
    const note = msg && msg.message ? msg.message : msg;
    if (!t) return;
    const n = el("div", "toast", String(note));
    t.appendChild(n);
    setTimeout(() => n.remove(), 3500);
  }

  /* ================= Settings shell (tabs) ================= */

  function openSettings() {
    openModal("Settings", (body) => {
      const tabs = el("div", "jv-tabs");
      const usageTab = el("button", "jv-tab active", "Usage & cost");
      const runtimeTab = el("button", "jv-tab", "Sandbox & VMs");
      const appearanceTab = el("button", "jv-tab", "Appearance");
      tabs.appendChild(usageTab);
      tabs.appendChild(runtimeTab);
      tabs.appendChild(appearanceTab);
      body.appendChild(tabs);
      const content = el("div", "jv-settings-content");
      body.appendChild(content);
      const show = (which) => {
        usageTab.classList.toggle("active", which === "usage");
        runtimeTab.classList.toggle("active", which === "runtime");
        appearanceTab.classList.toggle("active", which === "appearance");
        content.innerHTML = "";
        if (which === "usage") renderUsage(content);
        else if (which === "appearance") renderAppearance(content);
        else renderRuntime(content);
      };
      usageTab.addEventListener("click", () => show("usage"));
      runtimeTab.addEventListener("click", () => show("runtime"));
      appearanceTab.addEventListener("click", () => show("appearance"));
      show("usage");
    });
  }
  // app.js opens this from the profile-chip menu.
  window.jevoraOpenSettings = openSettings;

  /* ================= Appearance (theme cards) ================= */

  // Single module-level repaint hook so theme changes made anywhere
  // (sidebar picker, other modal instances) refresh open cards.
  let repaintAppearance = null;
  document.addEventListener("jevora:themechange", () => { if (repaintAppearance) repaintAppearance(); });

  function renderAppearance(container) {
    const themesApi = window.JevoraThemes;
    const themes = themesApi ? themesApi.list : [];

    container.appendChild(el(
      "div", "jv-muted",
      "Pick the IDE look. The theme applies instantly and is remembered across restarts — the palette icon in the sidebar switches it too."
    ));

    const grid = el("div", "jv-theme-grid");

    const paint = () => {
      const cur = themesApi ? themesApi.current() : document.documentElement.getAttribute("data-theme");
      grid.innerHTML = "";
      themes.forEach((t) => {
        const card = el("button", "jv-theme-card" + (t.id === cur ? " active" : ""));
        card.type = "button";

        // Mini IDE mock: sidebar strip + text lines + accent send pill.
        const pv = el("span", "jv-theme-preview");
        pv.style.setProperty("--pv-bg", t.palette.bg);
        pv.style.setProperty("--pv-side", t.palette.side);
        pv.style.setProperty("--pv-accent", t.palette.accent);
        pv.style.setProperty("--pv-text", t.palette.text);
        const side = el("span", "jv-theme-preview-side");
        const main = el("span", "jv-theme-preview-main");
        main.appendChild(el("span", "jv-theme-preview-line"));
        main.appendChild(el("span", "jv-theme-preview-line short"));
        main.appendChild(el("span", "jv-theme-preview-pill"));
        pv.appendChild(side);
        pv.appendChild(main);

        const meta = el("span", "jv-theme-card-meta");
        meta.appendChild(el("span", "jv-theme-card-name", t.label));
        meta.appendChild(el("span", "jv-theme-card-hint", t.hint));

        card.appendChild(pv);
        card.appendChild(meta);
        card.appendChild(el("span", "jv-theme-card-check", "✓"));

        card.addEventListener("click", () => {
          if (!themesApi) return;
          const changed = themesApi.apply(t.id);
          if (changed === t.id) toast(`Theme set to ${t.label}`);
        });

        grid.appendChild(card);
      });
    };

    paint();
    repaintAppearance = paint;
    container.appendChild(grid);
  }

  /* ================= Usage dashboard ================= */

  async function renderUsage(container) {
    container.appendChild(el("div", "jv-muted", "Loading usage…"));
    let daily, byModel;
    try {
      daily = await tryGet("/api/usage?days=14&group_by=day");
      byModel = await tryGet("/api/usage?days=14&group_by=model");
    } catch (e) { container.lastChild.textContent = "Could not load usage: " + e.message; return; }
    container.innerHTML = "";

    const totals = daily.totals || {};
    const row = el("div", "jv-usage-totals");
    row.appendChild(usageStat("Calls", fmt(totals.calls)));
    row.appendChild(usageStat("Tokens", fmt(totals.tokens)));
    row.appendChild(usageStat("Cost (14d)", fmtCost(totals.cost_usd)));
    row.appendChild(usageStat("Errors", fmt((daily.groups || []).reduce((s, g) => s + (g.errors || 0), 0))));
    container.appendChild(row);

    container.appendChild(el("div", "jv-section-title", "Tokens per day (last 14 days)"));
    const chart = el("div", "jv-chart");
    const groups = daily.groups || [];
    const peak = Math.max(1, ...groups.map((g) => (g.prompt_tokens || 0) + (g.completion_tokens || 0)));
    groups.forEach((g) => {
      const col = el("div", "jv-chart-col");
      const tok = (g.prompt_tokens || 0) + (g.completion_tokens || 0);
      const bar = el("div", "jv-chart-bar");
      bar.style.height = Math.max(2, Math.round(tok / peak * 100)) + "px";
      bar.title = `${g.key}: ${fmt(tok)} tokens · ${fmtCost(g.cost_usd)} · ${g.calls} calls`;
      col.appendChild(bar);
      col.appendChild(el("div", "jv-chart-label", String(g.key).slice(5)));
      chart.appendChild(col);
    });
    container.appendChild(chart);

    container.appendChild(el("div", "jv-section-title", "By model"));
    const table = el("table", "jv-table");
    table.innerHTML = "<thead><tr><th>Model</th><th>Calls</th><th>Prompt tok</th>" +
      "<th>Completion tok</th><th>Cost</th><th>Errors</th><th>Avg latency</th></tr></thead>";
    const tbody = el("tbody");
    (byModel.groups || []).forEach((m) => {
      const tr = el("tr");
      [m.key, fmt(m.calls), fmt(m.prompt_tokens), fmt(m.completion_tokens),
       fmtCost(m.cost_usd), fmt(m.errors), Math.round(m.avg_latency_ms || 0) + " ms"]
        .forEach((v) => tr.appendChild(el("td", null, String(v))));
      tbody.appendChild(tr);
    });
    table.appendChild(tbody);
    container.appendChild(table);
    if (!(byModel.groups || []).length) container.appendChild(el("div", "jv-muted", "No model calls in this period."));
  }

  function usageStat(label, value) {
    const s = el("div", "jv-usage-stat");
    s.appendChild(el("div", "jv-usage-value", value));
    s.appendChild(el("div", "jv-usage-label", label));
    return s;
  }

  /* ================= Sandbox & VM runtime (WSL / Docker) ================= */

  async function renderRuntime(container) {
    container.appendChild(el("div", "jv-muted", "Checking your system for WSL and Docker…"));
    let runtime;
    try { runtime = await api.get("/api/system/runtime"); }
    catch (e) { container.lastChild.textContent = "Could not load runtime status: " + e.message; return; }
    container.innerHTML = "";

    container.appendChild(el("div", "jv-muted",
      "Builds, terminal commands and agents run inside a sandbox. Docker gives full isolation; " +
      "without it, commands run on this machine (local mode)."));

    const isWindows = runtime.platform === "win32";
    const docker = runtime.docker || {};
    const wsl = runtime.wsl || {};

    // --- Docker card ---
    const dockerCard = el("div", "jv-card");
    dockerCard.appendChild(el("div", "jv-card-title", "Docker"));
    const dockerState = docker.running ? `Running · ${docker.version || ""}`
      : docker.installed ? "Installed, not running" : "Not installed";
    dockerCard.appendChild(el("div", "jv-muted", dockerState + " — full isolation for agent commands and the terminal."));
    const dockerRow = el("div", "jv-row");
    if (docker.running) {
      dockerRow.appendChild(el("span", "jv-ok-text", "✓ Docker is ready"));
    } else {
      if (docker.installed) {
        const start = el("button", "jv-btn", "Start Docker Desktop");
        start.addEventListener("click", () => runRuntimeAction(container, "docker_start"));
        dockerRow.appendChild(start);
      }
      const download = el("button", "jv-btn jv-btn-secondary", docker.installed ? "Get Docker Desktop" : "Download Docker Desktop");
      download.addEventListener("click", () => { try { window.open(runtime.docs.docker, "_blank", "noopener"); } catch (_) { /* popup blocked */ } });
      dockerRow.appendChild(download);
    }
    const refresh1 = el("button", "jv-btn jv-btn-secondary", "Re-check");
    refresh1.addEventListener("click", () => renderRuntime(container));
    dockerRow.appendChild(refresh1);
    dockerCard.appendChild(dockerRow);
    container.appendChild(dockerCard);

    // --- WSL card (Windows only) ---
    if (isWindows) {
      const wslCard = el("div", "jv-card");
      wslCard.appendChild(el("div", "jv-card-title", "WSL (Windows Subsystem for Linux)"));
      const wslState = wsl.has_distro ? "Available · Linux distro installed"
        : wsl.available ? "Enabled, but no Linux distribution installed" : "Not installed";
      wslCard.appendChild(el("div", "jv-muted", wslState +
        " — Docker Desktop uses the WSL2 backend; some tooling can also run inside WSL directly."));
      if (wsl.detail) wslCard.appendChild(el("div", "jv-muted jv-code", wsl.detail));
      const wslRow = el("div", "jv-row");
      if (!wsl.has_distro) {
        const install = el("button", "jv-btn", wsl.available ? "Install Ubuntu on WSL" : "Enable WSL");
        install.title = "Runs `wsl --install` — Windows may ask for admin permission; a restart can be required.";
        install.addEventListener("click", () => {
          if (!window.confirm("Enable WSL now? This runs `wsl --install`, may ask for admin permission and can require a restart.")) return;
          runRuntimeAction(container, "wsl_install");
        });
        wslRow.appendChild(install);
        const update = el("button", "jv-btn jv-btn-secondary", "Update WSL");
        update.addEventListener("click", () => runRuntimeAction(container, "wsl_update"));
        wslRow.appendChild(update);
      } else {
        wslRow.appendChild(el("span", "jv-ok-text", "✓ WSL is ready"));
      }
      const refresh2 = el("button", "jv-btn jv-btn-secondary", "Re-check");
      refresh2.addEventListener("click", () => renderRuntime(container));
      wslRow.appendChild(refresh2);
      wslCard.appendChild(wslRow);
      container.appendChild(wslCard);
    }

    // --- Current sandbox summary ---
    const sandbox = runtime.sandbox || {};
    const summary = el("div", "jv-card");
    summary.appendChild(el("div", "jv-card-title", "Current sandbox"));
    summary.appendChild(el("div", "jv-muted",
      sandbox.available ? `${sandbox.kind} · image ${sandbox.image || "default"}${sandbox.mode ? ` · mode ${sandbox.mode}` : ""}`
        : (sandbox.reason || "No sandbox available yet — install Docker or WSL above.")));
    container.appendChild(summary);

    const docsRow = el("div", "jv-muted");
    docsRow.textContent = "Downloads open in your browser. After installing, click Re-check.";
    container.appendChild(docsRow);
  }

  async function runRuntimeAction(container, action) {
    try {
      const result = await api.post("/api/system/runtime/enable", { action });
      toast(result.message || (result.ok ? "Done" : "The step did not succeed — see the message."));
      renderRuntime(container);
    } catch (e) { toast("Action failed: " + e.message); }
  }

  /* ================= Agent permissions editor ================= */

  let toolCatalog = null;
  async function getTools() {
    if (toolCatalog) return toolCatalog;
    try { toolCatalog = await api.get("/api/tools"); } catch (_) { toolCatalog = []; }
    return toolCatalog;
  }

  function groupByPermission(tools) {
    const groups = {};
    tools.forEach((t) => {
      const prefix = (t.permission || "other").split(".")[0];
      (groups[prefix] = groups[prefix] || []).push(t);
    });
    return Object.entries(groups).sort((a, b) => a[0].localeCompare(b[0]));
  }

  window.jevoraEditPermissions = async function (agentId, agentName, current) {
    const tools = await getTools();
    const granted = new Set(current || []);
    openModal(`Permissions — ${agentName}`, (body) => {
      body.appendChild(el("div", "jv-muted",
        "Agents only see tools whose permission they hold; subagents inherit the intersection with their parent. " +
        "Grant fs.read / fs.write to let an agent read and create files in the workspace."));
      const grid = el("div", "jv-perm-grid");
      groupByPermission(tools).forEach(([prefix, items]) => {
        const group = el("div", "jv-perm-group");
        group.appendChild(el("div", "jv-perm-group-title", prefix));
        items.forEach((t) => {
          const label = el("label", "jv-perm-item");
          const cb = document.createElement("input");
          cb.type = "checkbox";
          cb.checked = granted.has(t.permission) || granted.has(t.name);
          cb.dataset.permission = t.permission;
          cb.dataset.tool = t.name;
          label.appendChild(cb);
          label.appendChild(el("span", null, t.name));
          label.title = t.description || "";
          group.appendChild(label);
        });
        grid.appendChild(group);
      });
      body.appendChild(grid);
      const save = el("button", "jv-btn", "Save permissions");
      save.style.marginTop = "10px";
      save.addEventListener("click", async () => {
        const checked = [...grid.querySelectorAll("input:checked")];
        // a permission is granted when any of its tools is checked
        const perms = [...new Set(checked.map((c) => c.dataset.permission))];
        try {
          await api.patch(`/api/agents/${agentId}`, { tool_permissions: perms });
          toast("Permissions saved");
          closeModal();
          if (typeof window.loadAgents === "function") window.loadAgents();
        } catch (e) { toast("Save failed: " + e.message); }
      });
      body.appendChild(save);
    });
  };

  /* ================= integration: profile menu + agent list ================= */

  function wire() {
    if (!window.api) return; // app.js must have booted (same tick order)
    api = window.api;
    // The profile menu (app.js) renders a .pm-settings button that calls
    // window.jevoraOpenSettings (exposed above); no interception needed here.

    // Permissions buttons on agent list items (delegated; survives re-renders)
    const agentList = document.getElementById("agentList");
    if (agentList) {
      agentList.addEventListener("click", (e) => {
        const btn = e.target.closest(".jv-perm-edit");
        if (!btn) return;
        const item = btn.closest("[data-agent-id]");
        if (!item) return;
        const id = item.getAttribute("data-agent-id");
        const name = (item.textContent || "").trim().split("\n")[0].slice(0, 40);
        let perms = [];
        try { perms = JSON.parse(item.getAttribute("data-perms") || "[]"); } catch (_) {}
        window.jevoraEditPermissions(id, name, perms);
      });
    }
  }

  if (document.readyState !== "loading") wire();
  else document.addEventListener("DOMContentLoaded", wire);

  /* ================= styles ================= */

  const css = document.createElement("style");
  css.textContent =
    ".jv-modal-wide{width:min(760px,94vw)}" +
    ".jv-tabs{display:flex;gap:6px;margin-bottom:12px}" +
    ".jv-tab{border:1px solid var(--border-card,#e6e6ee);background:var(--bg-surface,#fff);border-radius:999px;padding:6px 14px;" +
    "font:600 12px system-ui,sans-serif;color:var(--text-secondary,#4b5563);cursor:pointer}" +
    ".jv-tab.active{background:var(--accent,#3794FF);border-color:var(--accent,#3794FF);color:var(--text-inverse,#fff)}" +
    ".jv-settings-content{min-height:200px}" +
    ".jv-ok-text{color:var(--success-fg,#047857);font:600 12px system-ui,sans-serif;align-self:center}" +
    ".jv-usage-totals{display:grid;grid-template-columns:repeat(4,1fr);gap:10px;margin-bottom:12px}" +
    ".jv-usage-stat{border:1px solid var(--border-card,#e6e6ee);border-radius:10px;padding:10px;text-align:center}" +
    ".jv-usage-value{font-size:18px;font-weight:700}" +
    ".jv-usage-label{font-size:11px;color:var(--text-muted,#7a7a88);text-transform:uppercase;letter-spacing:.5px}" +
    ".jv-section-title{font-weight:700;font-size:12px;color:var(--text-secondary,#4b5563);text-transform:uppercase;" +
    "letter-spacing:.5px;margin:14px 0 6px}" +
    ".jv-chart{display:flex;align-items:flex-end;gap:6px;height:110px;padding:6px 2px 0;" +
    "border-bottom:1px solid var(--border-card,#e6e6ee)}" +
    ".jv-chart-col{flex:1;display:flex;flex-direction:column;align-items:center;justify-content:flex-end;height:100%}" +
    ".jv-chart-bar{width:70%;background:var(--accent,#3794FF);border-radius:4px 4px 0 0;min-height:2px}" +
    ".jv-chart-label{font-size:9px;color:var(--text-muted,#7a7a88);margin-top:4px;white-space:nowrap}" +
    ".jv-table{width:100%;border-collapse:collapse;font-size:12px;margin-top:4px}" +
    ".jv-table th{text-align:left;padding:6px 8px;color:var(--text-muted,#7a7a88);font-weight:600;border-bottom:1px solid var(--border-card,#e6e6ee)}" +
    ".jv-table td{padding:6px 8px;border-bottom:1px solid var(--border-subtle,#f0f0f5)}" +
    ".jv-perm-grid{display:grid;grid-template-columns:repeat(2,1fr);gap:10px;max-height:48vh;overflow-y:auto}" +
    ".jv-perm-group{border:1px solid var(--border-card,#e6e6ee);border-radius:10px;padding:8px 10px}" +
    ".jv-perm-group-title{font-weight:700;font-size:11px;text-transform:uppercase;color:var(--text-secondary,#4b5563);margin-bottom:4px}" +
    ".jv-perm-item{display:flex;align-items:center;gap:6px;font-size:12px;padding:2px 0;cursor:pointer}" +
    ".pm-settings{display:block;width:100%;text-align:left;margin-bottom:6px}";
  document.head.appendChild(css);
})();
