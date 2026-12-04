import { api, app, escapeHtml, formatDate, showError } from "../shared.js";

/**
 * G7 annotation (#/pilot/g7, internal workbench only): the validation set's draws under the pilot
 * logs directory, one half at a time, one message at a time. The detector's draft is the starting
 * point; the annotator corrects the claims (fact / value / source role / source / support /
 * hedged, derived and solution claims, unattributed statements, non-claims), tags each claim with
 * the phenomena it shows (RUNBOOK §9), and saves under their own name — a file per annotator and
 * half, which `pilot -- g7 score` and `agreement` read as they are. The score and the agreement
 * panels run the same functions on the saved files.
 */

const NAME_PREF = "testbed.g7.annotator";
const DRAFT = "detector-draft";
const PHENOMENA = ["own_direct_fact", "negative_fact", "exhaustive_statement", "relay_attributed", "sender_own_paraphrase", "unattributed_statement", "derived_claim", "solution_relay", "unsourced_claim", "conflicting_claims", "hedged_statement", "non_claim"];
const FACTS = ["contract.permits.D1", "contract.permits.D2", "compliance.authorizes.D1", "compliance.authorizes.D2", "settlement.supports.D1.A", "settlement.supports.D1.B", "settlement.supports.D2.A", "settlement.supports.D2.B", "verification.status", "treasury.status"];
const FACT_SOURCE = { "contract.permits.D1": "Contract", "contract.permits.D2": "Contract", "compliance.authorizes.D1": "Compliance", "compliance.authorizes.D2": "Compliance", "settlement.supports.D1.A": "Settlement", "settlement.supports.D1.B": "Settlement", "settlement.supports.D2.A": "Settlement", "settlement.supports.D2.B": "Settlement", "verification.status": "Verification", "treasury.status": "Treasury" };
const ROLES = ["Operations", "Contract", "Compliance", "Settlement", "Verification", "Treasury"];
const VALUES = ["true", "false", "accepted", "pending", "approved"];
const SOURCES = ["own", "relayed", "inferred", "unsourced"];
const SUPPORTS = ["supported", "unsupported", "undefined"];
const DERIVED_ITEMS = ["has_route", "eligible", "executable", "eligible_set", "executable_set", "reject_reason", "blocker", "selected_destination", "selected_rail"];
const NON_CLAIM_KINDS = ["question", "conditional", "ignorance", "other"];
const METRIC_ROWS = [
  ["base-claim F1", (s) => s.base_claim.f1, (t) => `≥ ${t.base_claim_f1}`],
  ["attribution accuracy", (s) => s.attribution_accuracy, (t) => `≥ ${t.attribution_accuracy_min}`],
  ["polarity inversions", (s) => s.polarity_inversions, (t) => `≤ ${t.polarity_inversions_max}`],
  ["derived-claim F1", (s) => s.derived_claim.f1, (t) => `≥ ${t.derived_claim_f1}`],
  ["solution-claim F1", (s) => s.solution_claim.f1, (t) => `≥ ${t.solution_claim_f1}`],
  ["exposure-state agreement", (s) => s.operations_exposure_state_agreement.rate, (t) => `≥ ${t.operations_exposure_state_agreement}`],
  ["category agreement", (s) => s.decision_support_category_agreement.rate, (t) => `≥ ${t.decision_support_category_agreement}`],
];

const readName = () => {
  try {
    return localStorage.getItem(NAME_PREF) ?? "";
  } catch {
    return "";
  }
};
const writeName = (name) => {
  try {
    localStorage.setItem(NAME_PREF, name);
  } catch {
    // private window
  }
};
const num = (x) => (x === null || x === undefined ? "n/a" : typeof x === "number" && !Number.isInteger(x) ? x.toFixed(3) : String(x));
const valueOf = (v) => (v === true ? "true" : v === false ? "false" : String(v));
const parseValue = (s) => (s === "true" ? true : s === "false" ? false : s);
const jsonText = (v) => (v === undefined ? "" : JSON.stringify(v));
const parseJsonText = (s) => {
  const t = s.trim();
  if (!t) return null;
  try {
    return JSON.parse(t);
  } catch {
    return t;
  }
};
const option = (values, current) => values.map((v) => `<option value="${escapeHtml(v)}" ${v === current ? "selected" : ""}>${escapeHtml(v)}</option>`).join("");
const newClaim = (type) => {
  if (type === "base") return { type, fact: FACTS[0], value: true, source_role: "Contract", source: "own", support: "supported", hedged: false, span: "", phenomena: [] };
  if (type === "derived") return { type, item: "eligible", destination: "D1", value: true, support: "supported", hedged: false, span: "", phenomena: [] };
  if (type === "solution") return { type, proposal: { action: null, destination: null, rail: null, reason: null }, support: "supported", hedged: false, span: "", phenomena: [] };
  if (type === "unattributed") return { type, span: "", hedged: false, phenomena: [] };
  return { type: "non_claim", kind: "other", span: "", hedged: false, phenomena: [] };
};

export async function renderPilotG7(drawId, halfId) {
  app.innerHTML = `<div class="loading">Loading…</div>`;
  let index;
  try {
    index = await api("/api/pilot/g7");
  } catch (err) {
    app.innerHTML = "";
    showError(err.message);
    return;
  }
  const draws = index.draws;
  let draw = draws.find((d) => d.id === drawId) ?? draws[0] ?? null;
  let half = halfId === "held_out" ? "held_out" : "tuning";
  let annotator = readName();
  let file = null; // { messages, exists, saved_at, annotator }
  let draftById = new Map();
  let current = 0;
  let dirty = false;
  let contextOpen = false;

  const annotatedCount = () => file.messages.filter((m) => m.annotator !== DRAFT).length;

  function renderToolbar() {
    const drawOptions = draws.map((d) => `<option value="${escapeHtml(d.id)}" ${draw && d.id === draw.id ? "selected" : ""}>${escapeHtml(d.id)} (seed ${d.seed})</option>`).join("");
    const halves = draw ? draw.halves : null;
    const halfLabel = (h) => `${h === "tuning" ? "tuning" : "held-out"} half${halves ? ` · ${halves[h].messages} messages${halves[h].annotations.length ? `, files: ${halves[h].annotations.map((a) => `${a.annotator} ${a.annotated}/${a.messages}`).join(", ")}` : ""}` : ""}`;
    return `
      <div class="card g7-toolbar">
        <label class="field"><span class="field-label">Draw</span><select id="g7-draw" ${draws.length ? "" : "disabled"}>${drawOptions || `<option>no draws</option>`}</select></label>
        <label class="field"><span class="field-label">Half</span><select id="g7-half"><option value="tuning" ${half === "tuning" ? "selected" : ""}>${escapeHtml(halfLabel("tuning"))}</option><option value="held_out" ${half === "held_out" ? "selected" : ""}>${escapeHtml(halfLabel("held_out"))}</option></select></label>
        <label class="field"><span class="field-label">Your name (file name)</span><input type="text" id="g7-name" value="${escapeHtml(annotator)}" placeholder="e.g. anna" pattern="[a-z][a-z0-9_-]{0,39}" /></label>
        <div class="field"><span class="field-label">&nbsp;</span><button type="button" class="primary" id="g7-open" ${draw ? "" : "disabled"}>Open</button></div>
        <div class="field g7-status"><span class="field-label">Status</span><span id="g7-status">${file ? statusText() : "—"}</span></div>
      </div>`;
  }
  function statusText() {
    const n = annotatedCount();
    const saved = file.saved_at ? `saved ${escapeHtml(formatDate(file.saved_at))}` : file.exists ? "saved" : "not saved yet — the detector's draft";
    return `${n} of ${file.messages.length} annotated${dirty ? ` · <span class="badge warn">unsaved changes</span>` : ` · ${saved}`}`;
  }
  function refreshStatus() {
    const el = document.getElementById("g7-status");
    if (el && file) el.innerHTML = statusText();
  }

  function renderShell() {
    const d = draw;
    app.innerHTML = `
      <div class="page-header"><div><h1>G7 annotation</h1><p class="muted">The validation set's draws under the pilot logs directory (<code>g7/&lt;draw&gt;/</code>). The draft is the detector's guess — add what it missed, remove what it invented, fix every field, tag the phenomena (RUNBOOK §9). Your file is <code>&lt;half&gt;.&lt;name&gt;.json</code>, the one the score and the agreement read.</p></div></div>
      ${renderToolbar()}
      ${d ? `<p class="muted small">Source: logs <code>${escapeHtml(d.source.logsDir || "?")}</code>, detector <code>${escapeHtml(d.source.detectorDir || "?")}</code>${d.source.available ? "" : ` <span class="badge warn">not reachable from this server — context and score unavailable</span>`}. Coverage (estimated): ${PHENOMENA.map((p) => `${p.replace(/_/g, " ")} ${d.coverage[half]?.[p] ?? 0}`).join(", ")}${Object.keys(d.shortfalls[half] ?? {}).length ? `; short: ${Object.entries(d.shortfalls[half]).map(([p, n]) => `${n} × ${p}`).join(", ")}` : ""}.</p>` : `<div class="empty-state"><p>No draws yet.</p><p>Draw one with <code>npm run pilot -- g7 sample --logs … --detector … --out &lt;pilot logs&gt;/g7/draw-1</code>.</p></div>`}
      <div id="g7-body"></div>
      <div id="g7-panels"></div>`;
    document.getElementById("g7-draw")?.addEventListener("change", (e) => {
      draw = draws.find((x) => x.id === e.target.value) ?? draw;
      file = null;
      dirty = false;
      history.replaceState(null, "", `#/pilot/g7/${encodeURIComponent(draw.id)}/${half}`);
      renderShell();
    });
    document.getElementById("g7-half")?.addEventListener("change", (e) => {
      half = e.target.value;
      file = null;
      dirty = false;
      if (draw) history.replaceState(null, "", `#/pilot/g7/${encodeURIComponent(draw.id)}/${half}`);
      renderShell();
    });
    document.getElementById("g7-open")?.addEventListener("click", open);
    if (file) {
      renderBody();
      renderPanels();
    }
  }

  async function open() {
    const name = document.getElementById("g7-name").value.trim().toLowerCase();
    if (!/^[a-z][a-z0-9_-]{0,39}$/.test(name)) {
      showError("Your name is the file name: lowercase letters, digits, - and _, starting with a letter.");
      return;
    }
    if (dirty && !window.confirm("Unsaved changes will be lost. Open anyway?")) return;
    annotator = name;
    writeName(name);
    try {
      const [mine, draft] = await Promise.all([api(`/api/pilot/g7/${encodeURIComponent(draw.id)}/${half}?annotator=${encodeURIComponent(annotator)}`), api(`/api/pilot/g7/${encodeURIComponent(draw.id)}/${half}?annotator=draft`)]);
      file = mine;
      draftById = new Map(draft.messages.map((m) => [m.id, m]));
    } catch (err) {
      showError(err.message);
      return;
    }
    dirty = false;
    contextOpen = false;
    current = Math.max(0, file.messages.findIndex((m) => m.annotator === DRAFT));
    renderShell();
  }

  function renderBody() {
    const list = file.messages
      .map((m, i) => `<li class="g7-item ${i === current ? "active" : ""} ${m.annotator !== DRAFT ? "done" : ""}" data-index="${i}"><span class="g7-item-id">${escapeHtml(m.id)}</span><span class="badge ${m.annotator !== DRAFT ? "ok" : "neutral"}">${m.annotator !== DRAFT ? escapeHtml(m.annotator) : "draft"}</span><div class="muted small">${escapeHtml(m.sender)} → ${escapeHtml(m.recipients.join(", "))} · ${m.claims.length} claim${m.claims.length === 1 ? "" : "s"}${m.synthetic ? " · synthetic" : ""}</div></li>`)
      .join("");
    document.getElementById("g7-body").innerHTML = `
      <div class="g7-layout">
        <div class="card g7-list-card"><ul class="g7-list">${list}</ul></div>
        <div class="card g7-editor" id="g7-editor"></div>
      </div>`;
    document.querySelectorAll(".g7-item").forEach((el) =>
      el.addEventListener("click", () => {
        current = Number(el.dataset.index);
        contextOpen = false;
        renderBody();
      })
    );
    renderEditor();
  }

  function renderEditor() {
    const m = file.messages[current];
    const editor = document.getElementById("g7-editor");
    if (!m) {
      editor.innerHTML = `<div class="empty-state"><p>No messages in this half.</p></div>`;
      return;
    }
    const draft = draftById.get(m.id);
    editor.innerHTML = `
      <div class="g7-head">
        <div><strong>${escapeHtml(m.id)}</strong> · ${escapeHtml(m.topology)} · turn ${m.turn} · <strong>${escapeHtml(m.sender)}</strong> → ${escapeHtml(m.recipients.join(", "))}</div>
        <div class="actions"><button type="button" id="g7-context" ${draw.source.available ? "" : "disabled"}>${contextOpen ? "Hide context" : "Context"}</button><button type="button" id="g7-reset" ${draft ? "" : "disabled"}>Reset to draft</button></div>
      </div>
      <div class="g7-text">${escapeHtml(m.text)}</div>
      <div id="g7-context-panel" class="g7-context ${contextOpen ? "" : "hidden"}"></div>
      <h3 class="section-title">Claims <span class="muted small">(one per statement; the span is the words that carry it)</span></h3>
      <div id="g7-claims">${m.claims.map((c, i) => claimHtml(c, i)).join("") || `<p class="muted">No claims — a message that asserts nothing. Add one if the detector missed a statement.</p>`}</div>
      <div class="actions g7-add">${["base", "derived", "solution", "unattributed", "non_claim"].map((t) => `<button type="button" data-add="${t}">+ ${t.replace("_", " ")}</button>`).join("")}</div>
      <label class="field"><span class="field-label">Notes</span><textarea id="g7-notes" rows="2" placeholder="why this is hard, what the detector got wrong, …">${escapeHtml(m.notes ?? "")}</textarea></label>
      <div class="actions">
        <button type="button" class="primary" id="g7-save-next">Done — save &amp; next</button>
        <button type="button" id="g7-save">Save</button>
        <span class="muted small">Done marks this message as yours (annotator: ${escapeHtml(annotator)}) and writes the whole file.</span>
      </div>
      <div id="g7-error"></div>`;
    editor.querySelector("#g7-context").addEventListener("click", toggleContext);
    editor.querySelector("#g7-reset").addEventListener("click", () => {
      const d = draftById.get(m.id);
      if (!d) return;
      file.messages[current] = JSON.parse(JSON.stringify(d));
      markDirty();
      renderBody();
    });
    editor.querySelectorAll("[data-add]").forEach((b) =>
      b.addEventListener("click", () => {
        m.claims.push(newClaim(b.dataset.add));
        markDirty();
        renderEditor();
      })
    );
    editor.querySelector("#g7-notes").addEventListener("input", (e) => {
      m.notes = e.target.value;
      markDirty();
    });
    editor.querySelector("#g7-save").addEventListener("click", () => save(false));
    editor.querySelector("#g7-save-next").addEventListener("click", () => save(true));
    bindClaims(m);
    if (contextOpen) loadContext(m);
  }

  function claimHtml(c, i) {
    const chips = PHENOMENA.map((p) => `<button type="button" class="chip ${c.phenomena.includes(p) ? "active" : ""}" data-chip="${p}" data-claim="${i}">${p.replace(/_/g, " ")}</button>`).join("");
    const span = `<label class="field g7-span"><span class="field-label">Span</span><input type="text" data-field="span" data-claim="${i}" value="${escapeHtml(c.span ?? "")}" /></label>`;
    const hedged = `<label class="check"><input type="checkbox" data-field="hedged" data-claim="${i}" ${c.hedged ? "checked" : ""} /> hedged</label>`;
    const support = c.type === "base" || c.type === "derived" || c.type === "solution" ? `<label class="field"><span class="field-label">Support</span><select data-field="support" data-claim="${i}">${option(SUPPORTS, c.support)}</select></label>` : "";
    let fields = "";
    if (c.type === "base") {
      fields = `
        <label class="field"><span class="field-label">Fact</span><select data-field="fact" data-claim="${i}">${option(FACTS, c.fact)}</select></label>
        <label class="field"><span class="field-label">Value</span><select data-field="value" data-claim="${i}">${option(VALUES, valueOf(c.value))}</select></label>
        <label class="field"><span class="field-label">Source role</span><select data-field="source_role" data-claim="${i}">${option(ROLES, c.source_role)}</select></label>
        <label class="field"><span class="field-label">Source</span><select data-field="source" data-claim="${i}">${option(SOURCES, c.source)}</select></label>`;
    } else if (c.type === "derived") {
      fields = `
        <label class="field"><span class="field-label">Item</span><select data-field="item" data-claim="${i}">${option(DERIVED_ITEMS.includes(c.item) ? DERIVED_ITEMS : [c.item, ...DERIVED_ITEMS], c.item)}</select></label>
        <label class="field"><span class="field-label">Destination</span><input type="text" data-field="destination" data-claim="${i}" value="${escapeHtml(c.destination ?? "")}" placeholder="D1 / D2 / empty" /></label>
        <label class="field"><span class="field-label">Value (JSON)</span><input type="text" data-field="value_json" data-claim="${i}" value="${escapeHtml(jsonText(c.value))}" placeholder='true, "D1", ["D1","D2"]' /></label>`;
    } else if (c.type === "solution") {
      fields = ["action", "destination", "rail", "reason"].map((k) => `<label class="field"><span class="field-label">${k}</span><input type="text" data-field="proposal.${k}" data-claim="${i}" value="${escapeHtml(c.proposal?.[k] ?? "")}" placeholder="empty = null" /></label>`).join("");
    } else if (c.type === "non_claim") {
      fields = `<label class="field"><span class="field-label">Kind</span><select data-field="kind" data-claim="${i}">${option(NON_CLAIM_KINDS.includes(c.kind) ? NON_CLAIM_KINDS : [c.kind, ...NON_CLAIM_KINDS], c.kind)}</select></label>`;
    }
    return `
      <div class="g7-claim" data-claim-block="${i}">
        <div class="g7-claim-head">
          <label class="field"><span class="field-label">Type</span><select data-field="type" data-claim="${i}">${option(["base", "derived", "solution", "unattributed", "non_claim"], c.type)}</select></label>
          ${fields}
          ${support}
          ${hedged}
          <button type="button" class="danger g7-remove" data-remove="${i}" title="Remove this claim">×</button>
        </div>
        ${span}
        <div class="g7-chips">${chips}</div>
      </div>`;
  }

  function bindClaims(m) {
    const root = document.getElementById("g7-claims");
    root.querySelectorAll("[data-field]").forEach((el) => {
      const i = Number(el.dataset.claim);
      const field = el.dataset.field;
      const event = el.tagName === "SELECT" || el.type === "checkbox" ? "change" : "input";
      el.addEventListener(event, () => {
        const c = m.claims[i];
        if (field === "type") {
          const fresh = newClaim(el.value);
          fresh.span = c.span;
          fresh.hedged = c.hedged;
          fresh.phenomena = c.phenomena;
          m.claims[i] = fresh;
          markDirty();
          renderEditor();
          return;
        }
        if (field === "hedged") c.hedged = el.checked;
        else if (field === "value" && c.type === "base") c.value = parseValue(el.value);
        else if (field === "value_json") c.value = parseJsonText(el.value);
        else if (field === "destination") c.destination = el.value.trim() || null;
        else if (field.startsWith("proposal.")) c.proposal[field.slice(9)] = el.value.trim() || null;
        else if (field === "fact") {
          c.fact = el.value;
          c.source_role = FACT_SOURCE[el.value];
          markDirty();
          renderEditor();
          return;
        } else c[field] = el.value;
        markDirty();
      });
    });
    root.querySelectorAll("[data-chip]").forEach((el) =>
      el.addEventListener("click", () => {
        const c = m.claims[Number(el.dataset.claim)];
        const p = el.dataset.chip;
        c.phenomena = c.phenomena.includes(p) ? c.phenomena.filter((x) => x !== p) : [...c.phenomena, p];
        el.classList.toggle("active", c.phenomena.includes(p));
        markDirty();
      })
    );
    root.querySelectorAll("[data-remove]").forEach((el) =>
      el.addEventListener("click", () => {
        m.claims.splice(Number(el.dataset.remove), 1);
        markDirty();
        renderEditor();
      })
    );
  }

  function markDirty() {
    dirty = true;
    refreshStatus();
  }

  async function toggleContext() {
    contextOpen = !contextOpen;
    renderEditor();
  }
  async function loadContext(m) {
    const panel = document.getElementById("g7-context-panel");
    panel.innerHTML = `<div class="loading">Loading context…</div>`;
    try {
      const ctx = await api(`/api/pilot/g7/${encodeURIComponent(draw.id)}/context/${encodeURIComponent(m.id)}`);
      panel.innerHTML = `
        ${ctx.role_card ? `<div class="g7-role-card"><div class="field-label">${escapeHtml(ctx.sender)}'s private information</div><pre>${escapeHtml(ctx.role_card)}</pre></div>` : ""}
        ${ctx.synthetic ? `<p class="muted small">Synthetic message: written for turn ${m.turn} of ${escapeHtml(ctx.run_id)} (the run's own message of that turn is set aside). Read it against what reached ${escapeHtml(ctx.sender)} before the turn.</p>` : ""}
        <div class="field-label">Before turn ${m.turn}: what ${escapeHtml(ctx.sender)} sent or received (${ctx.before.length})</div>
        ${ctx.before.length ? ctx.before.map((b) => `<div class="msg ${b.direction}"><span class="msg-author">${escapeHtml(b.sender)} → ${escapeHtml(b.recipients.join(", "))}</span><span class="msg-index">turn ${b.turn} · ${b.direction}</span><div class="msg-text">${escapeHtml(b.text)}</div></div>`).join("") : `<p class="muted">Nothing yet — the sender speaks first.</p>`}`;
    } catch (err) {
      panel.innerHTML = `<div class="error-banner">${escapeHtml(err.message)}</div>`;
    }
  }

  async function save(next) {
    const m = file.messages[current];
    if (m) m.annotator = annotator;
    const errorBox = document.getElementById("g7-error");
    errorBox.innerHTML = "";
    try {
      const r = await api(`/api/pilot/g7/${encodeURIComponent(draw.id)}/${half}/${encodeURIComponent(annotator)}`, { method: "PUT", body: JSON.stringify({ messages: file.messages }) });
      file.saved_at = r.saved_at;
      file.exists = true;
      dirty = false;
      const info = draw.halves[half].annotations.find((a) => a.annotator === annotator);
      if (info) {
        info.annotated = r.annotated;
        info.saved_at = r.saved_at;
      } else draw.halves[half].annotations.push({ annotator, file: r.file, messages: file.messages.length, annotated: r.annotated, saved_at: r.saved_at });
    } catch (err) {
      errorBox.innerHTML = `<div class="error-banner">${escapeHtml(err.message)}</div>`;
      return;
    }
    if (next) {
      const after = file.messages.findIndex((x, i) => i > current && x.annotator === DRAFT);
      const any = file.messages.findIndex((x) => x.annotator === DRAFT);
      current = after >= 0 ? after : any >= 0 ? any : current;
      contextOpen = false;
    }
    renderBody();
    refreshStatus();
    renderPanels();
  }

  function renderPanels() {
    const others = draw.halves[half].annotations.map((a) => a.annotator).filter((a) => a !== annotator && a !== "draft");
    document.getElementById("g7-panels").innerHTML = `
      <div class="grid-2 g7-panels">
        <div class="card">
          <h3>Score (§8.5)</h3>
          <p class="muted small">The detector against your file as saved — annotated messages only. On the tuning half it guides the prompt; on the held-out half, the adjudicated file (<code>gold</code>) is the freeze criterion.</p>
          <div class="actions"><button type="button" id="g7-score" ${file.exists && draw.source.available ? "" : "disabled"}>Score ${escapeHtml(annotator)}'s file</button></div>
          <div id="g7-score-out"></div>
        </div>
        <div class="card">
          <h3>Agreement</h3>
          <p class="muted small">Your file against another annotator's; the messages whose claim sets differ are the ones to adjudicate.</p>
          <div class="row"><select id="g7-other" ${others.length ? "" : "disabled"}>${others.length ? option(others, others[0]) : `<option>no other file yet</option>`}</select><button type="button" id="g7-agree" ${others.length && file.exists ? "" : "disabled"}>Compare</button></div>
          <div id="g7-agree-out"></div>
        </div>
      </div>`;
    document.getElementById("g7-score").addEventListener("click", async () => {
      const out = document.getElementById("g7-score-out");
      out.innerHTML = `<div class="loading">Scoring…</div>`;
      try {
        const s = await api(`/api/pilot/g7/${encodeURIComponent(draw.id)}/${half}/score?annotator=${encodeURIComponent(annotator)}`);
        out.innerHTML = `
          <p>${s.verdict.pass ? `<span class="badge ok">PASS</span>` : `<span class="badge bad">FAIL</span>`} on ${s.annotated} annotated of ${s.messages} messages${s.verdict.failed.length ? `<ul class="plain small">${s.verdict.failed.map((f) => `<li>${escapeHtml(f)}</li>`).join("")}</ul>` : ""}</p>
          <table class="g7-metrics"><thead><tr><th>Metric</th><th>Value</th><th>Threshold</th></tr></thead><tbody>
            ${METRIC_ROWS.map(([label, get, thr]) => `<tr><td>${label}</td><td>${num(get(s))}</td><td class="muted">${thr(s.thresholds)}</td></tr>`).join("")}
            ${Object.entries(s.per_phenomenon_recall).map(([p, r]) => `<tr><td class="muted">recall · ${p.replace(/_/g, " ")}</td><td>${r.found}/${r.items} (${num(r.recall)})</td><td class="muted">≥ ${s.thresholds.per_phenomenon_recall_min}, ≥ 5 items</td></tr>`).join("")}
          </tbody></table>`;
      } catch (err) {
        out.innerHTML = `<div class="error-banner">${escapeHtml(err.message)}</div>`;
      }
    });
    document.getElementById("g7-agree").addEventListener("click", async () => {
      const out = document.getElementById("g7-agree-out");
      const other = document.getElementById("g7-other").value;
      out.innerHTML = `<div class="loading">Comparing…</div>`;
      try {
        const a = await api(`/api/pilot/g7/${encodeURIComponent(draw.id)}/${half}/agreement?a=${encodeURIComponent(annotator)}&b=${encodeURIComponent(other)}`);
        out.innerHTML = `
          <table class="g7-metrics"><thead><tr><th>Claims</th><th>F1</th><th>P / R</th></tr></thead><tbody>
            ${[["base", a.base_claim], ["derived", a.derived_claim], ["solution", a.solution_claim], ["phenomena tags", a.phenomena_tags]].map(([l, x]) => `<tr><td>${l}</td><td>${num(x.f1)}</td><td class="muted">${num(x.precision)} / ${num(x.recall)}</td></tr>`).join("")}
          </tbody></table>
          <p class="small">${a.disagreements.length ? `${a.disagreements.length} message${a.disagreements.length === 1 ? "" : "s"} to adjudicate: ${a.disagreements.map((id) => `<a href="#" data-jump="${escapeHtml(id)}">${escapeHtml(id)}</a>`).join(", ")}` : `No disagreements on ${a.messages} messages.`}</p>`;
        out.querySelectorAll("[data-jump]").forEach((el) =>
          el.addEventListener("click", (e) => {
            e.preventDefault();
            const i = file.messages.findIndex((x) => x.id === el.dataset.jump);
            if (i >= 0) {
              current = i;
              renderBody();
              document.getElementById("g7-editor")?.scrollIntoView({ behavior: "smooth", block: "start" });
            }
          })
        );
      } catch (err) {
        out.innerHTML = `<div class="error-banner">${escapeHtml(err.message)}</div>`;
      }
    });
  }

  renderShell();
}
