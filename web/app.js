/* LLM Wiki — multi-scene client */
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
    queries: [],
    job: null,
    graph: null,
    current: null,
    pendingQuery: '',
    asking: false,
    jobTimer: null,
    mapOpen: false,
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
    const m = h.match(/^#\/s\/([^/]+)\/(?:page\/(.+)|(map))$/);
    if (!m) return null;
    return { scene: decodeURIComponent(m[1]), view: m[3] ? 'map' : 'page', slug: m[2] ? decodeURIComponent(m[2]) : null };
  }

  function sceneHash(sid, rest) {
    return `#/s/${encodeURIComponent(sid)}/${rest}`;
  }

  function navigate(slug) {
    if (!state.sceneId) return;
    location.hash = sceneHash(state.sceneId, `page/${encodeURI(slug)}`);
  }

  async function handleRoute() {
    const parsed = parseHash();
    if (!parsed) {
      if (!state.scenes.length) await refreshScenes();
      if (!state.scenes.length) { renderNoScene(); return; }
      const stored = localStorage.getItem('kw:scene');
      const pick = state.scenes.find((s) => s.id === stored) || state.scenes[0];
      location.hash = sceneHash(pick.id, 'page/_index');
      return;
    }
    if (parsed.scene !== state.sceneId) {
      const ok = await loadScene(parsed.scene);
      if (!ok) return;
    }
    if (parsed.view === 'map') {
      await showMapView();
    } else {
      hideMapView();
      loadPage(parsed.slug || '_index');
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
    try {
      const [meta, tree, docsData, snaps, queries, jobData] = await Promise.all([
        getJSON(`/api/scenes/${encodeURIComponent(sid)}`),
        getJSON(`/api/scenes/${encodeURIComponent(sid)}/tree`),
        getJSON(`/api/scenes/${encodeURIComponent(sid)}/docs`),
        getJSON(`/api/scenes/${encodeURIComponent(sid)}/snapshots`),
        getJSON(`/api/scenes/${encodeURIComponent(sid)}/queries?limit=8`),
        getJSON(`/api/scenes/${encodeURIComponent(sid)}/job`),
      ]);
      state.sceneId = sid;
      state.meta = meta;
      state.tree = tree;
      state.docs = docsData.docs || [];
      state.pending = docsData.pending || 0;
      state.snapshots = snaps.snapshots || [];
      state.queries = queries.queries || [];
      state.job = jobData.job || null;
      state.graph = null;
      state.current = null;
      localStorage.setItem('kw:scene', sid);

      renderHeader();
      renderRail();
      renderOps();
      renderAskHistory();
      renderEmptyLinks();
      $('#askResult').classList.add('hidden');

      if (state.job && state.job.state === 'running') startJobPolling();
      else stopJobPolling();
      return true;
    } catch (e) {
      toast('场景加载失败：' + e.message);
      await refreshScenes();
      const fallback = state.scenes.find((s) => s.id !== sid) || state.scenes[0];
      if (fallback) {
        location.hash = sceneHash(fallback.id, 'page/_index');
      } else {
        state.sceneId = null;
        renderNoScene();
      }
      return false;
    }
  }

  function renderHeader() {
    const m = state.meta;
    if (!m) return;
    $('#wordmark').textContent = m.name;
    $('#tagline').textContent = m.description || '从语料构建的知识维基';
    $('#sceneIdLabel').textContent = m.id;
    $('#sceneBtnName').textContent = m.name;
    $('#statPages').textContent = m.pages;
    $('#statChars').textContent = fmt(m.chars || 0);
    $('#statModel').textContent = m.model || '—';
    document.title = `${m.name} — LLM Wiki`;
  }

  function renderNoScene() {
    $('#sheet').innerHTML = `<div class="empty-state"><div class="empty-mark">✎</div>
      <h2>还没有场景</h2><p>点击右上角“场景”新建一个实验场景，然后添加语料并构建 Wiki。</p></div>`;
    $('#rail').innerHTML = '';
  }

  /* ------------------------------------------------------------------ rail */

  function renderRail() {
    const rail = $('#rail');
    const tree = state.tree;
    if (!tree || !tree.total) {
      rail.innerHTML = '<div class="rail-empty">这个场景还没有 Wiki 页面。<br>在右侧添加语料后点击“构建 Wiki”。</div>';
      return;
    }
    const order = ['root', 'entities', 'metrics', 'relations', 'open_questions'];
    const rootOrder = ['_index', 'escalations', 'SKILL', '_schema'];
    const keys = order.filter((k) => tree.sections[k]).concat(Object.keys(tree.sections).filter((k) => !order.includes(k)));
    rail.innerHTML = keys.map((key) => {
      let items = tree.sections[key];
      if (key === 'root') {
        items = items.slice().sort((a, b) => {
          const ia = rootOrder.indexOf(a.slug), ib = rootOrder.indexOf(b.slug);
          return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib);
        });
      }
      const rows = items.map((p) => {
        const title = key === 'root' ? (ROOT_LABELS[p.slug] || p.title) : pretty(p.slug, p.title);
        const meta = key === 'root' ? p.slug : `${TYPE_LABELS[p.type] || p.type || '笔记'} · ${fmt(p.chars)}`;
        return `<button class="rail-item" data-slug="${esc(p.slug)}" type="button" title="${esc(p.description || title)}">
          <span class="ri-title">${esc(title)}</span>
          <span class="ri-meta">${esc(meta)}</span>
        </button>`;
      }).join('');
      return `<div class="rail-sec">
        <div class="sec-head"><span class="sec-name">${esc(SECTION_LABELS[key] || key)}</span><span class="sec-count">${String(items.length).padStart(2, '0')}</span></div>
        ${rows}
      </div>`;
    }).join('');
  }

  function setActiveRail(slug) {
    $$('.rail-item').forEach((b) => b.classList.toggle('active', b.dataset.slug === slug));
  }

  $('#rail').addEventListener('click', (e) => {
    const btn = e.target.closest('.rail-item');
    if (btn) navigate(btn.dataset.slug);
  });

  /* ------------------------------------------------------------------ page view */

  function renderEmptyScene() {
    const hasDocs = state.docs.length > 0;
    const running = state.job && state.job.state === 'running';
    $('#sheet').innerHTML = `<div class="empty-state">
      <div class="empty-mark">✎</div>
      <h2>这个场景还没有 Wiki</h2>
      <p>${hasDocs
        ? `语料里已有 ${state.docs.length} 篇文档。${running ? '正在构建中，进度见右侧“语料与更新”。' : '点击下方按钮开始构建。'}`
        : '先在右侧“语料与更新”里添加文档，再点击“构建 Wiki”。'}</p>
      ${hasDocs && !running ? '<button id="buildNowBtn" class="primary-btn big" type="button">开始构建 Wiki</button>' : ''}
    </div>`;
    const btn = $('#buildNowBtn');
    if (btn) btn.addEventListener('click', () => startJob('build'));
  }

  async function loadPage(slug) {
    const sheet = $('#sheet');
    if (!state.tree || !state.tree.total) {
      setActiveRail(null);
      renderEmptyScene();
      renderEmptyLinks();
      return;
    }
    setActiveRail(slug);
    let page;
    try {
      page = await getJSON(sceneUrl('/page/' + encodeURI(slug)));
    } catch (err) {
      sheet.innerHTML = `<div class="empty-state"><div class="empty-mark">∅</div><h2>档案里没有这一页</h2><p>${esc(slug)} 不在当前场景的知识库中。</p></div>`;
      return;
    }
    state.current = page;

    const sectionName = SECTION_LABELS[page.section] || page.section;
    const metaChips = [
      page.type ? `<span class="chip type">${esc(TYPE_LABELS[page.type] || page.type)}</span>` : '',
      ...(page.aliases || []).slice(0, 6).map((a) => `<span class="chip alias">${esc(a)}</span>`),
      `<span class="chip dim">${page.lines} 行 · ${fmt(page.chars)} 字符</span>`,
    ].filter(Boolean).join('');

    sheet.innerHTML = `
      <div class="crumb"><a href="${sceneHash(state.sceneId, 'page/_index')}">索引</a><span class="sep">/</span>${esc(sectionName)}<span class="sep">/</span>${esc(slug.split('/').pop())}</div>
      <h2 class="page-title">${esc(slug === '_index' ? '索引' : ROOT_LABELS[slug] || pretty(slug, page.title))}</h2>
      ${page.description ? `<p class="page-desc">${esc(page.description)}</p>` : ''}
      <div class="page-meta">${metaChips}</div>
      <article class="prose" id="prose">${page.html}</article>
      <div class="page-foot"><span>${esc(page.slug)}</span><span>${page.backlinks.length} 条反向链接 · ${page.outgoing.length} 条出链</span></div>
    `;
    decorateProse();
    renderLinks(page);
    sheet.classList.remove('enter');
    void sheet.offsetWidth;
    sheet.classList.add('enter');
    window.scrollTo(0, 0);

    if (state.pendingQuery) {
      const q = state.pendingQuery;
      state.pendingQuery = '';
      highlightQuery(q);
    }
  }

  function decorateProse() {
    const prose = $('#prose');
    if (!prose) return;
    $$('h1, h2, h3, h4', prose).forEach((h) => {
      const id = h.textContent.trim().toLowerCase().replace(/[^a-z0-9\u4e00-\u9fff]+/g, '-').replace(/^-|-$/g, '');
      if (id) h.id = id;
    });
    prose.addEventListener('click', (e) => {
      const a = e.target.closest('a.wl');
      if (!a) return;
      e.preventDefault();
      if (a.dataset.slug) navigate(a.dataset.slug);
      else if (a.dataset.anchor) scrollToAnchor(a.dataset.anchor);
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

  function renderEmptyLinks() {
    $('#backlinks').innerHTML = '<span class="muted">打开一页可查看它的引用关系。</span>';
  }

  function renderLinks(page) {
    const box = $('#backlinks');
    const part = (label, items, empty) => {
      const rows = items.length
        ? items.map((l) => `<button class="link-item" type="button" data-slug="${esc(l.slug)}"><span>${esc(pretty(l.slug, l.title))}</span><span class="lk-kind">${esc(KIND_LABELS[l.slug.split('/')[0]] || '笔记')}</span></button>`).join('')
        : `<span class="muted">${empty}</span>`;
      return `<div class="card-kicker" style="margin-top:4px">${label}</div>${rows}`;
    };
    box.innerHTML = part('被以下页面引用', page.backlinks, '还没有页面引用它。') + part('引用以下页面', page.outgoing, '暂无出链。');
  }

  document.addEventListener('click', (e) => {
    const item = e.target.closest('#backlinks .link-item');
    if (item) navigate(item.dataset.slug);
  });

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
      let idx = 0, lower = text.toLowerCase();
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

  /* ------------------------------------------------------------------ search */

  function bindSearch() {
    const input = $('#search');
    const box = $('#searchResults');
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
    input.addEventListener('focus', () => { if (input.value.trim()) run(input.value.trim()); });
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
      navigate(item.dataset.slug);
    });
    document.addEventListener('click', (e) => {
      if (!e.target.closest('.search-wrap')) hide();
    });
    document.addEventListener('keydown', (e) => {
      const tag = (document.activeElement && document.activeElement.tagName || '').toLowerCase();
      if (e.key === '/' && tag !== 'textarea' && tag !== 'input') {
        e.preventDefault();
        input.focus();
      }
    });
  }

  /* ------------------------------------------------------------------ ask */

  function bindAsk() {
    const form = $('#askForm');
    const input = $('#askInput');
    const btn = $('#askBtn');
    const out = $('#askResult');

    const submit = async (q) => {
      q = (q || '').trim();
      if (!q || state.asking) return;
      state.asking = true;
      btn.disabled = true;
      out.classList.remove('hidden');
      out.innerHTML = `<div class="ask-q">${esc(q)}</div>
        <div class="ask-loading"><span class="dots"><span></span><span></span><span></span></span> 正在读当前场景的知识库…</div>`;
      try {
        const data = await postJSON(sceneUrl('/ask'), { question: q });
        renderAnswer(out, q, data);
        state.queries = [data, ...(state.queries || [])].slice(0, 8);
        renderAskHistory();
      } catch (err) {
        out.innerHTML = `<div class="ask-q">${esc(q)}</div><div class="ask-a" style="color:var(--oxblood)">提问失败：${esc(err.message)}</div>`;
      } finally {
        state.asking = false;
        btn.disabled = false;
      }
    };

    $('#askSamples').addEventListener('click', (e) => {
      const b = e.target.closest('button[data-q]');
      if (!b) return;
      input.value = b.dataset.q;
      submit(b.dataset.q);
    });

    $('#askHistory').addEventListener('click', (e) => {
      const b = e.target.closest('.hist-item');
      if (!b) return;
      input.value = b.dataset.q;
      input.focus();
    });

    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) form.requestSubmit();
    });

    form.addEventListener('submit', (e) => {
      e.preventDefault();
      submit(input.value);
    });

    out.addEventListener('click', (e) => {
      const b = e.target.closest('.ac-link');
      if (b && b.dataset.slug) navigate(b.dataset.slug);
    });
  }

  function renderAskHistory() {
    const box = $('#askHistory');
    const qs = (state.queries || []).slice(0, 5);
    box.innerHTML = qs.length
      ? `<div class="hist-title">最近提问</div>` + qs.map((q) => `<button type="button" class="hist-item" data-q="${esc(q.question)}" title="${esc(q.question)}">${esc(q.question)}</button>`).join('')
      : '';
  }

  function renderAnswer(container, question, data) {
    const citeRe = /\[sources?:\s*([^|\]]+?)(?:\s*\|\s*as-of:\s*([^\]]+?))?\]/gi;
    let text = esc(data.answer || '');
    text = text.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
    text = text.replace(citeRe, (_m, doc, date) =>
      `<span class="cite">${doc.trim()}${date ? `<span class="cite-date">${date.trim()}</span>` : ''}</span>`);
    text = text.replace(/\n{2,}/g, '</p><p>').replace(/\n/g, '<br>');

    const u = data.usage || {};
    const consulted = data.consulted || [];
    const consultedHtml = consulted.length
      ? `<div class="ask-consulted"><span class="ac-label">查阅页面</span>${consulted.map((c) =>
          `<button class="ac-link" type="button" data-slug="${esc(c.slug)}">${esc(pretty(c.slug, c.title))}</button>`).join('')}</div>`
      : '';
    const trace = (data.trace || []).map((t) => `<li>${esc(t)}</li>`).join('');
    container.innerHTML = `
      <div class="ask-q">${esc(question)}</div>
      <div class="ask-a"><p>${text}</p></div>
      ${consultedHtml}
      <div class="ask-meta">
        <span>${data.seconds} 秒</span>
        <span>${data.tool_calls} 次工具调用</span>
        <span>${u.calls || 0} 次模型调用</span>
        <span>${fmt((u.input_tokens || 0) + (u.output_tokens || 0))} token</span>
      </div>
      ${trace ? `<details class="ask-trace"><summary>查阅记录</summary><ul>${trace}</ul></details>` : ''}
    `;
  }

  /* ------------------------------------------------------------------ ops: docs, job, snapshots */

  function renderOps() {
    const meta = state.meta;
    if (!meta) return;
    const pages = meta.pages || 0;
    $('#opsDocs').textContent = state.docs.length;
    $('#opsPending').textContent = state.pending;
    $('#opsUpdated').textContent = meta.updated_at ? fmtTime(meta.updated_at) : '—';
    $('#docCountTag').textContent = `(${state.docs.length})`;
    $('#snapCountTag').textContent = `(${state.snapshots.length})`;

    $('#docList').innerHTML = state.docs.length
      ? state.docs.map((d) => `<li class="doc-item" data-state="${esc(d.state)}">
          <div class="doc-info">
            <div class="doc-name">${esc(d.name)}</div>
            <div class="doc-meta">${fmt(d.chars)} 字符 · ${esc(DOC_STATE_LABELS[d.state] || d.state)}</div>
          </div>
          <button class="mini-btn doc-del" type="button" data-name="${esc(d.name)}" title="删除这份语料">删除</button>
        </li>`).join('')
      : '<li class="muted">还没有文档，先在下方的输入框粘贴正文或选择文件。</li>';

    $('#snapList').innerHTML = state.snapshots.length
      ? state.snapshots.map((s) => `<li class="snap-item">
          <div><div class="snap-label">${esc(s.label || '快照')}</div>
          <div class="snap-meta">${fmtTime(s.at)} · ${s.pages} 页</div></div>
          <button class="mini-btn" type="button" data-snap="${esc(s.id)}">恢复</button>
        </li>`).join('')
      : '<li class="muted">还没有快照。更新或重建前会自动创建。</li>';

    renderJob();

    const running = state.job && state.job.state === 'running';
    const btn = $('#updateBtn');
    const canUpdate = !running && state.docs.length > 0 && (state.pending > 0 || pages <= 1);
    btn.disabled = !canUpdate;
    if (pages <= 1) {
      btn.textContent = '构建 Wiki';
    } else if (state.pending > 0) {
      btn.textContent = `更新 Wiki（${state.pending} 篇新文档）`;
    } else {
      btn.textContent = '已是最新';
    }
    $('#rebuildBtn').disabled = running || state.docs.length === 0;

    const empty = pages <= 1;
    if (empty && state.current === null && $('#sheet .empty-state')) renderEmptyScene();
    if (empty && $('#buildNowBtn')) {
      const b = $('#buildNowBtn');
      b.disabled = running;
      b.textContent = running ? '正在构建…' : '开始构建 Wiki';
    }
  }

  function renderJob() {
    const job = state.job;
    const box = $('#jobBox');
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
        renderOps();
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
          }
        }
      } catch (_) { /* transient; next tick retries */ }
    };
    state.jobTimer = setInterval(tick, 1500);
    tick();
  }

  async function startJob(kind) {
    try {
      const data = await postJSON(sceneUrl('/update'), { kind });
      state.job = data.job;
      renderOps();
      startJobPolling();
      toast('任务已开始，进度见右侧“语料与更新”');
    } catch (e) {
      toast(e.message);
    }
  }

  async function addDocs(items) {
    if (!items.length) return;
    try {
      const res = await postJSON(sceneUrl('/docs'), { documents: items });
      state.docs = res.docs || [];
      state.pending = res.pending || 0;
      renderOps();
      const pages = state.meta ? state.meta.pages : 0;
      toast(`已添加 ${res.saved.length} 篇文档，点击“${pages <= 1 ? '构建 Wiki' : '更新 Wiki'}”处理`);
    } catch (e) {
      toast('添加失败：' + e.message);
    }
  }

  function bindOps() {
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
    });

    $('#docFile').addEventListener('change', async (e) => {
      const files = Array.from(e.target.files || []);
      e.target.value = '';
      if (!files.length) return;
      const sid = state.sceneId;
      const fd = new FormData();
      files.forEach((f) => fd.append('files', f, f.name));
      toast(`正在转换并导入 ${files.length} 个文件…`, 8000);
      try {
        const res = await fetch(`/api/scenes/${encodeURIComponent(sid)}/docs/upload`, {
          method: 'POST',
          body: fd,
        });
        let data = {};
        try { data = await res.json(); } catch (_) { /* ignore */ }
        if (!res.ok) throw new Error(data.detail || data.error || res.statusText);
        if (state.sceneId !== sid) return;
        state.docs = data.docs || [];
        state.pending = data.pending || 0;
        renderOps();
        const saved = data.saved || [];
        if (saved.length) {
          toast(`已导入 ${saved.length} 篇：` + saved.slice(0, 2).map((s) => `${s.source} → ${s.name}`).join('；')
            + (saved.length > 2 ? ' 等' : ''), 6000);
        }
        const errors = data.errors || [];
        if (errors.length) {
          alert('以下文件导入失败：\n' + errors.map((x) => `- ${x.source}：${x.error}`).join('\n'));
        }
      } catch (err) {
        toast('上传失败：' + err.message, 6000);
      }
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
      } catch (err) {
        toast('删除失败：' + err.message);
        btn.disabled = false;
      }
    });

    $('#updateBtn').addEventListener('click', () => {
      startJob(state.meta && state.meta.pages <= 1 ? 'build' : 'update');
    });

    $('#rebuildBtn').addEventListener('click', () => {
      if (!confirm('将用当前场景的全部语料清空并重建 Wiki（重建前会自动创建快照）。确定继续？')) return;
      startJob('rebuild');
    });

    $('#snapList').addEventListener('click', async (e) => {
      const btn = e.target.closest('button[data-snap]');
      if (!btn) return;
      if (!confirm('恢复到这个快照？当前 Wiki 会先自动另存一份快照。')) return;
      try {
        btn.disabled = true;
        await postJSON(sceneUrl(`/snapshots/${encodeURIComponent(btn.dataset.snap)}/restore`), {});
        toast('已恢复快照');
        await loadScene(state.sceneId);
        await handleRoute();
      } catch (err) {
        toast('恢复失败：' + err.message);
      } finally {
        btn.disabled = false;
      }
    });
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
    if (!state.mapOpen) document.body.style.overflow = '';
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
    $('#sceneClose').addEventListener('click', close);
    modal.addEventListener('click', (e) => { if (e.target === modal) close(); });

    $('#sceneList').addEventListener('click', async (e) => {
      const del = e.target.closest('.sc-delete');
      if (del) {
        e.stopPropagation();
        const id = del.dataset.id;
        const scene = state.scenes.find((s) => s.id === id);
        if (!confirm(`删除场景“${scene ? scene.name : id}”？它的语料、Wiki、快照都会被删除，不可恢复。`)) return;
        try {
          await delJSON(`/api/scenes/${encodeURIComponent(id)}`);
          toast('已删除场景');
          await refreshScenes();
          if (id === state.sceneId) {
            close();
            if (state.scenes.length) {
              location.hash = sceneHash(state.scenes[0].id, 'page/_index');
            } else {
              state.sceneId = null; state.meta = null; state.tree = { sections: {}, total: 0 };
              renderNoScene();
            }
          } else {
            renderSceneList();
          }
        } catch (err) {
          toast('删除失败：' + err.message);
        }
        return;
      }
      const sw = e.target.closest('.sc-switch');
      const card = e.target.closest('.scene-card');
      const id = sw ? sw.dataset.id : (card && !card.classList.contains('current') ? card.dataset.id : null);
      if (id && id !== state.sceneId) {
        close();
        location.hash = sceneHash(id, 'page/_index');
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
        location.hash = sceneHash(meta.id, 'page/_index');
      } catch (err) {
        toast('创建失败：' + err.message);
      }
    });
  }

  /* ------------------------------------------------------------------ link atlas */

  function hideMapView() {
    $('#mapView').classList.add('hidden');
    state.mapOpen = false;
    if (!state.mapOpen && $('#sceneModal').classList.contains('hidden')) document.body.style.overflow = '';
  }

  async function showMapView() {
    const view = $('#mapView');
    view.classList.remove('hidden');
    state.mapOpen = true;
    document.body.style.overflow = 'hidden';
    if (!state.tree || !state.tree.total) {
      hideMapView();
      renderEmptyScene();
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

  function bindMap() {
    $('#mapBtn').addEventListener('click', () => {
      if (!state.sceneId) return;
      location.hash = sceneHash(state.sceneId, 'map');
    });
    $('#mapClose').addEventListener('click', () => {
      if (!state.sceneId) return;
      location.hash = sceneHash(state.sceneId, 'page/' + encodeURI(state.current ? state.current.slug : '_index'));
    });
    document.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape') return;
      if (!$('#sceneModal').classList.contains('hidden')) { closeSceneModal(); return; }
      if (!$('#mapView').classList.contains('hidden') && state.sceneId) {
        location.hash = sceneHash(state.sceneId, 'page/' + encodeURI(state.current ? state.current.slug : '_index'));
      }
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

    const edgeEls = links.map((l) => {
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
      g.addEventListener('click', () => navigate(n.id));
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
    bindSearch();
    bindAsk();
    bindOps();
    bindSceneModal();
    bindMap();
    window.addEventListener('hashchange', handleRoute);
    await refreshScenes();
    if (!state.scenes.length) {
      await handleRoute();
      return;
    }
    await handleRoute();

    const auto = new URLSearchParams(location.search).get('ask');
    if (auto) {
      $('#askInput').value = auto;
      setTimeout(() => $('#askForm').requestSubmit(), 300);
    }
  }

  boot();
})();
