(() => {
  "use strict";

  // ============================================================ helpers
  const $ = (s, r = document) => r.querySelector(s);
  function el(tag, attrs = {}, ...kids) {
    const e = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (v == null || v === false) continue;
      if (k === "class") e.className = v;
      else if (k === "text") e.textContent = v;
      else if (k === "value") e.value = v;
      else if (k.startsWith("on")) e.addEventListener(k.slice(2), v);
      else e.setAttribute(k, v === true ? "" : v);
    }
    kids.flat(Infinity).forEach(c => c != null && c !== false && e.append(c));
    return e;
  }
  const btnSaveEl = el("button", { class: "btn primary", id: "btnSave", text: "Save to GitHub" });
  const btnDiscardEl = el("button", { class: "btn ghost", id: "btnDiscard", text: "Discard" });
  const saveBarEl = el("div", { class: "save-bar", hidden: true },
    el("span", { class: "pill-warn", text: "● Unsaved changes" }), btnDiscardEl, btnSaveEl);
  const slug = s => s.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase()
    .replace(/đ/g, "d").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
  const clone = o => JSON.parse(JSON.stringify(o));

  let toastTimer;
  function toast(msg, err) {
    const t = $("#toast");
    t.textContent = msg; t.className = "toast" + (err ? " err" : ""); t.hidden = false;
    clearTimeout(toastTimer); toastTimer = setTimeout(() => (t.hidden = true), err ? 7000 : 4000);
  }

  // ============================================================ state
  let state = null;         // working copy (what everyone sees + local edits)
  let savedStr = "";        // JSON of what's committed on GitHub
  let pending = {};         // personId -> dataURL of photos not yet uploaded
  let view = "org", editTab = "members", selMember = null;

  const person = id => state.people.find(p => p.id === id);
  const team = p => state.teams.find(t => t.id === p.team) || { name: "", color: "#aaa" };
  const photoOf = p => pending[p.id] || p.photo;
  const children = id => state.people.filter(p => p.parent === id);
  function descendants(id, acc = new Set()) {
    children(id).forEach(c => { acc.add(c.id); descendants(c.id, acc); });
    return acc;
  }

  // stages marked `parallel` run alongside the previous stage and share its number (4A, 4B…)
  function stageGroups() {
    const g = [];
    state.steps.forEach(s => { if (s.parallel && g.length) g[g.length - 1].push(s); else g.push([s]); });
    return g;
  }
  function stageNo(s) {
    const g = stageGroups(), gi = g.findIndex(x => x.includes(s));
    if (gi < 0) return "";
    return g[gi].length > 1 ? `${gi + 1}${String.fromCharCode(65 + g[gi].indexOf(s))}` : String(gi + 1);
  }
  function processesOf(id) {
    const out = [];
    state.steps.forEach(s => {
      const lanes = s.lanes.filter(l => l.people.includes(id));
      if (lanes.length) out.push({ step: s, n: stageNo(s), labels: lanes.map(l => l.label).filter(Boolean) });
    });
    return out;
  }

  // ============================================================ github config
  const store = {
    get: k => localStorage.getItem("vpd." + k) || "",
    set: (k, v) => localStorage.setItem("vpd." + k, v),
    del: k => localStorage.removeItem("vpd." + k)
  };
  function detected() {
    const h = location.hostname;
    return h.endsWith(".github.io")
      ? { owner: h.split(".")[0], repo: location.pathname.split("/").filter(Boolean)[0] || "" }
      : { owner: "", repo: "" };
  }
  function cfg() {
    const d = detected();
    return {
      owner: store.get("owner") || d.owner,
      repo: store.get("repo") || d.repo || "video-dept-dashboard",
      branch: store.get("branch") || "main",
      token: store.get("token")
    };
  }
  function refreshConn() {
    const on = !!cfg().token;
    const d = $("#connDot");
    d.classList.toggle("on", on);
    d.title = on ? "GitHub token saved in this browser" : "GitHub not connected";
  }

  async function gh(path, opts = {}) {
    const c = cfg();
    if (!/^[\x21-\x7e]+$/.test(c.token || "")) {
      throw new Error("The token contains spaces or non-ASCII characters. Paste it again (letters, digits and _ only).");
    }
    let r;
    try {
      r = await fetch(`https://api.github.com/repos/${encodeURIComponent(c.owner)}/${encodeURIComponent(c.repo)}${path}`, {
        ...opts,
        cache: "no-store",
        headers: {
          Accept: "application/vnd.github+json",
          Authorization: `Bearer ${c.token}`,
          "X-GitHub-Api-Version": "2022-11-28",
          ...(opts.body ? { "Content-Type": "application/json" } : {})
        }
      });
    } catch (e) {
      throw new Error("Cannot reach api.github.com. Check your internet/VPN/firewall and turn off ad-blocker or privacy extensions for this page, then try again.");
    }
    if (!r.ok) {
      let m = ""; try { m = (await r.json()).message; } catch (e) { /* ignore */ }
      const err = new Error(`GitHub ${r.status}: ${m || r.statusText}`); err.status = r.status; throw err;
    }
    return r.json();
  }
  const b64 = str => btoa(unescape(encodeURIComponent(str)));

  async function putFile(path, content64, message) {
    const c = cfg();
    // Always read the newest sha (bypass the browser/CDN cache), and retry if GitHub says the file just changed.
    for (let attempt = 0; attempt < 3; attempt++) {
      let sha;
      try { sha = (await gh(`/contents/${path}?ref=${encodeURIComponent(c.branch)}&_=${Date.now()}`)).sha; }
      catch (e) { if (e.status !== 404) throw e; }
      try {
        return await gh(`/contents/${path}`, {
          method: "PUT",
          body: JSON.stringify({ message, content: content64, branch: c.branch, ...(sha ? { sha } : {}) })
        });
      } catch (e) {
        if (e.status !== 409 || attempt === 2) throw e;
        await new Promise(r => setTimeout(r, 1500 * (attempt + 1)));
      }
    }
  }

  async function save() {
    const c = cfg();
    if (!c.token || !c.owner) {
      editTab = "github"; setView("edit");
      toast("Add your GitHub token first (GitHub tab).", true);
      return false;
    }
    const btn = btnSaveEl; btn.disabled = true; btn.textContent = "Saving…";
    try {
      for (const id of Object.keys(pending)) {
        const path = `photos/${id}-${Date.now().toString(36)}.jpg`;
        await putFile(path, pending[id].split(",")[1], `Add photo: ${id}`);
        person(id).photo = path;
        delete pending[id];
      }
      await putFile("data.json", b64(JSON.stringify(state, null, 2) + "\n"), "Update dashboard data");
      savedStr = JSON.stringify(state);
      markDirty();
      toast("Saved to GitHub. Visitors will see it in about a minute.");
      return true;
    } catch (e) {
      toast(e.message, true);
      return false;
    } finally {
      btn.disabled = false; btn.textContent = "Save to GitHub";
    }
  }

  function markDirty() {
    const dirty = JSON.stringify(state) !== savedStr || Object.keys(pending).length > 0;
    saveBarEl.hidden = !dirty;
    const eb = document.querySelector('.rbtn[data-view="edit"]'); if (eb) eb.classList.toggle("dirty", dirty);
    return dirty;
  }
  window.addEventListener("beforeunload", e => { if (state && markDirty()) { e.preventDefault(); e.returnValue = ""; } });

  // ============================================================ avatar / chip
  const initials = n => { const w = n.trim().split(/\s+/); return (w[0][0] + (w.length > 1 ? w[w.length - 1][0] : "")).toUpperCase(); };
  function avatar(p, px) {
    const a = el("span", { class: "avatar" });
    a.style.setProperty("--c", team(p).color);
    if (px) a.style.cssText += `;width:${px}px;height:${px}px`;
    const src = photoOf(p);
    const fb = () => { a.textContent = initials(p.name); };
    if (src) {
      const img = el("img", { src, alt: p.name, loading: "lazy" });
      img.onerror = () => { img.remove(); fb(); };
      a.append(img);
    } else fb();
    return a;
  }
  function chip(p) {
    const b = el("button", { class: "pchip", title: `${p.name} — ${p.title}`, onclick: () => openPerson(p.id) },
      avatar(p), el("span", { class: "t" }, el("b", { text: p.name }), el("small", { text: p.title })));
    b.style.setProperty("--c", team(p).color);
    return b;
  }

  // ============================================================ ORG CHART (team panels; wheel = zoom, drag = pan)
  const G = { PW: 360, PG: 64, HW: 640, HH: 190, VG: 90 };
  const vp = { k: 1, x: 0, y: 0, ready: false };
  let drag = null, moved = false, stageEl = null, worldEl = null, zvalEl = null, worldW = 0, worldH = 0;
  const clamp = (v, a, b) => Math.min(b, Math.max(a, v));

  function badgeOf(p) {
    const t = p.title || "";
    if (/sub\s+(team\s+)?lead/i.test(t)) return "Sub Lead";
    if (/\blead\b|\bhead\b/i.test(t)) return "Lead";
    if (/^senior\b/i.test(t)) return "Senior";
    return "";
  }

  function elbow(x1, y1, x2, y2) {
    if (Math.abs(x1 - x2) < 1) return `M${x1} ${y1}V${y2}`;
    const m = y1 + (y2 - y1) * 0.5, dx = x2 > x1 ? 1 : -1, r = Math.min(16, Math.abs(x2 - x1) / 2);
    return `M${x1} ${y1}V${m - r}Q${x1} ${m} ${x1 + dx * r} ${m}H${x2 - dx * r}Q${x2} ${m} ${x2} ${m + r}V${y2}`;
  }

  function applyVp() {
    if (!worldEl) return;
    worldEl.style.transform = `translate(${vp.x}px,${vp.y}px) scale(${vp.k})`;
    zvalEl.textContent = Math.round(vp.k * 100) + "%";
    const s = 26 * vp.k;   // dot grid follows pan + zoom
    stageEl.style.backgroundSize = `${s}px ${s}px`;
    stageEl.style.backgroundPosition = `${vp.x}px ${vp.y}px`;
  }
  function fitVp() {
    const r = stageEl.getBoundingClientRect();
    if (!r.width || !worldW) return;
    vp.k = clamp(Math.min((r.width - 80) / worldW, (r.height - 110) / worldH), 0.2, 1.1);
    vp.x = (r.width - worldW * vp.k) / 2; vp.y = (r.height - worldH * vp.k) / 2 - 6;
    vp.ready = true; applyVp();
  }
  function zoomAt(px, py, nk) {
    nk = clamp(nk, 0.2, 2.5);
    vp.x = px - (px - vp.x) * (nk / vp.k); vp.y = py - (py - vp.y) * (nk / vp.k); vp.k = nk; applyVp();
  }
  window.addEventListener("pointermove", e => {
    if (!drag) return;
    const dx = e.clientX - drag.sx, dy = e.clientY - drag.sy;
    if (!moved && Math.hypot(dx, dy) > 4) { moved = true; stageEl.classList.add("grabbing"); }
    if (moved) { vp.x = drag.ox + dx; vp.y = drag.oy + dy; applyVp(); }
  });
  window.addEventListener("pointerup", () => { drag = null; if (stageEl) stageEl.classList.remove("grabbing"); });
  window.addEventListener("resize", () => { if (view === "org" && stageEl && !vp.userMoved) fitVp(); });

  function memberRow(p) {
    const badge = badgeOf(p);
    return el("button", { class: "prow", "data-id": p.id, title: `${p.name} — ${p.title}`, "aria-label": `Open profile: ${p.name}` },
      avatar(p, 34),
      el("span", { class: "t" }, el("b", { text: p.name }), el("small", { text: p.tag || p.title })),
      badge ? el("span", { class: "badge", text: badge }) : null);
  }

  function teamPanel({ t, mem }) {
    const secs = new Map();
    mem.forEach(p => { const s = (p.section || "").trim(); if (!secs.has(s)) secs.set(s, []); secs.get(s).push(p); });
    const order = [...secs.keys()].sort((a, b) => (a === "" ? -1 : b === "" ? 1 : 0));   // unsectioned (leads) first
    const body = [];
    order.forEach(s => {
      if (s) body.push(el("div", { class: "psec", text: s }));
      secs.get(s).forEach(p => body.push(memberRow(p)));
    });
    const e = el("section", { class: "tpanel", "data-team": t.id },
      el("div", { class: "phead" }, el("i"), t.name, mem.length > 1 ? el("span", { text: ` (${mem.length} people)` }) : null),
      (t.desc || "").trim() ? el("p", { class: "pdesc", text: t.desc.trim() }) : null,
      body);
    e.style.setProperty("--c", t.color || "#8f7bff");
    return e;
  }

  function renderOrg() {
    const root = $("#view-org");
    const ids = new Set(state.people.map(p => p.id));
    const head = state.people.find(p => !p.parent || !ids.has(p.parent)) || state.people[0];
    if (!head) { root.replaceChildren(el("p", { class: "help", style: "padding:30px", text: "No members yet. Add people in the Edit tab." })); return; }

    const groups = state.teams.map(t => ({ t, mem: state.people.filter(p => p.team === t.id) })).filter(g => g.mem.length);
    // "hub" teams (Coordinator) sit between the department head and the other teams
    const main = groups.filter(g => !g.t.side), hub = groups.filter(g => g.t.side);
    const n = main.length;
    const mainW = n ? n * G.PW + (n - 1) * G.PG : G.PW;
    const contentW = Math.max(mainW, G.HW);
    const x0 = (contentW - mainW) / 2, hx = (contentW - G.HW) / 2, cx = contentW / 2;

    const hcard = el("button", { class: "hcard", "data-id": head.id, "aria-label": `Open profile: ${head.name}`, title: `${head.name} — ${head.title}` },
      el("h2", { text: state.title }), el("b", { text: head.name }), el("span", { text: head.title }));
    hcard.style.cssText = `left:${hx}px;top:0;width:${G.HW}px;height:${G.HH}px`;

    const mainEls = main.map((g, i) => { const e = teamPanel(g); e.style.left = x0 + i * (G.PW + G.PG) + "px"; return e; });
    const hubEls = hub.map(g => { const e = teamPanel(g); e.style.left = cx - G.PW / 2 + "px"; return e; });

    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.setAttribute("class", "edges");
    const world = el("div", { class: "world" }, svg, hcard, hubEls, mainEls);

    // panels have content-driven heights, so stack the rows after layout and size the world
    const place = () => {
      const gap = 40;
      let y = G.HH + G.VG;
      const hubTop = y;
      hubEls.forEach(e => { e.style.top = y + "px"; y += e.offsetHeight + gap; });
      const hubBottom = hubEls.length ? y - gap : G.HH;
      const mainTop = hubEls.length ? hubBottom + G.VG : G.HH + G.VG;
      mainEls.forEach(e => { e.style.top = mainTop + "px"; });
      const ph = mainEls.reduce((a, e) => Math.max(a, e.offsetHeight), 0);
      worldW = contentW; worldH = mainTop + ph + 10;
      const d = [];
      if (hubEls.length) {
        d.push(`<path d="M${cx} ${G.HH}V${hubTop - 3}" marker-end="url(#ah)"/>`);
        // hub column: arrow between stacked hub panels
        let yy = hubTop;
        hubEls.forEach((e, i) => { yy += e.offsetHeight; if (i < hubEls.length - 1) { d.push(`<path d="M${cx} ${yy}V${yy + gap - 3}" marker-end="url(#ah)"/>`); yy += gap; } });
      }
      const fromY = hubEls.length ? hubBottom : G.HH;
      mainEls.forEach((_, i) => d.push(`<path d="${elbow(cx, fromY, x0 + i * (G.PG + G.PW) + G.PW / 2, mainTop - 3)}" marker-end="url(#ah)"/>`));
      svg.setAttribute("width", worldW); svg.setAttribute("height", worldH);
      svg.innerHTML = `<defs><marker id="ah" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="7" markerHeight="7" orient="auto"><path d="M1.5 1.5L8 5L1.5 8.5" fill="none" stroke="rgba(255,255,255,.6)" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></marker></defs>${d.join("")}`;
    };

    world.addEventListener("click", e => {
      const c = e.target.closest(".prow, .hcard");
      if (c && !moved) openPerson(c.dataset.id);
    });

    const zval = el("span", { text: "100%" });
    const stage = el("div", { class: "stage" },
      world,
      el("div", { class: "ohint", text: "Scroll to zoom · Drag to move" }),
      el("div", { class: "ctrl" },
        el("button", { title: "Zoom out", text: "−", onclick: () => { const r = stage.getBoundingClientRect(); zoomAt(r.width / 2, r.height / 2, vp.k / 1.25); } }),
        zval,
        el("button", { title: "Zoom in", text: "+", onclick: () => { const r = stage.getBoundingClientRect(); zoomAt(r.width / 2, r.height / 2, vp.k * 1.25); } }),
        el("button", { class: "wide", title: "Fit to screen", text: "Fit", onclick: () => { vp.userMoved = false; fitVp(); } })));

    stage.addEventListener("wheel", e => {
      e.preventDefault();
      const r = stage.getBoundingClientRect();
      vp.userMoved = true;
      zoomAt(e.clientX - r.left, e.clientY - r.top, vp.k * Math.exp(-e.deltaY * 0.0016));
    }, { passive: false });
    stage.addEventListener("pointerdown", e => {
      if (e.button !== 0 || e.target.closest(".ctrl")) return;
      drag = { sx: e.clientX, sy: e.clientY, ox: vp.x, oy: vp.y }; moved = false; vp.userMoved = true;
    });

    root.replaceChildren(stage);
    stageEl = stage; worldEl = world; zvalEl = zval;
    place();
    if (vp.ready) applyVp(); else fitVp();
    if (document.fonts && document.fonts.ready) document.fonts.ready.then(() => {
      if (stageEl !== stage) return;
      place(); if (!vp.userMoved) fitVp();
    });
  }

  // ============================================================ WORKFLOW
  const openSteps = new Set();   // stages whose "Personnel involved" list is expanded
  function stageFrame(s, par) {
    const uniq = new Set(s.lanes.flatMap(l => l.people).filter(id => person(id)));
    const lanes = s.lanes.map(l => el("div", { class: "lane" },
      l.label || l.note ? el("div", { class: "lane-head" },
        l.label ? el("span", { class: "lane-label", text: l.label }) : null,
        l.note ? el("span", { class: "lane-note", text: l.note }) : null) : null,
      el("div", { class: "chips" }, l.people.map(person).filter(Boolean).map(chip))));
    const rows = s.details || [];
    const stl = rows.length
      ? el("div", { class: "stl" },
          el("div", { class: "fh", text: "Steps" }), el("div", { class: "fh dim", text: "Roles" }),
          rows.flatMap(d => [el("div", { class: "st", text: d.text }),
            el("div", { class: "rl" }, (d.roles || []).length ? d.roles.map(r => el("span", { class: "role", text: r })) : el("span", { class: "none", text: "—" }))]))
      : el("div", { class: "fsteps-empty" }, el("div", { class: "fh", text: "Steps" }), el("p", { class: "empty", text: "No steps added yet" }));
    const frame = el("div", { class: "frame" + (openSteps.has(s.id) ? " open" : "") });
    const btn = el("button", { class: "pbtn", "aria-expanded": openSteps.has(s.id) ? "true" : "false", onclick: () => {
      const on = frame.classList.toggle("open");
      on ? openSteps.add(s.id) : openSteps.delete(s.id);
      btn.setAttribute("aria-expanded", on ? "true" : "false");
    } }, `Personnel involved (${uniq.size})`, el("i", { class: "caret" }));
    frame.append(
      el("div", { class: "ftop" }, el("div", { class: "fdesc" },
        el("div", { class: "fh", text: "Description:" }),
        s.description ? el("p", { class: "ftext", text: s.description }) : el("p", { class: "empty", text: "To be updated" })),
        par ? null : btn),
      stl, ...(par ? [btn] : []),
      el("div", { class: "fpeople" }, lanes));
    return frame;
  }

  function renderFlow() {
    const wrap = el("div", { class: "flow" });
    const groups = stageGroups();
    groups.forEach((g, gi) => {
      const label = (s, tag) => el("div", { class: "slabel" + (tag ? " top" : "") },
        tag ? el("small", { text: stageNo(s) }) : null, s.name);
      const cell = g.length === 1
        ? el("div", { class: "fcell" }, stageFrame(g[0], false), label(g[0], false))
        : el("div", { class: "fcell" }, el("div", { class: "pwrap" },
            el("span", { class: "ptag", text: "⇉ Runs in parallel · " + g.map(stageNo).join(" + ") }),
            el("div", { class: "pgrid", style: `--n:${g.length}` },
              g.map(s => el("div", { class: "pcol", id: "step-" + s.id }, label(s, true), stageFrame(s, true))))));
      wrap.append(el("div", { class: "fstep" + (gi === 0 ? " first" : "") + (g.length > 1 ? " par" : ""), id: g.length === 1 ? "step-" + g[0].id : null },
        el("div", { class: "rcol" }, el("span", { class: "arrow" }), el("span", { class: "link" }), el("span", { class: "num", text: gi + 1 })), cell));
    });
    wrap.append(el("div", { class: "fstep end" },
      el("div", { class: "rcol" }, el("span", { class: "arrow" }), el("span", { class: "num", text: "✓" })),
      el("div", { class: "end-note", text: "Delivered" })));
    $("#view-flow").replaceChildren(wrap);
  }

  function goToStep(id) {
    $("#modal").close();
    setView("flow");
    const s = document.getElementById("step-" + id);
    if (s) { s.scrollIntoView({ behavior: "smooth", block: "center" }); s.classList.remove("flash"); void s.offsetWidth; s.classList.add("flash"); }
  }

  // ============================================================ PROFILE MODAL
  const modal = $("#modal");
  function openPerson(id) {
    const p = person(id), t = team(p), procs = processesOf(id);
    const photo = el("div", { class: "mphoto" });
    photo.style.setProperty("--c", t.color);
    if (photoOf(p)) {
      const img = el("img", { src: photoOf(p), alt: p.name });
      img.onerror = () => { img.remove(); photo.append(el("div", { class: "ini", text: initials(p.name) })); };
      photo.append(img);
    } else photo.append(el("div", { class: "ini", text: initials(p.name) }));

    const info = el("div", { class: "minfo" },
      el("div", {}, el("h2", { text: p.name }), el("div", { class: "mrole", text: p.title }),
        el("span", { class: "mteam", style: `--c:${t.color}` }, el("i"), t.name)),
      el("div", {}, el("div", { class: "mlabel", text: "Description" }),
        p.description ? el("p", { class: "mdesc", text: p.description }) : el("div", { class: "empty", text: "To be updated" })),
      el("div", {}, el("div", { class: "mlabel", text: "Skills" }),
        p.skills && p.skills.length ? el("div", { class: "tags" }, p.skills.map(s => el("span", { class: "tag", text: s })))
          : el("div", { class: "empty", text: "To be updated" })),
      el("div", {}, el("div", { class: "mlabel", text: "Involved in processes" }),
        procs.length ? el("ul", { class: "plist" }, procs.map(x => el("li", {},
          el("button", { onclick: () => goToStep(x.step.id) },
            el("span", { class: "n", text: x.n }), x.step.name,
            x.labels.length ? el("small", { text: x.labels.join(", ") }) : null))))
          : el("div", { class: "empty", text: "Not assigned to any process yet" })));
    $("#modalBody").replaceChildren(el("div", { class: "mcard" }, photo, info));
    modal.showModal();
  }
  $("#modalClose").addEventListener("click", () => modal.close());
  modal.addEventListener("click", e => { if (e.target === modal) modal.close(); });

  // ============================================================ EDIT
  function renderEdit() {
    const root = $("#view-edit");
    const tabs = el("div", { class: "tabs" }, [["members", "Members"], ["teams", "Teams"], ["workflow", "Workflow"], ["github", "GitHub"]].map(([k, n]) =>
      el("button", { class: editTab === k ? "active" : "", text: n, onclick: () => { editTab = k; renderEdit(); } })));
    const body = editTab === "members" ? editMembers() : editTab === "teams" ? editTeams() : editTab === "workflow" ? editWorkflow() : editGithub();
    root.replaceChildren(el("div", { class: "edit-head" }, tabs, saveBarEl), body);
  }

  const peopleOptions = (excl = new Set(), sel) => state.people.filter(p => !excl.has(p.id))
    .map(p => el("option", { value: p.id, text: p.name, selected: p.id === sel }));

  // ---- teams
  function editTeams() {
    const wrap = el("div", { class: "steps-ed" });
    state.teams.forEach(t => {
      const n = state.people.filter(p => p.team === t.id).length;
      wrap.append(el("div", { class: "glass sedit" }, el("div", { class: "form" },
        el("div", {}, el("label", { text: `Team name (${n} ${n === 1 ? "person" : "people"})` }),
          el("input", { type: "text", value: t.name, oninput: e => { t.name = e.target.value; markDirty(); } })),
        el("div", {}, el("label", { text: "Description (shown in the team box; leave empty to hide)" }),
          el("textarea", { placeholder: "What this team does…", value: t.desc || "", oninput: e => { t.desc = e.target.value; markDirty(); } })))));
    });
    return wrap;
  }

  // ---- members
  function editMembers() {
    if (!selMember || !person(selMember)) selMember = state.people[0] && state.people[0].id;
    const list = el("div", { class: "mlist" });
    const fill = () => list.replaceChildren(...state.people.map(p => {
      const b = el("button", { class: "mitem" + (p.id === selMember ? " sel" : ""), "data-id": p.id,
        onclick: () => { selMember = p.id; renderEdit(); } },
        avatar(p), el("span", {}, el("b", { text: p.name }), el("small", { text: p.title })));
      return b;
    }));
    fill();
    const left = el("div", { class: "glass panel" },
      el("button", { class: "btn primary", text: "+ Add member", onclick: () => {
        let id = "new-member", n = 1; while (person(id)) id = `new-member-${++n}`;
        state.people.push({ id, name: "New member", title: "Position", team: state.teams[0].id, parent: state.people[0] ? state.people[0].id : null, tag: "", section: "", description: "", skills: [], photo: "" });
        selMember = id; markDirty(); renderEdit();
      } }), list);

    const p = person(selMember);
    const right = el("div", { class: "glass panel" });
    if (!p) { right.append(el("p", { class: "help", text: "No members yet." })); return el("div", { class: "edit-grid" }, left, right); }

    const upd = (k, v) => { p[k] = v; markDirty(); };
    const fileIn = el("input", { type: "file", accept: "image/*", hidden: true, onchange: async e => {
      const f = e.target.files[0]; if (!f) return;
      try { pending[p.id] = await resizePhoto(f); markDirty(); renderEdit(); }
      catch (err) { toast("Could not read that image.", true); }
    } });
    const avWrap = el("div", { class: "photo-row" }, avatar(p, 96),
      el("div", { class: "photo-actions" }, fileIn,
        el("button", { class: "btn sm", text: "Upload photo", onclick: () => fileIn.click() }),
        photoOf(p) ? el("button", { class: "btn sm ghost", text: "Remove photo", onclick: () => { delete pending[p.id]; p.photo = ""; markDirty(); renderEdit(); } }) : null,
        el("p", { class: "help", text: "Portrait works best. Resized to 480×600 automatically." })));

    const bad = new Set([p.id, ...descendants(p.id)]);
    const parentSel = el("select", { onchange: e => { upd("parent", e.target.value || null); } },
      el("option", { value: "", text: "— None (top level) —" }), peopleOptions(bad, p.parent));
    const teamSel = el("select", { onchange: e => { upd("team", e.target.value); fill(); } },
      state.teams.map(t => el("option", { value: t.id, text: t.name, selected: t.id === p.team })));

    right.append(el("div", { class: "form" },
      avWrap,
      el("div", { class: "row2" },
        el("div", {}, el("label", { text: "Name" }), el("input", { type: "text", value: p.name, oninput: e => { upd("name", e.target.value); }, onchange: () => fill() })),
        el("div", {}, el("label", { text: "Position" }), el("input", { type: "text", value: p.title, oninput: e => upd("title", e.target.value), onchange: () => fill() }))),
      el("div", { class: "row2" },
        el("div", {}, el("label", { text: "Team" }), teamSel),
        el("div", {}, el("label", { text: "Reports to" }), parentSel)),
      el("div", { class: "row2" },
        el("div", {}, el("label", { text: "Role label (shown in chart)" }),
          el("input", { type: "text", value: p.tag || "", placeholder: "e.g. Senior Editor", oninput: e => upd("tag", e.target.value) })),
        el("div", {}, el("label", { text: "Group in panel (optional)" }),
          el("input", { type: "text", value: p.section || "", placeholder: "e.g. Senior Editors", oninput: e => upd("section", e.target.value) }))),
      el("p", { class: "help", text: "People are listed inside their team's panel. Members with the same group name sit under one heading; members with no group are listed first." }),
      el("div", {}, el("label", { text: "Description" }),
        el("textarea", { placeholder: "Short intro: role, responsibilities, focus…", value: p.description || "",
          oninput: e => upd("description", e.target.value) })),
      el("div", {}, el("label", { text: "Skills (comma separated)" }),
        el("textarea", { placeholder: "e.g. Premiere Pro, After Effects, Color grading", value: (p.skills || []).join(", "),
          oninput: e => upd("skills", e.target.value.split(",").map(s => s.trim()).filter(Boolean)) })),
      el("div", { class: "actions" },
        el("button", { class: "btn danger", text: "Delete member", onclick: () => {
          if (!confirm(`Delete ${p.name}? Their direct reports move up one level and they are removed from all workflow steps.`)) return;
          state.people.forEach(x => { if (x.parent === p.id) x.parent = p.parent; });
          state.steps.forEach(s => s.lanes.forEach(l => { l.people = l.people.filter(i => i !== p.id); }));
          state.people = state.people.filter(x => x.id !== p.id); delete pending[p.id];
          selMember = null; markDirty(); renderEdit();
        } }))));
    return el("div", { class: "edit-grid" }, left, right);
  }

  function resizePhoto(file) {
    return new Promise((res, rej) => {
      const url = URL.createObjectURL(file), img = new Image();
      img.onload = () => {
        const W = 480, H = 600, c = el("canvas", { width: W, height: H }), x = c.getContext("2d");
        const k = Math.max(W / img.width, H / img.height), w = img.width * k, h = img.height * k;
        x.drawImage(img, (W - w) / 2, (H - h) * 0.2, w, h);   // keep faces: bias toward the top
        URL.revokeObjectURL(url); res(c.toDataURL("image/jpeg", 0.86));
      };
      img.onerror = rej; img.src = url;
    });
  }

  // ---- workflow
  function editWorkflow() {
    const wrap = el("div", { class: "steps-ed" });
    const redo = () => { markDirty(); renderEdit(); };
    const move = (i, d) => { const j = i + d; if (j < 0 || j >= state.steps.length) return; [state.steps[i], state.steps[j]] = [state.steps[j], state.steps[i]]; redo(); };

    state.steps.forEach((s, i) => {
      const card = el("div", { class: "glass sedit" },
        el("div", { class: "sedit-head" },
          el("span", { class: "no", text: i + 1 }),
          el("input", { type: "text", value: s.name, oninput: e => { s.name = e.target.value; markDirty(); } }),
          el("button", { class: "btn sm", text: "↑", title: "Move up", onclick: () => move(i, -1) }),
          el("button", { class: "btn sm", text: "↓", title: "Move down", onclick: () => move(i, 1) }),
          el("button", { class: "btn sm danger", text: "Delete", onclick: () => { if (confirm(`Delete step "${s.name}"?`)) { state.steps.splice(i, 1); redo(); } } })));

      if (i > 0) card.append(el("label", { class: "chk" },
        el("input", { type: "checkbox", checked: !!s.parallel, onchange: e => { s.parallel = e.target.checked; redo(); } }),
        " Runs in parallel with the previous stage"));
      card.append(el("div", { class: "form", style: "margin-bottom:10px" },
        el("div", {}, el("label", { text: "Description" }),
          el("textarea", { placeholder: "What happens in this stage…", value: s.description || "", oninput: e => { s.description = e.target.value; markDirty(); } })),
        el("div", {}, el("label", { text: "Steps & roles (each step has its own roles, comma separated)" }),
          el("div", { class: "stedit" }, (s.details || []).map((d, di) => el("div", { class: "strow" },
            el("input", { type: "text", value: d.text, placeholder: "Step", oninput: e => { d.text = e.target.value; markDirty(); } }),
            el("input", { type: "text", value: (d.roles || []).join(", "), placeholder: "Roles, e.g. Editor, Content",
              oninput: e => { d.roles = e.target.value.split(",").map(x => x.trim()).filter(Boolean); markDirty(); } }),
            el("button", { class: "btn sm", text: "↑", title: "Move up", onclick: () => { if (di) { [s.details[di - 1], s.details[di]] = [s.details[di], s.details[di - 1]]; redo(); } } }),
            el("button", { class: "btn sm danger", text: "×", title: "Remove step", onclick: () => { s.details.splice(di, 1); redo(); } })))),
          el("div", { style: "margin-top:8px" }, el("button", { class: "btn sm", text: "+ Add step", onclick: () => { (s.details = s.details || []).push({ text: "", roles: [] }); redo(); } })))));
      card.append(el("div", { class: "fl", text: "Personnel involved" }));

      s.lanes.forEach((l, li) => {
        const add = el("select", { onchange: e => { if (e.target.value) { l.people.push(e.target.value); redo(); } } },
          el("option", { value: "", text: "+ Add person…" }), peopleOptions(new Set(l.people)));
        const addTeam = el("select", { onchange: e => {
          if (!e.target.value) return;
          state.people.filter(p => p.team === e.target.value && !l.people.includes(p.id)).forEach(p => l.people.push(p.id)); redo(); } },
          el("option", { value: "", text: "+ Add whole team…" }), state.teams.map(t => el("option", { value: t.id, text: t.name })));
        card.append(el("div", { class: "ledit" },
          el("div", { class: "row2" },
            el("div", {}, el("label", { text: "Lane label (optional)" }), el("input", { type: "text", value: l.label, placeholder: "e.g. Animation", oninput: e => { l.label = e.target.value; markDirty(); } })),
            el("div", {}, el("label", { text: "Note (optional)" }), el("input", { type: "text", value: l.note, placeholder: "e.g. rotating", oninput: e => { l.note = e.target.value; markDirty(); } }))),
          el("div", { class: "sel-chips" }, l.people.map(person).filter(Boolean).map(p =>
            el("span", { class: "xchip" }, p.name, el("button", { title: "Remove", text: "×", onclick: () => { l.people = l.people.filter(i => i !== p.id); redo(); } })))),
          el("div", { class: "row2" }, add, addTeam),
          s.lanes.length > 1 ? el("div", {}, el("button", { class: "btn sm danger", text: "Remove this lane", onclick: () => { s.lanes.splice(li, 1); redo(); } })) : null));
      });
      card.append(el("div", { style: "margin-top:10px" }, el("button", { class: "btn sm", text: "+ Add lane", onclick: () => { s.lanes.push({ label: "", note: "", people: [] }); redo(); } })));
      wrap.append(card);
    });
    wrap.append(el("div", {}, el("button", { class: "btn primary", text: "+ Add step", onclick: () => {
      let id = "new-step", n = 1; while (state.steps.some(s => s.id === id)) id = `new-step-${++n}`;
      state.steps.push({ id, name: "New step", description: "", details: [], parallel: false, lanes: [{ label: "", note: "", people: [] }] }); redo();
    } })));
    return wrap;
  }

  // ---- github
  function editGithub() {
    const c = cfg();
    const f = (label, key, type, val, ph) => el("div", {}, el("label", { text: label }),
      el("input", { type, value: val, placeholder: ph || "", autocomplete: "off", "data-k": key }));
    const status = el("p", { class: "status" });
    const read = () => Object.fromEntries([...document.querySelectorAll("#view-edit [data-k]")].map(i => [i.dataset.k, i.value.trim()]));
    const persist = () => { const v = read(); ["owner", "repo", "branch"].forEach(k => v[k] ? store.set(k, v[k]) : store.del(k)); if (v.token) store.set("token", v.token); refreshConn(); };

    return el("div", { class: "glass panel", style: "max-width:720px" }, el("div", { class: "form" },
      el("p", { class: "help", text: "Edits are saved by committing data.json (and photos/) to your repository through the GitHub API. The token stays in this browser only and is sent only to api.github.com." }),
      el("div", { class: "row2" }, f("Owner", "owner", "text", c.owner, "your GitHub username"), f("Repository", "repo", "text", c.repo)),
      el("div", { class: "row2" }, f("Branch", "branch", "text", c.branch),
        f("Token", "token", "password", c.token, c.token ? "Saved — type to replace" : "github_pat_…")),
      el("p", { class: "help", text: "Create a fine-grained token limited to this repository with Repository permissions → Contents: Read and write." }),
      status,
      el("div", { class: "actions" },
        el("button", { class: "btn primary", text: "Save & test connection", onclick: async () => {
          persist(); status.className = "status"; status.textContent = "Testing…";
          const v = read();
          if (/\s/.test(v.owner || "")) {
            status.className = "status err";
            status.textContent = "Owner must be your GitHub username (no spaces), the part after github.com/ in your repo link.";
            return;
          }
          try { const r = await gh(""); status.className = "status " + (r.permissions && r.permissions.push ? "ok" : "err");
            status.textContent = r.permissions && r.permissions.push ? `Connected to ${r.full_name}. You can save.` : "Connected, but this token cannot write. Check Contents: Read and write."; }
          catch (e) {
            status.className = "status err";
            status.textContent = e.status === 404
              ? "Repository not found (404). Check Owner = GitHub username, Repository name, and that the token has access to this repo."
              : e.status === 401 ? "Token rejected (401). Paste the token again or create a new one." : e.message;
          }
        } }),
        el("button", { class: "btn", text: "Forget token", onclick: () => { store.del("token"); refreshConn(); renderEdit(); toast("Token removed from this browser."); } }),
        el("button", { class: "btn ghost", text: "Export data.json", onclick: () => {
          const a = el("a", { href: URL.createObjectURL(new Blob([JSON.stringify(state, null, 2) + "\n"], { type: "application/json" })), download: "data.json" });
          a.click(); } }))));
  }

  // ============================================================ views
  const TITLES = { org: "Org Chart", flow: "Production Workflow", edit: "Edit" };
  function setView(v) {
    view = v;
    document.querySelectorAll(".rbtn").forEach(b => b.classList.toggle("active", b.dataset.view === v));
    document.querySelectorAll(".view").forEach(s => s.classList.toggle("active", s.id === "view-" + v));
    if (v === "org") renderOrg(); else if (v === "flow") renderFlow(); else renderEdit();
    history.replaceState(null, "", "#" + v);
    window.scrollTo({ top: 0 });
  }
  document.querySelectorAll(".rbtn").forEach(b => b.addEventListener("click", () => setView(b.dataset.view)));
  btnSaveEl.addEventListener("click", save);
  btnDiscardEl.addEventListener("click", () => {
    if (!confirm("Discard all unsaved changes?")) return;
    state = JSON.parse(savedStr); pending = {}; markDirty(); setView(view);
  });

  // ============================================================ boot
  async function boot() {
    try {
      const r = await fetch("data.json?_=" + Date.now(), { cache: "no-store" });
      if (!r.ok) throw new Error(r.status);
      state = await r.json();
    } catch (e) {
      $("#view-org").replaceChildren(el("div", { class: "glass panel" },
        el("p", { text: "Could not load data.json. If you opened index.html directly from disk, serve the folder instead (e.g. python3 -m http.server)." })));
      return;
    }
    state.steps.forEach(s => { s.details = (s.details || []).map(d => typeof d === "string" ? { text: d, roles: [] } : { text: d.text || "", roles: d.roles || [] }); delete s.roles; });
    savedStr = JSON.stringify(state);
    document.title = state.title;
    refreshConn();
    const h = location.hash.slice(1);
    setView(TITLES[h] ? h : "org");
  }
  boot();
})();
