/* Deal Archive — client */
(() => {
  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

  const state = {
    tree: null,
    meta: null,
    current: null,
    graph: null,
    pendingQuery: '',
    asking: false,
  };

  const ROOT_LABELS = { _index: 'Index', escalations: 'Red flags', SKILL: 'How to read', _schema: 'Schema' };
  const SECTION_LABELS = { root: 'Front matter', entities: 'Entities', metrics: 'Metrics', relations: 'Relations', open_questions: 'Open questions' };
  const SECTION_COLORS = { root: '#1c1813', entities: '#1f5a55', metrics: '#a2792e', relations: '#61507d', open_questions: '#98291d' };

  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const fmt = (n) => n >= 1000 ? (n / 1000).toFixed(n >= 10000 ? 0 : 1) + 'k' : String(n);
  const slugLabel = (slug) => {
    if (ROOT_LABELS[slug]) return ROOT_LABELS[slug];
    const base = slug.includes('/') ? slug.split('/').pop() : slug;
    return base;
  };
  const pretty = (slug, title) => {
    const base = title || slug || '';
    if (slugLabel(slug) && ROOT_LABELS[slug]) return ROOT_LABELS[slug];
    if (!base || /^\d/.test(base) || base.includes('/') || base !== base.toLowerCase()) return base;
    return base.split('-').map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(' ');
  };

  async function getJSON(url) {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`${res.status} ${await res.text()}`);
    return res.json();
  }

  function toast(msg, ms = 3200) {
    const el = $('#toast');
    el.textContent = msg;
    el.classList.remove('hidden');
    clearTimeout(toast._t);
    toast._t = setTimeout(() => el.classList.add('hidden'), ms);
  }

  /* ------------------------------------------------------------------ boot */

  async function boot() {
    try {
      const [meta, tree] = await Promise.all([getJSON('/api/meta'), getJSON('/api/tree')]);
      state.meta = meta;
      state.tree = tree;
      renderStats(meta);
      renderRail(tree);
    } catch (err) {
      $('#sheet').innerHTML = `<div class="empty-state"><div class="empty-mark">!</div><h2>Could not load the archive</h2><p>${esc(err.message)}</p></div>`;
    }
    bindSearch();
    bindAsk();
    bindMap();
    window.addEventListener('hashchange', route);
    route();
    const auto = new URLSearchParams(location.search).get('ask');
    if (auto) {
      $('#askInput').value = auto;
      setTimeout(() => $('#askForm').requestSubmit(), 120);
    }
  }

  function renderStats(meta) {
    $('#statPages').textContent = meta.pages;
    $('#statChars').textContent = fmt(meta.chars);
    $('#statModel').textContent = meta.model;
  }

  function renderRail(tree) {
    const rail = $('#rail');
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
        const meta = key === 'root' ? p.slug : `${p.type || 'note'} · ${fmt(p.chars)}`;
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
    rail.addEventListener('click', (e) => {
      const btn = e.target.closest('.rail-item');
      if (btn) navigate(btn.dataset.slug);
    });
  }

  function setActiveRail(slug) {
    $$('.rail-item').forEach((b) => b.classList.toggle('active', b.dataset.slug === slug));
  }

  /* ------------------------------------------------------------------ routing */

  function navigate(slug) {
    const target = '#/page/' + encodeURI(slug);
    if (location.hash === target) { loadPage(slug); return; }
    location.hash = target;
  }

  function route() {
    const hash = location.hash || '';
    if (hash === '#/map') {
      if (state.openMap) state.openMap();
      return;
    }
    if (hash.startsWith('#/page/')) {
      const slug = decodeURI(hash.slice('#/page/'.length));
      loadPage(slug);
    } else {
      loadPage('_index');
    }
  }

  /* ------------------------------------------------------------------ page view */

  async function loadPage(slug) {
    const sheet = $('#sheet');
    setActiveRail(slug);
    let page;
    try {
      page = await getJSON('/api/page/' + encodeURI(slug));
    } catch (err) {
      sheet.innerHTML = `<div class="empty-state"><div class="empty-mark">∅</div><h2>No such leaf</h2><p>${esc(slug)} is not in this wiki.</p></div>`;
      return;
    }
    state.current = page;

    const sectionName = SECTION_LABELS[page.section] || page.section;
    const metaChips = [
      page.type ? `<span class="chip type">${esc(page.type)}</span>` : '',
      ...(page.aliases || []).slice(0, 6).map((a) => `<span class="chip alias">${esc(a)}</span>`),
      `<span class="chip dim">${page.lines} lines · ${fmt(page.chars)} chars</span>`,
    ].filter(Boolean).join('');

    sheet.innerHTML = `
      <div class="crumb"><a href="#/page/_index">Index</a><span class="sep">/</span>${esc(sectionName)}<span class="sep">/</span>${esc(slug.split('/').pop())}</div>
      <h2 class="page-title">${esc(slug === '_index' ? 'Index' : ROOT_LABELS[slug] || pretty(slug, page.title))}</h2>
      ${page.description ? `<p class="page-desc">${esc(page.description)}</p>` : ''}
      <div class="page-meta">${metaChips}</div>
      <article class="prose" id="prose">${page.html}</article>
      <div class="page-foot"><span>${esc(page.slug)}</span><span>${page.backlinks.length} backlinks · ${page.outgoing.length} links</span></div>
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
    // give headings ids so [[#anchor]] can scroll
    $$('h1, h2, h3, h4', prose).forEach((h) => {
      const id = h.textContent.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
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
    else toast(`No section “${anchor}” on this page`);
  }

  function renderLinks(page) {
    const box = $('#backlinks');
    const part = (label, items, empty) => {
      const rows = items.length
        ? items.map((l) => `<button class="link-item" type="button" data-slug="${esc(l.slug)}"><span>${esc(pretty(l.slug, l.title))}</span><span class="lk-kind">${esc(l.slug.split('/')[0] === l.slug ? 'note' : l.slug.split('/')[0])}</span></button>`).join('')
        : `<span class="muted">${empty}</span>`;
      return `<div class="card-kicker" style="margin-top:4px">${label}</div>${rows}`;
    };
    box.innerHTML = part('Cited by', page.backlinks, 'Nothing links here yet.') + part('Cites', page.outgoing, 'No outgoing links.');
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
        const data = await getJSON('/api/search?q=' + encodeURIComponent(q));
        if (input.value.trim() !== q) return;
        box.classList.remove('hidden');
        if (!data.results.length) {
          box.innerHTML = `<div class="sr-empty">Nothing in the record matches “${esc(q)}”.</div>`;
          return;
        }
        const head = `<div class="sr-head">${data.count} line${data.count === 1 ? '' : 's'} across the wiki</div>`;
        const rows = data.results.slice(0, 40).map((r) => {
          const title = r.kind === 'title' ? (ROOT_LABELS[r.slug] || pretty(r.slug, r.title)) : r.title;
          const text = r.kind === 'title' ? r.text : r.text.replace(new RegExp(`(${q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')})`, 'ig'), '<mark>$1</mark>');
          return `<button class="sr-item" type="button" data-slug="${esc(r.slug)}" data-q="${esc(q)}">
            <div class="sr-title"><span>${esc(title)}</span><span class="sr-kind">${r.kind === 'title' ? 'note' : 'line ' + r.line}</span></div>
            <div class="sr-text">${esc(text).replace(/&lt;mark&gt;/g, '<mark>').replace(/&lt;\/mark&gt;/g, '</mark>')}</div>
          </button>`;
        }).join('');
        box.innerHTML = head + rows;
      } catch (err) {
        box.classList.remove('hidden');
        box.innerHTML = `<div class="sr-empty">Search failed: ${esc(err.message)}</div>`;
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

    $('#askSamples').addEventListener('click', (e) => {
      const b = e.target.closest('button[data-q]');
      if (!b) return;
      input.value = b.dataset.q;
      form.requestSubmit();
    });

    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) form.requestSubmit();
    });

    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const q = input.value.trim();
      if (!q || state.asking) return;
      state.asking = true;
      btn.disabled = true;
      out.classList.remove('hidden');
      out.innerHTML = `<div class="ask-q">${esc(q)}</div>
        <div class="ask-loading"><span class="dots"><span></span><span></span><span></span></span> Reading the wiki…</div>`;
      try {
        const res = await fetch('/api/ask', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ question: q }),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || res.statusText);
        renderAnswer(out, q, data);
      } catch (err) {
        out.innerHTML = `<div class="ask-q">${esc(q)}</div><div class="ask-a" style="color:var(--oxblood)">The query failed: ${esc(err.message)}</div>`;
      } finally {
        state.asking = false;
        btn.disabled = false;
      }
    });
  }

  function renderAnswer(container, question, data) {
    const citeRe = /\[sources?:\s*([^|\]]+?)(?:\s*\|\s*as-of:\s*([^\]]+?))?\]/gi;
    let text = esc(data.answer || '');
    text = text.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
    text = text.replace(citeRe, (_m, doc, date) =>
      `<span class="cite">${doc.trim()}${date ? `<span class="cite-date">${date.trim()}</span>` : ''}</span>`);
    text = text.replace(/\n{2,}/g, '</p><p>').replace(/\n/g, '<br>');

    const u = data.usage || {};
    const trace = (data.trace || []).map((t) => `<li>${esc(t)}</li>`).join('');
    container.innerHTML = `
      <div class="ask-q">${esc(question)}</div>
      <div class="ask-a"><p>${text}</p></div>
      <div class="ask-meta">
        <span>${data.seconds}s</span>
        <span>${data.tool_calls} tool calls</span>
        <span>${u.calls || 0} model calls</span>
        <span>${fmt((u.input_tokens || 0) + (u.output_tokens || 0))} tok</span>
      </div>
      ${trace ? `<details class="ask-trace"><summary>What it consulted</summary><ul>${trace}</ul></details>` : ''}
    `;
  }

  /* ------------------------------------------------------------------ link atlas */

  function bindMap() {
    const view = $('#mapView');
    const openView = async () => {
      view.classList.remove('hidden');
      document.body.style.overflow = 'hidden';
      if (!state.graph) {
        try { state.graph = await getJSON('/api/graph'); }
        catch (err) { toast('Could not load the atlas'); view.classList.add('hidden'); return; }
      }
      drawGraph(state.graph);
    };
    state.openMap = openView;
    const close = () => {
      view.classList.add('hidden');
      document.body.style.overflow = '';
      if (location.hash === '#/map') {
        location.hash = '#/page/' + encodeURI(state.current ? state.current.slug : '_index');
      }
    };
    state.closeMap = close;
    $('#mapBtn').addEventListener('click', () => {
      if (location.hash === '#/map') openView();
      else location.hash = '#/map';
    });
    $('#mapClose').addEventListener('click', close);
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !view.classList.contains('hidden')) close(); });
  }

  function drawGraph(graph) {
    const svg = $('#mapSvg');
    const rect = svg.getBoundingClientRect();
    const W = Math.max(rect.width, 640);
    const H = Math.max(rect.height, 420);
    svg.innerHTML = '';
    const NS = 'http://www.w3.org/2000/svg';
    svg.setAttribute('viewBox', `0 0 ${W} ${H}`);

    // build nodes
    const nodes = graph.nodes.map((n, i) => {
      const angle = (i / graph.nodes.length) * Math.PI * 2;
      return {
        ...n,
        x: W / 2 + Math.cos(angle) * (Math.min(W, H) * 0.28) + (Math.random() - 0.5) * 30,
        y: H / 2 + Math.sin(angle) * (Math.min(W, H) * 0.28) + (Math.random() - 0.5) * 30,
        vx: 0, vy: 0,
        r: 4 + Math.min(8, Math.sqrt(n.degree || 1) * 1.9),
      };
    });
    const byId = new Map(nodes.map((n) => [n.id, n]));
    const links = graph.edges.map((e) => ({ s: byId.get(e.source), t: byId.get(e.target) }))
      .filter((l) => l.s && l.t);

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
      g.addEventListener('click', () => {
        if (state.closeMap) state.closeMap();
        navigate(n.id);
      });
      const title = document.createElementNS(NS, 'title');
      title.textContent = `${n.label} — ${n.degree} links, ${n.chars} chars`;
      g.appendChild(title);
      nodeLayer.appendChild(g);
      return g;
    });

    let alpha = 1;
    const cx = W / 2, cy = H / 2;
    const area = Math.min(W, H) * 0.34;
    let frames = 0;

    function tick() {
      // repel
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
      // springs
      for (const l of links) {
        const dx = l.t.x - l.s.x, dy = l.t.y - l.s.y;
        const d = Math.max(1, Math.hypot(dx, dy));
        const rest = 142;
        const k = 0.012 * alpha;
        const f = (d - rest) * k;
        const fx = (dx / d) * f, fy = (dy / d) * f;
        l.s.vx += fx; l.s.vy += fy;
        l.t.vx -= fx; l.t.vy -= fy;
      }
      // gravity + integrate
      for (const n of nodes) {
        n.vx += (cx - n.x) * 0.0009 * alpha;
        n.vy += (cy - n.y) * 0.0009 * alpha;
        n.vx *= 0.86; n.vy *= 0.86;
        n.x = Math.max(n.r + 24, Math.min(W - n.r - 24, n.x + n.vx));
        n.y = Math.max(n.r + 30, Math.min(H - n.r - 34, n.y + n.vy));
      }
      // paint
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

    $('#mapSub').textContent = `${nodes.length} notes · ${links.length} wikilink edges · click a node to open it`;
  }

  /* ------------------------------------------------------------------ bind backlink delegation */

  document.addEventListener('click', (e) => {
    const item = e.target.closest('#backlinks .link-item');
    if (item) navigate(item.dataset.slug);
  });

  boot();
})();
