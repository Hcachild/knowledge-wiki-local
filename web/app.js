/* LLM Wiki — Vibe layout: sessions (left) · unified chat / ingest thread (center) · document viewer (right) */
(() => {
  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

  const ROOT_LABELS = { _index: '索引', escalations: '红旗清单', SKILL: '阅读指南', _schema: '结构说明' };
  const SECTION_LABELS = { root: '前置页', entities: '实体', metrics: '指标', relations: '关系', open_questions: '开放问题' };
  const KIND_LABELS = { note: '笔记', entities: '实体', metrics: '指标', relations: '关系', open_questions: '开放问题' };
  const TYPE_LABELS = {
    company: '公司', person: '人物', fund: '基金', shell_entity: '壳公司', advisor: '顾问',
    metric_definition: '指标定义', contract: '合同', event: '事件',
  };
  const SECTION_COLORS = { root: '#1c1813', entities: '#1f5a55', metrics: '#a2792e', relations: '#61507d', open_questions: '#98291d' };
  const DOC_STATE_LABELS = { ingested: '已入库', pending: '待处理', changed: '已修改 · 待更新' };
  const JOB_KIND_LABELS = { build: '构建', update: '更新', rebuild: '重建' };

  const state = {
    scenes: [],
    sceneId: null,
    meta: null,
    tree: null,
    docs: [],
    pending: 0,
    snapshots: [],
    job: null,
    graph: null,
    current: null,
    docSlug: null,
    sessions: [],
    activeSession: null,
    pendingFiles: [],
    pendingQuery: '',
    autoAsk: null,
    asking: false,
    streamAbort: null,
    jobTimer: null,
    mapOpen: false,
    mode: null,
    initialMode: null,
  };

  /* ------------------------------------------------------------------ helpers */

  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const fmt = (n) => n >= 1000 ? (n / 1000).toFixed(n >= 10000 ? 0 : 1) + 'k' : String(n);

  const fmtTime = (iso) => {
    if (!iso) return '—';
    const d = new Date(iso);
    if (isNaN(d)) return String(iso);
    const p = (x) => String(x).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
  };

  const pretty = (slug, title) => {
    if (ROOT_LABELS[slug]) return ROOT_LABELS[slug];
    const base = title || slug || '';
    if (!base || /^\d/.test(base) || base.includes('/') || base !== base.toLowerCase()) return base;
    return base.split('-').map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(' ');
  };

  const sessionKind = (s) => (s && s.kind) || 'chat';

  async function request(url, method = 'GET', body = null) {
    const opts = { method, headers: {} };
    if (body !== null) {
      opts.headers['Content-Type'] = 'application/json';
      opts.body = JSON.stringify(body);
    }
    const res = await fetch(url, opts);
    if (!res.ok) {
      let msg = res.statusText || `HTTP ${res.status}`;
      try {
        const data = await res.json();
        msg = data.detail || data.error || msg;
      } catch (_) { /* keep status text */ }
      throw new Error(msg);
    }
    return res.json();
  }
  const getJSON = (url) => request(url, 'GET');
  const postJSON = (url, body) => request(url, 'POST', body == null ? {} : body);
  const delJSON = (url) => request(url, 'DELETE');

  function toast(msg, ms = 3400) {
    const el = $('#toast');
    el.textContent = msg;
    el.classList.remove('hidden');
    clearTimeout(toast._t);
    toast._t = setTimeout(() => el.classList.add('hidden'), ms);
  }

  const sceneUrl = (suffix) => `/api/scenes/${encodeURIComponent(state.sceneId)}${suffix}`;

  /* ------------------------------------------------------------------ routing */

  function parseHash() {
    const h = location.hash || '';
    let m = h.match(/^#\/s\/([^/]+)\/page\/(.+)$/);
    if (m) return { scene: decodeURIComponent(m[1]), view: 'page', slug: decodeURIComponent(m[2]) };
    m = h.match(/^#\/s\/([^/]+)\/map$/);
    if (m) return { scene: decodeURIComponent(m[1]), view: 'map', slug: null };
    m = h.match(/^#\/s\/([^/]+)\/?$/);
    if (m) return { scene: decodeURIComponent(m[1]), view: 'chat', slug: null };
    return null;
  }

  function sceneHash(sid, rest = '') {
    return rest ? `#/s/${encodeURIComponent(sid)}/${rest}` : `#/s/${encodeURIComponent(sid)}`;
  }

  function navigateDoc(slug) {
    if (!state.sceneId) return;
    const target = sceneHash(state.sceneId, `page/${encodeURI(slug)}`);
    if (location.hash === target) { openDoc(slug); return; }
    location.hash = target;
  }

  function defaultDocSlug() {
    const tree = state.tree;
    if (!tree || !tree.total) return null;
    const root = tree.sections.root || [];
    if (root.some((p) => p.slug === '_index')) return '_index';
    const first = Object.values(tree.sections)[0];
    return first && first.length ? first[0].slug : null;
  }

  async function handleRoute() {
    const parsed = parseHash();
    if (!parsed) {
      if (!state.scenes.length) await refreshScenes();
      if (!state.scenes.length) { renderNoScene(); return; }
      const stored = localStorage.getItem('kw:scene');
      const pick = state.scenes.find((s) => s.id === stored) || state.scenes[0];
      location.hash = sceneHash(pick.id);
      return;
    }
    if (parsed.scene !== state.sceneId || !state.meta) {
      const ok = await loadScene(parsed.scene);
      if (!ok) return;
    }
    if (parsed.view === 'map') { await showMapView(); return; }
    hideMapView();
    if (!state.tree || !state.tree.total) { renderEmptyDoc(); return; }
    if (parsed.view === 'page' && parsed.slug) {
      await openDoc(parsed.slug, { updateHash: false });
    } else {
      const slug = state.docSlug || defaultDocSlug();
      if (slug) await openDoc(slug, { updateHash: false });
    }
  }

  async function refreshScenes() {
    try {
      const data = await getJSON('/api/scenes');
      state.scenes = data.scenes || [];
    } catch (e) {
      toast('加载场景列表失败：' + e.message);
    }
  }

  /* ------------------------------------------------------------------ scene loading */

  async function loadScene(sid) {
    if (state.streamAbort) { try { state.streamAbort.abort(); } catch (_) { /* ignore */ } state.streamAbort = null; }
    state.asking = false;
    const askBtnEl = $('#askBtn');
    if (askBtnEl) { askBtnEl.disabled = false; }
    const sameScene = state.sceneId === sid;
    try {
      const [meta, tree, docsData, snaps, jobData, sessionsData] = await Promise.all([
        getJSON(`/api/scenes/${encodeURIComponent(sid)}`),
        getJSON(`/api/scenes/${encodeURIComponent(sid)}/tree`),
        getJSON(`/api/scenes/${encodeURIComponent(sid)}/docs`),
        getJSON(`/api/scenes/${encodeURIComponent(sid)}/snapshots`),
        getJSON(`/api/scenes/${encodeURIComponent(sid)}/job`),
        getJSON(`/api/scenes/${encodeURIComponent(sid)}/sessions`),
      ]);
      state.sceneId = sid;
      state.meta = meta;
      state.tree = tree;
      state.docs = docsData.docs || [];
      state.pending = docsData.pending || 0;
      state.snapshots = snaps.snapshots || [];
      state.job = jobData.job || null;
      state.sessions = sessionsData.sessions || [];
      state.graph = null;
      state.current = null;
      state.docSlug = null;
      state.activeSession = null;
      state.pendingQuery = '';
      state.pendingFiles = [];
      localStorage.setItem('kw:scene', sid);

      renderSceneChrome();
      populateDocSelect();
      renderOps();

      const running = !!(state.job && state.job.state === 'running');
      const mode = state.initialMode || (sameScene ? state.mode : null) || (running ? 'update' : 'chat');
      state.initialMode = null;
      state.mode = mode === 'update' ? 'update' : 'chat';
      await restoreActiveForMode();
      applyModeChrome();
      renderSessions();
      renderChat();

      if (running) startJobPolling(); else stopJobPolling();

      if (state.autoAsk) {
        const q = state.autoAsk;
        state.autoAsk = null;
        setTimeout(() => submitAsk(q), 200);
      }
      return true;
    } catch (e) {
      toast('场景加载失败：' + e.message);
      await refreshScenes();
      const fallback = state.scenes.find((s) => s.id !== sid) || state.scenes[0];
      if (fallback) {
        location.hash = sceneHash(fallback.id);
      } else {
        state.sceneId = null;
        renderNoScene();
      }
      return false;
    }
  }

  function renderNoScene() {
    $('#chatTitle').textContent = '还没有场景';
    $('#chatScroll').innerHTML = `<div class="welcome"><div class="empty-mark">✎</div><h2>还没有场景</h2><p>点击左下“场景管理”或左上角场景名新建一个实验场景，然后添加语料并构建 Wiki。</p></div>`;
    $('#docView').innerHTML = '';
    $('#docSelect').innerHTML = '<option value="">（暂无场景）</option>';
    $('#docSelect').disabled = true;
    $('#sceneBtnName').textContent = '场景';
    $('#sceneMetaLine').textContent = '—';
    $('#sessionList').innerHTML = '';
    $('#sessionCount').textContent = '(0)';
  }

  function renderSceneChrome() {
    const m = state.meta;
    if (!m) return;
    $('#sceneBtnName').textContent = m.name;
    $('#sceneMetaLine').textContent = `${m.pages} 页 · ${fmt(m.chars || 0)} 字符 · ${m.model || '—'}`;
    document.title = `${m.name} — LLM Wiki`;
  }

  /* ------------------------------------------------------------------ mode & sessions */

  function refreshChatHeader() {
    $('#chatKicker').textContent = 'Vibe Research · 对话式检索';
    const sess = state.activeSession;
    $('#chatTitle').textContent = sess ? (sess.title || '会话') : '新会话';
    $('#chatSub').textContent = '只读分析员 · 引用出处 · 没有就明说没有';
  }

  function updateChatHeader() {
    if (state.mode === 'update') {
      $('#chatKicker').textContent = 'Knowledge Ingest · 文档入库';
      const sess = state.activeSession && sessionKind(state.activeSession) === 'ingest' ? state.activeSession : null;
      $('#chatTitle').textContent = sess ? (sess.title || '解析与更新 Wiki') : '解析与更新 Wiki';
      $('#chatSub').textContent = '上传或粘贴文档 · 解析后合并进当前 Wiki';
    } else {
      refreshChatHeader();
    }
  }

  function applyModeChrome() {
    const isUpdate = state.mode === 'update';
    $('#modeChat').classList.toggle('active', !isUpdate);
    $('#modeUpdate').classList.toggle('active', isUpdate);
    $('#modeChat').setAttribute('aria-selected', String(!isUpdate));
    $('#modeUpdate').setAttribute('aria-selected', String(isUpdate));
    $('#opsBtn').classList.toggle('active', isUpdate);
    $('#ingestBar').classList.toggle('hidden', !isUpdate);
    const input = $('#askInput');
    const btn = $('#askBtn');
    if (!state.asking) {
      if (isUpdate) {
        input.placeholder = '说明（可选）… 拖入 / 添加文档后点右侧按钮解析并更新 Wiki';
        btn.textContent = '解析更新 →';
        $('#composerHint').textContent = '解析更新模式 · 文档自动转换 → 抽取 → 补缺 → 核对 → 整理，并合并进现有 Wiki';
      } else {
        input.placeholder = '向当前场景的知识库提问…（Enter 发送，Shift+Enter 换行）';
        btn.textContent = '发送 →';
        $('#composerHint').textContent = '只读 · 每条事实标注出处 · 回答会引用 wiki 页面并在右侧可查';
      }
    }
    updateChatHeader();
    renderAttachments();
  }

  async function restoreActiveForMode() {
    const sid = state.sceneId;
    if (!sid) { state.activeSession = null; return; }
    const key = `kw:session:${state.mode}:${sid}`;
    const stored = localStorage.getItem(key);
    const wantKind = state.mode === 'update' ? 'ingest' : 'chat';
    const sessions = state.sessions || [];
    let chosen = sessions.find((s) => s.id === stored && sessionKind(s) === wantKind);
    if (!chosen) chosen = sessions.find((s) => sessionKind(s) === wantKind) || null;
    if (!chosen) { state.activeSession = null; return; }
    try {
      const detail = await getJSON(sceneUrl('/sessions/' + encodeURIComponent(chosen.id)));
      state.activeSession = detail.session;
      localStorage.setItem(key, chosen.id);
    } catch (_) { state.activeSession = null; }
  }

  async function switchMode(mode) {
    const next = mode === 'update' ? 'update' : 'chat';
    if (state.asking) { toast('当前任务进行中，请稍候再切换'); return; }
    if (state.mode === next) { applyModeChrome(); return; }
    state.mode = next;
    await restoreActiveForMode();
    applyModeChrome();
    renderSessions();
    renderChat();
    if (next === 'chat') $('#askInput').focus();
  }

  function renderSessions() {
    const box = $('#sessionList');
    $('#sessionCount').textContent = `(${state.sessions.length})`;
    if (!state.sessions.length) {
      box.innerHTML = '<div class="sb-empty">还没有会话。<br>点击「新会话」开始提问，或切到解析更新模式导入文档。</div>';
      return;
    }
    box.innerHTML = state.sessions.map((s) => {
      const active = state.activeSession && state.activeSession.id === s.id;
      const kind = sessionKind(s);
      return `<div class="sess-item${active ? ' active' : ''}" data-id="${esc(s.id)}" role="button" tabindex="0" title="${esc(s.title || '')}">
        <div class="sess-main">
          <div class="sess-title">${esc(s.title || '未命名会话')}</div>
          <div class="sess-meta"><span class="sess-kind ${kind}">${kind === 'ingest' ? '入库' : '问答'}</span>${esc(fmtTime(s.updated_at))} · ${s.message_count} 条</div>
        </div>
        <button class="sess-del" type="button" data-id="${esc(s.id)}" title="删除会话">✕</button>
      </div>`;
    }).join('');
  }

  function bindSessions() {
    $('#newSessionBtn').addEventListener('click', () => {
      if (state.asking) { toast('当前任务进行中，请稍候'); return; }
      state.activeSession = null;
      if (state.sceneId) localStorage.removeItem(`kw:session:${state.mode}:${state.sceneId}`);
      renderSessions();
      renderChat();
      $('#askInput').focus();
    });
    $('#sessionList').addEventListener('click', async (e) => {
      const del = e.target.closest('.sess-del');
      if (del) {
        e.stopPropagation();
        if (state.asking) { toast('当前任务进行中，请稍候'); return; }
        if (!confirm('删除这个会话？其中的记录会一并删除。')) return;
        try {
          const res = await delJSON(sceneUrl('/sessions/' + encodeURIComponent(del.dataset.id)));
          state.sessions = res.sessions || [];
          if (state.activeSession && state.activeSession.id === del.dataset.id) {
            state.activeSession = null;
            localStorage.removeItem(`kw:session:${state.mode}:${state.sceneId}`);
          }
          renderSessions();
          renderChat();
        } catch (err) { toast('删除失败：' + err.message); }
        return;
      }
      const item = e.target.closest('.sess-item');
      if (item) openSession(item.dataset.id);
    });
  }

  async function openSession(id) {
    if (state.asking) { toast('当前任务进行中，请稍候'); return; }
    try {
      const data = await getJSON(sceneUrl('/sessions/' + encodeURIComponent(id)));
      state.activeSession = data.session;
      const kind = sessionKind(data.session);
      state.mode = kind === 'ingest' ? 'update' : 'chat';
      localStorage.setItem(`kw:session:${state.mode}:${state.sceneId}`, id);
      applyModeChrome();
      renderSessions();
      renderChat();
      scrollChatBottom();
    } catch (err) { toast('会话加载失败：' + err.message); }
  }

  /* ------------------------------------------------------------------ chat rendering */

  function formatAnswer(answer) {
    const lines = String(answer || '').split(/\r?\n/);
    const inline = (t) => {
      let x = esc(t);
      x = x.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
      x = x.replace(/\[\[([^\]|]+?)(?:\|([^\]]+?))?\]\]/g, (m, target, label) => {
        const slug = target.trim();
        if (slug.startsWith('#')) return m;
        const text = (label || target).trim();
        return `<a class="wl qwl" href="#" data-slug="${slug}">${text}</a>`;
      });
      x = x.replace(/\[sources?:\s*([^|\]]+?)(?:\s*\|\s*as-of:\s*([^\]]+?))?\]/gi,
        (_m, doc, date) => `<span class="cite">${doc.trim()}${date ? `<span class="cite-date">${date.trim()}</span>` : ''}</span>`);
      return x;
    };
    let html = '';
    let inList = false;
    for (const line of lines) {
      const t = line.trim();
      if (/^[-*]\s+/.test(t)) {
        if (!inList) { html += '<ul>'; inList = true; }
        html += `<li>${inline(t.replace(/^[-*]\s+/, ''))}</li>`;
      } else {
        if (inList) { html += '</ul>'; inList = false; }
        if (t) html += `<p>${inline(t)}</p>`;
      }
    }
    if (inList) html += '</ul>';
    return html || '<p>（空回答）</p>';
  }

  function stepTarget(s) {
    const a = s.args || {};
    if (a.path) return a.path + (a.offset && a.offset > 1 ? ` @${a.offset}` : '');
    if (a.pattern) return a.pattern;
    return '';
  }

  function stepHtml(s) {
    const a = s.args || {};
    const argsText = Object.entries(a).map(([k, v]) => `${k}=${typeof v === 'string' ? v : JSON.stringify(v)}`).join('  ');
    const preview = (s.preview || '').trim();
    return `<div class="step">
        <button class="step-head" type="button">
          <span class="step-dot ${s.ok ? 'ok' : 'fail'}"></span>
          <span class="step-no">TOOL ${String(s.n).padStart(2, '0')}</span>
          <span class="step-tool">${esc(s.tool)}</span>
          <span class="step-target">${esc(stepTarget(s))}</span>
          <span class="step-status ${s.ok ? 'ok' : 'fail'}">${s.ok ? '成功' : '失败'}</span>
          <span class="step-chev">▾</span>
        </button>
        <div class="step-body">
          ${argsText ? `<div class="step-args">${esc(argsText)}</div>` : ''}
          ${preview ? `<pre class="step-preview">${esc(preview)}</pre>` : ''}
          ${s.slug ? `<button type="button" class="step-open" data-slug="${esc(s.slug)}">在右侧查看该页面 →</button>` : ''}
        </div>
      </div>`;
  }

  function renderSteps(steps) {
    if (!steps || !steps.length) return '';
    return `<div class="steps"><div class="steps-title">工具调用流程 · ${steps.length} 步</div>${steps.map(stepHtml).join('')}</div>`;
  }

  function renderConsulted(list) {
    if (!list || !list.length) return '';
    return `<div class="ask-consulted"><span class="ac-label">查阅页面</span>${list.map((c) =>
      `<button class="ac-link" type="button" data-slug="${esc(c.slug)}">${esc(pretty(c.slug, c.title))}</button>`).join('')}</div>`;
  }

  function renderMeta(rec) {
    const u = rec.usage || {};
    return `<div class="ask-meta">
      <span>${rec.tool_calls || 0} 次工具调用</span>
      <span>${u.calls || 0} 次模型调用</span>
      <span>${fmt((u.input_tokens || 0) + (u.output_tokens || 0))} token</span>
    </div>`;
  }

  function welcomeHtml() {
    const tree = state.tree || { total: 0, sections: {} };
    if (!tree.total) {
      const hasDocs = state.docs.length > 0;
      const running = state.job && state.job.state === 'running';
      return `<div class="welcome">
        <div class="empty-mark">✎</div>
        <h2>这个场景还没有 Wiki</h2>
        <p>${hasDocs
          ? `语料里已有 ${state.docs.length} 篇文档。${running ? '正在解析中，稍候即可看到结果。' : '点击下方按钮开始构建，或切到“解析更新”查看文档。'}`
          : '切到“解析更新”模式，上传或拖入文档即可开始构建。'}</p>
        <div class="welcome-actions">
          ${hasDocs && !running ? '<button id="buildNowBtn" class="primary-btn big" type="button">开始构建 Wiki</button>' : ''}
          <button id="openOpsBtn2" class="ghost-btn" type="button">查看语料与快照</button>
        </div>
      </div>`;
    }
    const ents = (tree.sections.entities || []).slice(0, 2).map((p) => pretty(p.slug, p.title));
    const samples = [
      '总结当前知识库的核心内容',
      ...ents.map((e) => `关于“${e}”有哪些关键事实？`),
      '知识库里有哪些冲突、旧值或风险点？',
    ].slice(0, 4);
    return `<div class="welcome">
      <div class="welcome-kicker">${esc(state.meta.name)}</div>
      <h2>向知识库提问，答案只读、带出处</h2>
      <p>${esc(state.meta.description || '从语料构建的知识维基')}</p>
      <div class="sample-grid">${samples.map((q) => `<button type="button" class="sample-q" data-q="${esc(q)}">${esc(q)}</button>`).join('')}</div>
      <div class="welcome-hint">提问后这里会显示工具调用流程（读取 / 搜索 / 列出文件）和最终回答；右侧可随时切换文档对照查看。</div>
    </div>`;
  }

  function messageHtml(m) {
    const rec = m.record || {};
    return `<div class="msg user">
        <div class="msg-head"><span class="msg-who">你</span><span class="msg-time">${esc(fmtTime(m.at))}</span></div>
        <div class="user-bubble">${esc(m.question)}</div>
      </div>
      <div class="msg assistant">
        <div class="msg-head"><span class="msg-who">知识库分析员</span><span class="msg-time">${rec.seconds != null ? rec.seconds + ' 秒 · ' : ''}${esc(fmtTime(m.at))}</span></div>
        ${renderSteps(rec.steps || [])}
        <div class="final-card">
          <div class="final-kicker">最终回答</div>
          <div class="final-text">${formatAnswer(rec.answer || '')}</div>
          ${renderConsulted(rec.consulted || [])}
          ${renderMeta(rec)}
        </div>
      </div>`;
  }

  /* ---- ingest rendering ---- */

  function fileChipsHtml(docs) {
    return (docs || []).map((d) => `<span class="file-chip"><span class="fc-name">${esc(d.source || d.name)}</span>${d.format ? `<span class="fc-kind">${esc(String(d.format).toUpperCase())}</span>` : ''}</span>`).join('');
  }

  function docErrorChipsHtml(errors) {
    if (!errors || !errors.length) return '';
    return `<div class="file-chips error-chips">${errors.map((e) => `<span class="file-chip error" title="${esc(e.error)}">✗ ${esc(e.source)}：${esc(e.error)}</span>`).join('')}</div>`;
  }

  function ingestWelcomeHtml() {
    const pending = state.pending;
    return `<div class="welcome ingest-welcome">
      <div class="welcome-kicker">KNOWLEDGE INGEST · 文档入库</div>
      <h2>把文档丢进来，解析并更新 Wiki</h2>
      <p>拖拽 Word / Excel / PPT / PDF / CSV / HTML / 文本到窗口任意位置，或点下方「添加文档」，然后点「解析更新」。分析员会转换文档、抽取事实、补缺、核对并整理进当前场景的 Wiki。</p>
      <div class="ingest-quickstats">语料 ${state.docs.length} 篇 · 待处理 ${pending} 篇 · 上次构建 ${esc(fmtTime(state.meta ? state.meta.updated_at : null))}</div>
      ${pending > 0 ? `<div class="welcome-actions"><button id="ingestPendingBtn" class="primary-btn big" type="button">立即解析 ${pending} 篇待处理文档</button></div>` : ''}
      <div class="welcome-hint">${state.docs.length === 0 ? '当前场景还没有语料，添加文档后发送即可自动构建 Wiki。' : '上传新文档后会进入待处理，发送即开始增量更新（只处理新增/修改的文档）。'}</div>
    </div>`;
  }

  function ingestStepRowHtml(line, i, fresh = false) {
    const raw = String(line).trim();
    const ok = !raw.startsWith('✗');
    const text = raw.replace(/^[▸✓✗]\s*/, '');
    const short = text.length > 86 ? text.slice(0, 86) + '…' : text;
    return `<div class="step ingest-step${fresh ? ' fresh' : ''}">
        <button class="step-head" type="button">
          <span class="step-dot ${ok ? 'ok' : 'fail'}"></span>
          <span class="step-no">STEP ${String(i + 1).padStart(2, '0')}</span>
          <span class="step-tool ingest-step-title">${esc(short)}</span>
          <span class="step-status ${ok ? 'ok' : 'fail'}">${ok ? '成功' : '失败'}</span>
          <span class="step-chev">▾</span>
        </button>
        <div class="step-body"><pre class="step-preview">${esc(raw)}</pre></div>
      </div>`;
  }

  function liveStepRowHtml(phase = '') {
    return `<div class="step ingest-step live-step" data-live="1">
        <div class="step-head">
          <span class="step-dot running"></span>
          <span class="step-no">NOW</span>
          <span class="step-tool ingest-step-title">${esc(phase || '执行中…')}</span>
          <span class="step-status running">进行中</span>
        </div>
      </div>`;
  }

  function ingestLogStepsHtml(log, running, phase) {
    const lines = (log || []).filter((l) => String(l).trim());
    const rows = lines.map((line, i) => ingestStepRowHtml(line, i)).join('');
    const liveRow = running ? liveStepRowHtml(phase) : '';
    const count = lines.length + (running ? 1 : 0);
    return `<div class="steps ingest-steps"><div class="steps-title">解析流程 · ${count} 步${running ? ' · 实时运行中' : ''}</div><div class="ingest-step-list" data-log-count="${lines.length}">${rows}${liveRow}</div></div>`;
  }

  function ingestProgressPct(phase, status) {
    if (status === 'done' || status === 'error') return 100;
    const p = phase || '';
    if (p.includes('抽取')) return 22;
    if (p.includes('补缺')) return 50;
    if (p.includes('核对')) return 62;
    if (p.includes('整理')) return 88;
    return 10;
  }

  function ingestMessageHtml(m) {
    const liveJob = (m.status === 'running' && state.job && String(state.job.id) === String(m.job_id)) ? state.job : null;
    const jobState = liveJob ? liveJob.state : m.status;
    const running = jobState === 'running';
    const log = liveJob ? (liveJob.log || []) : (m.log || []);
    const phase = liveJob ? liveJob.phase : (m.phase || '');
    const docs = m.docs || [];
    const errors = m.doc_errors || [];
    const res = m.result || {};
    const beforeN = m.before_pages;
    const kindLabel = JOB_KIND_LABELS[m.job_kind] || '更新';

    let finalHtml = '';
    if (running) {
      const pct = ingestProgressPct(phase, 'running');
      finalHtml = `<div class="final-card running-card">
        <div class="final-kicker">运行中</div>
        <div class="job-bar"><i class="live-bar" style="width:${pct}%"></i></div>
        <div class="ask-loading"><span class="dots"><span></span><span></span><span></span></span> <span class="live-phase-text">正在执行：${esc(phase || '准备中')}…</span></div>
      </div>`;
    } else if (jobState === 'error') {
      finalHtml = `<div class="final-card error-card">
        <div class="final-kicker">FINAL OUTPUT · 任务失败</div>
        <div class="final-text">${esc(m.error || '解析任务失败')}</div>
      </div>`;
    } else if (jobState === 'done') {
      const newPages = res.new_pages || [];
      const pageLabel = (slug) => {
        const parts = String(slug).split('/');
        if (parts.length === 1) return ROOT_LABELS[slug] || pretty(slug, slug);
        const base = parts.pop();
        const sec = SECTION_LABELS[parts[0]] || parts[0];
        return `${sec} · ${pretty(base, base)}`;
      };
      const newChips = newPages.slice(0, 18).map((slug) => `<button type="button" class="doc-rel new-page" data-slug="${esc(slug)}">${esc(pageLabel(slug))}</button>`).join('')
        + (newPages.length > 18 ? `<span class="muted">等 ${newPages.length} 个</span>` : '');
      const u = res.usage || {};
      finalHtml = `<div class="final-card">
        <div class="final-kicker">FINAL OUTPUT · 最终输出</div>
        <div class="final-title">✓ Wiki 已${esc(kindLabel)}</div>
        <div class="final-text">
          <p>页面：<strong>${beforeN != null ? beforeN : '—'} → ${res.pages_after != null ? res.pages_after : '—'}</strong>${newPages.length ? `（新增 ${newPages.length} 页）` : '（无新增页面）'}</p>
        </div>
        ${newPages.length ? `<div class="ingest-newpages"><span class="ac-label">新增页面</span><div class="doc-rel-list">${newChips}</div></div>` : ''}
        <div class="ask-meta">
          ${res.seconds != null ? `<span>${res.seconds} 秒</span>` : ''}
          ${u.calls ? `<span>${u.calls} 次模型调用</span>` : ''}
          ${(u.input_tokens || u.output_tokens) ? `<span>${fmt((u.input_tokens || 0) + (u.output_tokens || 0))} token</span>` : ''}
          ${res.snapshot_before ? `<span>快照 ${esc(res.snapshot_before)}</span>` : ''}
        </div>
      </div>`;
    }

    return `<div class="msg user">
        <div class="msg-head"><span class="msg-who">你</span><span class="msg-time">${esc(fmtTime(m.at))}</span></div>
        <div class="user-bubble ingest-bubble">
          ${m.note ? `<div class="ingest-note">${esc(m.note)}</div>` : ''}
          ${docs.length ? `<div class="file-chips">${fileChipsHtml(docs)}</div>` : (!m.note ? '<div class="ingest-note">解析并更新 Wiki</div>' : '')}
          ${docErrorChipsHtml(errors)}
        </div>
      </div>
      <div class="msg assistant ingest-assistant" data-msg-id="${esc(m.id || '')}" data-job-id="${esc(m.job_id || '')}">
        <div class="msg-head"><span class="msg-who">知识库构建员</span><span class="msg-time">${running ? '实时运行中…' : esc(fmtTime(m.finished_at || m.at))}</span></div>
        ${ingestLogStepsHtml(log, running, phase)}
        <div class="ingest-final-slot">${finalHtml}</div>
      </div>`;
  }

  function updateLiveIngestView() {
    const job = state.job;
    const sess = state.activeSession;
    if (!job || !sess || sessionKind(sess) !== 'ingest' || !sess.messages) return false;
    const root = document.querySelector(`.ingest-assistant[data-job-id="${String(job.id).replace(/"/g, '')}"]`);
    if (!root) { renderChat(); return true; }
    const list = root.querySelector('.ingest-step-list');
    if (!list) { renderChat(); return true; }
    const box = $('#chatScroll');
    const nearBottom = box ? (box.scrollHeight - box.scrollTop - box.clientHeight < 140) : true;
    const lines = (job.log || []).filter((l) => String(l).trim());
    let rendered = Number(list.dataset.logCount || 0);
    if (rendered > lines.length) rendered = 0;
    if (rendered < lines.length) {
      let html = '';
      for (let i = rendered; i < lines.length; i++) html += ingestStepRowHtml(lines[i], i, true);
      const existingLive = list.querySelector('.live-step');
      if (existingLive) existingLive.insertAdjacentHTML('beforebegin', html);
      else list.insertAdjacentHTML('beforeend', html);
      list.dataset.logCount = String(lines.length);
    }
    let liveRow = list.querySelector('.live-step');
    if (job.state === 'running') {
      if (!liveRow) {
        list.insertAdjacentHTML('beforeend', liveStepRowHtml(job.phase || ''));
        liveRow = list.querySelector('.live-step');
      }
      const phase = job.phase || '执行中…';
      const t = liveRow.querySelector('.ingest-step-title');
      if (t && t.textContent !== phase) t.textContent = phase;
    } else if (liveRow) {
      liveRow.remove();
    }
    const total = lines.length + (job.state === 'running' ? 1 : 0);
    const title = root.querySelector('.steps-title');
    const titleText = `解析流程 · ${total} 步${job.state === 'running' ? ' · 实时运行中' : ''}`;
    if (title && title.textContent !== titleText) title.textContent = titleText;
    const bar = root.querySelector('.live-bar');
    if (bar) bar.style.width = ingestProgressPct(job.phase, job.state) + '%';
    const phaseText = root.querySelector('.live-phase-text');
    if (phaseText) {
      const pt = `正在执行：${job.phase || '准备中'}…`;
      if (phaseText.textContent !== pt) phaseText.textContent = pt;
    }
    if (nearBottom) scrollChatBottom();
    return true;
  }

  function ingestPendingHtml(files, note) {
    const chips = (files || []).map((f) => `<span class="file-chip"><span class="fc-name">${esc(f.name)}</span><span class="fc-kind">${esc((f.name.split('.').pop() || '').toUpperCase())}</span></span>`).join('');
    return `<div class="msg user">
        <div class="msg-head"><span class="msg-who">你</span><span class="msg-time">刚刚</span></div>
        <div class="user-bubble ingest-bubble">
          ${note ? `<div class="ingest-note">${esc(note)}</div>` : ''}
          ${chips ? `<div class="file-chips">${chips}</div>` : ''}
        </div>
      </div>
      <div class="msg assistant">
        <div class="msg-head"><span class="msg-who">知识库构建员</span><span class="msg-time">准备中…</span></div>
        <div class="ask-loading"><span class="dots"><span></span><span></span><span></span></span> 正在转换文档并启动解析…</div>
      </div>`;
  }

  function renderChat() {
    const box = $('#chatScroll');
    updateChatHeader();
    if (state.mode === 'update') {
      const sess = state.activeSession;
      if (!sess || sessionKind(sess) !== 'ingest' || !sess.messages || !sess.messages.length) {
        box.innerHTML = ingestWelcomeHtml();
      } else {
        box.innerHTML = sess.messages.map(ingestMessageHtml).join('');
        scrollChatBottom();
      }
      return;
    }
    const sess = state.activeSession;
    if (!sess || sessionKind(sess) !== 'chat' || !sess.messages || !sess.messages.length) {
      box.innerHTML = welcomeHtml();
      return;
    }
    box.innerHTML = sess.messages.map(messageHtml).join('');
    scrollChatBottom();
  }

  function scrollChatBottom() {
    const el = $('#chatScroll');
    if (el) el.scrollTop = el.scrollHeight;
  }

  /* ------------------------------------------------------------------ Q&A streaming */

  function liveAssistantHtml(q) {
    return `<div class="msg user">
        <div class="msg-head"><span class="msg-who">你</span><span class="msg-time">刚刚</span></div>
        <div class="user-bubble">${esc(q)}</div>
      </div>
      <div class="msg assistant" id="liveAssistant">
        <div class="msg-head"><span class="msg-who">知识库分析员</span><span class="msg-time" id="liveClock">实时运行中…</span></div>
        <div class="steps" id="liveStepsWrap">
          <div class="steps-title" id="liveStepsTitle">工具调用流程 · 等待第一个工具…</div>
          <div id="liveSteps"></div>
        </div>
        <div class="ask-loading" id="liveThinking"><span class="dots"><span></span><span></span><span></span></span> 正在查阅知识库并调用工具…</div>
      </div>`;
  }

  async function submitAsk(question) {
    const q = (question || '').trim();
    if (!q || state.asking || !state.sceneId) return;
    const sid = state.sceneId;
    state.asking = true;
    const btn = $('#askBtn');
    const originalLabel = btn.innerHTML;
    btn.disabled = true;
    btn.textContent = '运行中…';
    const box = $('#chatScroll');
    const hadMessages = !!(state.activeSession && sessionKind(state.activeSession) === 'chat' && state.activeSession.messages && state.activeSession.messages.length);
    if (hadMessages) box.insertAdjacentHTML('beforeend', liveAssistantHtml(q));
    else box.innerHTML = liveAssistantHtml(q);
    scrollChatBottom();
    $('#askInput').value = '';
    const controller = new AbortController();
    state.streamAbort = controller;
    let stepCount = 0;
    let donePayload = null;

    try {
      const res = await fetch(sceneUrl('/ask/stream'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          question: q,
          session_id: state.activeSession ? state.activeSession.id : null,
        }),
        signal: controller.signal,
      });
      if (!res.ok || !res.body) {
        let msg = res.statusText || `HTTP ${res.status}`;
        try { const j = await res.json(); msg = j.detail || j.error || msg; } catch (_) { /* ignore */ }
        throw new Error(msg);
      }
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      const startClock = Date.now();

      const handleEvent = (ev) => {
        if (state.sceneId !== sid) return;
        if (ev.type === 'step' && ev.step) {
          stepCount++;
          const host = document.getElementById('liveSteps');
          if (host) host.insertAdjacentHTML('beforeend', stepHtml(ev.step));
          const title = document.getElementById('liveStepsTitle');
          if (title) title.textContent = `工具调用流程 · 已实时完成 ${stepCount} 步`;
          const thinking = document.getElementById('liveThinking');
          if (thinking) thinking.innerHTML = '<span class="dots"><span></span><span></span><span></span></span> 正在继续分析…';
          const clock = document.getElementById('liveClock');
          if (clock) clock.textContent = `已运行 ${((Date.now() - startClock) / 1000).toFixed(1)} 秒 · 实时`;
          scrollChatBottom();
        } else if (ev.type === 'done' && ev.payload) {
          donePayload = ev.payload;
        }
      };

      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let idx;
        while ((idx = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, idx).trim();
          buffer = buffer.slice(idx + 1);
          if (!line) continue;
          let ev;
          try { ev = JSON.parse(line); } catch (_) { continue; }
          if (ev.type === 'error') throw new Error(ev.error || '未知错误');
          handleEvent(ev);
        }
      }
      if (state.sceneId !== sid) return;
      if (!donePayload) throw new Error('流式响应提前结束');
      state.activeSession = donePayload.session;
      localStorage.setItem(`kw:session:chat:${sid}`, donePayload.session_id);
      try {
        const list = await getJSON(sceneUrl('/sessions'));
        state.sessions = list.sessions || [];
      } catch (_) { /* keep old list */ }
      renderSessions();
      renderChat();
    } catch (err) {
      if (err && err.name === 'AbortError') return;
      if (state.sceneId === sid) {
        renderChat();
        box.insertAdjacentHTML('beforeend', `<div class="msg assistant"><div class="final-card error-card"><div class="final-kicker">请求失败</div><div class="final-text">${esc(err.message)}</div></div></div>`);
        scrollChatBottom();
      }
    } finally {
      if (state.streamAbort === controller) state.streamAbort = null;
      state.asking = false;
      btn.disabled = false;
      btn.innerHTML = originalLabel;
    }
  }

  /* ------------------------------------------------------------------ ingest (update mode) */

  function renderAttachments() {
    const host = $('#pendingAttach');
    const files = state.pendingFiles || [];
    if (state.mode !== 'update' || !files.length) {
      host.classList.add('hidden');
      host.innerHTML = '';
      return;
    }
    host.classList.remove('hidden');
    host.innerHTML = files.map((f, i) => `<span class="pending-chip"><span class="pc-name">${esc(f.name)}</span><span class="pc-size">${fmt(Math.max(1, Math.round(f.size / 1024)))} KB</span><button type="button" class="pc-del" data-i="${i}" title="移除">✕</button></span>`).join('');
  }

  function addPendingFiles(files) {
    const list = Array.from(files || []);
    if (!list.length) return;
    state.pendingFiles = state.pendingFiles.concat(list);
    renderAttachments();
    toast(`已添加 ${list.length} 个文件，点击「解析更新」开始处理`, 3000);
    $('#askInput').focus();
  }

  async function submitIngest() {
    if (state.asking || !state.sceneId) return;
    const sid = state.sceneId;
    const note = $('#askInput').value.trim();
    const files = state.pendingFiles.slice();
    if (!files.length && state.pending <= 0) {
      toast('请先拖入 / 添加文档，或粘贴文本作为语料');
      return;
    }
    state.asking = true;
    const btn = $('#askBtn');
    const originalLabel = btn.innerHTML;
    btn.disabled = true;
    btn.textContent = '解析中…';
    const box = $('#chatScroll');
    const hasThread = !!(state.activeSession && sessionKind(state.activeSession) === 'ingest' && state.activeSession.messages && state.activeSession.messages.length);
    if (hasThread) box.insertAdjacentHTML('beforeend', ingestPendingHtml(files, note));
    else box.innerHTML = ingestPendingHtml(files, note);
    scrollChatBottom();

    try {
      let saved = [];
      let errors = [];
      if (files.length) {
        const fd = new FormData();
        files.forEach((f) => fd.append('files', f, f.name));
        const res = await fetch(`/api/scenes/${encodeURIComponent(sid)}/docs/upload`, { method: 'POST', body: fd });
        let data = {};
        try { data = await res.json(); } catch (_) { /* ignore */ }
        if (!res.ok) throw new Error(data.detail || data.error || res.statusText);
        if (state.sceneId !== sid) return;
        saved = data.saved || [];
        errors = data.errors || [];
        state.docs = data.docs || [];
        state.pending = data.pending || 0;
        renderOps();
        if (!saved.length) {
          renderChat();
          if (errors.length) alert('文档导入失败：\n' + errors.map((x) => `- ${x.source}：${x.error}`).join('\n'));
          else toast('没有成功导入的文档');
          return;
        }
      }
      if (state.sceneId !== sid) return;
      const r = await postJSON(sceneUrl('/sessions/ingest'), { docs: saved, doc_errors: errors, note, action: 'auto' });
      if (state.sceneId !== sid) return;
      state.activeSession = r.session;
      localStorage.setItem(`kw:session:ingest:${sid}`, r.session_id);
      state.pendingFiles = [];
      $('#askInput').value = '';
      state.job = r.job;
      try {
        const list = await getJSON(sceneUrl('/sessions'));
        state.sessions = list.sessions || [];
      } catch (_) { /* ignore */ }
      state.mode = 'update';
      applyModeChrome();
      renderSessions();
      renderChat();
      scrollChatBottom();
      startJobPolling();
    } catch (err) {
      if (state.sceneId === sid) {
        renderChat();
        box.insertAdjacentHTML('beforeend', `<div class="msg assistant"><div class="final-card error-card"><div class="final-kicker">请求失败</div><div class="final-text">${esc(err.message)}</div></div></div>`);
        scrollChatBottom();
      }
    } finally {
      state.asking = false;
      btn.disabled = false;
      btn.innerHTML = originalLabel;
      applyModeChrome();
    }
  }

  async function manualIngest(action) {
    if (state.asking || !state.sceneId) return;
    const sid = state.sceneId;
    const note = action === 'rebuild' ? '全量重建 Wiki' : '';
    try {
      const r = await postJSON(sceneUrl('/sessions/ingest'), { docs: [], doc_errors: [], note, action });
      if (state.sceneId !== sid) return;
      state.activeSession = r.session;
      localStorage.setItem(`kw:session:ingest:${sid}`, r.session_id);
      state.job = r.job;
      state.mode = 'update';
      closeOpsModal();
      try {
        const list = await getJSON(sceneUrl('/sessions'));
        state.sessions = list.sessions || [];
      } catch (_) { /* ignore */ }
      applyModeChrome();
      renderSessions();
      renderChat();
      scrollChatBottom();
      startJobPolling();
    } catch (err) {
      toast(err.message);
    }
  }

  function bindChat() {
    const form = $('#askForm');
    const input = $('#askInput');
    form.addEventListener('submit', (e) => {
      e.preventDefault();
      if (state.mode === 'update') submitIngest();
      else submitAsk(input.value);
    });
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
        e.preventDefault();
        if (state.mode === 'update') submitIngest();
        else submitAsk(input.value);
      }
    });
    $('#chatScroll').addEventListener('click', (e) => {
      if (e.target.closest('#buildNowBtn')) { manualIngest('auto'); return; }
      if (e.target.closest('#openOpsBtn2')) { openOpsModal(); return; }
      if (e.target.closest('#ingestPendingBtn')) { manualIngest('auto'); return; }
      const sample = e.target.closest('.sample-q');
      if (sample) {
        input.value = sample.dataset.q;
        submitAsk(sample.dataset.q);
        return;
      }
      const qwl = e.target.closest('.qwl');
      if (qwl) { e.preventDefault(); navigateDoc(qwl.dataset.slug); return; }
      const open = e.target.closest('.step-open');
      if (open) { navigateDoc(open.dataset.slug); return; }
      const ac = e.target.closest('.ac-link');
      if (ac) { navigateDoc(ac.dataset.slug); return; }
      const np = e.target.closest('.new-page');
      if (np) { navigateDoc(np.dataset.slug); return; }
      const head = e.target.closest('.step-head');
      if (head) {
        const step = head.closest('.step');
        if (step) step.classList.toggle('open');
      }
    });

    // Drag & drop files anywhere on the chat area in update mode
    const scroller = $('#chatScroll');
    scroller.addEventListener('dragover', (e) => {
      if (state.mode !== 'update') return;
      e.preventDefault();
      scroller.classList.add('dragover');
    });
    scroller.addEventListener('dragleave', () => scroller.classList.remove('dragover'));
    scroller.addEventListener('drop', (e) => {
      if (state.mode !== 'update') return;
      e.preventDefault();
      scroller.classList.remove('dragover');
      if (e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files.length) addPendingFiles(e.dataTransfer.files);
    });
    window.addEventListener('dragover', (e) => {
      if (e.dataTransfer && Array.from(e.dataTransfer.types || []).includes('Files')) e.preventDefault();
    });
    window.addEventListener('drop', (e) => {
      if (e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files.length && state.mode !== 'update') {
        e.preventDefault();
        toast('切换到“解析更新”模式后再拖入文档');
      }
    });
  }

  /* ------------------------------------------------------------------ document viewer (right) */

  function populateDocSelect() {
    const sel = $('#docSelect');
    const tree = state.tree;
    if (!tree || !tree.total) {
      sel.innerHTML = '<option value="">（暂无文档）</option>';
      sel.disabled = true;
      return;
    }
    sel.disabled = false;
    const order = ['root', 'entities', 'metrics', 'relations', 'open_questions'];
    const keys = order.filter((k) => tree.sections[k]).concat(Object.keys(tree.sections).filter((k) => !order.includes(k)));
    let html = '';
    for (const key of keys) {
      const items = tree.sections[key];
      if (!items || !items.length) continue;
      html += `<optgroup label="${esc(SECTION_LABELS[key] || key)}">` + items.map((p) => {
        const label = key === 'root' ? (ROOT_LABELS[p.slug] || p.title) : pretty(p.slug, p.title);
        return `<option value="${esc(p.slug)}">${esc(label)}</option>`;
      }).join('') + '</optgroup>';
    }
    sel.innerHTML = html;
  }

  function renderEmptyDoc() {
    const sel = $('#docSelect');
    sel.innerHTML = '<option value="">（暂无文档）</option>';
    sel.disabled = true;
    state.docSlug = null;
    state.current = null;
    $('#docView').innerHTML = `<div class="empty-state doc-empty"><div class="empty-mark">✎</div>
      <h2>还没有可查看的文档</h2>
      <p>这个场景还没有 Wiki 页面。切到“解析更新”模式添加文档并解析后，就能在这里浏览。</p></div>`;
  }

  async function openDoc(slug, { updateHash = false } = {}) {
    if (!state.sceneId) return;
    if (updateHash) { navigateDoc(slug); return; }
    const docView = $('#docView');
    try {
      const page = await getJSON(sceneUrl('/page/' + encodeURI(slug)));
      state.docSlug = page.slug;
      state.current = page;
      const sel = $('#docSelect');
      if (sel && sel.value !== page.slug) sel.value = page.slug;
      renderDocument(page);
      if (state.pendingQuery) {
        const q = state.pendingQuery;
        state.pendingQuery = '';
        highlightQuery(q);
      }
    } catch (err) {
      state.docSlug = null;
      docView.innerHTML = `<div class="empty-state doc-empty"><div class="empty-mark">∅</div><h2>没有这一页</h2><p>${esc(slug)} 不在当前场景的知识库中。</p></div>`;
    }
  }

  function renderDocument(page) {
    const docView = $('#docView');
    const sectionName = SECTION_LABELS[page.section] || page.section;
    const metaChips = [
      page.type ? `<span class="chip type">${esc(TYPE_LABELS[page.type] || page.type)}</span>` : '',
      ...(page.aliases || []).slice(0, 4).map((a) => `<span class="chip alias">${esc(a)}</span>`),
      `<span class="chip dim">${page.lines} 行 · ${fmt(page.chars)} 字符</span>`,
    ].filter(Boolean).join('');
    const relBlock = (label, items, empty) => `<div class="doc-rel-block">
      <div class="card-kicker">${label}</div>
      <div class="doc-rel-list">${items.length
        ? items.map((l) => `<button type="button" class="doc-rel" data-slug="${esc(l.slug)}">${esc(pretty(l.slug, l.title))}</button>`).join('')
        : `<span class="muted">${empty}</span>`}</div>
    </div>`;
    docView.innerHTML = `<div class="doc-scroll">
      <div class="crumb"><a href="${sceneHash(state.sceneId)}">会话</a><span class="sep">/</span>${esc(sectionName)}<span class="sep">/</span>${esc(page.slug.split('/').pop())}</div>
      <h2 class="page-title">${esc(page.slug === '_index' ? '索引' : ROOT_LABELS[page.slug] || pretty(page.slug, page.title))}</h2>
      ${page.description ? `<p class="page-desc">${esc(page.description)}</p>` : ''}
      <div class="page-meta">${metaChips}</div>
      <article class="prose" id="prose">${page.html}</article>
      <div class="doc-relations">
        ${relBlock('被以下页面引用', page.backlinks || [], '还没有页面引用它。')}
        ${relBlock('引用以下页面', page.outgoing || [], '暂无出链。')}
      </div>
      <div class="page-foot"><span>${esc(page.slug)}</span><span>${page.backlinks.length} 条反向链接 · ${page.outgoing.length} 条出链</span></div>
    </div>`;
    docView.scrollTop = 0;
    const prose = $('#prose');
    if (prose) {
      $$('h1, h2, h3, h4', prose).forEach((h) => {
        const id = h.textContent.trim().toLowerCase().replace(/[^a-z0-9\u4e00-\u9fff]+/g, '-').replace(/^-|-$/g, '');
        if (id) h.id = id;
      });
    }
  }

  function bindDocPane() {
    $('#docSelect').addEventListener('change', (e) => {
      if (e.target.value) navigateDoc(e.target.value);
    });
    $('#docView').addEventListener('click', (e) => {
      const a = e.target.closest('a.wl');
      if (a) {
        e.preventDefault();
        if (a.dataset.slug) navigateDoc(a.dataset.slug);
        else if (a.dataset.anchor) scrollToAnchor(a.dataset.anchor);
        return;
      }
      const rel = e.target.closest('.doc-rel');
      if (rel) navigateDoc(rel.dataset.slug);
    });

    const input = $('#docSearch');
    const box = $('#docSearchResults');
    let timer = null;
    const hide = () => box.classList.add('hidden');
    const run = async (q) => {
      if (!q) { hide(); return; }
      try {
        const data = await getJSON(sceneUrl('/search?q=' + encodeURIComponent(q)));
        if (input.value.trim() !== q) return;
        box.classList.remove('hidden');
        if (!data.results.length) {
          box.innerHTML = `<div class="sr-empty">当前场景没有匹配“${esc(q)}”的内容。</div>`;
          return;
        }
        const head = `<div class="sr-head">当前场景共 ${data.count} 行命中</div>`;
        const rows = data.results.slice(0, 40).map((r) => {
          const title = r.kind === 'title' ? (ROOT_LABELS[r.slug] || pretty(r.slug, r.title)) : r.title;
          const text = r.kind === 'title' ? r.text : r.text.replace(new RegExp(`(${q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')})`, 'ig'), '<mark>$1</mark>');
          return `<button class="sr-item" type="button" data-slug="${esc(r.slug)}" data-q="${esc(q)}">
            <div class="sr-title"><span>${esc(title)}</span><span class="sr-kind">${r.kind === 'title' ? '笔记' : '第 ' + r.line + ' 行'}</span></div>
            <div class="sr-text">${esc(text).replace(/&lt;mark&gt;/g, '<mark>').replace(/&lt;\/mark&gt;/g, '</mark>')}</div>
          </button>`;
        }).join('');
        box.innerHTML = head + rows;
      } catch (err) {
        box.classList.remove('hidden');
        box.innerHTML = `<div class="sr-empty">搜索失败：${esc(err.message)}</div>`;
      }
    };
    input.addEventListener('input', () => {
      clearTimeout(timer);
      timer = setTimeout(() => run(input.value.trim()), 180);
    });
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') { input.blur(); hide(); return; }
      if (e.key === 'Enter') {
        const first = box.querySelector('.sr-item');
        if (first) first.click();
      }
    });
    box.addEventListener('click', (e) => {
      const item = e.target.closest('.sr-item');
      if (!item) return;
      state.pendingQuery = item.dataset.q || '';
      hide();
      navigateDoc(item.dataset.slug);
    });
    document.addEventListener('click', (e) => {
      if (!e.target.closest('.doc-search-wrap')) hide();
    });
    document.addEventListener('keydown', (e) => {
      const tag = (document.activeElement && document.activeElement.tagName || '').toLowerCase();
      if (e.key === '/' && tag !== 'textarea' && tag !== 'input') {
        e.preventDefault();
        input.focus();
      }
    });
  }

  function scrollToAnchor(anchor) {
    const prose = $('#prose');
    if (!prose) return;
    const want = anchor.toLowerCase();
    const heads = $$('h1,h2,h3,h4', prose);
    const hit = heads.find((h) => h.id === want || h.textContent.trim().toLowerCase().includes(want));
    if (hit) hit.scrollIntoView({ behavior: 'smooth', block: 'start' });
    else toast(`本节没有“${anchor}”`);
  }

  function highlightQuery(q) {
    const prose = $('#prose');
    if (!prose || !q) return;
    const needle = q.toLowerCase();
    const walker = document.createTreeWalker(prose, NodeFilter.SHOW_TEXT);
    const nodes = [];
    while (walker.nextNode()) nodes.push(walker.currentNode);
    let first = null;
    let count = 0;
    for (const node of nodes) {
      const text = node.nodeValue;
      if (!text || !text.toLowerCase().includes(needle)) continue;
      const frag = document.createDocumentFragment();
      let idx = 0;
      const lower = text.toLowerCase();
      while (idx < text.length) {
        const found = lower.indexOf(needle, idx);
        if (found === -1) { frag.appendChild(document.createTextNode(text.slice(idx))); break; }
        if (found > idx) frag.appendChild(document.createTextNode(text.slice(idx, found)));
        const mark = document.createElement('mark');
        mark.className = 'hit';
        mark.textContent = text.slice(found, found + needle.length);
        frag.appendChild(mark);
        if (!first) first = mark;
        count++;
        idx = found + needle.length;
        if (count > 60) { frag.appendChild(document.createTextNode(text.slice(idx))); break; }
      }
      node.parentNode.replaceChild(frag, node);
    }
    if (first) first.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }

  /* ------------------------------------------------------------------ ops modal: docs, job, snapshots */

  function renderOps() {
    const meta = state.meta;
    if (!meta) return;
    const pages = meta.pages || 0;
    const setText = (id, text) => { const el = $(id); if (el) el.textContent = text; };
    setText('#opsDocs', state.docs.length);
    setText('#opsPending', state.pending);
    setText('#opsUpdated', meta.updated_at ? fmtTime(meta.updated_at) : '—');
    setText('#docCountTag', `(${state.docs.length})`);
    setText('#snapCountTag', `(${state.snapshots.length})`);
    setText('#ingestStatus', `语料 ${state.docs.length} 篇 · 待处理 ${state.pending} 篇`);

    const docList = $('#docList');
    if (docList) {
      docList.innerHTML = state.docs.length
        ? state.docs.map((d) => `<li class="doc-item" data-state="${esc(d.state)}">
            <div class="doc-info">
              <div class="doc-name">${esc(d.name)}</div>
              <div class="doc-meta">${fmt(d.chars)} 字符 · ${esc(DOC_STATE_LABELS[d.state] || d.state)}</div>
            </div>
            <button class="mini-btn doc-del" type="button" data-name="${esc(d.name)}" title="删除这份语料">删除</button>
          </li>`).join('')
        : '<li class="muted">还没有文档，在解析更新模式里添加。</li>';
    }

    const snapList = $('#snapList');
    if (snapList) {
      snapList.innerHTML = state.snapshots.length
        ? state.snapshots.map((s) => `<li class="snap-item">
            <div><div class="snap-label">${esc(s.label || '快照')}</div>
            <div class="snap-meta">${fmtTime(s.at)} · ${s.pages} 页</div></div>
            <button class="mini-btn" type="button" data-snap="${esc(s.id)}">恢复</button>
          </li>`).join('')
        : '<li class="muted">还没有快照。更新或重建前会自动创建。</li>';
    }

    renderJob();

    const running = state.job && state.job.state === 'running';
    const btn = $('#updateBtn');
    if (btn) {
      const canUpdate = !running && state.docs.length > 0 && (state.pending > 0 || pages <= 1);
      btn.disabled = !canUpdate;
      if (pages <= 1) btn.textContent = '构建 Wiki';
      else if (state.pending > 0) btn.textContent = `更新 Wiki（${state.pending} 篇新文档）`;
      else btn.textContent = '已是最新';
    }
    const rebuild = $('#rebuildBtn');
    if (rebuild) rebuild.disabled = running || state.docs.length === 0;
  }

  function renderJob() {
    const job = state.job;
    const box = $('#jobBox');
    if (!box) return;
    if (!job) { box.classList.add('hidden'); return; }
    box.classList.remove('hidden');
    box.dataset.state = job.state || 'running';
    let phase = job.phase || '运行中';
    if (job.state === 'done') phase = `✓ ${JOB_KIND_LABELS[job.kind] || job.kind}完成`;
    if (job.state === 'error') phase = '✗ 任务失败';
    $('#jobPhase').textContent = phase;
    $('#jobTime').textContent = job.state === 'running' ? '运行中…' : (job.finished_at ? fmtTime(job.finished_at) : '');
    const logs = (job.log || []).slice(-7);
    $('#jobLog').innerHTML = logs.map((l) => `<div>${esc(l)}</div>`).join('');
    $('#jobLog').scrollTop = 1e6;
    let pct = 8;
    if (job.state === 'done' || job.state === 'error') pct = 100;
    else if (phase.includes('抽取')) pct = 22;
    else if (phase.includes('补缺')) pct = 50;
    else if (phase.includes('核对')) pct = 62;
    else if (phase.includes('整理')) pct = 88;
    $('#jobBar').style.width = pct + '%';
  }

  function stopJobPolling() {
    if (state.jobTimer) { clearInterval(state.jobTimer); state.jobTimer = null; }
  }

  function startJobPolling() {
    stopJobPolling();
    const sid = state.sceneId;
    const tick = async () => {
      if (state.sceneId !== sid) { stopJobPolling(); return; }
      try {
        const data = await getJSON(sceneUrl('/job'));
        const job = data.job;
        const wasRunning = state.job && state.job.state === 'running';
        state.job = job || null;
        renderJob();
        if (job && job.state === 'running' && state.mode === 'update' && state.activeSession
            && sessionKind(state.activeSession) === 'ingest') {
          updateLiveIngestView();
        }
        if (!job || job.state !== 'running') {
          stopJobPolling();
          if (job && job.state === 'done' && wasRunning) {
            const kindLabel = JOB_KIND_LABELS[job.kind] || '任务';
            toast(`${kindLabel}完成：wiki 共 ${job.result && job.result.wiki ? job.result.wiki.files : '?'} 页`);
            await loadScene(sid);
            await refreshScenes();
            await handleRoute();
          } else if (job && job.state === 'error' && wasRunning) {
            toast('任务失败：' + (job.error || '未知错误'));
            await refreshScenes();
            await loadScene(sid);
            await handleRoute();
          }
        }
      } catch (_) { /* transient; next tick retries */ }
    };
    state.jobTimer = setInterval(tick, 1500);
    tick();
  }

  async function addDocs(items) {
    if (!items.length) return;
    try {
      const res = await postJSON(sceneUrl('/docs'), { documents: items });
      state.docs = res.docs || [];
      state.pending = res.pending || 0;
      renderOps();
      if (!state.activeSession) renderChat();
      toast(`已添加 ${res.saved.length} 篇文档；切到“解析更新”发送即可入库`);
    } catch (e) {
      toast('添加失败：' + e.message);
    }
  }

  function openOpsModal() {
    $('#opsModal').classList.remove('hidden');
    document.body.style.overflow = 'hidden';
  }
  function closeOpsModal() {
    $('#opsModal').classList.add('hidden');
    if ($('#sceneModal').classList.contains('hidden') && $('#pasteModal').classList.contains('hidden') && !state.mapOpen) {
      document.body.style.overflow = '';
    }
  }
  function openPasteModal() {
    $('#pasteModal').classList.remove('hidden');
    document.body.style.overflow = 'hidden';
    $('#docText').focus();
  }
  function closePasteModal() {
    $('#pasteModal').classList.add('hidden');
    if ($('#sceneModal').classList.contains('hidden') && $('#opsModal').classList.contains('hidden') && !state.mapOpen) {
      document.body.style.overflow = '';
    }
  }

  function bindOps() {
    $('#docsBtn').addEventListener('click', openOpsModal);
    $('#opsClose').addEventListener('click', closeOpsModal);
    $('#opsModal').addEventListener('click', (e) => { if (e.target.id === 'opsModal') closeOpsModal(); });

    $('#pasteBtn').addEventListener('click', openPasteModal);
    $('#pasteClose').addEventListener('click', closePasteModal);
    $('#pasteModal').addEventListener('click', (e) => { if (e.target.id === 'pasteModal') closePasteModal(); });

    $('#attachBtn').addEventListener('click', () => $('#ingestFile').click());
    $('#ingestFile').addEventListener('change', (e) => {
      const files = Array.from(e.target.files || []);
      e.target.value = '';
      addPendingFiles(files);
    });
    $('#pendingAttach').addEventListener('click', (e) => {
      const del = e.target.closest('.pc-del');
      if (!del) return;
      const idx = Number(del.dataset.i);
      if (!isNaN(idx)) {
        state.pendingFiles.splice(idx, 1);
        renderAttachments();
      }
    });

    $('#docAddBtn').addEventListener('click', async () => {
      const nameEl = $('#docName');
      const textEl = $('#docText');
      const content = textEl.value.trim();
      if (!content) { toast('请先粘贴文档正文'); textEl.focus(); return; }
      let name = nameEl.value.trim();
      if (!name) {
        const d = new Date();
        const p = (x) => String(x).padStart(2, '0');
        name = `note-${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}.txt`;
      }
      await addDocs([{ name, content }]);
      nameEl.value = '';
      textEl.value = '';
      closePasteModal();
    });

    $('#docList').addEventListener('click', async (e) => {
      const btn = e.target.closest('.doc-del');
      if (!btn) return;
      const name = btn.dataset.name;
      const doc = state.docs.find((d) => d.name === name);
      const ingested = doc && doc.state === 'ingested';
      const msg = ingested
        ? `“${name}”已入库。删除语料文件不会自动从现有 Wiki 中移除它（需要“全量重建”才会清除）。\n\n确定删除？`
        : `确定删除文档“${name}”？`;
      if (!confirm(msg)) return;
      try {
        btn.disabled = true;
        const res = await request(sceneUrl('/docs/' + encodeURIComponent(name)), 'DELETE');
        state.docs = res.docs || [];
        state.pending = res.pending || 0;
        renderOps();
        toast(res.ingested ? `已删除语料：${name}（Wiki 内容仍在，可“全量重建”清除）` : `已删除文档：${name}`, 5000);
        if (res.ingested) refreshScenes();
        if (!state.activeSession) renderChat();
      } catch (err) {
        toast('删除失败：' + err.message);
        btn.disabled = false;
      }
    });

    $('#updateBtn').addEventListener('click', () => manualIngest('update'));

    $('#rebuildBtn').addEventListener('click', () => {
      if (!confirm('将用当前场景的全部语料清空并重建 Wiki（重建前会自动创建快照）。确定继续？')) return;
      manualIngest('rebuild');
    });

    $('#snapList').addEventListener('click', async (e) => {
      const btn = e.target.closest('button[data-snap]');
      if (!btn) return;
      if (!confirm('恢复到这个快照？当前 Wiki 会先自动另存一份快照。')) return;
      try {
        btn.disabled = true;
        await postJSON(sceneUrl(`/snapshots/${encodeURIComponent(btn.dataset.snap)}/restore`), {});
        toast('已恢复快照');
        closeOpsModal();
        await loadScene(state.sceneId);
        await handleRoute();
      } catch (err) {
        toast('恢复失败：' + err.message);
      } finally {
        btn.disabled = false;
      }
    });
  }

  function bindModes() {
    $('#modeChat').addEventListener('click', () => switchMode('chat'));
    $('#modeUpdate').addEventListener('click', () => switchMode('update'));
    $('#opsBtn').addEventListener('click', () => switchMode('update'));
  }

  /* ------------------------------------------------------------------ scene modal */

  function renderSceneList() {
    const box = $('#sceneList');
    box.innerHTML = state.scenes.map((s) => {
      const current = s.id === state.sceneId;
      return `<div class="scene-card ${current ? 'current' : ''}" data-id="${esc(s.id)}">
        <div class="sc-main">
          <div class="sc-name">${esc(s.name)} ${current ? '<span class="sc-badge">当前</span>' : ''} ${s.running ? '<span class="sc-badge running">运行中</span>' : ''}</div>
          <div class="sc-desc">${esc(s.description || '（无描述）')}</div>
          <div class="sc-meta"><code>${esc(s.id)}</code> · ${s.pages} 页 · ${s.docs} 篇文档${s.pending ? ` · <b>${s.pending} 篇待更新</b>` : ''} · 更新于 ${fmtTime(s.updated_at)}</div>
        </div>
        <div class="sc-actions">
          ${current ? '' : `<button type="button" class="mini-btn sc-switch" data-id="${esc(s.id)}">切换</button>`}
          <button type="button" class="mini-btn danger sc-delete" data-id="${esc(s.id)}">删除</button>
        </div>
      </div>`;
    }).join('') || '<div class="muted">还没有场景。</div>';
  }

  function openSceneModal() {
    $('#sceneModal').classList.remove('hidden');
    document.body.style.overflow = 'hidden';
  }
  function closeSceneModal() {
    $('#sceneModal').classList.add('hidden');
    if (!$('#opsModal').classList.contains('hidden') || !$('#pasteModal').classList.contains('hidden') || state.mapOpen) return;
    document.body.style.overflow = '';
  }

  function bindSceneModal() {
    const modal = $('#sceneModal');
    const open = async () => {
      await refreshScenes();
      renderSceneList();
      openSceneModal();
    };
    const close = () => closeSceneModal();
    $('#sceneBtn').addEventListener('click', open);
    $('#manageBtn').addEventListener('click', open);
    $('#sceneClose').addEventListener('click', close);
    modal.addEventListener('click', (e) => { if (e.target === modal) close(); });

    $('#sceneList').addEventListener('click', async (e) => {
      const del = e.target.closest('.sc-delete');
      if (del) {
        e.stopPropagation();
        const id = del.dataset.id;
        const scene = state.scenes.find((s) => s.id === id);
        if (!confirm(`删除场景“${scene ? scene.name : id}”？它的语料、Wiki、快照和会话都会被删除，不可恢复。`)) return;
        try {
          await delJSON(`/api/scenes/${encodeURIComponent(id)}`);
          toast('已删除场景');
          await refreshScenes();
          if (id === state.sceneId) {
            close();
            state.sceneId = null;
            state.meta = null;
            if (state.scenes.length) location.hash = sceneHash(state.scenes[0].id);
            else { setEmptyState(); renderNoScene(); }
          } else {
            renderSceneList();
          }
        } catch (err) { toast('删除失败：' + err.message); }
        return;
      }
      const sw = e.target.closest('.sc-switch');
      const card = e.target.closest('.scene-card');
      const id = sw ? sw.dataset.id : (card && !card.classList.contains('current') ? card.dataset.id : null);
      if (id && id !== state.sceneId) {
        close();
        location.hash = sceneHash(id);
      }
    });

    $('#sceneForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      const name = $('#newSceneName').value.trim();
      if (!name) return;
      try {
        const meta = await postJSON('/api/scenes', { name, description: $('#newSceneDesc').value.trim() });
        $('#newSceneName').value = '';
        $('#newSceneDesc').value = '';
        close();
        await refreshScenes();
        toast('已创建场景：' + meta.name);
        location.hash = sceneHash(meta.id);
      } catch (err) { toast('创建失败：' + err.message); }
    });
  }

  function setEmptyState() {
    state.tree = { sections: {}, total: 0 };
    state.docs = [];
    state.pending = 0;
    state.snapshots = [];
    state.job = null;
    state.graph = null;
    state.current = null;
    state.docSlug = null;
    state.activeSession = null;
    state.sessions = [];
    state.pendingFiles = [];
    state.meta = null;
  }

  /* ------------------------------------------------------------------ link atlas */

  function hideMapView() {
    $('#mapView').classList.add('hidden');
    state.mapOpen = false;
    if ($('#sceneModal').classList.contains('hidden') && $('#opsModal').classList.contains('hidden') && $('#pasteModal').classList.contains('hidden')) {
      document.body.style.overflow = '';
    }
  }

  async function showMapView() {
    const view = $('#mapView');
    view.classList.remove('hidden');
    state.mapOpen = true;
    document.body.style.overflow = 'hidden';
    if (!state.tree || !state.tree.total) {
      hideMapView();
      return;
    }
    try {
      if (!state.graph) state.graph = await getJSON(sceneUrl('/graph'));
    } catch (err) {
      toast('图谱加载失败');
      hideMapView();
      return;
    }
    drawGraph(state.graph);
  }

  function closeMap() {
    if (!state.sceneId) return;
    if (state.docSlug) location.hash = sceneHash(state.sceneId, 'page/' + encodeURI(state.docSlug));
    else location.hash = sceneHash(state.sceneId);
  }

  function bindMap() {
    $('#mapBtn').addEventListener('click', () => {
      if (!state.sceneId) return;
      location.hash = sceneHash(state.sceneId, 'map');
    });
    $('#mapClose').addEventListener('click', closeMap);
    document.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape') return;
      if (!$('#sceneModal').classList.contains('hidden')) { closeSceneModal(); return; }
      if (!$('#pasteModal').classList.contains('hidden')) { closePasteModal(); return; }
      if (!$('#opsModal').classList.contains('hidden')) { closeOpsModal(); return; }
      if (!$('#mapView').classList.contains('hidden')) closeMap();
    });
  }

  function drawGraph(graph) {
    const svg = $('#mapSvg');
    const rect = svg.getBoundingClientRect();
    const W = Math.max(rect.width, 640);
    const H = Math.max(rect.height, 420);
    svg.innerHTML = '';
    const NS = 'http://www.w3.org/2000/svg';
    svg.setAttribute('viewBox', `0 0 ${W} ${H}`);

    const nodes = graph.nodes.map((n, i) => {
      const angle = (i / Math.max(1, graph.nodes.length)) * Math.PI * 2;
      return {
        ...n,
        x: W / 2 + Math.cos(angle) * (Math.min(W, H) * 0.28) + (Math.random() - 0.5) * 30,
        y: H / 2 + Math.sin(angle) * (Math.min(W, H) * 0.28) + (Math.random() - 0.5) * 30,
        vx: 0, vy: 0,
        r: 4 + Math.min(8, Math.sqrt(n.degree || 1) * 1.9),
      };
    });
    const byId = new Map(nodes.map((n) => [n.id, n]));
    const links = graph.edges.map((e) => ({ s: byId.get(e.source), t: byId.get(e.target) })).filter((l) => l.s && l.t);

    const edgeLayer = document.createElementNS(NS, 'g');
    const nodeLayer = document.createElementNS(NS, 'g');
    svg.append(edgeLayer, nodeLayer);

    const edgeEls = links.map(() => {
      const line = document.createElementNS(NS, 'line');
      line.setAttribute('class', 'edge');
      edgeLayer.appendChild(line);
      return line;
    });

    const nodeEls = nodes.map((n) => {
      const g = document.createElementNS(NS, 'g');
      g.setAttribute('class', 'node');
      const circle = document.createElementNS(NS, 'circle');
      circle.setAttribute('r', n.r);
      circle.setAttribute('fill', SECTION_COLORS[n.section] || '#1c1813');
      circle.setAttribute('fill-opacity', n.section === 'root' ? '0.9' : '0.88');
      const label = document.createElementNS(NS, 'text');
      label.textContent = n.section === 'root' ? (ROOT_LABELS[n.id] || n.label) : pretty(n.id, n.label);
      label.setAttribute('text-anchor', 'middle');
      label.setAttribute('dy', n.r + 11);
      const labelled = n.section === 'root' || (n.degree || 0) >= 3;
      if (!labelled) label.style.display = 'none';
      g.append(circle, label);
      g.addEventListener('mouseenter', () => { label.style.display = ''; });
      g.addEventListener('mouseleave', () => { if (!labelled) label.style.display = 'none'; });
      g.addEventListener('click', () => { location.hash = sceneHash(state.sceneId, 'page/' + encodeURI(n.id)); });
      const title = document.createElementNS(NS, 'title');
      title.textContent = `${n.label} — ${n.degree} 条链接，${n.chars} 字符`;
      g.appendChild(title);
      nodeLayer.appendChild(g);
      return g;
    });

    let alpha = 1;
    const cx = W / 2, cy = H / 2;
    let frames = 0;

    function tick() {
      for (let i = 0; i < nodes.length; i++) {
        for (let j = i + 1; j < nodes.length; j++) {
          const a = nodes[i], b = nodes[j];
          let dx = b.x - a.x, dy = b.y - a.y;
          let d2 = dx * dx + dy * dy;
          if (d2 < 1) { d2 = 1; dx = Math.random() - 0.5; dy = Math.random() - 0.5; }
          const d = Math.sqrt(d2);
          const push = Math.min(3400 / d2, 20) * alpha;
          const fx = (dx / d) * push, fy = (dy / d) * push;
          a.vx -= fx; a.vy -= fy;
          b.vx += fx; b.vy += fy;
        }
      }
      for (const l of links) {
        const dx = l.t.x - l.s.x, dy = l.t.y - l.s.y;
        const d = Math.max(1, Math.hypot(dx, dy));
        const f = (d - 142) * 0.012 * alpha;
        const fx = (dx / d) * f, fy = (dy / d) * f;
        l.s.vx += fx; l.s.vy += fy;
        l.t.vx -= fx; l.t.vy -= fy;
      }
      for (const n of nodes) {
        n.vx += (cx - n.x) * 0.0009 * alpha;
        n.vy += (cy - n.y) * 0.0009 * alpha;
        n.vx *= 0.86; n.vy *= 0.86;
        n.x = Math.max(n.r + 24, Math.min(W - n.r - 24, n.x + n.vx));
        n.y = Math.max(n.r + 30, Math.min(H - n.r - 34, n.y + n.vy));
      }
      links.forEach((l, i) => {
        const el = edgeEls[i];
        el.setAttribute('x1', l.s.x); el.setAttribute('y1', l.s.y);
        el.setAttribute('x2', l.t.x); el.setAttribute('y2', l.t.y);
      });
      nodes.forEach((n, i) => {
        nodeEls[i].setAttribute('transform', `translate(${n.x.toFixed(1)},${n.y.toFixed(1)})`);
      });
      frames++;
      if (frames < 260) {
        alpha *= 0.985;
        requestAnimationFrame(tick);
      }
    }
    requestAnimationFrame(tick);
    $('#mapSub').textContent = `${nodes.length} 个节点 · ${links.length} 条 wikilink 连线 · 点击节点打开`;
  }

  /* ------------------------------------------------------------------ boot */

  async function boot() {
    bindSessions();
    bindChat();
    bindDocPane();
    bindModes();
    bindOps();
    bindSceneModal();
    bindMap();
    window.addEventListener('hashchange', handleRoute);

    const params = new URLSearchParams(location.search);
    const auto = params.get('ask');
    if (auto) state.autoAsk = auto;
    if (params.get('mode') === 'update') state.initialMode = 'update';

    await refreshScenes();
    await handleRoute();
  }

  boot();
})();
