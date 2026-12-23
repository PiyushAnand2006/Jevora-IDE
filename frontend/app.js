/**
 * Jevora — application logic wired to the local backend.
 *
 * Every surface talks to the FastAPI backend served from the same origin:
 * runs (WebSocket streaming with polling fallback), providers & models, agents,
 * workspace files, sandbox terminal (xterm.js), MCP servers, plugins, history,
 * sandbox VMs, attachments, slash commands and authentication.
 */

document.addEventListener('DOMContentLoaded', () => {
  // =========================================================================
  // 0. Utilities & API client
  // =========================================================================
  const $ = (id) => document.getElementById(id);
  const TERMINAL = ['done', 'failed', 'escalated'];
  const TOKEN_KEY = 'jevora_access_token';

  function escapeHtml(value) {
    const map = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#039;' };
    return String(value ?? '').replace(/[&<>"']/g, (m) => map[m]);
  }

  function showToast(message) {
    const container = $('toastContainer');
    if (!container) return;
    const toast = document.createElement('div');
    toast.className = 'toast';
    toast.textContent = message;
    container.appendChild(toast);
    setTimeout(() => {
      toast.style.opacity = '0';
      toast.style.transform = 'translateY(10px)';
      toast.style.transition = 'all 0.2s ease';
      setTimeout(() => toast.remove(), 200);
    }, 2800);
  }

  function formatTime(iso) {
    if (!iso) return '';
    const date = new Date(iso);
    const now = new Date();
    const sameDay = date.toDateString() === now.toDateString();
    const time = date.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
    return sameDay ? `Today, ${time}` : `${date.toLocaleDateString()} ${time}`;
  }

  /** Compact relative time for sidebar chat rows ("2m", "3h", "5d"…). */
  function relTime(iso) {
    if (!iso) return '';
    const date = new Date(iso);
    if (Number.isNaN(date.getTime())) return '';
    const seconds = Math.round((Date.now() - date.getTime()) / 1000);
    if (seconds < 60) return 'now';
    const minutes = Math.round(seconds / 60);
    if (minutes < 60) return `${minutes}m`;
    const hours = Math.round(minutes / 60);
    if (hours < 24) return `${hours}h`;
    const days = Math.round(hours / 24);
    if (days < 7) return `${days}d`;
    const weeks = Math.round(days / 7);
    if (weeks < 5) return `${weeks}w`;
    return date.toLocaleDateString([], { month: 'short', day: 'numeric' });
  }

  // Category marks so every history surface shows which mode a chat belongs to.
  const MODE_BADGES = {
    chat: { label: 'Chat', cls: 'b-chat' },
    build: { label: 'Build', cls: 'b-build' },
    research: { label: 'Research', cls: 'b-research' },
    analysis: { label: 'Analysis', cls: 'b-analysis' },
    general: { label: 'Research', cls: 'b-research' }, // legacy alias
  };

  function modeBadge(mode) {
    const badge = MODE_BADGES[(mode || 'chat').toLowerCase()] || MODE_BADGES.chat;
    return `<span class="mode-badge ${badge.cls}">${badge.label}</span>`;
  }

  function inlineMarkdown(text) {
    return text
      .replace(/`([^`]+)`/g, '<code>$1</code>')
      .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
      .replace(/(^|[^*])\*([^*\s][^*]*)\*/g, '$1<em>$2</em>')
      .replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>');
  }

  /** Small, safe markdown renderer (input is escaped first). */
  function renderMarkdown(source) {
    const lines = escapeHtml(source || '').split('\n');
    const out = [];
    let language = null;
    let code = [];
    const closeCode = () => {
      out.push(`<div class="answer-code"><div class="code-heading"><span>${language}</span>` +
        `<button type="button" class="message-action-btn" data-copy-code>Copy code</button></div>` +
        `<pre><code>${code.join('\n')}</code></pre></div>`);
      code = [];
      language = null;
    };
    let list = null;
    const closeList = () => { if (list) { out.push(`</${list}>`); list = null; } };
    for (const line of lines) {
      if (line.trim().startsWith('```')) {
        if (language !== null) closeCode();
        else {
          closeList();
          language = line.trim().slice(3).trim().split(/\s+/)[0] || 'Code';
        }
        continue;
      }
      if (language !== null) { code.push(line); continue; }
      const heading = line.match(/^(#{1,3})\s+(.*)$/);
      const bullet = line.match(/^\s*[-*]\s+(.*)$/);
      const numbered = line.match(/^\s*\d+[.)]\s+(.*)$/);
      if (heading) { closeList(); out.push(`<h${heading[1].length + 1}>${inlineMarkdown(heading[2])}</h${heading[1].length + 1}>`); }
      else if (bullet) { if (list !== 'ul') { closeList(); out.push('<ul>'); list = 'ul'; } out.push(`<li>${inlineMarkdown(bullet[1])}</li>`); }
      else if (numbered) { if (list !== 'ol') { closeList(); out.push('<ol>'); list = 'ol'; } out.push(`<li>${inlineMarkdown(numbered[1])}</li>`); }
      else if (/^-{3,}$/.test(line.trim())) { closeList(); out.push('<hr>'); }
      else if (!line.trim()) { closeList(); }
      else { closeList(); out.push(`<p>${inlineMarkdown(line)}</p>`); }
    }
    if (language !== null) closeCode();
    closeList();
    return out.join('');
  }

  class ApiError extends Error {
    constructor(status, detail, body) { super(detail || `HTTP ${status}`); this.status = status; this.body = body || {}; }
  }

  const api = {
    token: localStorage.getItem(TOKEN_KEY),
    setToken(token) {
      this.token = token || null;
      if (token) localStorage.setItem(TOKEN_KEY, token); else localStorage.removeItem(TOKEN_KEY);
    },
    async refresh() {
      // Single-flight: parallel 401s must share one refresh call. Two refreshes
      // presenting the same rotated token look like token theft and would
      // revoke the whole session family.
      if (this._refreshPromise) return this._refreshPromise;
      this._refreshPromise = (async () => {
        try {
          const response = await fetch('/api/auth/refresh', { method: 'POST', credentials: 'same-origin' });
          if (!response.ok) { this.setToken(null); return false; }
          const data = await response.json();
          this.setToken(data.access_token);
          return true;
        } catch (_) { return false; }
      })();
      try {
        return await this._refreshPromise;
      } finally {
        this._refreshPromise = null;
      }
    },
    async request(method, path, body, options = {}) {
      const headers = {};
      if (this.token) headers.Authorization = `Bearer ${this.token}`;
      let payload = body;
      if (body !== undefined && !(body instanceof FormData)) {
        headers['Content-Type'] = 'application/json';
        payload = JSON.stringify(body);
      }
      const response = await fetch(path, { method, headers, body: payload, credentials: 'same-origin' });
      // Self-heal an expired access token on any endpoint except the refresh
      // call itself (retrying /me here is what restores the session on restart).
      if (response.status === 401 && !options.retried && !path.startsWith('/api/auth/refresh')) {
        const refreshed = await this.refresh();
        if (!refreshed) this.setToken(null);
        if (refreshed || this.token === null) return this.request(method, path, body, { ...options, retried: true });
      }
      const text = await response.text();
      let data = null;
      try { data = text ? JSON.parse(text) : null; } catch (_) { data = text; }
      if (!response.ok) {
        if (response.status === 401 && data && data.code === 'auth_required') window.location.href = 'auth.html';
        throw new ApiError(response.status, data && data.detail ? data.detail : `HTTP ${response.status}`, data);
      }
      return data;
    },
    get(path) { return this.request('GET', path); },
    post(path, body) { return this.request('POST', path, body ?? {}); },
    put(path, body) { return this.request('PUT', path, body ?? {}); },
    patch(path, body) { return this.request('PATCH', path, body ?? {}); },
    del(path) { return this.request('DELETE', path); },
  };
  // panels.js / settings.js load after app.js and reuse this client (they were
  // dead code before it was exposed on window).
  window.api = api;
  window.jevoraToast = showToast;

  function wsUrl(path, params = {}) {
    const url = new URL(path, window.location.href);
    url.protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    Object.entries(params).forEach(([k, v]) => { if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, v); });
    if (api.token) url.searchParams.set('token', api.token);
    return url.toString();
  }

  // =========================================================================
  // 1. DOM references & state
  // =========================================================================
  const modeDropdownBtn = $('modeDropdownBtn');
  const modeDropdownMenu = $('modeDropdownMenu');
  const modeDropdownLabel = $('modeDropdownLabel');
  const modeDropdownItems = document.querySelectorAll('.mode-dropdown-item');
  const attachToggleBtn = $('attachToggleBtn');
  const attachMenu = $('attachMenu');
  const agentInput = $('agentInput');
  const sendBtn = $('sendBtn');
  const streamContainer = $('streamContainer');
  const activeAttachmentsContainer = $('activeAttachments');
  const chatStageWrapper = $('chatStageWrapper');
  const greetingHeading = $('greetingHeading');
  const greetingSubtitle = $('greetingSubtitle');
  const panelScrollArea = $('panelScrollArea');
  const sidebarToggleBtn = $('sidebarToggleBtn');
  const sidebarColumn = document.querySelector('.sidebar-column');
  const toolRows = document.querySelectorAll('.tool-row');
  const drawerOverlay = $('drawerOverlay');
  const toolDrawer = $('toolDrawer');
  const drawerTitle = $('drawerTitle');
  const drawerBody = $('drawerBody');
  const drawerCloseBtn = $('drawerCloseBtn');
  const commandPopover = $('commandPopover');
  const webSearchToggleBtn = $('webSearchToggleBtn');

  let currentMode = 'chat';
  let activeTab = 'build';
  let activeAttachments = []; // { id, filename, kind, uploading }
  let webSearchEnabled = false;
  let webSearchStatus = { available: false, mode: 'none', reason: 'Select a configured model first.' };
  let isSidebarOpen = false; // Context & Tools panel hidden until the toolbar button opens it
  let conversationId = null;
  let conversationProjectId = null;

  function currentWorkspaceId() {
    return conversationId ? conversationProjectId : getActiveProject()?.id || null;
  }
  window.jevoraWorkspaceId = currentWorkspaceId;

  function workspaceQuery(workspaceId, separator = "?") {
    return workspaceId ? `${separator}workspace=${encodeURIComponent(workspaceId)}` : "";
  }
  let selectedAgent = null; // { id, name }
  let engineName = 'Decision';
  let features = {};
  let currentUser = null;
  let currentDrawer = null;
  let drawerRevision = 0;
  let drawerCleanup = null;
  let sessionRevision = 0;
  let conversationLoading = false;
  let runStarting = false;
  let activeConversationTitle = '';
  const activeRunViews = new Set();

  const MODE_COPY = {
    chat: {
      title: 'What are we working on?',
      subtitle: 'Ask about your code, or choose a task to start a draft.',
      placeholder: 'Ask a question, @ mention a file, or type / for commands…',
    },
    build: {
      title: 'What should we build?',
      subtitle: 'Plan, edit, test, and ship changes in your workspace.',
      placeholder: 'Describe what you want to build…',
    },
    research: {
      title: 'What should we research?',
      subtitle: 'Gather sources from the web, files, and your workspace into a cited report.',
      placeholder: 'Research a topic or question…',
    },
    analysis: {
      title: 'What should we analyze?',
      subtitle: 'Inspect your workspace or uploaded data for structure, risks, and insights.',
      placeholder: 'Describe the analysis you need…',
    },
  };

  // localStorage already scopes by origin; additionally isolate accounts and workspaces.
  function conversationStorageKey() {
    return `jevora_active_conversation:${currentUser?.id || 'local'}:${window.location.pathname}`;
  }

  function providerStorageKey() {
    // Local mode keeps the legacy preview key; authenticated users get an
    // account-specific browser cache so one user's providers never appear for another.
    return currentUser && !currentUser.is_local ? `jevora_providers:${currentUser.id}` : 'jevora_providers';
  }

  function webSearchStorageKey() {
    return `jevora_web_search:${currentUser?.id || 'local'}`;
  }

  function renderWebSearchState() {
    if (!webSearchToggleBtn) return;
    const available = Boolean(webSearchStatus.available);
    webSearchToggleBtn.classList.toggle('active', webSearchEnabled);
    webSearchToggleBtn.classList.toggle('unavailable', !available);
    webSearchToggleBtn.setAttribute('aria-pressed', String(webSearchEnabled));
    webSearchToggleBtn.title = !available ? (webSearchStatus.reason || 'Web search is unavailable for this model')
      : (webSearchEnabled ? 'Web search on' : 'Search the web');
    webSearchToggleBtn.setAttribute('aria-label', webSearchToggleBtn.title);
  }

  function setWebSearchEnabled(enabled) {
    webSearchEnabled = Boolean(enabled);
    try {
      if (webSearchEnabled) localStorage.setItem(webSearchStorageKey(), '1');
      else localStorage.removeItem(webSearchStorageKey());
    } catch (_) { /* Private browsing can disable persistence. */ }
    renderWebSearchState();
  }

  function applyModeSurface() {
    const copy = MODE_COPY[currentMode] || MODE_COPY.chat;
    modeDropdownItems.forEach((item) => {
      const selected = item.dataset.mode === currentMode;
      item.classList.toggle('active', selected);
      item.setAttribute('aria-selected', String(selected));
    });
    if (modeDropdownLabel) modeDropdownLabel.textContent = currentMode.charAt(0).toUpperCase() + currentMode.slice(1);
    if (greetingHeading) greetingHeading.textContent = copy.title;
    if (greetingSubtitle) greetingSubtitle.textContent = copy.subtitle;
    if (agentInput && !conversationLoading && !runStarting) {
      agentInput.placeholder = selectedAgent && activeTab === 'build' ? `Message ${selectedAgent.name}...` : copy.placeholder;
    }
  }

  function setConversationId(id) {
    conversationId = id || null;
    if (!conversationId) conversationProjectId = null;
    try {
      if (conversationId) localStorage.setItem(conversationStorageKey(), conversationId);
      else localStorage.removeItem(conversationStorageKey());
    } catch (_) { /* Private browsing can disable persistence. */ }
    applyModelFor(conversationId); // switch the composer to this chat's model
  }

  // ZCode-style composer: while a run streams, the send button becomes Stop.
  const SEND_ICON = sendBtn.innerHTML;
  const STOP_ICON = '<svg width="12" height="12" viewBox="0 0 24 24" fill="currentColor"><rect x="6" y="6" width="12" height="12" rx="2.5"/></svg>';

  function updateConversationComposer() {
    const activeViews = [...activeRunViews].filter((view) => !view.finished);
    const busy = conversationLoading || runStarting || activeViews.length > 0;
    const stopping = !conversationLoading && !runStarting && activeViews.length > 0;
    sendBtn.classList.toggle('stop-btn', stopping);
    sendBtn.innerHTML = stopping ? STOP_ICON : SEND_ICON;
    sendBtn.title = stopping ? 'Stop generating' : busy ? 'Please wait…' : 'Send (Enter)';
    sendBtn.setAttribute('aria-label', sendBtn.title);
    if (modeDropdownBtn) modeDropdownBtn.disabled = busy;
    updateWorkspaceLabel();
    sendBtn.disabled = busy && !stopping;
    agentInput.disabled = conversationLoading;
    agentInput.placeholder = conversationLoading ? 'Loading conversation…' : busy ? 'Draft a follow-up while the agent works…'
      : activeTab === 'agent' ? 'Describe the agent you want to create…'
      : conversationId ? 'Continue this conversation…' : (MODE_COPY[currentMode] || MODE_COPY.chat).placeholder;
    const context = $('conversationContext');
    if (context) context.hidden = !conversationId;
    if ($('conversationTitle')) $('conversationTitle').textContent = activeConversationTitle || 'Conversation';
    if ($('conversationHint')) $('conversationHint').textContent = busy ? 'An agent is working on this conversation.' : 'Your conversation is ready to continue.';
    document.querySelectorAll('[data-conversation-id]').forEach((row) => {
      const selected = row.dataset.conversationId === conversationId;
      row.classList.toggle('selected', selected);
      row.setAttribute('aria-current', selected ? 'true' : 'false');
    });
  }

  // ---- Conversation actions (driven by the ⋯ menu on each sidebar row) ----

  function conversationBusy() {
    return conversationLoading || runStarting || [...activeRunViews].some((view) => !view.finished);
  }

  async function renameConversationById(id, currentTitle) {
    if (conversationBusy()) { showToast('The agent is working — try again when it finishes'); return; }
    const next = await askText('Conversation name', (id === conversationId ? activeConversationTitle : currentTitle) || 'Conversation');
    if (next === null) return;
    const title = next.trim();
    if (!title) { showToast('Conversation name cannot be empty'); return; }
    try {
      const updated = await api.patch(`/api/conversations/${encodeURIComponent(id)}`, { title });
      if (id === conversationId) {
        activeConversationTitle = updated.title || title;
        updateConversationComposer();
      }
      refreshConversationLists();
    } catch (error) { showToast(`Rename failed: ${error.message}`); }
  }

  async function branchConversationById(id) {
    if (conversationBusy()) { showToast('The agent is working — try again when it finishes'); return; }
    try {
      const branch = await api.post(`/api/conversations/${encodeURIComponent(id)}/branch`, {});
      showToast('Conversation branch created');
      await openConversation(branch.id);
      refreshConversationLists();
    } catch (error) { showToast(`Branch failed: ${error.message}`); }
  }

  async function deleteConversationById(id) {
    // Deleting is cleanup, not an agent action: always allowed, even while a
    // run is active — the backend cancels the conversation's runs first, and
    // resetConversation below disposes any live run views.
    if (!window.confirm('Delete this conversation and its saved runs? Active runs will be stopped.')) return;
    try {
      await api.del(`/api/conversations/${encodeURIComponent(id)}`);
      if (id === conversationId) resetConversation('Conversation deleted');
      else showToast('Conversation deleted');
      refreshConversationLists();
    } catch (error) { showToast(`Delete failed: ${error.message}`); }
  }

  // Modal picker: choose the target project for a chat. Resolves the project
  // id, null for "standalone", or undefined when cancelled.
  function pickProject(currentProjectId) {
    return new Promise((resolve) => {
      const overlay = document.createElement('div');
      overlay.className = 'asktext-overlay';
      const options = [{ id: null, name: 'No project (standalone)' }]
        .concat(projectsCache.map((p) => ({ id: p.id, name: p.name, path: p.root_path })));
      overlay.innerHTML = `
        <div class="asktext-box movechat-box">
          <div class="asktext-label">Move chat to…</div>
          <div class="movechat-list"></div>
          <div class="asktext-actions"><button class="asktext-cancel" type="button">Cancel</button></div>
        </div>`;
      const list = overlay.querySelector('.movechat-list');
      const cleanup = () => { document.removeEventListener('keydown', onKey); overlay.remove(); };
      const onKey = (e) => { if (e.key === 'Escape') { cleanup(); resolve(undefined); } };
      document.addEventListener('keydown', onKey);
      overlay.addEventListener('click', (e) => { if (e.target === overlay) { cleanup(); resolve(undefined); } });
      overlay.querySelector('.asktext-cancel').addEventListener('click', () => { cleanup(); resolve(undefined); });
      options.forEach((opt) => {
        const item = document.createElement('button');
        item.type = 'button';
        item.className = 'movechat-item' + (opt.id === currentProjectId ? ' current' : '');
        item.innerHTML = `<span class="movechat-name"></span>${opt.id === currentProjectId ? '<span class="movechat-current">current</span>' : ''}`;
        item.querySelector('.movechat-name').textContent = opt.name;
        if (opt.path) item.title = opt.path;
        item.addEventListener('click', () => { cleanup(); resolve(opt.id); });
        list.appendChild(item);
      });
      document.body.appendChild(overlay);
    });
  }

  async function moveConversationById(id) {
    if (conversationBusy()) { showToast('The agent is working — try again when it finishes'); return; }
    await loadProjects();
    const current = lastSidebarConversations.find((c) => c.id === id);
    const target = await pickProject(current?.project_id || null);
    if (target === undefined) return; // cancelled
    if (target === (current?.project_id || null)) { showToast('Chat is already there'); return; }
    try {
      await api.patch(`/api/conversations/${encodeURIComponent(id)}`,
        { project_id: target, detach_project: !target });
      if (id === conversationId) conversationProjectId = target;
      showToast(target ? 'Chat moved into the project' : 'Chat removed from its project — now standalone');
      refreshConversationLists();
    } catch (error) { showToast(`Move failed: ${error.message}`); }
  }

  function beginConversationSession(clearStored = true) {
    returnToConversation();
    sessionRevision += 1;
    activeRunViews.forEach((view) => view.dispose());
    activeRunViews.clear();
    runStarting = false;
    conversationLoading = false;
    conversationId = null;
    activeConversationTitle = '';
    if (clearStored) setConversationId(null);
    activeAttachments = [];
    renderAttachments();
    updateConversationComposer();
    return sessionRevision;
  }

  // =========================================================================
  // 2. Auth: profile, sign in / out
  // =========================================================================
  const signInBtn = $('signInBtn');
  const signInWrap = document.querySelector('.sidebar-signin-wrap');
  const profileChip = $('profileChip');
  const profileAvatar = $('profileAvatar');

  if (signInBtn) signInBtn.addEventListener('click', () => { window.location.href = 'auth.html'; });

  function initials(user) {
    const source = (user.name || user.email || 'J').trim();
    return source.split(/\s+/).map((p) => p[0]).join('').slice(0, 2).toUpperCase();
  }

  async function signOut() {
    try { await api.post('/api/auth/logout'); } catch (_) { /* already signed out */ }
    api.setToken(null);
    window.location.href = 'auth.html';
  }

  function renderProfile() {
    if (!currentUser) {
      if (profileChip) profileChip.hidden = true;
      return;
    }
    // The chip stays visible in local mode too: its menu hosts Settings (usage,
    // sandbox runtime) even before the user signs in.
    if (profileChip && profileAvatar) {
      profileChip.hidden = false;
      profileAvatar.textContent = currentUser.is_local ? 'J' : initials(currentUser);
      profileChip.title = currentUser.is_local ? 'Local workspace — not signed in'
        : `${currentUser.name || ''} ${currentUser.email ? `<${currentUser.email}>` : ''}`.trim();
    }
    if (currentUser.is_local) {
      if (signInWrap) signInWrap.innerHTML = `
        <div class="sidebar-user">
          <span class="su-avatar">J</span>
          <div class="su-text"><div class="su-name">Local workspace</div>
          <div class="su-email">Not signed in</div></div>
          <button class="su-signout" type="button" id="localSignInBtn">Sign in</button>
        </div>`;
      $('localSignInBtn')?.addEventListener('click', () => { window.location.href = 'auth.html'; });
      return;
    }
    if (signInWrap) {
      signInWrap.innerHTML = `
        <div class="sidebar-user">
          <span class="su-avatar">${escapeHtml(initials(currentUser))}</span>
          <div class="su-text"><div class="su-name">${escapeHtml(currentUser.name || 'Signed in')}</div>
          <div class="su-email">${escapeHtml(currentUser.email || '')}</div></div>
          <button class="su-signout" type="button" id="signOutBtn">Sign out</button>
        </div>`;
      $('signOutBtn').addEventListener('click', signOut);
    }
  }

  if (profileChip) {
    profileChip.addEventListener('click', (e) => {
      e.stopPropagation();
      const existing = document.querySelector('.profile-menu');
      if (existing) { existing.remove(); return; }
      const rect = profileChip.getBoundingClientRect();
      const menu = document.createElement('div');
      menu.className = 'profile-menu';
      menu.style.top = `${rect.bottom + 8}px`;
      menu.style.right = `${window.innerWidth - rect.right}px`;
      menu.innerHTML = `<div class="pm-name">${escapeHtml(currentUser?.is_local ? 'Local workspace' : currentUser?.name || '')}</div>
        <div class="pm-email">${escapeHtml(currentUser?.is_local ? 'Not signed in' : currentUser?.email || '')}</div>
        <button class="chip-btn pm-settings" type="button">Settings &amp; usage</button>
        <button class="chip-btn" type="button">${currentUser?.is_local ? 'Sign in' : 'Sign out'}</button>`;
      menu.querySelector('.pm-settings').addEventListener('click', (ev) => {
        ev.stopPropagation();
        menu.remove();
        window.jevoraOpenSettings?.();
      });
      const actionBtn = [...menu.querySelectorAll('button')].find((b) => !b.classList.contains('pm-settings'));
      actionBtn.addEventListener('click', currentUser?.is_local
        ? () => { window.location.href = 'auth.html'; } : signOut);
      document.body.appendChild(menu);
      setTimeout(() => document.addEventListener('click', () => menu.remove(), { once: true }), 0);
    });
  }

  // =========================================================================
  // 3. Sidebar, tabs, mode dropdown
  // =========================================================================
  function setSidebarOpen(open) {
    isSidebarOpen = open;
    sidebarColumn?.classList.toggle('collapsed', !open);
    sidebarToggleBtn?.classList.toggle('active', open);
    sidebarToggleBtn?.setAttribute('aria-expanded', String(open));
  }
  setSidebarOpen(isSidebarOpen);
  sidebarToggleBtn?.addEventListener('click', () => setSidebarOpen(!isSidebarOpen));

  // Mobile: the left sidebar slides in over the content (hamburger toggle).
  const mobileNavBtn = $('mobileNavBtn');
  mobileNavBtn?.addEventListener('click', (e) => {
    e.stopPropagation();
    document.body.classList.toggle('mobile-nav-open');
  });
  document.querySelector('.left-sidebar')?.addEventListener('click', (e) => {
    if (e.target.closest('.conversation-row, .left-nav-item')) document.body.classList.remove('mobile-nav-open');
  });
  document.addEventListener('click', (e) => {
    if (!document.body.classList.contains('mobile-nav-open')) return;
    if (e.target.closest('.left-sidebar') || e.target.closest('#mobileNavBtn')) return;
    document.body.classList.remove('mobile-nav-open');
  });

  const leftTabs = document.querySelectorAll('.left-tab');
  const leftTabBuild = $('leftTabBuild');
  const leftTabAgent = $('leftTabAgent');
  const createAgentBtn = $('createAgentBtn');
  const modeDropdownWrapperEl = $('modeDropdownWrapper');

  function returnToConversation() {
    if ($('editorWorkspace')?.hidden === false) $('editorToggleBtn')?.click();
  }

  leftTabs.forEach((tab) => {
    tab.addEventListener('click', () => {
      if (conversationBusy()) { showToast('Wait for the current task to finish'); return; }
      returnToConversation();
      leftTabs.forEach((t) => t.classList.remove('active'));
      tab.classList.add('active');
      activeTab = tab.dataset.leftTab;
      if ($('quickChipsRow')) $('quickChipsRow').hidden = activeTab === 'agent';
      renderAttachments();
      if (activeTab === 'build') {
        leftTabBuild.classList.add('active');
        leftTabAgent.classList.remove('active');
        if (modeDropdownWrapperEl) modeDropdownWrapperEl.style.display = '';
        applyModeSurface();
      } else {
        leftTabAgent.classList.add('active');
        leftTabBuild.classList.remove('active');
        if (modeDropdownWrapperEl) modeDropdownWrapperEl.style.display = 'none';
        modeDropdownMenu?.classList.remove('open');
        modeDropdownBtn?.classList.remove('open');
        if (greetingHeading) greetingHeading.textContent = 'Create a custom agent';
        if (greetingSubtitle) greetingSubtitle.textContent = 'Describe its role, the tools it needs, and how it should verify its work.';
        if (agentInput) agentInput.placeholder = 'Describe the agent you want to create...';
        loadAgents();
      }
    });
  });

  function resetConversation(message) {
    beginConversationSession();
    applyModelFor(null); // a fresh task starts with the latest default model
    chatStageWrapper?.classList.remove('chat-active');
    if (streamContainer) { streamContainer.innerHTML = ''; streamContainer.style.display = 'none'; }
    if (agentInput) { agentInput.value = ''; agentInput.style.height = 'auto'; agentInput.focus(); }
    closeDrawer();
    if (message) showToast(message);
  }

  document.querySelector('.left-nav-highlight')?.addEventListener('click', () => resetConversation('Started new task'));

  createAgentBtn?.addEventListener('click', () => {
    document.querySelector('.left-tab[data-left-tab="agent"]')?.click();
    agentInput?.focus();
  });

  function closeModeMenu() {
    modeDropdownMenu?.classList.remove('open');
    modeDropdownBtn?.classList.remove('open');
    modeDropdownBtn?.setAttribute('aria-expanded', 'false');
  }

  if (modeDropdownBtn && modeDropdownMenu) {
    modeDropdownWrapperEl?.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        closeModeMenu();
        modeDropdownBtn.focus();
      }
      if (!['ArrowUp', 'ArrowDown'].includes(e.key)) return;
      e.preventDefault();
      const items = [...modeDropdownItems];
      const index = items.indexOf(e.target);
      if (!modeDropdownMenu.classList.contains('open')) modeDropdownBtn.click();
      const next = index < 0 ? items.find((item) => item.classList.contains('active'))
        : items[(index + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length];
      next?.focus();
    });
    modeDropdownBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      const isOpen = modeDropdownMenu.classList.toggle('open');
      modeDropdownBtn.classList.toggle('open', isOpen);
      modeDropdownBtn.setAttribute('aria-expanded', String(isOpen));
      attachMenu?.classList.remove('open');
    });
    modeDropdownItems.forEach((item) => {
      item.addEventListener('click', (e) => {
        e.stopPropagation();
        if (conversationBusy()) return;
        const selectedMode = item.dataset.mode;
        if (selectedMode !== currentMode && conversationId) {
          if (activeAttachments.some((a) => a.uploading)) { showToast('Wait for uploads to finish'); return; }
          const draft = agentInput.value;
          const files = activeAttachments;
          const project = projectsCache.find((p) => p.id === conversationProjectId);
          if (conversationProjectId && !project) { showToast('Open the project before switching modes'); return; }
          if (conversationProjectId !== (getActiveProject()?.id || null)) setActiveProject(project);
          resetConversation('Started a new conversation in this mode');
          activeAttachments = files;
          renderAttachments();
          agentInput.value = draft;
          agentInput.dispatchEvent(new Event('input'));
        }
        currentMode = selectedMode;
        closeModeMenu();
        returnToConversation();
        agentInput.focus();
        applyModeSurface();
      });
    });
  }

  // =========================================================================
  // 4. Attach menu: files, photos, web search flag, slash commands
  // =========================================================================
  attachToggleBtn?.addEventListener('click', (e) => {
    e.stopPropagation();
    attachMenu.classList.toggle('open');
    closeModeMenu();
    if (commandPopover) commandPopover.hidden = true;
    hideMentionPopover();
  });

  document.addEventListener('click', (e) => {
    if (modeDropdownMenu && !modeDropdownMenu.contains(e.target) && !modeDropdownBtn?.contains(e.target)) {
      closeModeMenu();
    }
    if (attachMenu && !attachMenu.contains(e.target) && !attachToggleBtn?.contains(e.target)) attachMenu.classList.remove('open');
    if (commandPopover && !commandPopover.hidden && !commandPopover.contains(e.target)) commandPopover.hidden = true;
    if (mentionPopover && !mentionPopover.hidden && !mentionPopover.contains(e.target) && e.target !== agentInput) hideMentionPopover();
  });

  function pickFiles(accept, multiple) {
    const input = document.createElement('input');
    input.type = 'file';
    input.multiple = multiple;
    if (accept) input.accept = accept;
    input.onchange = (ev) => { if (ev.target.files?.length) uploadFiles(Array.from(ev.target.files)); };
    input.click();
  }

  async function uploadFiles(files) {
    const revision = sessionRevision;
    const placeholders = files.map((f) => ({ id: null, filename: f.name, kind: f.type.startsWith('image/') ? 'image' : 'file', uploading: true }));
    activeAttachments.push(...placeholders);
    renderAttachments();
    const form = new FormData();
    files.forEach((f) => form.append('files', f));
    try {
      const result = await api.request('POST', '/api/attachments', form);
      if (revision !== sessionRevision) return;
      activeAttachments = activeAttachments.filter((a) => !placeholders.includes(a));
      result.attachments.forEach((att) => activeAttachments.push({ id: att.id, filename: att.filename, kind: att.kind }));
      showToast(`Attached ${result.attachments.map((a) => a.filename).join(', ')}`);
    } catch (error) {
      if (revision !== sessionRevision) return;
      activeAttachments = activeAttachments.filter((a) => !placeholders.includes(a));
      showToast(`Upload failed: ${error.message}`);
    }
    renderAttachments();
  }

  attachMenu?.querySelectorAll('.attach-menu-item').forEach((item) => {
    item.addEventListener('click', () => {
      const action = item.dataset.action;
      attachMenu.classList.remove('open');
      if (action === 'files') pickFiles('', true);
      else if (action === 'photos') pickFiles('image/*', true);
      else if (action === 'commands') openCommandPopover();
      else if (action === 'websearch') {
        if (!webSearchStatus.available) {
          showToast(webSearchStatus.reason || 'Web search is unavailable for the selected model');
          return;
        }
        setWebSearchEnabled(!webSearchEnabled);
        showToast(webSearchEnabled ? 'Web search enabled for Chat' : 'Web search disabled');
      }
    });
  });

  webSearchToggleBtn?.addEventListener('click', () => {
    if (!webSearchStatus.available) {
      showToast(webSearchStatus.reason || 'Web search is unavailable for the selected model');
      return;
    }
    setWebSearchEnabled(!webSearchEnabled);
    showToast(webSearchEnabled ? 'Web search enabled for Chat' : 'Web search disabled');
  });

  let commandsCache = null;
  async function openCommandPopover() {
    if (!commandPopover) return;
    try { commandsCache = commandsCache || await api.get('/api/commands'); } catch (error) { showToast(error.message); return; }
    commandPopover.innerHTML = commandsCache.map((c) => `
      <button type="button" data-name="${escapeHtml(c.name)}"><span class="cp-name">${escapeHtml(c.name)} <span style="font-weight:400;color:var(--text-muted)">${escapeHtml(c.args_hint || '')}</span></span>
      <span class="cp-desc">${escapeHtml(c.description)}</span></button>`).join('') || '<div class="drawer-muted" style="padding:8px">No commands available</div>';
    commandPopover.querySelectorAll('button').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        agentInput.value = `${btn.dataset.name} ${agentInput.value.replace(/^\/\S+\s*/, '')}`;
        commandPopover.hidden = true;
        agentInput.focus();
      });
    });
    commandPopover.hidden = false;
  }

  // ---- @-file mentions (Codex-style): type @ to reference workspace files ---
  const mentionPopover = $('mentionPopover');
  const mentionState = { files: null, items: [], index: 0, start: -1, query: '' };
  let mentionFilesTimer = null;

  function flattenTree(node, out) {
    if (node.type === 'file') { out.push(node.path); return; }
    for (const child of (node.children || [])) flattenTree(child, out);
  }

  async function loadMentionFiles() {
    try {
      const ws = currentWorkspaceId();
      const tree = await api.get(`/api/workspace/tree?depth=8&limit=2000${workspaceQuery(ws, '&')}`);
      if (ws !== currentWorkspaceId()) return [];
      mentionState.workspace = ws;
      const paths = [];
      flattenTree(tree, paths);
      mentionState.files = paths.slice(0, 1200);
    } catch (_) { mentionState.files = []; }
    return mentionState.files;
  }

  function mentionQueryAt(text, caret) {
    const before = text.slice(0, caret);
    const match = before.match(/(?:^|\s)@([^\s@]*)$/);
    return match ? { start: caret - match[1].length - 1, query: match[1] } : null;
  }

  function renderMentionItems() {
    const q = mentionState.query.toLowerCase();
    let items = (mentionState.files || []).filter((p) => p.toLowerCase().includes(q));
    items.sort((a, b) => {
      const ab = a.split('/').pop().toLowerCase();
      const bb = b.split('/').pop().toLowerCase();
      return (ab.startsWith(q) ? 0 : 1) - (bb.startsWith(q) ? 0 : 1) || ab.localeCompare(bb);
    });
    items = items.slice(0, 10);
    mentionState.items = items;
    mentionState.index = Math.max(0, Math.min(mentionState.index, items.length - 1));
    mentionPopover.innerHTML = items.length
      ? items.map((p, i) => `<button type="button" data-path="${escapeHtml(p)}" class="${i === mentionState.index ? 'active' : ''}"><span class="mp-name">${escapeHtml(p.split('/').pop())}</span><span class="mp-path">${escapeHtml(p)}</span></button>`).join('')
      : '<div class="mp-empty">No matching files</div>';
    mentionPopover.hidden = false;
    mentionPopover.querySelectorAll('button[data-path]').forEach((btn, i) => {
      btn.addEventListener('mousedown', (e) => { e.preventDefault(); applyMention(i); });
    });
  }

  function applyMention(index) {
    const path = mentionState.items[index];
    if (!path) return;
    const start = mentionState.start;
    const end = start + 1 + mentionState.query.length;
    const before = agentInput.value.slice(0, start);
    const after = agentInput.value.slice(end);
    agentInput.value = `${before}@${path} ${after.replace(/^\s+/, '')}`;
    hideMentionPopover();
    const caret = before.length + path.length + 2;
    agentInput.setSelectionRange(caret, caret);
    agentInput.focus();
  }

  function hideMentionPopover() { mentionPopover.hidden = true; mentionState.index = 0; }

  function updateMentionPopover() {
    if (!mentionPopover) return;
    const hit = mentionQueryAt(agentInput.value, agentInput.selectionStart ?? 0);
    if (!hit) { hideMentionPopover(); return; }
    mentionState.start = hit.start;
    mentionState.query = hit.query;
    if (mentionState.files === null || mentionState.workspace !== currentWorkspaceId()) {
      mentionPopover.hidden = false;
      mentionPopover.innerHTML = '<div class="mp-empty">Loading files…</div>';
      clearTimeout(mentionFilesTimer);
      mentionFilesTimer = setTimeout(async () => {
        await loadMentionFiles();
        if (!mentionPopover.hidden) renderMentionItems();
      }, 150);
    } else {
      renderMentionItems();
    }
  }

  /** Electron has no window.prompt — an in-page dialog keeps these flows working. */
  function askText(label, placeholder = '') {
    return new Promise((resolve) => {
      const overlay = document.createElement('div');
      overlay.className = 'asktext-overlay';
      overlay.innerHTML = `
        <div class="asktext-box">
          <div class="asktext-label"></div>
          <input class="asktext-input" type="text" autocomplete="off" />
          <div class="asktext-actions">
            <button class="asktext-cancel" type="button">Cancel</button>
            <button class="asktext-ok primary" type="button">OK</button>
          </div>
        </div>`;
      overlay.querySelector('.asktext-label').textContent = label;
      const input = overlay.querySelector('.asktext-input');
      input.placeholder = placeholder;
      const done = (value) => { overlay.remove(); resolve(value); };
      overlay.querySelector('.asktext-ok').addEventListener('click', () => done(input.value.trim()));
      overlay.querySelector('.asktext-cancel').addEventListener('click', () => done(null));
      overlay.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') done(input.value.trim());
        if (e.key === 'Escape') done(null);
      });
      document.body.appendChild(overlay);
      input.focus();
    });
  }

  /** Confirm works in Electron, but keep a single helper for consistency. */
  function askConfirm(message) { return window.confirm(message); }

  /** Open an existing folder as a project — native picker in the desktop shell. */
  async function pickFolderPath() {
    if (window.jevora?.chooseFolder) return window.jevora.chooseFolder();
    return askText('Folder path to open as a project', 'C:\\path\\to\\project');
  }

  /** Extract @-tokens from the message text; the backend inlines their contents. */
  function extractMentions(text) {
    const out = new Set();
    for (const match of text.matchAll(/(?:^|\s)@([^\s@]+)/g)) {
      const path = match[1].replace(/[.,;:)\]]+$/, '');
      if (path) out.add(path);
    }
    return [...out].slice(0, 10);
  }

  function renderAttachments() {
    activeAttachmentsContainer.innerHTML = '';
    if (selectedAgent && activeTab === 'build') {
      const tag = document.createElement('span');
      tag.className = 'attachment-tag selected-agent-tag';
      tag.innerHTML = `Agent: ${escapeHtml(selectedAgent.name)} <span class="attachment-remove">&times;</span>`;
      tag.querySelector('.attachment-remove').addEventListener('click', (e) => { e.stopPropagation(); selectAgent(null); });
      activeAttachmentsContainer.appendChild(tag);
    }
    activeAttachments.forEach((att, index) => {
      const tag = document.createElement('span');
      tag.className = 'attachment-tag';
      const icon = att.kind === 'image' ? '🖼️' : '📄';
      tag.innerHTML = `${icon} ${escapeHtml(att.filename)}${att.uploading ? ' …' : ''} <span class="attachment-remove" data-index="${index}">&times;</span>`;
      tag.querySelector('.attachment-remove').addEventListener('click', (e) => {
        e.stopPropagation();
        activeAttachments.splice(index, 1);
        renderAttachments();
      });
      activeAttachmentsContainer.appendChild(tag);
    });
  }

  // =========================================================================
  // 5. Sending messages & live run rendering
  // =========================================================================
  function scrollMessagesToBottom() {
    if (panelScrollArea) requestAnimationFrame(() => { panelScrollArea.scrollTop = panelScrollArea.scrollHeight; });
  }

  function ensureChatStage() {
    chatStageWrapper?.classList.add('chat-active');
    if (streamContainer) streamContainer.style.display = 'flex';
  }

  function appendUserBubble(text, attachments, { messageId = null } = {}) {
    ensureChatStage();
    const bubble = document.createElement('div');
    bubble.className = 'message-bubble user';
    const attachmentMarkup = attachments.length
      ? `<div style="font-size:12px;opacity:0.9;margin-bottom:4px;">Attachments: ${attachments.map((a) => escapeHtml(a.filename)).join(', ')}</div>` : '';
    bubble.innerHTML = `<div class="bubble-content">${attachmentMarkup}<div>${escapeHtml(text || 'Attached context')}</div>${messageId ? '<div class="message-actions"><button type="button" class="message-action-btn" data-action="edit">Edit</button></div>' : ''}</div>`;
    if (messageId) {
      bubble.querySelector('[data-action="edit"]')?.addEventListener('click', async () => {
        const next = await askText('Edit message', text);
        if (next === null || !next.trim()) return;
        try {
          const edited = await api.post(`/api/conversations/${encodeURIComponent(conversationId)}/edit`, {
            message_id: messageId, content: next.trim(),
          });
          await openConversation(edited.id);
          showToast('Edited message moved to a new branch');
          refreshConversationLists();
        } catch (error) { showToast(`Edit failed: ${error.message}`); }
      });
    }
    streamContainer.appendChild(bubble);
    scrollMessagesToBottom();
  }

  document.addEventListener('click', (event) => {
    const button = event.target.closest('[data-copy-code]');
    if (button) copyText(button.closest('.answer-code').querySelector('code').textContent);
  });

  async function copyText(text) {
    try {
      if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
      } else {
        const textarea = document.createElement('textarea');
        textarea.value = text;
        document.body.appendChild(textarea);
        textarea.select?.();
        document.execCommand?.('copy');
        textarea.remove();
      }
      showToast('Copied to clipboard');
    } catch (_) { showToast('Could not copy the response'); }
  }

  function answerWithoutSourceFooter(content, sources) {
    if (!Array.isArray(sources) || !sources.length) return content;
    const lines = sources.map((source, index) => `[${index + 1}] ${source.title} — ${source.location}`);
    const footer = '\n\nSources:\n' + lines.join('\n');
    const start = content.lastIndexOf(footer);
    if (start < 0) return content;
    const rest = content.slice(start + footer.length);
    return !rest || rest.startsWith('\n\n') ? content.slice(0, start) + rest : content;
  }

  function renderSources(sources) {
    if (!Array.isArray(sources) || !sources.length) return '';
    const items = sources.map((source, index) => {
      const title = escapeHtml(source.title || source.location || `Source ${index + 1}`);
      const label = /^https?:\/\//i.test(source.location || '')
        ? `<a href="${escapeHtml(source.location)}" target="_blank" rel="noopener noreferrer">${title}</a>`
        : `<strong>${title}</strong>`;
      return `<li><span class="source-number">[${index + 1}]</span><div>${label}${source.excerpt ? `<span class="source-excerpt">${escapeHtml(source.excerpt)}</span>` : ''}</div></li>`;
    }).join('');
    return `<details class="source-list"><summary>Sources · ${sources.length}</summary><ol>${items}</ol></details>`;
  }

  function addAssistantActions(container, content, retry) {
    const actions = document.createElement('div');
    actions.className = 'message-actions';
    actions.innerHTML = '<button type="button" class="message-action-btn" data-action="copy"><svg width="14" height="14" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><rect x="7" y="7" width="10" height="11" rx="2"/><path d="M4 13H3V2h10v2"/></svg>Copy</button>' +
      (retry ? '<button type="button" class="message-action-btn" data-action="retry"><svg width="14" height="14" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" aria-hidden="true"><path d="M3 3v5h5M3 8a7 7 0 1 1 1 6"/></svg>Retry</button>' : '');
    actions.querySelector('[data-action="copy"]')?.addEventListener('click', () => copyText(content));
    actions.querySelector('[data-action="retry"]')?.addEventListener('click', () => retry());
    container.appendChild(actions);
  }

  function addRunFiles(container, run) {
    if (!run) return;
    const diff = run.artifacts?.find((a) => a.kind === 'diff')?.meta;
    const deleted = new Set(diff?.deleted_files || run.meta?.deleted_files || []);
    const files = new Set([...(diff?.files || run.meta?.changed_files || []), ...deleted]);
    if (!files.size) return;
    const row = document.createElement('div');
    row.className = 'run-files-row';
    row.setAttribute('role', 'group');
    row.setAttribute('aria-label', 'Changed files');
    for (const path of [...files].slice(0, 20)) {
      const removed = deleted.has(path);
      const chip = document.createElement(removed ? 'span' : 'button');
      chip.className = removed ? 'run-file-chip deleted' : 'run-file-chip';
      chip.textContent = path;
      chip.title = removed ? path + ' (deleted)' : 'Open ' + path;
      if (!removed) {
        chip.type = 'button';
        chip.addEventListener('click', () => {
          if (window.jevoraOpenEditor) window.jevoraOpenEditor(path, run.workspace_id);
          else showToast('The editor is unavailable in this view');
        });
      }
      row.appendChild(chip);
    }
    container.appendChild(row);
  }

  function renderAssistantBubble(content, { run, sources = [], retry = null } = {}) {
    const bubble = document.createElement('div');
    bubble.className = 'message-bubble agent';
    const sourceHtml = renderSources(sources);
    bubble.innerHTML = '<div class="bubble-header"><span class="tool-dot"></span><span>Jevora</span></div>' +
      `<div class="bubble-content"><div class="md-content assistant-response">${renderMarkdown(answerWithoutSourceFooter(content || '', sources))}</div>${sourceHtml}</div>`;
    const bubbleContent = bubble.querySelector('.bubble-content');
    addRunFiles(bubbleContent, run);
    addAssistantActions(bubbleContent, content || '', retry);
    return bubble;
  }

  async function handleSendMessage() {
    if (conversationBusy()) { showToast('Your draft is ready to send when the task finishes'); return; }
    if (activeTab === 'agent' && activeAttachments.length) { showToast('Remove attachments before creating an agent'); return; }
    const text = agentInput.value.trim();
    if (activeAttachments.some((a) => a.uploading)) { showToast('Wait for uploads to finish'); return; }
    if (!text && activeAttachments.length === 0) return;
    if (activeTab === 'build' && text.startsWith('/')) {
      const revision = sessionRevision;
      try { commandsCache ||= await api.get('/api/commands'); }
      catch (error) { showToast(error.message); return; }
      if (revision !== sessionRevision || conversationBusy() || agentInput.value.trim() !== text || activeTab !== 'build') return;
      const command = commandsCache.find((c) => c.name === text.split(' ', 1)[0].toLowerCase());
      if (command?.mode && command.mode !== currentMode) {
        [...modeDropdownItems].find((item) => item.dataset.mode === command.mode)?.click();
        if (currentMode !== command.mode) return;
      }
    }
    const attachments = activeAttachments.slice();
    streamContainer.querySelectorAll('.conversation-empty').forEach((state) => state.remove());
    appendUserBubble(text, attachments);
    agentInput.value = '';
    agentInput.style.height = 'auto';
    activeAttachments = [];
    renderAttachments();
    if (commandPopover) commandPopover.hidden = true;
    if (activeTab === 'agent') generateAgent(text);
    else runAgentTask(text || 'Review the attached context', attachments.map((a) => a.id), attachments);
  }

  sendBtn.addEventListener('click', () => {
    if (sendBtn.classList.contains('stop-btn')) {
      activeRunViews.forEach((view) => { if (!view.finished) view.cancel(); });
    } else handleSendMessage();
  });
  agentInput.addEventListener('keydown', (e) => {
    if (e.isComposing) return;
    if (!mentionPopover.hidden) {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        mentionState.index = Math.min(mentionState.index + 1, mentionState.items.length - 1);
        renderMentionItems();
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        mentionState.index = Math.max(mentionState.index - 1, 0);
        renderMentionItems();
        return;
      }
      if (e.key === 'Enter' || e.key === 'Tab') {
        e.preventDefault();
        applyMention(mentionState.index);
        return;
      }
      if (e.key === 'Escape') { hideMentionPopover(); return; }
    }
    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); handleSendMessage(); }
    if (e.key === 'Escape' && commandPopover) commandPopover.hidden = true;
  });
  agentInput.addEventListener('input', () => {
    agentInput.style.height = 'auto';
    agentInput.style.height = `${Math.min(agentInput.scrollHeight, 150)}px`;
    if (agentInput.value === '/') openCommandPopover();
    updateMentionPopover();
  });
  agentInput.addEventListener('click', updateMentionPopover);

  $('commandsBtn')?.addEventListener('click', (e) => {
    e.stopPropagation();
    closeModeMenu();
    attachMenu?.classList.remove('open');
    hideMentionPopover();
    agentInput.focus();
    if (commandPopover.hidden) openCommandPopover();
    else commandPopover.hidden = true;
  });

  const starters = [...document.querySelectorAll('.quick-chip')];
  starters.forEach((chip) => {
    chip.addEventListener('click', () => {
      if (conversationBusy() || activeTab !== 'build') return;
      document.querySelector('.mode-dropdown-item[data-mode="' + chip.dataset.mode + '"]')?.click();
      const previous = starters.find((item) => agentInput.value.startsWith(item.dataset.prompt));
      agentInput.value = chip.dataset.prompt + agentInput.value.slice(previous?.dataset.prompt.length || 0);
      agentInput.focus();
      agentInput.dispatchEvent(new Event('input'));
    });
  });

  class RunView {
    constructor(runId, label, opts = {}) {
      this.runId = runId;
      this.sessionRevision = sessionRevision;
      this.disposed = false;
      this.minimal = !!opts.minimal; // chat: stream the answer, no orchestration chrome
      activeRunViews.add(this);
      this.nodes = new Map();
      this.lastSeq = 0;
      this.finished = false;
      this.streamed = '';
      this.el = document.createElement('div');
      this.el.className = `message-bubble agent${this.minimal ? ' run-minimal' : ''}`;
      this.el.innerHTML = `
        <div class="bubble-header"><span class="tool-dot"></span><span>${escapeHtml(label)}</span></div>
        <div class="bubble-content">
          <div class="chat-typing" style="display:none"><span class="typing-indicator" style="color:var(--text-secondary);"><span style="display:inline-block;animation:pulse 1s infinite;">●</span> thinking…</span></div>
          <div class="run-meta-row">
            <span class="run-status-chip" role="status"><span class="pulse"></span><span class="rs-text">queued</span></span>
            <span class="drawer-muted rs-models"></span>
            <button class="run-cancel-btn" type="button">Cancel</button>
          </div>
          <ul class="task-list" style="display:none"></ul>
          <details class="run-tree" open><summary>Agents</summary><div class="tree-root"></div></details>
          <div class="stream-text md-content"></div>
          <div class="final-output md-content"></div>
          <details class="run-verification" hidden><summary>Activity and checks</summary><div class="decision-line"></div></details>
          <div class="escalation-slot"></div>
        </div>`;
      this.typingEl = this.el.querySelector('.chat-typing');
      this.statusChip = this.el.querySelector('.run-status-chip');
      this.statusText = this.el.querySelector('.rs-text');
      this.models = this.el.querySelector('.rs-models');
      this.tree = this.el.querySelector('.tree-root');
      this.treeBox = this.el.querySelector('.run-tree');
      this.streamEl = this.el.querySelector('.stream-text');
      this.finalEl = this.el.querySelector('.final-output');
      this.verificationDetails = this.el.querySelector('.run-verification');
      this.decisionEl = this.el.querySelector('.decision-line');
      this.escalationSlot = this.el.querySelector('.escalation-slot');
      this.tasksEl = this.el.querySelector('.task-list');
      this.tasks = null;
      this.cancelBtn = this.el.querySelector('.run-cancel-btn');
      this.cancelBtn.addEventListener('click', () => this.cancel());
      // governance timeline + per-run diff (panels.js)
      const metaRow = this.el.querySelector('.run-meta-row');
      if (metaRow && this.runId && !this.minimal) {
        const tl = document.createElement('button');
        tl.className = 'run-inspect-btn';
        tl.type = 'button';
        tl.textContent = 'Timeline';
        tl.title = 'Agent tree with Jevora verdicts';
        tl.addEventListener('click', () => window.jevoraOpenTimeline?.(this.runId));
        const diffBtn = document.createElement('button');
        diffBtn.className = 'run-inspect-btn';
        diffBtn.type = 'button';
        diffBtn.textContent = 'Changes';
        diffBtn.title = 'Files changed in this run';
        diffBtn.addEventListener('click', () => window.jevoraOpenDiff?.(this.runId));
        metaRow.insertBefore(tl, this.cancelBtn);
        metaRow.insertBefore(diffBtn, this.cancelBtn);
      }
      this.treeBox.style.display = 'none';
      if (this.minimal) this.typingEl.style.display = '';
    }

    isCurrent() { return !this.disposed && this.sessionRevision === sessionRevision; }

    dispose() {
      this.disposed = true;
      this.stopStreaming?.();
    }

    setStatus(status) {
      this.statusChip.className = `run-status-chip ${status}`;
      this.statusText.textContent = status.replace('_', ' ');
      const pulse = this.statusChip.querySelector('.pulse');
      if (pulse) pulse.style.display = TERMINAL.includes(status) ? 'none' : '';
      this.cancelBtn.style.display = ['done', 'failed'].includes(status) ? 'none' : '';
      if (this.typingEl && TERMINAL.includes(status)) this.typingEl.style.display = 'none';
      if (this.tasks && TERMINAL.includes(status)) {
        const state = status === 'done' ? 'done' : 'failed';
        this.tasksEl.querySelectorAll('li[data-task]').forEach((li) => {
          if (li.dataset.state === 'pending') li.dataset.state = state;
        });
      }
    }

    setTasks(items) {
      if (!Array.isArray(items) || !items.length || this.tasks) return;
      this.tasks = items;
      this.tasksEl.style.display = '';
      this.tasksEl.innerHTML = '<li class="task-list-title">Plan</li>' +
        items.map((t, i) => `<li data-task="${i}" data-state="pending"><span class="task-box"></span><span>${escapeHtml(t)}</span></li>`).join('');
      scrollMessagesToBottom();
    }

    showCommit(data) {
      const chip = document.createElement('span');
      chip.className = 'run-commit-chip';
      chip.textContent = `Committed ${String(data.sha || '').slice(0, 7)} · ${data.files || 0} file(s)`;
      chip.title = data.message || '';
      this.el.querySelector('.run-meta-row').appendChild(chip);
      showToast(`Agent committed ${data.files || 0} file(s)`);
    }

    node(callId, parentId, data = {}) {
      if (this.nodes.has(callId)) return this.nodes.get(callId);
      const el = document.createElement('div');
      el.className = 'tree-node';
      el.innerHTML = `<div class="tn-line"><span class="tn-role"></span><span class="tn-model"></span><span class="tn-status running">running</span><span class="tn-decision"></span></div>
        <div class="tn-events"></div><div class="tn-children"></div>`;
      el.querySelector('.tn-role').textContent = data.role || data.agent_name || 'agent';
      const parent = parentId && this.nodes.get(parentId);
      (parent ? parent.querySelector(':scope > .tn-children') : this.tree).appendChild(el);
      this.nodes.set(callId, el);
      this.treeBox.style.display = '';
      return el;
    }

    addEvent(callId, text, detail = '') {
      const node = this.nodes.get(callId);
      if (!node) return;
      const events = node.querySelector(':scope > .tn-events');
      const line = document.createElement('div');
      line.textContent = text;
      if (detail) line.title = detail;
      events.appendChild(line);
      while (events.children.length > 6) events.removeChild(events.firstChild);
    }

    handle(event) {
      if (!this.isCurrent()) return null;
      // Heartbeats carry a server-wide sequence, not the last event delivered for this run.
      if (event.type === 'heartbeat' || event.type === 'pong') return null;
      if (event.seq) this.lastSeq = Math.max(this.lastSeq, event.seq);
      const data = event.data || {};
      switch (event.type) {
        case 'run.status':
          this.setStatus(data.status);
          if (TERMINAL.includes(data.status)) {
            // Release the composer as soon as the durable run status is terminal.
            // The follow-up GET only hydrates the final output; a failed or lost
            // reconciliation request must not leave the UI stuck in "working".
            this.finished = true;
            updateConversationComposer();
            refreshStatus();
            return 'terminal';
          }
          break;
        case 'agent.started':
          this.node(event.call_id, event.parent_call_id, data);
          break;
        case 'agent.finished':
        case 'agent.failed': {
          const node = this.node(event.call_id, event.parent_call_id, data);
          const status = node.querySelector('.tn-status');
          status.textContent = data.status;
          status.className = `tn-status ${data.status}`;
          if (data.model) node.querySelector('.tn-model').textContent = data.model;
          break;
        }
        case 'agent.model_fallback': {
          const reason = data.status ? `HTTP ${data.status}` : 'request failed';
          const node = this.nodes.get(event.call_id);
          if (node) node.querySelector('.tn-model').textContent = data.model;
          this.addEvent(event.call_id, `${data.previous} (${reason}) → ${data.model}`);
          break;
        }
        case 'agent.waiting_for_model': {
          const node = this.nodes.get(event.call_id);
          if (node) node.querySelector('.tn-status').textContent = 'Waiting for model';
          break;
        }
        case 'tool.call': {
          const node = this.nodes.get(event.call_id);
          if (node) node.querySelector('.tn-status').textContent = data.tool === 'terminal' ? 'Running command' : 'Running';
          if (data.tool === 'terminal') this.addEvent(event.call_id, `$ ${data.command}`);
          else if (data.tool === 'screen') this.addEvent(event.call_id, `screen ${data.action?.action || ''}`);
          else this.addEvent(event.call_id, `→ ${data.tool} ${data.arguments?.path || ''}`.trim());
          break;
        }
        case 'tool.result':
          if (data.ok === false) {
            const preview = data.preview || '';
            const result = data.data;
            const summary = result?.timed_out ? 'Command timed out'
              : Number.isInteger(result?.exit_code) ? `Exit code ${result.exit_code}` : preview.slice(0, 80);
            this.addEvent(event.call_id, `✗ ${data.tool}: ${summary}`, preview);
          }
          break;
        case 'run.rework':
          this.addEvent(event.call_id, `Retrying ${data.target}: ${data.reason}`);
          break;
        case 'test.result':
          this.addEvent(event.call_id, `tests: ${data.passed} passed, ${data.failed} failed${data.errors ? `, ${data.errors} errors` : ''}`);
          break;
        case 'decision.made':
          if (data.acted !== false && event.call_id) {
            const node = this.nodes.get(event.call_id);
            if (node) node.querySelector('.tn-decision').textContent = `⟶ ${data.choice} (${Math.round(data.confidence * 100)}%)`;
          }
          break;
        case 'token.delta': {
          const node = this.nodes.get(event.call_id);
          if (node) node.querySelector('.tn-status').textContent = 'Generating';
          this.streamed += data.text || '';
          if (this.streamed) this.typingEl.style.display = 'none';
          this.streamEl.textContent = this.streamed;
          scrollMessagesToBottom();
          break;
        }
        case 'token.reset':
          this.streamed = '';
          this.streamEl.textContent = '';
          break;
        case 'escalation.requested':
          this.showEscalation({ id: data.id, kind: data.kind, question: data.question, options: data.options });
          break;
        case 'escalation.resolved':
          this.escalationSlot.innerHTML = '';
          break;
        case 'task_list':
          this.setTasks(data.items);
          break;
        case 'git.committed':
          this.showCommit(data);
          break;
        case 'file.changed':
          if (currentDrawer === 'files') refreshFilesDrawer();
          break;
        default:
          break;
      }
      return null;
    }

    showEscalation(escalation) {
      if (!escalation || !escalation.id) return;
      const labels = { accept: 'Accept result', retry: 'Retry', reassign: 'Reassign (stronger model)', abort: 'Abort',
        approve: 'Approve', deny: 'Deny' };
      this.escalationSlot.innerHTML = `
        <div class="escalation-card">
          <strong>${escalation.kind === 'approval' ? 'Approval needed' : 'Your decision is needed'}</strong>
          <div style="margin-top:4px">${escapeHtml(escalation.question)}</div>
          ${escalation.kind === 'approval' ? '' : '<textarea rows="2" placeholder="Optional guidance for the agent"></textarea>'}
          <div class="esc-actions">${(escalation.options || []).map((o, i) =>
            `<button type="button" class="chip-btn ${i === 0 ? 'primary' : ''} ${o === 'abort' || o === 'deny' ? 'danger' : ''}" data-choice="${escapeHtml(o)}">${escapeHtml(labels[o] || o)}</button>`).join('')}</div>
        </div>`;
      this.escalationSlot.querySelectorAll('button[data-choice]').forEach((btn) => {
        btn.addEventListener('click', async () => {
          const message = this.escalationSlot.querySelector('textarea')?.value || null;
          this.escalationSlot.querySelectorAll('button').forEach((b) => { b.disabled = true; });
          try {
            await api.post(`/api/runs/${encodeURIComponent(this.runId)}/escalation`,
              { choice: btn.dataset.choice, message, escalation_id: escalation.id });
            this.escalationSlot.innerHTML = '';
            showToast(`Answer sent: ${btn.dataset.choice}`);
            if (this.finished && this.isCurrent()) { this.finished = false; this.finalEl.innerHTML = ''; this.verificationDetails.hidden = true; this.verificationDetails.open = false; updateConversationComposer(); streamRun(this); }
          } catch (error) {
            showToast(`Could not send answer: ${error.message}`);
            this.escalationSlot.querySelectorAll('button').forEach((b) => { b.disabled = false; });
          }
        });
      });
      scrollMessagesToBottom();
    }

    async cancel() {
      if (this.finished || this.cancelBtn.disabled) return;
      this.cancelBtn.disabled = true;
      try {
        await api.post(`/api/runs/${encodeURIComponent(this.runId)}/cancel`);
        showToast('Cancellation requested');
      } catch (error) {
        this.cancelBtn.disabled = false;
        showToast(`Cancel failed: ${error.message}`);
      }
    }

    finalize(run) {
      if (!this.isCurrent()) return;
      this.finished = true;
      this.setStatus(run.status);
      this.typingEl.style.display = 'none';
      const stopped = run.cancelled || /cancel/i.test(run.error || '');
      const partial = this.streamed.trim();
      this.streamEl.textContent = '';
      const sources = run.meta?.sources || [];
      this.finalEl.innerHTML = renderMarkdown(stopped && partial ? this.streamed
        : answerWithoutSourceFooter(run.final_output || 'The run completed without an output.', sources));
      if (stopped) {
        const note = document.createElement('div');
        note.className = 'drawer-muted';
        note.style.cssText = 'font-size:11px;margin-top:6px';
        note.textContent = 'Generation stopped.';
        this.finalEl.appendChild(note);
      }
      this.el.querySelector('.message-actions')?.remove();
      const bubbleContent = this.finalEl.parentElement || this.finalEl.parent || this.el;
      bubbleContent.querySelector('.run-files-row')?.remove();
      bubbleContent.querySelector('.source-list')?.remove();
      const sourceHtml = renderSources(sources);
      if (sourceHtml) bubbleContent.insertAdjacentHTML('beforeend', sourceHtml);
      // Screen-test evidence: screenshots captured by the computer-use agent.
      const shots = (run.artifacts || []).filter((a) => a.kind === 'screenshot' && a.path);
      if (shots.length) {
        const grid = document.createElement('div');
        grid.className = 'screen-shot-grid';
        grid.innerHTML = shots.map((s, i) =>
          `<a href="${artifactUrl(s.path)}" target="_blank" rel="noopener noreferrer" title="Step ${s.meta?.step ?? i + 1}">` +
          `<img src="${artifactUrl(s.path)}" alt="Screen test step ${s.meta?.step ?? i + 1}" loading="lazy"></a>`).join('');
        bubbleContent.appendChild(grid);
      }
      addRunFiles(bubbleContent, run);
      bubbleContent.appendChild(this.verificationDetails);
      addAssistantActions(bubbleContent, run.final_output || '', () => {
        retryRun(run);
      });
      const decision = run.decisions?.findLast((entry) => ['verification', 'completion'].includes(entry.type));
      const complete = run.status === 'done' && !this.minimal;
      this.verificationDetails.hidden = this.minimal || (!complete && !decision && !run.iteration_count);
      if (complete) {
        // Keep the controls and their listeners, but put the result first after completion.
        this.verificationDetails.appendChild(this.el.querySelector('.run-meta-row'));
        this.verificationDetails.appendChild(this.tasksEl);
        this.verificationDetails.appendChild(this.treeBox);
      }
      if (!this.verificationDetails.hidden) {
        const details = decision ? [run.status] : [];
        if (decision) {
          details.push(`${decision.choice} (${Math.round(decision.confidence * 100)}% confidence)`);
          if (decision.engine) details.push(decision.engine);
        }
        if (run.iteration_count) {
          const label = run.iteration_count === 1 ? 'retry' : 'retries';
          details.push(`${run.iteration_count} ${label}`);
        }
        if (decision?.reason) details.push(decision.reason);
        if (run.meta?.test_command) details.push(run.meta.test_command);
        this.decisionEl.textContent = details.join(' · ');
      }
      if (run.models_used?.length) this.models.textContent = run.models_used.join(' · ');
      if (run.status === 'escalated' && run.escalation) this.showEscalation(run.escalation);
      if (!this.nodes.size) this.treeBox.style.display = 'none';
      if (this.nodes.size > 4) this.treeBox.open = false;
      updateConversationComposer();
      scrollMessagesToBottom();
      refreshStatus();
      refreshConversationLists();
    }
  }

  function streamRun(view) {
    view.stopStreaming?.();
    let retries = 0;
    let closedByUs = false;
    let stopped = false;
    let polling = false;
    let finishing = false;
    let socket;
    let connectionTimer;
    let retryTimer;
    const isCurrent = () => !stopped && view.isCurrent();
    view.stopStreaming = () => {
      stopped = true;
      closedByUs = true;
      clearTimeout(connectionTimer);
      clearTimeout(retryTimer);
      socket?.close();
    };
    const finish = async () => {
      if (!isCurrent() || finishing) return;
      finishing = true;
      closedByUs = true;
      socket?.close();
      try {
        const run = await api.get(`/api/runs/${encodeURIComponent(view.runId)}`);
        if (isCurrent()) view.finalize(run);
      } catch (error) {
        if (isCurrent()) { finishing = false; fallback(); }
      }
    };
    const fallback = async () => {
      if (!isCurrent() || view.finished || polling) return;
      polling = true;
      try {
        let run = await api.get(`/api/runs/${encodeURIComponent(view.runId)}`);
        while (isCurrent() && !TERMINAL.includes(run.status)) {
          view.setStatus(run.status);
          if (run.status === 'awaiting_user' && run.escalation) view.showEscalation(run.escalation);
          await new Promise((resolve) => setTimeout(resolve, 600));
          if (!isCurrent()) return;
          run = await api.get(`/api/runs/${encodeURIComponent(view.runId)}`);
        }
        if (isCurrent()) view.finalize(run);
      } catch (error) {
        if (isCurrent()) {
          view.finalEl.textContent = `Connection interrupted: ${error.message}`;
          const retry = document.createElement('button');
          retry.className = 'chip-btn';
          retry.type = 'button';
          retry.textContent = 'Reconnect to run';
          retry.addEventListener('click', () => { retry.remove(); streamRun(view); });
          view.finalEl.appendChild(retry);
        }
      } finally { polling = false; }
    };
    const open = () => {
      if (!isCurrent()) return;
      let ws;
      try { ws = new WebSocket(wsUrl(`/api/runs/${encodeURIComponent(view.runId)}/stream`, { last_seq: view.lastSeq || '' })); }
      catch (_) { fallback(); return; }
      socket = ws;
      connectionTimer = setTimeout(() => { if (isCurrent() && ws.readyState !== WebSocket.OPEN) { closedByUs = true; ws.close(); fallback(); } }, 4000);
      const watchHeartbeat = () => {
        clearTimeout(connectionTimer);
        // The server sends a heartbeat every 15 seconds. Resume from the last run event.
        connectionTimer = setTimeout(() => {
          if (!isCurrent() || view.finished || socket !== ws) return;
          ws.onclose = null;
          ws.close();
          if (++retries <= 3) open();
          else fallback();
        }, 45000);
      };
      ws.onopen = watchHeartbeat;
      ws.onmessage = (message) => {
        if (!isCurrent() || socket !== ws || closedByUs) return;
        watchHeartbeat();
        let event;
        try { event = JSON.parse(message.data); } catch (_) { return; }
        retries = 0;
        if (view.handle(event) === 'terminal') finish();
      };
      ws.onerror = () => {};
      ws.onclose = () => {
        clearTimeout(connectionTimer);
        if (!isCurrent() || closedByUs || view.finished) return;
        retries += 1;
        if (retries <= 3) retryTimer = setTimeout(open, 800 * retries); else fallback();
      };
    };
    open();
  }

  function retryRun(run) {
    const prompt = (run.command ? run.command + ' ' : '') + (run.task || '');
    return runAgentTask(prompt, run.attachments || []);
  }

  async function runAgentTask(prompt, attachmentIds, draftFiles) {
    if (conversationBusy()) { showToast('Wait for the current task to finish'); return; }
    // A first message is navigation too: a slow boot restore must not replace it.
    if (!conversationId) { sessionRevision += 1; setConversationId(null); }
    const revision = sessionRevision;
    runStarting = true;
    updateConversationComposer();
    const label = selectedAgent ? `${selectedAgent.name} · custom agent` : `Jevora · ${modeDropdownLabel?.textContent || currentMode}`;
    const placeholder = document.createElement('div');
    placeholder.className = 'message-bubble agent';
    placeholder.innerHTML = `<div class="bubble-header"><span class="tool-dot"></span><span>${escapeHtml(label)}</span></div>
      <div class="bubble-content"><div class="typing-indicator" style="color:var(--text-secondary);"><span style="display:inline-block;animation:pulse 1s infinite;">●</span> Routing to the local agent pool…</div></div>`;
    streamContainer.appendChild(placeholder);
    scrollMessagesToBottom();
    let created;
    try {
      const body = { text: prompt, mode: currentMode === 'general' ? 'research' : currentMode, model: selectedModel.key,
        web_search: currentMode === 'research' || webSearchEnabled, attachments: attachmentIds,
        project_id: currentWorkspaceId(), mentions: extractMentions(prompt) };
      if (selectedAgent) body.agent_id = selectedAgent.id;
      if (conversationId) body.conversation_id = conversationId;
      created = await api.post('/api/runs', body);
      if (revision !== sessionRevision) return;
      if (created.mode && created.mode !== currentMode) {
        currentMode = created.mode;
        applyModeSurface();
      }
      if (created.conversation_id) {
        conversationProjectId = body.project_id;
        setConversationId(created.conversation_id);
        // pin the composer's model to the freshly created chat
        saveModelFor(created.conversation_id, {
          key: selectedModel.key, label: selectedModel.label,
          badge: modelBadge?.textContent || `${selectedModel.label} ›`,
        });
      }
      if (!activeConversationTitle) activeConversationTitle = prompt.slice(0, 100);
      const view = new RunView(created.id, !selectedAgent && currentMode === 'chat' ? 'Jevora' : label,
        { minimal: currentMode === 'chat' && !selectedAgent });
      placeholder.replaceWith(view.el);
      view.setStatus(created.status);
      if (TERMINAL.includes(created.status)) view.finalize(created);
      else streamRun(view);
      refreshConversationLists();
    } catch (error) {
      if (revision !== sessionRevision) return;
      const message = created ? 'Task started. Reopen it from Conversations to follow progress.'
        : error.status ? 'Could not start the task.' : 'Connection lost. Check Conversations before resending.';
      const content = placeholder.querySelector('.bubble-content');
      content.setAttribute('role', 'alert');
      content.textContent = message + ' ' + error.message;
      if (!created && draftFiles && !agentInput.value && !activeAttachments.length) {
        agentInput.value = prompt;
        activeAttachments = draftFiles;
        renderAttachments();
        agentInput.dispatchEvent(new Event('input'));
        agentInput.focus();
      }
      scrollMessagesToBottom();
    } finally {
      if (revision === sessionRevision) { runStarting = false; updateConversationComposer(); }
    }
  }

  // =========================================================================
  // 6. Agent tab: saved agents + natural-language generation
  // =========================================================================
  const agentList = $('agentList');
  const agentImportInput = document.getElementById('agentImportInput');
  if (agentImportInput) agentImportInput.addEventListener('change', () => {
    if (agentImportInput.files[0]) window.jevoraImportAgent?.(agentImportInput.files[0]);
    agentImportInput.value = '';
  });
  const agentEmptyState = $('agentEmptyState');

  function selectAgent(agent) {
    selectedAgent = agent;
    renderAttachments();
    if (agent) {
      showToast(`Messages now go to ${agent.name}`);
      document.querySelector('.left-tab[data-left-tab="build"]')?.click();
    }
    loadAgents();
  }

  async function loadAgents() {
    if (!agentList) return;
    let agents = [];
    try { agents = await api.get('/api/agents'); } catch (_) { return; }
    agentList.hidden = agents.length === 0;
    if (agentEmptyState) agentEmptyState.style.display = agents.length ? 'none' : '';
    if (agentImportInput) agentImportInput.style.display = agents.length ? '' : 'none';
    agentList.innerHTML = '';
    agents.forEach((agent) => {
      const card = document.createElement('div');
      card.className = `agent-card${selectedAgent?.id === agent.id ? ' selected' : ''}`;
      card.dataset.agentId = agent.id;
      card.dataset.perms = JSON.stringify(agent.tool_permissions || []);
      card.innerHTML = `<div class="ac-top"><span class="ac-dot ${agent.status === 'running' ? 'running' : ''}"></span>
        <span class="ac-name">${escapeHtml(agent.name)}</span><span class="drawer-muted">${escapeHtml(agent.template || 'custom')}</span></div>
        <div class="ac-desc">${escapeHtml(agent.description || agent.config?.system_prompt || '')}</div>
        <div class="ac-actions"><button class="chip-btn primary" type="button" data-act="use">Use</button>
        <button class="chip-btn" type="button" data-act="perms">Permissions</button>
        <button class="chip-btn" type="button" data-act="export">Export</button>
        <button class="chip-btn danger" type="button" data-act="delete">Delete</button></div>`;
      card.querySelector('[data-act="use"]').addEventListener('click', (e) => { e.stopPropagation(); selectAgent(agent); });
      card.querySelector('[data-act="perms"]').addEventListener('click', (e) => {
        e.stopPropagation();
        window.jevoraEditPermissions?.(agent.id, agent.name, agent.tool_permissions || []);
      });
      card.querySelector('[data-act="export"]').addEventListener('click', (e) => {
        e.stopPropagation();
        window.jevoraExportAgent?.(agent.id);
      });
      card.querySelector('[data-act="delete"]').addEventListener('click', async (e) => {
        e.stopPropagation();
        try {
          await api.del(`/api/agents/${encodeURIComponent(agent.id)}`);
          if (selectedAgent?.id === agent.id) selectedAgent = null;
          renderAttachments();
          loadAgents();
        } catch (error) { showToast(`Delete failed: ${error.message}`); }
      });
      card.addEventListener('click', () => showAgentDetails(agent));
      agentList.appendChild(card);
    });
  }
  // settings.js re-renders agent cards after permission edits.
  window.loadAgents = loadAgents;

  function showAgentDetails(agent) {
    openDrawer(`Agent · ${agent.name}`, 'agent');
    const cfg = agent.config || {};
    drawerBody.innerHTML = `<div style="display:flex;flex-direction:column;gap:12px;">
      <div class="drawer-card"><strong>${escapeHtml(agent.name)}</strong><div class="drawer-muted">${escapeHtml(agent.description || '')}</div>
      <div class="drawer-muted" style="margin-top:6px">Status: ${escapeHtml(agent.status)} · generated by ${escapeHtml(agent.generated_by)}</div></div>
      <div class="drawer-card"><div class="drawer-section-label">TOOLS</div><div class="drawer-muted">${escapeHtml((cfg.tool_permissions || []).join(', '))}</div>
      <div class="drawer-section-label" style="margin-top:8px">MODEL</div><div class="drawer-muted">${escapeHtml(cfg.model_binding?.mode === 'explicit' ? cfg.model_binding.model : `Auto (${cfg.model_binding?.category || 'decision engine'})`)}</div>
      <div class="drawer-section-label" style="margin-top:8px">MEMORY</div><div class="drawer-muted">${escapeHtml(cfg.memory_scope)}</div></div>
      <div class="drawer-card"><div class="drawer-section-label">SYSTEM PROMPT</div><div class="md-content" style="font-size:12.5px">${renderMarkdown(cfg.system_prompt || '')}</div></div>
      <button class="chip-btn primary" type="button" id="useAgentBtn">Use this agent</button></div>`;
    $('useAgentBtn').addEventListener('click', () => { closeDrawer(); selectAgent(agent); });
  }

  async function generateAgent(description) {
    const revision = sessionRevision;
    runStarting = true;
    updateConversationComposer();
    ensureChatStage();
    const bubble = document.createElement('div');
    bubble.className = 'message-bubble agent';
    bubble.innerHTML = `<div class="bubble-header"><span class="tool-dot"></span><span>Agent Builder</span></div>
      <div class="bubble-content"><span style="display:inline-block;animation:pulse 1s infinite;">●</span> Designing your agent…</div>`;
    streamContainer.appendChild(bubble);
    scrollMessagesToBottom();
    try {
      const agent = await api.post('/api/agents/generate', { description });
      if (revision !== sessionRevision) return;
      const cfg = agent.config || {};
      bubble.querySelector('.bubble-content').innerHTML = `<p>Created agent <strong>${escapeHtml(agent.name)}</strong>${agent.generated_by === 'heuristic' ? ' (from a template — add a model provider for AI-designed agents)' : ''}.</p>
        <p class="drawer-muted">Tools: ${escapeHtml((cfg.tool_permissions || []).join(', '))} · Memory: ${escapeHtml(cfg.memory_scope)}</p>
        <div class="esc-actions" style="display:flex;gap:8px;margin-top:8px"><button class="chip-btn primary" type="button">Use this agent</button></div>`;
      bubble.querySelector('button').addEventListener('click', () => selectAgent(agent));
      loadAgents();
    } catch (error) {
      if (revision !== sessionRevision) return;
      if (!agentInput.value) agentInput.value = description;
      bubble.querySelector('.bubble-content').innerHTML = `<p>Could not create the agent: ${escapeHtml(error.message)}</p>`;
    } finally {
      if (revision === sessionRevision) { runStarting = false; updateConversationComposer(); }
    }
    scrollMessagesToBottom();
  }

  // =========================================================================
  // 7. Drawers: files, terminal, MCP, plugins, history, VMs
  // =========================================================================
  function openDrawer(title, kind) {
    document.body.classList.remove('mobile-nav-open');
    if (isSidebarOpen && mobileNavBtn?.offsetWidth) setSidebarOpen(false);
    if (drawerCleanup) { drawerCleanup(); drawerCleanup = null; }
    drawerRevision++;
    currentDrawer = kind;
    drawerTitle.textContent = title;
    drawerBody.innerHTML = '<div class="drawer-muted">Loading…</div>';
    drawerOverlay.classList.add('active');
    toolDrawer.classList.add('open');
    toolDrawer.setAttribute('aria-hidden', 'false');
  }

  function closeDrawer() {
    if (drawerCleanup) { drawerCleanup(); drawerCleanup = null; }
    drawerRevision++;
    currentDrawer = null;
    drawerOverlay.classList.remove('active');
    toolDrawer.classList.remove('open');
    toolDrawer.setAttribute('aria-hidden', 'true');
  }

  drawerCloseBtn.addEventListener('click', closeDrawer);
  drawerOverlay.addEventListener('click', closeDrawer);

  toolRows.forEach((row) => {
    row.addEventListener('click', () => {
      const tool = row.dataset.tool;
      if (tool === 'files') renderFilesDrawer();
      else if (tool === 'terminal') renderTerminalDrawer();
      else if (tool === 'mcp') renderMcpDrawer();
      else if (tool === 'plugins') renderPluginsDrawer();
      else if (tool === 'screen') renderScreenDrawer();
      else if (tool === 'skills') renderSkillsDrawer();
      else if (tool === 'vault') renderVaultDrawer();
    });
  });
  $('leftPluginsBtn')?.addEventListener('click', renderPluginsDrawer);
  $('historyBtn')?.addEventListener('click', () => renderHistoryDrawer());
  $('sidebarSearchBtn')?.addEventListener('click', () => renderHistoryDrawer(true));
  $('vmPill')?.addEventListener('click', renderVmsDrawer);

  // ---- File preview -------------------------------------------------------
  let recentFiles = new Set();
  let filesTimer = null;

  function treeMarkup(node) {
    if (node.type === 'file') {
      const recent = recentFiles.has(node.path) ? ' recent' : '';
      return `<div class="ft-item${recent}" data-path="${escapeHtml(node.path)}" title="${escapeHtml(node.path)}">📄 ${escapeHtml(node.name)}</div>`;
    }
    const children = (node.children || []).map(treeMarkup).join('');
    return `<details ${node.path === '.' ? 'open' : ''}><summary class="ft-item">📁 ${escapeHtml(node.name || 'workspace')}</summary><div class="ft-children">${children}</div></details>`;
  }

  async function renderFilesDrawer() {
    if (currentDrawer !== 'files') openDrawer('File Preview', 'files');
    let tree;
    let changes = { items: [] };
    try {
      const workspaceId = currentWorkspaceId();
      [tree, changes] = await Promise.all([api.get(`/api/workspace/tree${workspaceQuery(workspaceId)}`),
        api.get(`/api/workspace/changes?limit=30${workspaceQuery(workspaceId, '&')}`)]);
      if (workspaceId !== currentWorkspaceId() || currentDrawer !== 'files') return;
    } catch (error) { drawerBody.innerHTML = `<div class="drawer-card">Could not load the workspace: ${escapeHtml(error.message)}</div>`; return; }
    changes.items.forEach((c) => recentFiles.add(c.path));
    const empty = !(tree.children || []).length;
    drawerBody.innerHTML = `
      <div style="display:flex;flex-direction:column;gap:14px;">
        <div class="drawer-row-between"><span class="drawer-section-label">PROJECT FILES</span>
          <button class="chip-btn" type="button" id="filesRefresh">Refresh</button></div>
        ${empty ? `<div style="background:var(--bg-surface-alt);border:1px solid var(--border-card);border-radius:12px;padding:28px 16px;text-align:center;color:var(--text-secondary);">
            <div style="font-size:24px;margin-bottom:8px;opacity:0.6;">📁</div><strong style="display:block;font-size:13.5px;color:var(--text-primary);margin-bottom:4px;">No files created yet</strong>
            <p style="font-size:12.5px;color:var(--text-muted);max-width:280px;margin:0 auto;line-height:1.5;">Files created or modified by your agents will appear here automatically.</p></div>`
          : `<div class="file-tree">${(tree.children || []).map(treeMarkup).join('')}</div>`}
        <div class="file-viewer" id="fileViewer"></div>
        <div><div class="drawer-section-label">RECENT CHANGES</div>
          <div id="recentChanges" style="display:flex;flex-direction:column;gap:4px;margin-top:6px;">${changes.items.slice().reverse().slice(0, 12).map((c) =>
            `<div class="drawer-muted">${escapeHtml(c.change)} · <a href="#" data-path="${escapeHtml(c.path)}">${escapeHtml(c.path)}</a>${c.run_id ? ' · by agent' : ''}</div>`).join('') || '<div class="drawer-muted">No changes yet.</div>'}</div></div>
      </div>`;
    $('filesRefresh').addEventListener('click', renderFilesDrawer);
    drawerBody.querySelectorAll('[data-path]').forEach((el) => el.addEventListener('click', (e) => { e.preventDefault(); openFile(el.dataset.path); }));
  }

  function refreshFilesDrawer() {
    clearTimeout(filesTimer);
    filesTimer = setTimeout(() => { if (currentDrawer === 'files' && !$('fileEditor')) renderFilesDrawer(); }, 500);
  }

  async function openFile(path) {
    const viewer = $('fileViewer');
    if (!viewer) return;
    const workspaceId = currentWorkspaceId();
    const query = workspaceQuery(workspaceId, '&');
    try {
      const file = await api.get(`/api/workspace/file?path=${encodeURIComponent(path)}${query}`);
      if (file.binary) {
        viewer.innerHTML = `<div class="drawer-card"><strong>${escapeHtml(file.path)}</strong><div class="drawer-muted">Binary file · ${file.size} bytes · <a href="/api/workspace/file?raw=true&path=${encodeURIComponent(file.path)}${query}" target="_blank">download</a></div></div>`;
        return;
      }
      viewer.innerHTML = `<div class="drawer-row-between" style="margin-bottom:6px"><span class="drawer-muted"><strong>${escapeHtml(file.path)}</strong> · ${escapeHtml(file.language)} · ${file.size} bytes${file.truncated ? ' · truncated' : ''}</span>
        <button class="chip-btn" type="button" id="editFileBtn">Edit</button></div><pre></pre>`;
      viewer.querySelector('pre').textContent = file.content;
      $('editFileBtn').addEventListener('click', () => {
        if (file.truncated) { showToast('This preview is too large to edit'); return; }
        if (window.jevoraOpenEditor) { window.jevoraOpenEditor(path, workspaceId); return; }  // Monaco editor
        viewer.innerHTML = `<div class="drawer-muted" style="margin-bottom:6px"><strong>${escapeHtml(file.path)}</strong></div>
          <textarea class="drawer-textarea" id="fileEditor"></textarea>
          <div style="display:flex;gap:8px;margin-top:8px"><button class="chip-btn primary" type="button" id="saveFileBtn">Save</button><button class="chip-btn" type="button" id="cancelEditBtn">Cancel</button></div>`;
        $('fileEditor').value = file.content;
        $('cancelEditBtn').addEventListener('click', () => openFile(path));
        $('saveFileBtn').addEventListener('click', async () => {
          try {
            await api.put(`/api/workspace/file${workspaceQuery(workspaceId)}`, { path: file.path, content: $('fileEditor').value, revision: file.revision });
            showToast(`Saved ${file.path}`);
            openFile(path);
          } catch (error) { showToast(`Save failed: ${error.message}`); }
        });
      });
    } catch (error) { viewer.innerHTML = `<div class="drawer-card">Could not open ${escapeHtml(path)}: ${escapeHtml(error.message)}</div>`; }
  }

  // ---- Terminal (xterm.js) --------------------------------------------------
  function loadScript(src) {
    return new Promise((resolve, reject) => {
      if (document.querySelector(`script[src="${src}"]`)) { resolve(); return; }
      const script = document.createElement('script');
      script.src = src; script.onload = resolve; script.onerror = () => reject(new Error(`could not load ${src}`));
      document.head.appendChild(script);
    });
  }

  async function loadXterm() {
    if (!document.querySelector('link[data-xterm]')) {
      const link = document.createElement('link');
      link.rel = 'stylesheet'; link.dataset.xterm = '1';
      link.href = '/vendor/xterm/css/xterm.min.css';
      document.head.appendChild(link);
    }
    await loadScript('/vendor/xterm/lib/xterm.min.js');
    await loadScript('/vendor/xterm-fit/addon-fit.min.js');
  }

  async function renderTerminalDrawer() {
    openDrawer('System Terminal', 'terminal');
    drawerBody.innerHTML = `<div style="display:flex;flex-direction:column;gap:12px;">
      <div class="drawer-row-between"><span class="drawer-section-label">SANDBOX SHELL</span><span class="drawer-muted" id="termInfo">connecting…</span></div>
      <div class="terminal-host" id="terminalHost"></div>
      <div class="drawer-muted">Commands run inside the project sandbox (the same environment agents use).</div></div>`;
    try { await loadXterm(); } catch (error) {
      $('terminalHost').innerHTML = `<div style="color:#F87171;padding:12px;font-family:var(--font-mono)">${escapeHtml(error.message)}</div>`;
      return;
    }
    if (currentDrawer !== 'terminal') return;
    const term = new window.Terminal({ fontFamily: "'JetBrains Mono', monospace", fontSize: 13, cursorBlink: true,
      theme: { background: '#0F172A', foreground: '#E2E8F0' } });
    const fit = new window.FitAddon.FitAddon();
    term.loadAddon(fit);
    term.open($('terminalHost'));
    fit.fit();
    const ws = new WebSocket(wsUrl('/api/terminal', { cols: term.cols, rows: term.rows, workspace: currentWorkspaceId() }));
    ws.onmessage = (message) => {
      const data = JSON.parse(message.data);
      if (data.type === 'stdout') term.write(data.data);
      else if (data.type === 'ready') { const info = $('termInfo'); if (info) info.textContent = `${data.sandbox.kind} · ${data.sandbox.isolation || data.sandbox.image || ''}`; }
      else if (data.type === 'exit') term.write('\r\n[process exited]\r\n');
      else if (data.type === 'error') term.write(`\r\n\x1b[31m${data.message}\x1b[0m\r\n`);
    };
    ws.onclose = () => { const info = $('termInfo'); if (info) info.textContent = 'disconnected'; };
    const dataSub = term.onData((data) => { if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'stdin', data })); });
    const observer = new ResizeObserver(() => {
      try { fit.fit(); } catch (_) { return; }
      if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'resize', cols: term.cols, rows: term.rows }));
    });
    observer.observe($('terminalHost'));
    term.focus();
    drawerCleanup = () => { observer.disconnect(); dataSub.dispose(); ws.close(); term.dispose(); };
  }

  function extensionsNav() {
    const tabs = { plugins: 'Plugins', mcp: 'Connectors', skills: 'Skills' };
    return `<nav class="extensions-nav" aria-label="Extensions">${Object.entries(tabs).map(([id, label]) =>
      `<button type="button" data-extension="${id}" aria-pressed="${currentDrawer === id}">${label}</button>`
    ).join('')}</nav>`;
  }
  drawerBody.addEventListener('click', (event) => {
    const target = event.target.closest('[data-extension]')?.dataset.extension;
    if (target === 'mcp') renderMcpDrawer();
    if (target === 'plugins') renderPluginsDrawer();
    if (target === 'skills') renderSkillsDrawer();
  });

  const connectors = [
    { name: 'GitHub', url: 'https://api.githubcopilot.com/mcp/', token: 'Personal access token',
      description: 'Browse repositories, issues and pull requests in read-only mode.' },
    { name: 'Context7', url: 'https://mcp.context7.com/mcp', token: 'API key (optional)',
      description: 'Look up library documentation and examples.' },
    { name: 'Memory', command: 'npx', args: ['-y', '@modelcontextprotocol/server-memory'],
      description: 'Store and retrieve a local knowledge graph.' },
    { name: 'Fetch', command: 'uvx', args: ['mcp-server-fetch'],
      description: 'Read web pages through a local MCP server.' },
  ];

  async function renderMcpDrawer() {
    openDrawer('Connectors & MCP', 'mcp');
    const revision = drawerRevision;
    const refresh = () => { if (revision === drawerRevision) renderMcpDrawer(); };
    let health;
    let servers = [];
    try { [health, servers] = await Promise.all([api.get('/api/system/health?probe=false'), api.get('/api/mcp/servers')]); }
    catch (error) { if (revision !== drawerRevision) return; drawerBody.innerHTML = `<div class="drawer-card">Could not load MCP status: ${escapeHtml(error.message)}</div>`; return; }
    if (revision !== drawerRevision) return;
    const builtin = health.mcp?.builtin || [];
    const engine = health.decision_engine?.active || engineName;
    const descriptions = ['Model assignment & zero-hallucination critic', 'Multi-agent state graph & artifact handoff',
      'Native file I/O, process execution & testing'];
    const statusOf = (ok, label) => `<span class="${ok ? 'status-text-ok' : 'status-text-bad'}">${escapeHtml(label || (ok ? 'Active' : 'Unavailable'))}</span>`;
    drawerBody.innerHTML = `<div style="display:flex;flex-direction:column;gap:14px;">
      ${extensionsNav()}
      <div class="drawer-section-label">Connect a service</div>
      <div class="drawer-muted">Agents with mcp.call can use connected tools. Local servers download and run code on this computer.</div>
      <div class="connector-list">${connectors.map((c, i) => {
        const saved = servers.find((server) => server.name.toLowerCase() === c.name.toLowerCase());
        return `<details class="drawer-card connector" data-connector="${i}">
          <summary>${c.name}<span>${saved ? escapeHtml(saved.status) : c.url ? 'Remote' : 'Local'}</span></summary>
          <p>${c.description}</p><code>${c.url || [c.command, ...c.args].join(' ')}</code>
          ${saved ? '<p>Manage this connection under Your MCP servers.</p>' : `
          ${c.token ? `<label>${c.token}<input type="password" class="drawer-input" autocomplete="off" spellcheck="false"></label>` : ''}
          <button class="chip-btn primary" type="button">${c.url ? 'Connect' : 'Install and connect'}</button>`}
        </details>`;
      }).join('')}</div>
      <details><summary class="drawer-section-label">System tools</summary>
      <div style="display:flex;flex-direction:column;gap:10px;">${builtin.map((b, i) => `
        <div class="drawer-card drawer-row-between"><div><strong>${escapeHtml(i === 0 ? `${engine} Decision & Verifier Engine` : b.name)}</strong>
        <div style="font-size:11.5px;color:var(--text-secondary);">${escapeHtml(i === 2 && b.kind ? `${descriptions[i]} · ${b.kind}${b.local_unsafe_exec && b.kind === 'local' ? ' (no isolation)' : ''}` : descriptions[i] || '')}</div></div>
        ${statusOf(b.ok !== false && b.available !== false, i === 0 ? (b.primary?.mode === 'shadow' ? `Active · ${engine}` : 'Active') : null)}</div>`).join('')}</div>
      </details>
      <div class="drawer-section-label">Your MCP servers</div>
      <div style="display:flex;flex-direction:column;gap:10px;" id="mcpServers">${servers.map((s) => `
        <div class="drawer-card" data-id="${escapeHtml(s.id)}"><div class="drawer-row-between"><strong>${escapeHtml(s.name)}</strong>
          <span class="${s.status === 'connected' ? 'status-text-ok' : s.status === 'error' ? 'status-text-bad' : 'status-text-warn'}">${escapeHtml(s.status)}</span></div>
          <div class="drawer-muted">${escapeHtml(s.transport)} · ${escapeHtml(s.transport === 'stdio' ? `${s.command} ${(s.args || []).join(' ')}` : s.url)}</div>
          ${s.tools?.length ? `<div class="drawer-muted">Tools: ${s.tools.map(escapeHtml).join(', ')}</div>` : ''}
          ${s.error ? `<div class="status-text-bad" style="font-weight:400">${escapeHtml(s.error)}</div>` : ''}
          <div style="display:flex;gap:6px;margin-top:8px"><label class="drawer-muted" style="display:flex;align-items:center;gap:6px"><input type="checkbox" class="toggle-input" data-act="toggle" ${s.enabled ? 'checked' : ''}> Enabled</label>
          <button class="chip-btn" type="button" data-act="health">Check</button><button class="chip-btn danger" type="button" data-act="delete">Remove</button></div></div>`).join('') || '<div class="drawer-muted">No MCP servers yet.</div>'}</div>
      <details class="drawer-card" id="customMcp"><summary>Add custom MCP server</summary>
        <p class="drawer-muted">Only add trusted servers. Commands run directly on this computer. Use env or headers for secrets.</p>
        <div style="display:flex;flex-direction:column;gap:8px;margin-top:10px">
          <textarea class="drawer-input drawer-textarea" id="mcpJson" rows="9" spellcheck="false"
            placeholder='{"mcpServers": {
  "filesystem": {
    "command": "npx",
    "args": ["-y", "@modelcontextprotocol/server-filesystem", "/path/to/dir"],
    "env": { "KEY": "value" }
  }
}}'
            style="min-height:150px"></textarea>
          <div class="drawer-muted" style="font-size:11px;line-height:1.5">Paste a Cursor / Claude&nbsp;Desktop-style JSON config — the full
            <code>{"mcpServers": {...}}</code> map or a named
            <code>{"name": ..., "command": ..., "args": [...]}</code> object. Remote servers use <code>{"url": ...}</code> with optional
            <code>"type": "http" | "sse"</code> and <code>"headers"</code>.</div>
          <button class="chip-btn primary" type="button" id="mcpAdd">Add server</button></div></details></div>`;
    drawerBody.querySelectorAll('[data-connector] button').forEach((button) => {
      button.addEventListener('click', async () => {
        const card = button.closest('[data-connector]');
        const c = connectors[card.dataset.connector];
        const input = card.querySelector('input');
        const token = input?.value.trim();
        if (c.name === 'GitHub' && !token) { input.focus(); showToast('Enter a GitHub token'); return; }
        const headers = token ? { Authorization: 'Bearer ' + token } : {};
        if (c.name === 'GitHub') headers['X-MCP-Readonly'] = 'true';
        const config = c.url ? { transport: 'http', url: c.url, headers }
          : { transport: 'stdio', command: c.command, args: c.args };
        if (input) input.value = '';
        button.disabled = true;
        button.textContent = 'Connecting…';
        try {
          const server = await api.post('/api/mcp/servers', { name: c.name, ...config });
          showToast(`${server.name} · ${server.status}`);
          refresh();
        } catch (error) {
          button.disabled = false;
          button.textContent = 'Try again';
          showToast(error.message);
        }
      });
    });
    $('mcpAdd').addEventListener('click', async (event) => {
      const raw = $('mcpJson').value.trim();
      if (!raw) { showToast('Paste a JSON config first'); return; }
      let parsed;
      try { parsed = JSON.parse(raw); }
      catch (error) { showToast(`Invalid JSON: ${error.message}`); return; }
      // Accept the Cursor / Claude Desktop formats:
      //  1. {"mcpServers": { "<name>": { ... } }}  — full map, multiple servers
      //  2. { "name": "...", "command"|"url": ... } — single named server
      //  3. { "command"|"url": ... }               — bare server (map fallback)
      let entries;
      if (parsed && typeof parsed === 'object' && parsed.mcpServers && typeof parsed.mcpServers === 'object') {
        entries = Object.entries(parsed.mcpServers);
      } else if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)
          && (parsed.command || parsed.url)) {
        entries = [[parsed.name || '', parsed]];
      } else if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        entries = Object.entries(parsed);
      } else { showToast('Unrecognized format — expected {"mcpServers": {...}}'); return; }
      if (!entries.length) { showToast('No servers found in the JSON'); return; }
      event.currentTarget.disabled = true;
      const results = [];
      for (const [mapName, cfg] of entries) {
        if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) { results.push(`${mapName || 'server'}: skipped (bad config)`); continue; }
        const serverName = String(cfg.name || mapName || '').trim();
        if (!serverName) { results.push('server: skipped (missing name)'); continue; }
        const body = { name: serverName, enabled: cfg.enabled !== false && cfg.disabled !== true };
        if (cfg.url) {
          body.url = String(cfg.url);
          const type = String(cfg.transport || cfg.type || '').toLowerCase();
          body.transport = type === 'sse' ? 'sse'
            : (type === 'http' || type === 'streamable-http' || type === 'streamable_http') ? 'http'
            : (/\/sse/i.test(body.url) ? 'sse' : 'http');
          if (cfg.headers && typeof cfg.headers === 'object') body.headers = cfg.headers;
        } else if (cfg.command) {
          body.transport = 'stdio';
          body.command = String(cfg.command);
          body.args = Array.isArray(cfg.args) ? cfg.args.map(String)
            : String(cfg.args || '').trim().split(/\s+/).filter(Boolean);
          if (cfg.env && typeof cfg.env === 'object') body.env = cfg.env;
        } else { results.push(`${serverName}: skipped (needs "command" or "url")`); continue; }
        try {
          const s = await api.post('/api/mcp/servers', body);
          results.push(`${s.name}: ${s.status}`);
        } catch (error) {
          results.push(`${serverName}: failed (${error.message})`);
        }
      }
      showToast(results.join(' · '));
      refresh();
    });
    drawerBody.querySelectorAll('#mcpServers [data-id]').forEach((card) => {
      const id = card.dataset.id;
      card.querySelector('[data-act="toggle"]').addEventListener('change', async (e) => {
        try { await api.patch(`/api/mcp/servers/${id}`, { enabled: e.target.checked }); refresh(); } catch (error) { e.target.checked = !e.target.checked; showToast(error.message); }
      });
      card.querySelector('[data-act="health"]').addEventListener('click', async () => {
        try { const h = await api.get(`/api/mcp/servers/${id}/health`); showToast(h.ok ? `Healthy · ${h.latency_ms} ms` : `Unhealthy: ${h.error || h.status}`); }
        catch (error) { showToast(error.message); }
      });
      card.querySelector('[data-act="delete"]').addEventListener('click', async () => {
        try { await api.del(`/api/mcp/servers/${id}`); refresh(); } catch (error) { showToast(error.message); }
      });
    });
  }

  // ---- Plugins ----------------------------------------------------------------
  async function renderPluginsDrawer() {
    openDrawer('Plugins & connectors', 'plugins');
    let plugins;
    try { plugins = await api.get('/api/plugins'); } catch (error) { drawerBody.innerHTML = `<div class="drawer-card">${escapeHtml(error.message)}</div>`; return; }
    if (currentDrawer !== 'plugins') return;
    drawerBody.innerHTML = `<div style="display:flex;flex-direction:column;gap:12px;">${extensionsNav()}
      <div class="drawer-section-label">Agent plugins</div>${plugins.map((p) => `
      <div class="drawer-card drawer-row-between"><div><strong>${escapeHtml(p.name)}</strong>
        <div class="drawer-muted">${escapeHtml(p.description)}</div>
        ${p.builtin ? '' : `<div class="drawer-muted">v${escapeHtml(p.version)} · ${escapeHtml(p.source)}${p.error ? ` · <span class="status-text-bad">${escapeHtml(p.error)}</span>` : ''}</div>`}</div>
        <input type="checkbox" class="toggle-input" aria-label="${escapeHtml(p.name)}" ${p.error ? 'disabled' : ''} data-id="${escapeHtml(p.id)}" ${p.enabled ? 'checked' : ''} /></div>`).join('')}</div>`;
    drawerBody.querySelectorAll('input[data-id]').forEach((input) => {
      input.addEventListener('change', async () => {
        try {
          const updated = await api.patch(`/api/plugins/${encodeURIComponent(input.dataset.id)}`, { enabled: input.checked });
          showToast(`${updated.name} ${updated.enabled ? 'enabled' : 'disabled'}`);
        } catch (error) { input.checked = !input.checked; showToast(error.message); }
      });
    });
  }

  // ---- History --------------------------------------------------------------
  let historyCursor = null;
  let historyItems = [];
  let historyRequest = 0;
  let recentRequest = 0;
  let conversationRefreshTimer;

  function conversationGroup(iso) {
    const date = new Date(iso);
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const yesterday = new Date(today); yesterday.setDate(yesterday.getDate() - 1);
    const week = new Date(today); week.setDate(week.getDate() - 7);
    const month = new Date(today); month.setDate(month.getDate() - 30);
    if (date >= today) return 'Today';
    if (date >= yesterday) return 'Yesterday';
    if (date >= week) return 'Previous 7 days';
    if (date >= month) return 'Previous 30 days';
    return Number.isNaN(date.getTime()) ? 'Older' : date.toLocaleDateString([], { month: 'long', year: 'numeric' });
  }

  // ---- Row "⋯" actions menu (ZCode-style dropdown on each conversation row) ----
  let rowActionsMenu = null;
  let rowActionsTarget = null; // { id, title }

  function ensureRowActionsMenu() {
    if (rowActionsMenu) return rowActionsMenu;
    rowActionsMenu = document.createElement('div');
    rowActionsMenu.className = 'row-actions-menu';
    rowActionsMenu.setAttribute('role', 'menu');
    rowActionsMenu.hidden = true;
    rowActionsMenu.innerHTML = `
      <button class="row-actions-item" data-act="rename" type="button" role="menuitem">Rename</button>
      <button class="row-actions-item" data-act="move" type="button" role="menuitem">Move to project</button>
      <button class="row-actions-item" data-act="branch" type="button" role="menuitem">Branch</button>
      <div class="row-actions-sep" role="separator"></div>
      <button class="row-actions-item danger" data-act="delete" type="button" role="menuitem">Delete</button>`;
    document.body.appendChild(rowActionsMenu);
    rowActionsMenu.addEventListener('click', (e) => {
      const item = e.target.closest('.row-actions-item');
      if (!item || !rowActionsTarget) return;
      const { id, title } = rowActionsTarget;
      closeRowActionsMenu();
      if (item.dataset.act === 'rename') renameConversationById(id, title);
      else if (item.dataset.act === 'move') moveConversationById(id);
      else if (item.dataset.act === 'branch') branchConversationById(id);
      else if (item.dataset.act === 'delete') deleteConversationById(id);
    });
    document.addEventListener('click', (e) => {
      if (rowActionsMenu.hidden || e.target.closest('.row-kebab')) return;
      if (!rowActionsMenu.contains(e.target)) closeRowActionsMenu();
    });
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !rowActionsMenu.hidden) closeRowActionsMenu(); });
    window.addEventListener('resize', closeRowActionsMenu);
    return rowActionsMenu;
  }

  function openRowActionsMenu(btn, target) {
    const menu = ensureRowActionsMenu();
    rowActionsTarget = target;
    const rect = btn.getBoundingClientRect();
    menu.style.left = `${Math.max(8, rect.right - 186)}px`;
    menu.hidden = false;
    // Flip above the kebab when the menu would overflow the viewport bottom.
    const h = menu.offsetHeight;
    let top = rect.bottom + 6;
    if (top + h > window.innerHeight - 8) top = Math.max(8, rect.top - h - 6);
    menu.style.top = `${top}px`;
  }

  function closeRowActionsMenu() {
    if (rowActionsMenu) rowActionsMenu.hidden = true;
    rowActionsTarget = null;
  }

  function chatRow(conversation, compact = false) {
    const row = document.createElement('div');
    row.className = `conversation-row${conversation.id === conversationId ? ' selected' : ''}${compact ? ' compact' : ''}`;
    row.tabIndex = 0;
    row.setAttribute('role', 'button');
    row.dataset.conversationId = conversation.id;
    row.setAttribute('aria-current', conversation.id === conversationId ? 'true' : 'false');
    row.title = conversation.title || 'Untitled conversation';
    const active = Array.isArray(conversation.active_runs) ? conversation.active_runs.length : Number(conversation.active_runs) || 0;
    const count = Number(conversation.message_count) || 0;
    const preview = typeof conversation.last_message === 'string' ? conversation.last_message : conversation.last_message?.content || '';
    const time = compact ? relTime(conversation.updated_at || conversation.created_at)
      : formatTime(conversation.updated_at || conversation.created_at);
    row.innerHTML = `<div class="conversation-row-top">${modeBadge(conversation.mode)}<strong>${escapeHtml(conversation.title || 'Untitled conversation')}</strong>${active ? '<span class="conversation-live">Active</span>' : ''}${compact && time ? `<span class="conversation-time">${escapeHtml(time)}</span>` : ''}<span class="row-kebab" role="button" aria-label="Conversation actions" title="Conversation actions"><svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor"><circle cx="5" cy="12" r="2"/><circle cx="12" cy="12" r="2"/><circle cx="19" cy="12" r="2"/></svg></span></div>
      ${!compact && preview ? `<div class="conversation-preview">${escapeHtml(preview.slice(0, 180))}</div>` : ''}
      ${!compact ? `<div class="conversation-meta"><span>${count} message${count === 1 ? '' : 's'}</span><span>${escapeHtml(time)}</span></div>` : ''}`;
    row.addEventListener('click', (e) => {
      if (e.target.closest('.row-kebab')) return; // kebab handles its own click
      openConversation(conversation.id);
    });
    row.addEventListener('keydown', (e) => {
      if ((e.key === 'Enter' || e.key === ' ') && !e.target.closest('.row-kebab')) {
        e.preventDefault();
        openConversation(conversation.id);
      }
    });
    row.querySelector('.row-kebab').addEventListener('click', (e) => {
      e.stopPropagation();
      const menu = ensureRowActionsMenu();
      const openForSame = !menu.hidden && rowActionsTarget && rowActionsTarget.id === conversation.id;
      if (openForSame) closeRowActionsMenu();
      else openRowActionsMenu(e.currentTarget, { id: conversation.id, title: conversation.title || 'Untitled conversation' });
    });
    return row;
  }

  function renderConversationRows(container, items, compact = false) {
    container.innerHTML = '';
    if (!items.length) {
      container.innerHTML = `<div class="conversation-empty"><strong>${compact ? 'A fresh start' : 'No conversations found'}</strong><span>${compact ? 'Your conversations will appear here.' : 'Start a new task, or try a different search or mode.'}</span></div>`;
      return;
    }
    let group = null;
    const sorted = [...items].sort((a, b) => new Date(b.updated_at || b.created_at) - new Date(a.updated_at || a.created_at));
    sorted.forEach((conversation) => {
      const nextGroup = conversationGroup(conversation.updated_at || conversation.created_at);
      if (group !== nextGroup) {
        group = nextGroup;
        const heading = document.createElement('div');
        heading.className = 'conversation-group-label';
        heading.textContent = group;
        container.appendChild(heading);
      }
      container.appendChild(chatRow(conversation, compact));
    });
  }

  // ---- Projects sidebar (ZCode-style: project folders with their chats nested
  // underneath, standalone chats listed below) ------------------------------
  let projectsCache = [];
  let lastSidebarConversations = [];
  let sidebarRequest = 0;
  const ACTIVE_PROJECT_KEY = () => `jevora_active_project:${currentUser?.id || 'local'}`;

  function getActiveProject() {
    try { return JSON.parse(localStorage.getItem(ACTIVE_PROJECT_KEY()) || 'null'); } catch (_) { return null; }
  }

  function updateWorkspaceLabel() {
    const label = $('workspaceLabel');
    if (!label) return;
    const id = currentWorkspaceId();
    label.textContent = id ? projectsCache.find((p) => p.id === id)?.name || 'Project' : 'Open folder';
  }

  $('workspaceBtn')?.addEventListener('click', () => openFolderPicker(null));

  function setActiveProject(project) {
    try {
      if (project) localStorage.setItem(ACTIVE_PROJECT_KEY(), JSON.stringify({ id: project.id, name: project.name }));
      else localStorage.removeItem(ACTIVE_PROJECT_KEY());
    } catch (_) { /* private browsing */ }
    renderProjectsSection();
    if (project) showToast(`New chats will be created in “${project.name}”`);
  }

  // Start a fresh chat scoped to a project (or standalone when project is null).
  function startChatInProject(project) {
    setActiveProject(project);
    if (!project) showToast('New chats will be created without a project');
    resetConversation(project ? `New chat in “${project.name}”` : 'Started standalone chat');
    agentInput?.focus();
  }

  function expandedProjects() {
    let ids = [];
    try { ids = JSON.parse(localStorage.getItem('jevora_expanded_projects') || '[]'); } catch (_) { ids = []; }
    return new Set(Array.isArray(ids) ? ids : []);
  }

  function toggleExpandedProject(id) {
    const set = expandedProjects();
    if (set.has(id)) set.delete(id); else set.add(id);
    try { localStorage.setItem('jevora_expanded_projects', JSON.stringify([...set])); } catch (_) { /* ignore */ }
  }

  async function loadProjects() {
    try { projectsCache = await api.get('/api/projects'); }
    catch (_) { projectsCache = []; }
    return projectsCache;
  }

  function projectRow(project, chats) {
    const active = getActiveProject();
    const isActive = active?.id === project.id;
    const expanded = expandedProjects().has(project.id);
    const wrap = document.createElement('div');
    wrap.className = `project-group${isActive ? ' active-project' : ''}`;
    const head = document.createElement('button');
    head.type = 'button';
    head.className = 'project-row';
    head.title = `${project.name}${project.root_path ? `\n${project.root_path}` : ''}`;
    head.innerHTML = `<span class="project-caret">${expanded ? '▾' : '▸'}</span>
      <span class="project-folder">${folderSvg}</span>
      <strong>${escapeHtml(project.name)}</strong>
      ${isActive ? '<span class="project-active-pill">Active</span>' : ''}
      <span class="project-count">${chats.length || ''}</span>
      <span class="project-add-chat" role="button" tabindex="0" title="New chat in this project">${plusSvg}</span>
      ${project.is_default ? '' : `<span class="project-add-chat project-del" role="button" tabindex="0" title="Delete project">${trashSvg}</span>`}`;
    head.addEventListener('click', () => {
      toggleExpandedProject(project.id);
      setActiveProject(isActive ? null : { id: project.id, name: project.name });
    });
    const deleteBtn = head.querySelector('.project-del');
    if (deleteBtn) {
      const deleteProject = async () => {
        const msg = chats.length
          ? `Delete project “${project.name}”? Its ${chats.length} chat${chats.length === 1 ? '' : 's'} will become standalone conversations.`
          : `Delete project “${project.name}”?`;
        if (!window.confirm(msg)) return;
        try {
          await api.del(`/api/projects/${encodeURIComponent(project.id)}`);
          if (getActiveProject()?.id === project.id) setActiveProject(null);
          showToast(`Project “${project.name}” deleted${chats.length ? ` · ${chats.length} chat${chats.length === 1 ? '' : 's'} moved to standalone` : ''}`);
          refreshConversationLists();
        } catch (error) { showToast(`Delete failed: ${error.message}`); }
      };
      deleteBtn.addEventListener('click', (e) => { e.stopPropagation(); deleteProject(); });
      deleteBtn.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); e.stopPropagation(); deleteProject(); }
      });
    }
    const addBtn = head.querySelector('.project-add-chat');
    addBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      startChatInProject({ id: project.id, name: project.name });
    });
    addBtn.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        e.stopPropagation();
        startChatInProject({ id: project.id, name: project.name });
      }
    });
    wrap.appendChild(head);
    if (expanded) {
      const list = document.createElement('div');
      list.className = 'project-chats';
      if (chats.length) chats.forEach((c) => list.appendChild(chatRow(c, true)));
      else {
        const empty = document.createElement('button');
        empty.type = 'button';
        empty.className = 'project-chat-empty project-chat-new';
        empty.title = `Start a chat in ${project.name}`;
        empty.textContent = 'No chats in this project yet — start one here';
        empty.addEventListener('click', () => startChatInProject({ id: project.id, name: project.name }));
        list.appendChild(empty);
      }
      wrap.appendChild(list);
    }
    return wrap;
  }

  const folderSvg = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/></svg>';
  const plusSvg = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/></svg>';
  const trashSvg = '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/></svg>';

  function renderProjectsSection(conversations) {
    if (conversations) lastSidebarConversations = conversations;
    const items = conversations || lastSidebarConversations;
    updateWorkspaceLabel();
    const container = $('sidebarProjects');
    if (!container) return;
    container.innerHTML = '';
    const byProject = new Map();
    const standalone = [];
    items.forEach((c) => {
      if (c.project_id && projectsCache.some((p) => p.id === c.project_id)) {
        if (!byProject.has(c.project_id)) byProject.set(c.project_id, []);
        byProject.get(c.project_id).push(c);
      } else standalone.push(c);
    });
    // Projects header with the create / open-folder actions
    const head = document.createElement('div');
    head.className = 'conversation-section-label projects-header';
    head.innerHTML = '<span>Projects</span><span class="projects-actions">' +
      `<button class="sidebar-mini-btn" id="openFolderBtn" type="button" title="Open existing folder as a project">${folderSvg}</button>` +
      `<button class="sidebar-mini-btn" id="newProjectBtn" type="button" title="New project">${plusSvg}</button></span>`;
    container.appendChild(head);
    head.querySelector('#newProjectBtn').addEventListener('click', createProjectFlow);
    head.querySelector('#openFolderBtn').addEventListener('click', () => openFolderPicker(null));

    if (projectsCache.length) {
      projectsCache.forEach((project) => container.appendChild(projectRow(project, byProject.get(project.id) || [])));
    } else {
      const none = document.createElement('div');
      none.className = 'project-chat-empty';
      none.textContent = 'Use + to create a project.';
      container.appendChild(none);
    }

    const chatsLabel = document.createElement('div');
    chatsLabel.className = 'conversation-section-label chats-label label-with-actions';
    chatsLabel.innerHTML = `<span>${projectsCache.length ? 'Chats' : 'Recent conversations'}</span>` +
      `<button class="sidebar-mini-btn" id="newStandaloneChatBtn" type="button" title="New chat without a project">${plusSvg}</button>`;
    chatsLabel.querySelector('#newStandaloneChatBtn').addEventListener('click', () => startChatInProject(null));
    container.appendChild(chatsLabel);
    const chatsBox = document.createElement('div');
    if (standalone.length) standalone.forEach((c) => chatsBox.appendChild(chatRow(c, true)));
    else chatsBox.innerHTML = `<div class="conversation-empty"><span>No conversations yet.</span></div>`;
    container.appendChild(chatsBox);
  }

  async function createProjectFlow() {
    const name = await askText('New project name', 'my-project');
    if (name === null) return;
    const trimmed = name.trim();
    if (!trimmed) { showToast('Project name cannot be empty'); return; }
    try {
      const project = await api.post('/api/projects', { name: trimmed });
      showToast(`Project “${project.name}” created`);
      await loadProjects();
      const set = expandedProjects(); set.add(project.id);
      try { localStorage.setItem('jevora_expanded_projects', JSON.stringify([...set])); } catch (_) { /* ignore */ }
      setActiveProject({ id: project.id, name: project.name });
      renderProjectsSection(await fetchSidebarConversations());
    } catch (error) { showToast(`Create failed: ${error.message}`); }
  }

  async function openFolderPicker(project) {
    let path = null;
    if (window.jevora?.chooseFolder) {
      path = await window.jevora.chooseFolder();
    } else {
      path = await pickFolderPath();
    }
    if (!path) return;
    try {
      const opened = await api.post('/api/projects/open', { path });
      showToast(`Opened folder “${opened.name}”`);
      await loadProjects();
      const set = expandedProjects(); set.add(opened.id);
      try { localStorage.setItem('jevora_expanded_projects', JSON.stringify([...set])); } catch (_) { /* ignore */ }
      setActiveProject({ id: opened.id, name: opened.name });
      renderProjectsSection(await fetchSidebarConversations());
    } catch (error) { showToast(`Could not open folder: ${error.message}`); }
  }

  async function fetchSidebarConversations() {
    const page = await api.get('/api/conversations?limit=80');
    return [...page.items].sort((a, b) => new Date(b.updated_at || b.created_at) - new Date(a.updated_at || a.created_at));
  }

  async function loadRecentConversations() {
    const container = $('sidebarProjects');
    if (!container) return;
    const request = ++sidebarRequest;
    if (!container.children.length) container.innerHTML = '<div class="conversation-loading" role="status">Loading conversations…</div>';
    try {
      const [conversations] = await Promise.all([fetchSidebarConversations(), loadProjects()]);
      if (request !== sidebarRequest) return;
      renderProjectsSection(conversations);
    } catch (_) {
      if (request !== sidebarRequest) return;
      container.innerHTML = '<div class="conversation-empty"><span>Conversations are unavailable.</span><button class="chip-btn" type="button">Try again</button></div>';
      container.querySelector('button').addEventListener('click', loadRecentConversations);
    }
  }

  function refreshConversationLists() {
    clearTimeout(conversationRefreshTimer);
    conversationRefreshTimer = setTimeout(() => {
      loadRecentConversations();
      refreshRunSwitcher();
      if (currentDrawer === 'history') loadHistory(false);
    }, 200);
  }

  // ---- Background-run switcher: conversations with runs still in flight ----
  const runSwitcher = document.createElement('div');
  runSwitcher.className = 'run-switcher';
  runSwitcher.hidden = true;
  document.body.appendChild(runSwitcher);

  function renderRunSwitcherPills(items) {
    const active = items.filter((c) => (c.active_runs || 0) > 0);
    runSwitcher.hidden = !active.length;
    runSwitcher.innerHTML = active.map((c) => `
      <button type="button" class="run-switch-pill${c.id === conversationId ? ' current' : ''}"
              data-conversation-id="${escapeHtml(c.id)}" title="${escapeHtml(c.title || 'Conversation')}">
        <span class="rsp-dot"></span><span>${escapeHtml((c.title || 'Conversation').slice(0, 34))}</span>
        <span class="rsp-count">${Array.isArray(c.active_run_ids) ? c.active_run_ids.length : c.active_runs}</span>
      </button>`).join('');
    runSwitcher.querySelectorAll('button[data-conversation-id]').forEach((btn) => {
      btn.addEventListener('click', () => openConversation(btn.dataset.conversationId));
    });
  }

  async function refreshRunSwitcher() {
    try {
      const page = await api.get('/api/conversations?limit=20');
      renderRunSwitcherPills(page.items);
    } catch (_) { /* backend offline */ }
  }

  async function renderHistoryDrawer(focusSearch = false) {
    openDrawer('Conversations', 'history');
    historyCursor = null;
    historyItems = [];
    drawerBody.innerHTML = `<div class="conversation-history">
      <div class="conversation-history-intro">Pick up where you left off.</div>
      <div class="conversation-filters"><input class="drawer-input" id="historyQuery" placeholder="Search conversations…" aria-label="Search conversations" type="search">
      <select class="drawer-select" id="historyMode" aria-label="Filter conversations by mode"><option value="">All modes</option><option value="build">Build</option><option value="chat">Chat</option><option value="research">Research</option><option value="analysis">Analysis</option></select></div>
      <div id="historyList" aria-live="polite"></div>
      <button class="chip-btn" type="button" id="historyMore" hidden>Load more conversations</button></div>`;
    let debounce;
    $('historyQuery').addEventListener('input', () => {
      ++historyRequest; // Invalidate the previous query immediately, before debounce.
      clearTimeout(debounce);
      $('historyMore').hidden = true;
      debounce = setTimeout(() => loadHistory(false), 250);
    });
    $('historyMode').addEventListener('change', () => { clearTimeout(debounce); loadHistory(false); });
    $('historyMore').addEventListener('click', () => loadHistory(true));
    drawerCleanup = () => { clearTimeout(debounce); ++historyRequest; };
    if (focusSearch) $('historyQuery').focus();
    await loadHistory(false);
  }

  async function loadHistory(append) {
    const list = $('historyList');
    if (!list || currentDrawer !== 'history') return;
    const request = ++historyRequest;
    const more = $('historyMore');
    more.disabled = true;
    if (!append) {
      historyCursor = null;
      historyItems = [];
      more.hidden = true;
      list.innerHTML = '<div class="conversation-loading" role="status">Loading conversations…</div>';
    }
    const params = new URLSearchParams({ limit: '50' });
    if ($('historyQuery')?.value) params.set('q', $('historyQuery').value);
    if ($('historyMode')?.value) params.set('mode', $('historyMode').value);
    if (append && historyCursor) params.set('cursor', historyCursor);
    try {
      const page = await api.get(`/api/conversations?${params}`);
      if (request !== historyRequest || currentDrawer !== 'history') return;
      historyCursor = page.next_cursor;
      historyItems = [...new Map([...historyItems, ...page.items].map((item) => [item.id, item])).values()];
      renderConversationRows(list, historyItems);
      more.hidden = !historyCursor;
    } catch (error) {
      if (request !== historyRequest || currentDrawer !== 'history') return;
      if (!append) {
        list.innerHTML = `<div class="conversation-empty"><strong>Could not load conversations</strong><span>${escapeHtml(error.message)}</span><button class="chip-btn" type="button">Try again</button></div>`;
        list.querySelector('button').addEventListener('click', () => loadHistory(false));
      } else showToast(`Could not load more conversations: ${error.message}`);
    } finally { if (request === historyRequest) more.disabled = false; }
  }

  async function openConversation(id, { restoring = false } = {}) {
    const revision = beginConversationSession(false);
    selectedAgent = null;
    document.querySelector('.left-tab[data-left-tab="build"]')?.click();
    renderAttachments();
    closeDrawer();
    ensureChatStage();
    agentInput.value = '';
    agentInput.style.height = 'auto';
    streamContainer.innerHTML = '<div class="conversation-loading" role="status">Opening conversation…</div>';
    conversationLoading = true;
    updateConversationComposer();
    try {
      const conversation = await api.get(`/api/conversations/${encodeURIComponent(id)}`);
      if (revision !== sessionRevision) return false;
      currentMode = conversation.mode === 'general' ? 'research' : conversation.mode || 'chat';
      applyModeSurface();
      activeConversationTitle = conversation.title || 'Untitled conversation';
      conversationProjectId = conversation.project_id || null;
      setConversationId(conversation.id);
      streamContainer.innerHTML = '';
      const unfinished = (conversation.runs || []).filter((run) => !['done', 'failed', 'cancelled', 'canceled'].includes(run.status));
      const unfinishedIds = new Set(unfinished.map((run) => run.id));
      const runById = new Map((conversation.runs || []).map((run) => [run.id, run]));
      const messages = [...(conversation.messages || [])].sort((a, b) => new Date(a.created_at) - new Date(b.created_at));
      messages.forEach((message) => {
        if (message.role === 'user') appendUserBubble(message.content, [], { messageId: message.id });
        else if (message.role === 'assistant' && !unfinishedIds.has(message.run_id)) {
          const run = runById.get(message.run_id);
          const bubble = renderAssistantBubble(message.content, {
            run, sources: run?.meta?.sources || [],
            retry: run ? () => retryRun(run) : null,
          });
          streamContainer.appendChild(bubble);
        }
      });
      if (!messages.length && !unfinished.length) streamContainer.innerHTML = '<div class="conversation-empty"><strong>This conversation is ready</strong><span>Send a message to pick up where you left off.</span></div>';
      unfinished.forEach((run) => {
        const view = new RunView(run.id, `Jevora · ${modeDropdownLabel?.textContent || currentMode}`,
          { minimal: currentMode === 'chat' });
        streamContainer.appendChild(view.el);
        view.setStatus(run.status);
        if (run.escalation) view.showEscalation(run.escalation);
        streamRun(view);
      });
      scrollMessagesToBottom();
      return true;
    } catch (error) {
      if (revision !== sessionRevision) return false;
      if (error.status === 404 || error.status === 403) setConversationId(null);
      streamContainer.innerHTML = `<div class="conversation-empty"><strong>${restoring ? 'Could not restore your conversation' : 'Could not open conversation'}</strong><span>${escapeHtml(error.message)}</span><button class="chip-btn" type="button">Try again</button></div>`;
      streamContainer.querySelector('button').addEventListener('click', () => openConversation(id));
      return false;
    } finally {
      if (revision === sessionRevision) { conversationLoading = false; updateConversationComposer(); }
    }
  }

  async function restoreConversation(revision) {
    if (revision !== sessionRevision) return;
    let savedId;
    try { savedId = localStorage.getItem(conversationStorageKey()); } catch (_) { return; }
    if (savedId) await openConversation(savedId, { restoring: true });
  }

  // ---- VMs ------------------------------------------------------------------
  async function renderVmsDrawer() {
    if (currentDrawer !== 'vms') openDrawer('Sandbox Environments (VMs)', 'vms');
    let data;
    try { data = await api.get('/api/vms'); } catch (error) { drawerBody.innerHTML = `<div class="drawer-card">${escapeHtml(error.message)}</div>`; return; }
    const sandbox = data.sandbox || {};
    drawerBody.innerHTML = `<div style="display:flex;flex-direction:column;gap:12px;">
      <div class="drawer-card"><strong>Sandbox: ${escapeHtml(sandbox.kind || 'unavailable')}</strong>
        <div class="drawer-muted">${sandbox.available ? `${escapeHtml(sandbox.image || '')} · runtime ${escapeHtml(sandbox.runtime || 'runc')} · network ${sandbox.network_default ? 'on' : 'off'}` : escapeHtml(sandbox.reason || '')}</div></div>
      ${data.vms.map((vm) => `<div class="drawer-card" data-id="${escapeHtml(vm.id)}"><div class="drawer-row-between"><strong>${escapeHtml(vm.name)}</strong>
        <span class="${vm.status === 'running' || vm.status === 'ready' ? 'status-text-ok' : vm.status === 'error' || vm.status === 'unavailable' ? 'status-text-bad' : 'status-text-warn'}">${escapeHtml(vm.status)}</span></div>
        <div class="drawer-muted">${escapeHtml(vm.kind)}${vm.selected ? ' · selected for runs & terminal' : ''}</div>
        <div style="display:flex;gap:6px;margin-top:8px">${vm.selected ? '' : '<button class="chip-btn primary" type="button" data-act="select">Select</button>'}
        ${vm.id !== 'default' ? `${vm.status === 'running' ? '<button class="chip-btn" type="button" data-act="stop">Stop</button>' : '<button class="chip-btn" type="button" data-act="start">Start</button>'}
        <button class="chip-btn danger" type="button" data-act="delete">Delete</button>` : ''}</div></div>`).join('')}
      <div style="display:flex;gap:8px"><input class="drawer-input" id="vmName" placeholder="New environment name"><button class="chip-btn primary" type="button" id="vmCreate">Create</button></div></div>`;
    $('vmCreate').addEventListener('click', async () => {
      try { await api.post('/api/vms', { name: $('vmName').value || 'Sandbox' }); renderVmsDrawer(); refreshStatus(); } catch (error) { showToast(error.message); }
    });
    drawerBody.querySelectorAll('[data-id] [data-act]').forEach((btn) => {
      const id = btn.closest('[data-id]').dataset.id;
      btn.addEventListener('click', async () => {
        const act = btn.dataset.act;
        try {
          if (act === 'delete') await api.del(`/api/vms/${id}`); else await api.post(`/api/vms/${id}/${act}`);
          renderVmsDrawer(); refreshStatus();
        } catch (error) { showToast(error.message); }
      });
    });
  }

  // ---- Screen tests & browser control (PRD §3.5) ---------------------------
  function artifactUrl(path) {
    return `/api/artifacts?path=${encodeURIComponent(path)}${api.token ? `&token=${encodeURIComponent(api.token)}` : ''}`;
  }

  async function renderScreenDrawer() {
    if (currentDrawer !== 'screen') openDrawer('Screen Tests & Browser Control', 'screen');
    drawerBody.innerHTML = '<div class="drawer-muted">Loading…</div>';
    let sessions = [];
    try { sessions = await api.get('/api/browser-control/sessions'); }
    catch (error) { drawerBody.innerHTML = `<div class="drawer-card">Could not load browser sessions: ${escapeHtml(error.message)}</div>`; return; }

    drawerBody.innerHTML = `
      <div style="display:flex;flex-direction:column;gap:14px;">
        <div class="drawer-card">
          <div class="drawer-section-label">AUTOMATED SCREEN TEST</div>
          <div class="drawer-muted" style="margin:4px 0 8px">A vision agent drives a real browser to accomplish the goal, then checks your assertions. Screenshots land in the run.</div>
          <input class="drawer-input" id="screenUrl" placeholder="App URL (e.g. http://localhost:3000)">
          <input class="drawer-input" id="screenGoal" placeholder="Goal — e.g. log in and create a note" style="margin-top:6px">
          <input class="drawer-input" id="screenExpect" placeholder='Expect on screen (comma separated) — e.g. Welcome, Dashboard' style="margin-top:6px">
          <button class="chip-btn primary" type="button" id="screenRunBtn" style="margin-top:8px">Run screen test</button>
        </div>
        <div>
          <div class="drawer-section-label">BROWSER SESSIONS</div>
          <div id="screenSessions" style="display:flex;flex-direction:column;gap:10px;margin-top:6px;">
            ${sessions.map((s) => `
              <div class="drawer-card" data-id="${escapeHtml(s.id)}">
                <div class="drawer-row-between"><strong>${escapeHtml(s.name)}</strong>
                  <span class="${s.status === 'running' ? 'status-text-ok' : s.status === 'error' ? 'status-text-bad' : 'status-text-warn'}">${escapeHtml(s.status)}</span></div>
                <div class="drawer-muted">${escapeHtml(s.kind)}${s.headless ? ' · headless' : ''}</div>
                <div class="screen-shot-preview" data-role="shot"></div>
                <div style="display:flex;gap:6px;margin-top:8px;flex-wrap:wrap">
                  <button class="chip-btn" type="button" data-act="shot">Screenshot</button>
                  <button class="chip-btn" type="button" data-act="navigate">Navigate</button>
                  <button class="chip-btn" type="button" data-act="assert">Assert text</button>
                  ${s.status === 'running' ? '<button class="chip-btn" type="button" data-act="stop">Stop</button>'
                                           : '<button class="chip-btn primary" type="button" data-act="start">Start</button>'}
                  <button class="chip-btn danger" type="button" data-act="delete">Delete</button>
                </div>
              </div>`).join('') || '<div class="drawer-muted">No browser sessions yet.</div>'}
          </div>
        </div>
        <div class="drawer-card">
          <div class="drawer-section-label">START A SESSION</div>
          <input class="drawer-input" id="sessionUrl" placeholder="Start URL (optional)" style="margin-top:6px">
          <label class="drawer-muted" style="display:flex;align-items:center;gap:6px;margin-top:8px"><input type="checkbox" class="toggle-input" id="sessionHeadless" checked> Headless</label>
          <button class="chip-btn primary" type="button" id="sessionStartBtn" style="margin-top:8px">Start browser session</button>
          <div class="drawer-muted" style="margin-top:6px">Playwright Chromium; domains outside localhost need SCREEN_ALLOWED_DOMAINS.</div>
        </div>
      </div>`;

    $('screenRunBtn').addEventListener('click', async () => {
      const url = $('screenUrl').value.trim();
      const goal = $('screenGoal').value.trim();
      const expects = $('screenExpect').value.split(',').map((s) => s.trim().replace(/^["']|["']$/g, '')).filter(Boolean);
      if (!url) { showToast('Enter the app URL first'); return; }
      const text = [`/test`, url, goal || 'verify the app works'].join(' ') +
        expects.map((e) => ` expect "${e}"`).join('');
      try {
        const created = await api.post('/api/runs', { text, mode: 'build' });
        showToast('Screen test started — watch it in the conversation');
        closeDrawer();
        if (created.conversation_id) await openConversation(created.conversation_id);
      } catch (error) { showToast(`Could not start the test: ${error.message}`); }
    });

    $('sessionStartBtn').addEventListener('click', async () => {
      const url = $('sessionUrl').value.trim() || null;
      try {
        const created = await api.post('/api/browser-control/sessions',
          { name: 'Manual session', kind: 'playwright', url, headless: $('sessionHeadless').checked });
        await api.post(`/api/browser-control/sessions/${encodeURIComponent(created.id)}/start`, {});
        showToast('Browser session started');
        renderScreenDrawer();
      } catch (error) { showToast(`Could not start a session: ${error.message}`); }
    });

    drawerBody.querySelectorAll('#screenSessions [data-id]').forEach((card) => {
      const id = card.dataset.id;
      const shot = () => card.querySelector('[data-role="shot"]');
      card.querySelectorAll('[data-act]').forEach((btn) => {
        btn.addEventListener('click', async () => {
          const act = btn.dataset.act;
          const base = `/api/browser-control/sessions/${encodeURIComponent(id)}`;
          try {
            if (act === 'shot') {
              const img = await api.get(`${base}/screenshot`);
              shot().innerHTML = `<img src="data:image/png;base64,${img.b64_png}" alt="session screenshot">`;
            } else if (act === 'navigate') {
              const url = await askText('Navigate to URL', 'http://localhost:3000');
              if (!url) return;
              await api.post(`${base}/action`, { action: { action: 'navigate', url } });
              showToast('Navigated');
            } else if (act === 'assert') {
              const value = await askText('Text that should be visible on the page');
              if (!value) return;
              const result = await api.post(`${base}/assert`, { type: 'text_visible', value });
              showToast(`${result.passed ? 'PASS' : 'FAIL'}: ${result.name} ${result.detail || ''}`.trim());
            } else if (act === 'stop') { await api.post(`${base}/stop`, {}); renderScreenDrawer();
            } else if (act === 'start') { await api.post(`${base}/start`, {}); renderScreenDrawer();
            } else if (act === 'delete') { await api.del(base); renderScreenDrawer(); }
          } catch (error) { showToast(`Screen control: ${error.message}`); }
        });
      });
    });
  }

  // ---- Skills (SKILL.md packages the agent loads with use_skill) ------------
  function applySkill(name) {
    if (activeTab === 'agent' || (selectedAgent && !selectedAgent.config?.tool_permissions?.includes('skills.use'))) {
      showToast('Choose an agent with the skills.use permission');
      return false;
    }
    const draft = agentInput.value;
    const command = draft.match(/^\s*\/\S+\s*/)?.[0] || '';
    if (['/run', '/test'].includes(command.trim().toLowerCase())) {
      showToast('This command takes literal arguments. Choose an agent task to apply a skill.');
      return false;
    }
    const prefix = 'Use the ' + name + ' skill. ';
    const body = draft.slice(command.length);
    if (!body.startsWith(prefix)) agentInput.value = (command ? command.trim() + ' ' : '') + prefix + body;
    return true;
  }

  async function renderSkillsDrawer() {
    openDrawer('Skills', 'skills');
    const workspace = currentWorkspaceId();
    let data;
    try { data = await api.get('/api/skills' + (workspace ? '?workspace=' + encodeURIComponent(workspace) : '')); }
    catch (error) {
      if (currentDrawer === 'skills') drawerBody.innerHTML = extensionsNav() + `<p>${escapeHtml(error.message)}</p>`;
      return;
    }
    if (currentDrawer !== 'skills') return;
    const skills = data.skills || [];
    drawerBody.innerHTML = `<div class="extension-stack">
      ${extensionsNav()}
      <div class="drawer-row-between"><strong>${skills.length} available skills</strong>
        <button class="chip-btn" type="button" id="skillsRefresh">Refresh</button></div>
      <details class="drawer-card skill-folders"><summary>Skill folders</summary>
        <p>Use one folder per skill with a SKILL.md file. Project skills override global and built-in skills of the same name.</p>
        <p>Project<br><code>${escapeHtml(data.project_dir)}</code></p>
        <p>Global<br><code>${escapeHtml(data.global_dir)}</code></p>
        ${data.extra_dir ? `<p>Shared ${data.extra_available ? '' : '· folder unavailable'}<br><code>${escapeHtml(data.extra_dir)}</code></p>` : ''}
        <div class="skill-actions">
          <button class="chip-btn" type="button" id="skillsOpenBtn">${window.jevora?.openPath ? 'Open global folder' : 'Copy global path'}</button>
          ${data.can_link && window.jevora?.skillsFolder ? `<button class="chip-btn" type="button" id="skillsLink">Choose shared folder</button>
          <button class="chip-btn" type="button" id="skillsReset">Use default</button>` : ''}
        </div>
      </details>
      <input class="drawer-input" type="search" aria-label="Find a skill" placeholder="Find a skill…" id="skillsFilter">
      <div id="skillsList" class="extension-stack"></div>
    </div>`;
    const list = $('skillsList');
    const filter = $('skillsFilter');
    function render() {
      const query = filter.value.trim().toLowerCase();
      list.innerHTML = ['project', 'builtin', 'global'].map((source) => {
        const group = skills.filter((s) => s.source === source && (s.name + ' ' + s.description).toLowerCase().includes(query));
        if (!group.length) return '';
        const label = source === 'builtin' ? 'Built-in' : source;
        return `<div class="drawer-section-label">${label} · ${group.length}</div>` + group.map((s) => `
          <div class="drawer-card skill-card">
            <div class="drawer-row-between"><strong title="${escapeHtml(s.path)}">${escapeHtml(s.name)}</strong>
            <button class="chip-btn" type="button" data-skill="${escapeHtml(s.name)}">Use</button></div>
            <div class="drawer-muted">${escapeHtml(s.description || 'No description')}</div>
          </div>`).join('');
      }).join('') || '<p class="drawer-muted">No matching skills</p>';
    }
    filter.addEventListener('input', render);
    render();
    list.addEventListener('click', (event) => {
      const name = event.target.closest('[data-skill]')?.dataset.skill;
      if (!name) return;
      if (workspace !== currentWorkspaceId()) { renderSkillsDrawer(); return; }
      if (conversationLoading || !applySkill(name)) return;
      closeDrawer();
      returnToConversation();
      agentInput.dispatchEvent(new Event('input'));
      agentInput.focus();
    });
    $('skillsRefresh').addEventListener('click', renderSkillsDrawer);
    $('skillsOpenBtn').addEventListener('click', async () => {
      if (!window.jevora?.openPath) { await copyText(data.global_dir); return; }
      const result = await window.jevora.openPath(data.global_dir);
      if (result?.ok === false) showToast(result.message);
    });
    for (const id of ['skillsLink', 'skillsReset']) {
      $(id)?.addEventListener('click', async () => {
        try {
          if (await window.jevora.skillsFolder(id === 'skillsReset') && currentDrawer === 'skills') renderSkillsDrawer();
        } catch (error) { showToast(error.message); }
      });
    }
  }

  // ---- Obsidian vault browser (PRD §3.6) -----------------------------------
  async function renderVaultDrawer() {
    if (currentDrawer !== 'vault') openDrawer('Obsidian Vault', 'vault');
    drawerBody.innerHTML = '<div class="drawer-muted">Loading vault…</div>';
    let config;
    let data;
    try {
      [config, data] = await Promise.all([api.get('/api/vault/config'), api.get('/api/vault/runs')]);
    } catch (error) { drawerBody.innerHTML = `<div class="drawer-card">Could not load the vault: ${escapeHtml(error.message)}</div>`; return; }

    drawerBody.innerHTML = `
      <div style="display:flex;flex-direction:column;gap:14px;">
        <div class="drawer-card">
          <div class="drawer-section-label">VAULT LOCATION</div>
          <div class="drawer-muted" style="word-break:break-all">${escapeHtml(data.vault || config.path)}</div>
          ${config.writable === false ? `<div class="status-text-bad" style="margin-top:4px">${escapeHtml(config.error || 'not writable')}</div>` : ''}
          <div style="display:flex;gap:6px;margin-top:8px;flex-wrap:wrap">
            <button class="chip-btn" type="button" id="vaultOpenBtn">Open folder</button>
            <button class="chip-btn" type="button" id="vaultMoveBtn">Change location</button>
            <button class="chip-btn" type="button" id="vaultReindexBtn">Reindex from vault</button>
          </div>
          <div class="drawer-muted" style="margin-top:6px">Every run's transcript — including the agent/subagent call tree — is saved here as plain markdown.</div>
        </div>
        <div>
          <div class="drawer-section-label">RUN NOTES</div>
          <div id="vaultRuns" style="display:flex;flex-direction:column;gap:8px;margin-top:6px;">
            ${data.runs.map((r) => `
              <button class="drawer-card vault-run" type="button" data-run="${escapeHtml(r.run_id)}">
                <div class="drawer-row-between"><strong>${escapeHtml(r.title || r.run_id)}</strong>
                  <span class="${r.status === 'done' ? 'status-text-ok' : r.status === 'failed' ? 'status-text-bad' : 'status-text-warn'}">${escapeHtml(r.status || '')}</span></div>
                <div class="drawer-muted">${modeBadge(r.mode)} ${escapeHtml(r.path || '')} ${r.verdict ? ` · ⚖ ${escapeHtml(r.verdict)}` : ''}</div>
              </button>`).join('') || '<div class="drawer-muted">No run notes yet — they appear after your first task.</div>'}
          </div>
        </div>
        <div id="vaultNote"></div>
      </div>`;

    const openInOs = async () => {
      const target = data.vault || config.path;
      if (window.jevora?.openPath) {
        const result = await window.jevora.openPath(target);
        if (result && result.ok === false && result.message) showToast(result.message);
      } else showToast(target);
    };
    $('vaultOpenBtn').addEventListener('click', openInOs);
    $('vaultReindexBtn').addEventListener('click', async () => {
      try {
        const result = await api.post('/api/vault/reindex');
        showToast(`Reindexed: ${result.imported ?? result.runs ?? 'ok'}`);
        renderVaultDrawer();
      } catch (error) { showToast(`Reindex failed: ${error.message}`); }
    });
    $('vaultMoveBtn').addEventListener('click', async () => {
      let path = null;
      if (window.jevora?.chooseFolder) path = await window.jevora.chooseFolder();
      else path = await pickFolderPath();
      if (!path) return;
      try { await api.put('/api/vault/config', { path }); showToast('Vault location updated'); renderVaultDrawer(); }
      catch (error) { showToast(`Could not move the vault: ${error.message}`); }
    });

    drawerBody.querySelectorAll('.vault-run').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const runId = btn.dataset.run;
        const note = $('vaultNote');
        note.innerHTML = '<div class="drawer-muted">Loading note…</div>';
        try {
          const detail = await api.get(`/api/vault/runs/${encodeURIComponent(runId)}`);
          const record = detail.record || {};
          const tree = detail.tree || {};
          note.innerHTML = `
            <div class="drawer-card">
              <div class="drawer-row-between"><div class="drawer-section-label">NOTE · ${escapeHtml(runId)}</div>
                <button class="chip-btn" type="button" id="vaultNoteBack">Back</button></div>
              ${record.final_output ? `<div class="md-content" style="font-size:12.5px">${renderMarkdown(record.final_output)}</div>` : '<div class="drawer-muted">(no final output recorded)</div>'}
              <div class="drawer-muted" style="margin-top:8px">${tree.agents ?? 0} agents · ${tree.subagents ?? 0} subagents — see the note in Obsidian for the full call tree.</div>
            </div>`;
          $('vaultNoteBack').addEventListener('click', () => { note.innerHTML = ''; });
          note.scrollIntoView({ behavior: 'smooth', block: 'start' });
        } catch (error) { note.innerHTML = `<div class="drawer-card">${escapeHtml(error.message)}</div>`; }
      });
    });
  }

  // =========================================================================
  // 8. Status cluster + global events
  // =========================================================================
  function applyStatus(status) {
    const badge = $('agentCountBadge');
    const label = $('agentCountLabel');
    const total = (status.agents_running || 0) + (status.subagents_running || 0);
    if (badge) { badge.textContent = String(total); badge.classList.toggle('busy', total > 0); }
    if (label) label.textContent = total ? 'running' : '';
    if (status.vms !== undefined) {
      const vmLabel = $('vmPillLabel');
      if (vmLabel) vmLabel.textContent = `VMs · ${status.vms}`;
      const dot = $('vmDot');
      if (dot) dot.className = `vm-dot ${status.sandbox ? 'ok' : 'warn'}`;
    }
  }

  async function refreshStatus() {
    try { applyStatus(await api.get('/api/agents/status')); } catch (_) { /* backend offline */ }
  }

  let agentsReloadTimer = null;
  function connectEvents() {
    let ws;
    let lastSeq = 0;
    const open = () => {
      try { ws = new WebSocket(wsUrl('/api/events', { last_seq: lastSeq || '' })); } catch (_) { return; }
      ws.onmessage = (message) => {
        let event;
        try { event = JSON.parse(message.data); } catch (_) { return; }
        if (event.seq) lastSeq = Math.max(lastSeq, event.seq);
        if (event.type === 'agents.status') {
          if (event.data.agents_running !== undefined) applyStatus({ ...event.data });
          clearTimeout(agentsReloadTimer);
          agentsReloadTimer = setTimeout(() => { if (activeTab === 'agent') loadAgents(); }, 400);
        } else if (event.type === 'file.changed') {
          if (event.data.path) recentFiles.add(event.data.path);
          if (currentDrawer === 'files') refreshFilesDrawer();
          window.jevoraEditorFileChanged?.(event.data.path, event.data.workspace_id);
        } else if (event.type === 'run.status' && TERMINAL.includes(event.data.status)) {
          refreshStatus();
          refreshConversationLists();
        }
      };
      ws.onclose = () => setTimeout(open, 3000);
      ws.onerror = () => {};
    };
    open();
  }

  // =========================================================================
  // 9. Model / provider selection chain
  // =========================================================================
  const modelBadge = $('currentModelBadge');
  const modelPopover = $('modelPopover');
  const providerListPanel = $('providerListPanel');
  const customProviderPanel = $('customProviderPanel');
  const modelPopoverBackdrop = $('modelPopoverBackdrop');
  const addProviderBtn = $('addProviderBtn');
  const providerBackBtn = $('providerBackBtn');
  const customProviderBtn = $('customProviderBtn');
  const customProviderBackBtn = $('customProviderBackBtn');
  const customProviderForm = $('customProviderForm');
  const providerCancelBtn = $('providerCancelBtn');
  const providerKeyToggle = $('providerKeyToggle');
  const providerApiKeyInput = $('providerApiKeyInput');
  const savedProvidersList = $('savedProvidersList');
  const providerModelsSection = $('providerModelsSection');
  const providerModelsList = $('providerModelsList');

  // Only non-secret provider metadata is cached in the browser; API keys live encrypted in the backend.
  let savedProviders = [];
  function loadSavedProviders() {
    try {
      savedProviders = JSON.parse(localStorage.getItem(providerStorageKey()) || '[]')
        .map((p) => ({ id: p.id, name: p.name, url: p.url }));
    } catch (_) { savedProviders = []; }
  }
  loadSavedProviders();
  let selectedModel = { key: 'auto', label: 'Auto' };
  // Per-conversation model memory: each chat remembers the model it was created
  // with (or last switched to), like a per-tab choice. New chats follow the most
  // recent selection; opening a chat swaps the composer back to its own model.
  let defaultModel = { key: 'auto', label: 'Auto', badge: 'Auto ›' };
  const modelOverrideKey = (id) => `jevora.model:${currentUser?.id || 'local'}:${id}`;

  function loadModelFor(conversationId) {
    if (!conversationId) return null;
    try {
      const raw = JSON.parse(localStorage.getItem(modelOverrideKey(conversationId)) || 'null');
      return raw && raw.key ? raw : null;
    } catch (_) { return null; }
  }

  function saveModelFor(conversationId, model) {
    if (!conversationId) return;
    try { localStorage.setItem(modelOverrideKey(conversationId), JSON.stringify({ key: model.key, label: model.label, badge: model.badge })); }
    catch (_) { /* private mode */ }
  }

  function applyModelFor(conversationId) {
    const model = (conversationId ? loadModelFor(conversationId) : null) || defaultModel;
    const changed = model.key !== selectedModel.key;
    selectedModel = { key: model.key, label: model.label };
    if (modelBadge) modelBadge.textContent = model.badge || `${model.label} ›`;
    syncSelectedModelUI();
    if (changed) refreshWebSearchStatus();
  }

  async function refreshWebSearchStatus() {
    try {
      const query = selectedModel.key && selectedModel.key !== 'auto'
        ? `?model=${encodeURIComponent(selectedModel.key)}` : '';
      webSearchStatus = await api.get(`/api/web-search/status${query}`);
    } catch (_) {
      webSearchStatus = { available: false, mode: 'none', reason: 'Web-search capability could not be checked.' };
    }
    renderWebSearchState();
    const webItem = $('webSearchMenuItem');
    if (webItem) webItem.title = webSearchStatus.available
      ? `Search the web with ${webSearchStatus.mode === 'native' ? 'the selected provider' : 'Jevora Browser'}`
      : (webSearchStatus.reason || 'Web search is unavailable for this model');
    if (!webSearchStatus.available && webSearchEnabled) setWebSearchEnabled(false);
    return webSearchStatus;
  }

  const PANEL_NONE = 0; const PANEL_MODEL = 1; const PANEL_PROVIDERS = 2; const PANEL_CUSTOM = 3;
  let activePanel = PANEL_NONE;

  function positionPopovers() {
    if (!modelBadge) return;
    const rect = modelBadge.getBoundingClientRect();
    const GAP = 10;
    const right = window.innerWidth - rect.right;
    [modelPopover, providerListPanel, customProviderPanel].forEach((el) => {
      if (el) { el.style.bottom = `${window.innerHeight - rect.top + GAP}px`; el.style.right = `${right}px`; el.style.top = 'auto'; }
    });
  }

  function openPanel(panel) {
    modelPopover?.classList.remove('open');
    providerListPanel?.classList.remove('open');
    customProviderPanel?.classList.remove('open');
    modelBadge?.classList.remove('popover-open');
    activePanel = panel;
    if (panel === PANEL_NONE) { modelPopoverBackdrop?.classList.remove('active'); return; }
    positionPopovers();
    modelPopoverBackdrop?.classList.add('active');
    if (panel === PANEL_MODEL) { modelPopover?.classList.add('open'); modelBadge?.classList.add('popover-open'); }
    else if (panel === PANEL_PROVIDERS) providerListPanel?.classList.add('open');
    else if (panel === PANEL_CUSTOM) customProviderPanel?.classList.add('open');
  }

  function closeAllPanels() { openPanel(PANEL_NONE); }

  async function annotateModelList() {
    let catalogue;
    try { catalogue = await api.get('/api/models'); } catch (_) { return; }
    document.querySelectorAll('.model-list-item').forEach((item) => {
      const key = item.dataset.model;
      const sub = item.querySelector('.model-item-sub');
      if (!item.dataset.sub) item.dataset.sub = sub?.textContent || '';
      if (key === 'auto') {
        const fast = catalogue.auto?.categories?.fast_classification?.model;
        const heavy = catalogue.auto?.categories?.heavy_reasoning?.model;
        if (sub) sub.textContent = fast || heavy ? 'Best model for task' : 'Add a provider to enable';
        return;
      }
      const alias = catalogue.aliases?.[key];
      const available = alias && alias.available !== false;
      item.classList.toggle('unavailable', !available);
      const vendor = item.dataset.sub.split('·')[0].trim();
      if (sub) sub.textContent = available ? item.dataset.sub : `${vendor} · not configured`;
    });
  }

  modelBadge?.addEventListener('click', (e) => {
    e.stopPropagation();
    if (activePanel === PANEL_MODEL) closeAllPanels();
    else { renderSavedProviders(); openPanel(PANEL_MODEL); annotateModelList(); }
  });
  modelPopoverBackdrop?.addEventListener('click', closeAllPanels);
  [modelPopover, providerListPanel, customProviderPanel].forEach((el) => el?.addEventListener('click', (e) => e.stopPropagation()));

  const modelItems = document.querySelectorAll('.model-list-item');
  function syncSelectedModelUI() {
    modelItems.forEach((item) => {
      const isBuiltin = item.dataset.model === selectedModel.key;
      item.classList.toggle('active', isBuiltin);
    });
    providerModelsList?.querySelectorAll('.provider-model-item').forEach((item) => {
      item.classList.toggle('active', item.dataset.modelKey === selectedModel.key);
    });
  }

  function setSelectedModel(key, label, badgeText) {
    const model = { key, label, badge: badgeText || `${label} ›` };
    selectedModel = model;
    if (!conversationId) defaultModel = model; // a choice made for a new chat becomes the default
    saveModelFor(conversationId, model);       // pin to the open chat (if any)
    syncSelectedModelUI();
    if (modelBadge) modelBadge.textContent = model.badge;
    refreshWebSearchStatus();
  }

  modelItems.forEach((item) => {
    item.addEventListener('click', () => {
      if (item.classList.contains('unavailable')) { showToast('Add the matching provider first (Add Provider below)'); return; }
      item.classList.add('active');
      const modelName = item.querySelector('.model-item-name')?.textContent || item.dataset.model;
      setSelectedModel(item.dataset.model, modelName);
      showToast(`Model set to ${modelName}`);
      closeAllPanels();
    });
  });

  addProviderBtn?.addEventListener('click', () => openPanel(PANEL_PROVIDERS));
  providerBackBtn?.addEventListener('click', () => openPanel(PANEL_MODEL));

  const PROVIDER_DEFAULTS = {
    openai: { name: 'OpenAI', url: 'https://api.openai.com/v1' },
    google: { name: 'Google Gemini', url: 'https://generativelanguage.googleapis.com/v1beta' },
    anthropic: { name: 'Anthropic Claude', url: 'https://api.anthropic.com/v1' },
  };

  // Browsable catalog (PRD §3.3): known OpenAI-compatible endpoints beyond the
  // user's saved providers. Click → prompt for a key → save.
  const PROVIDER_CATALOG = [
    { id: 'openrouter', name: 'OpenRouter', url: 'https://openrouter.ai/api/v1', sub: 'Hundreds of models, one key' },
    { id: 'groq', name: 'Groq', url: 'https://api.groq.com/openai/v1', sub: 'Llama & Mixtral, very fast' },
    { id: 'deepseek', name: 'DeepSeek', url: 'https://api.deepseek.com/v1', sub: 'DeepSeek V3 / R1' },
    { id: 'mistral', name: 'Mistral', url: 'https://api.mistral.ai/v1', sub: 'Mistral Large & Small' },
    { id: 'together', name: 'Together AI', url: 'https://api.together.xyz/v1', sub: 'Hosted open models' },
    { id: 'xai', name: 'xAI (Grok)', url: 'https://api.x.ai/v1', sub: 'Grok models' },
    { id: 'lmstudio', name: 'LM Studio (local)', url: 'http://localhost:1234/v1', sub: 'Local models, no key needed' },
  ];

  function renderProviderCatalog() {
    const list = document.querySelector('.provider-available-list');
    if (!list || list.querySelector('[data-catalog]')) return;
    const label = document.createElement('div');
    label.className = 'model-pop-section-label';
    label.dataset.catalog = '1';
    label.textContent = 'More providers';
    label.style.marginTop = '10px';
    list.appendChild(label);
    PROVIDER_CATALOG.forEach((entry) => {
      const item = document.createElement('button');
      item.type = 'button';
      item.className = 'provider-available-item';
      item.innerHTML = `<div class="provider-item-text"><span class="provider-item-name">${escapeHtml(entry.name)}</span>
        <span class="provider-item-sub">${escapeHtml(entry.sub)}</span></div>`;
      item.addEventListener('click', async () => {
        // window.prompt() is not supported in Electron — use the in-app dialog.
        const apiKey = await askText(`Enter your API key for ${entry.name}${entry.id === 'lmstudio' ? ' (leave empty for a local server)' : ''}`, 'API key');
        if (apiKey === null) return;
        const saved = await saveProvider({ name: entry.name, url: entry.url, apiKey: apiKey || '' });
        if (saved) showToast(`${entry.name} saved!`);
        renderSavedProviders();
        openPanel(PANEL_MODEL);
      });
      list.appendChild(item);
    });
  }

  document.querySelectorAll('.provider-available-item[data-provider]').forEach((item) => {
    item.addEventListener('click', async () => {
      const defaults = PROVIDER_DEFAULTS[item.dataset.provider];
      if (!defaults) return;
      // window.prompt() is not supported in Electron — use the in-app dialog.
      const apiKey = await askText(`Enter your API key for ${defaults.name}:`, 'API key');
      if (apiKey === null) return;
      const saved = await saveProvider({ name: defaults.name, url: defaults.url, apiKey: apiKey || '' });
      if (saved) showToast(`${defaults.name} saved!`);
      renderSavedProviders();
      openPanel(PANEL_MODEL);
    });
  });

  customProviderBtn?.addEventListener('click', () => openPanel(PANEL_CUSTOM));
  customProviderBackBtn?.addEventListener('click', () => openPanel(PANEL_PROVIDERS));
  providerCancelBtn?.addEventListener('click', () => openPanel(PANEL_PROVIDERS));

  if (providerKeyToggle && providerApiKeyInput) {
    providerKeyToggle.addEventListener('click', () => {
      const isHidden = providerApiKeyInput.type === 'password';
      providerApiKeyInput.type = isHidden ? 'text' : 'password';
      providerKeyToggle.innerHTML = isHidden
        ? '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94"/><path d="M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19"/><line x1="1" y1="1" x2="23" y2="23"/></svg>'
        : '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/></svg>';
    });
  }

  customProviderForm?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const name = $('providerNameInput')?.value.trim();
    const url = $('providerBaseUrlInput')?.value.trim();
    const apiKey = providerApiKeyInput?.value.trim();
    if (!name) { showToast('Provider name is required'); return; }
    if (!url) { showToast('Base URL is required'); return; }
    const saved = await saveProvider({ name, url, apiKey: apiKey || '' });
    if (!saved) return;
    showToast(`Provider "${name}" saved!`);
    customProviderForm.reset();
    if (providerApiKeyInput) providerApiKeyInput.type = 'password';
    renderSavedProviders();
    openPanel(PANEL_MODEL);
  });

  function persistProviders() {
    try {
      localStorage.setItem(providerStorageKey(), JSON.stringify(savedProviders.map((p) => ({ id: p.id, name: p.name, url: p.url }))));
    } catch (_) { /* Private browsing can disable persistence. */ }
  }

  async function saveProvider(provider) {
    const existing = savedProviders.find((p) => p.name === provider.name);
    const body = { name: provider.name, base_url: provider.url, api_key: provider.apiKey, kind: 'custom' };
    try {
      let stored;
      try {
        stored = existing?.id ? await api.put(`/api/providers/${encodeURIComponent(existing.id)}`, body) : await api.post('/api/providers', body);
      } catch (error) {
        if (error.status === 409 && error.body?.existing_id) stored = await api.put(`/api/providers/${encodeURIComponent(error.body.existing_id)}`, body);
        else if (error.status === 404 && existing?.id) stored = await api.post('/api/providers', body);
        else throw error;
      }
      const entry = { id: stored.id, name: stored.name, url: stored.base_url };
      savedProviders = savedProviders.filter((p) => p.name !== provider.name && p.id !== stored.id).concat(entry);
      persistProviders();
      return entry;
    } catch (error) {
      showToast(`Provider could not be saved: ${error.message}`);
      return null;
    }
  }

  async function removeProvider(index) {
    const [removed] = savedProviders.splice(index, 1);
    persistProviders();
    if (removed?.id) { try { await api.del(`/api/providers/${encodeURIComponent(removed.id)}`); } catch (_) { /* already gone */ } }
    renderSavedProviders();
  }

  function renderSavedProviders() {
    if (!savedProvidersList) return;
    savedProvidersList.innerHTML = '';
    if (savedProviders.length === 0) { savedProvidersList.innerHTML = '<div class="no-providers-hint">No providers saved yet</div>'; return; }
    savedProviders.forEach((provider, index) => {
      const item = document.createElement('button');
      item.className = 'saved-provider-item';
      item.type = 'button';
      const url = provider.url || '';
      item.innerHTML = `<span class="sp-name">${escapeHtml(provider.name)}</span>
        <span class="sp-url">${escapeHtml(url.replace(/^https?:\/\//, '').substring(0, 28))}${url.length > 35 ? '…' : ''}</span>
        <span class="sp-delete" title="Remove provider"><svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg></span>`;
      item.addEventListener('click', async (e) => {
        if (e.target.closest('.sp-delete')) { e.stopPropagation(); removeProvider(index); return; }
        if (modelBadge) modelBadge.textContent = `${provider.name} · loading… ›`;
        openPanel(PANEL_MODEL);
        await loadProviderModels(provider);
      });
      savedProvidersList.appendChild(item);
    });
  }

  async function loadProviderModels(provider) {
    if (!providerModelsSection || !providerModelsList) return;
    providerModelsSection.hidden = false;
    providerModelsList.innerHTML = '<div class="provider-model-status">Loading models…</div>';
    if (!provider.id) { providerModelsList.innerHTML = '<div class="provider-model-status">Save this provider to fetch its models.</div>'; return; }
    try {
      const { models, error } = await api.get(`/api/providers/${encodeURIComponent(provider.id)}/models`);
      if (!models.length) {
        providerModelsList.innerHTML = `<div class="provider-model-status">No models returned. Check the provider URL and API key.${error ? `<br><span style="font-size:11px">${escapeHtml(error.slice(0, 160))}</span>` : ''}</div>`;
        if (modelBadge) modelBadge.textContent = `${selectedModel.label} ›`;
        return;
      }
      providerModelsList.innerHTML = '';
      models.forEach((model) => {
        const item = document.createElement('button');
        item.className = 'provider-model-item';
        item.type = 'button';
        item.dataset.modelKey = `${provider.id}:${model}`;
        item.textContent = model;
        item.addEventListener('click', () => {
          setSelectedModel(`${provider.id}:${model}`, model, `${provider.name} · ${model} ›`);
          showToast(`Model set to ${model}`);
          closeAllPanels();
        });
        providerModelsList.appendChild(item);
      });
      syncSelectedModelUI();
      if (modelBadge) modelBadge.textContent = `${provider.name} ›`;
      showToast(`${models.length} model${models.length === 1 ? '' : 's'} loaded from ${provider.name}`);
    } catch (_) {
      providerModelsList.innerHTML = '<div class="provider-model-status">Could not fetch models. Check the provider URL and API key.</div>';
      if (modelBadge) modelBadge.textContent = `${provider.name} ›`;
    }
  }

  async function syncSavedProviders() {
    try {
      const providers = await api.get('/api/providers');
      savedProviders = providers.map((p) => ({ id: p.id, name: p.name, url: p.base_url }));
      persistProviders();
      renderSavedProviders();
    } catch (_) { /* opening the HTML file directly remains a design preview */ }
  }

  // =========================================================================
  // 10. Boot
  // =========================================================================
  async function boot() {
    const revision = sessionRevision;
    const params = new URLSearchParams(window.location.search);
    if (params.get('auth') === 'success') {
      await api.refresh();
      window.history.replaceState({}, '', window.location.pathname);
    }
    // localStorage is origin-scoped INCLUDING the port, and the backend port can
    // change between launches — heal a lost token from the refresh cookie so a
    // signed-in user stays signed in across restarts.
    if (!api.token) await api.refresh();
    try {
      currentUser = await api.get('/api/auth/me');
      loadSavedProviders();
      renderProfile();
    } catch (_) { /* backend offline */ }
    try { webSearchEnabled = localStorage.getItem(webSearchStorageKey()) === '1'; } catch (_) { webSearchEnabled = false; }
    applyModeSurface();
    renderWebSearchState();
    if (revision !== sessionRevision && !conversationLoading) setConversationId(conversationId);
    await restoreConversation(revision);
    loadRecentConversations();
    refreshRunSwitcher();
    try {
      features = await api.get('/api/features');
      const webItem = $('webSearchMenuItem');
      if (webItem) webItem.title = 'Checking web-search capability…';
      await refreshWebSearchStatus();
    } catch (_) { features = {}; }
    try {
      const health = await api.get('/api/system/health?probe=false');
      engineName = health.decision_engine?.active || engineName;
    } catch (_) { /* offline */ }
    renderProviderCatalog();
    renderSavedProviders();
    syncSavedProviders();
    refreshStatus();
    loadAgents();
    connectEvents();
  }

  boot();
});
