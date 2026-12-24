// Development only (load the page with ?mock). Decorates the server's state with the CONTRACT.md additions
// (alerts, suggestions, autonomy, chips, stage, health, truck forecasts, forklift extras) worked out from the
// real simulation, and answers the new page -> server messages locally, so the UI can be built and checked
// before the backend sends them. Accepting a suggestion sends the matching real chat command.
export function installMock(app) {
  const alerts = new Map();             // key -> alert
  let seq = 0, sseq = 0, gen = null, lastReq = null, stageAt = 0, sinceTick = 0;
  const autonomy = { deadline: "suggest", charging: "suggest" };
  const firstSeenMs = new Map();
  const hm = (t) => { const m = /^(\d+):(\d+)/.exec(t || ""); return m ? +m[1] * 60 + +m[2] : null; };

  function upsert(key, base, now, nowMs) {
    let a = alerts.get(key);
    if (a && a.state === "resolved") { alerts.delete(key); a = null; }
    if (!a) {
      a = { id: `AL-${++seq}`, count: 1, first_seen: now, last_seen: now, state: "raised", acked_by: null, resolved_at: null, escalated: false, suggestion: null, ...base };
      if (base.suggest) a.suggestion = { id: `SG-${++sseq}`, alert: a.id, state: "open", ...base.suggest };
      delete a.suggest;
      alerts.set(key, a); firstSeenMs.set(a.id, nowMs);
    } else {
      a.last_seen = now; a.title = base.title; a.detail = base.detail;
      if (base.severity === "critical") a.severity = "critical";
    }
    if (a.state === "raised" && a.severity === "warning" && nowMs - firstSeenMs.get(a.id) > 45000) { a.escalated = true; a.severity = "critical"; }
    return a;
  }

  function decorate(m) {
    if (m.type !== "state") return m;
    const f = m.fleet, now = f.time, nowMs = Date.now();
    if (m.init && m.init.generation !== gen) { gen = m.init.generation; alerts.clear(); seq = 0; }
    const truth = Object.fromEntries(m.world.robots.map((r) => [r.id, r]));
    const live = new Set();
    // trucks: one risk definition
    for (const t of f.trucks) {
      const done = t.needed > 0 && t.loaded >= t.needed;
      t.forecast_eta = t.eta;
      const a = hm(t.eta), d = hm(t.departs);
      t.margin_min = !done && a !== null && d !== null ? d - a : null;
      t.risk = done ? "done" : !t.needed ? "ok" : t.margin_min === null ? (t.at_risk ? "at_risk" : "ok")
        : t.margin_min < 0 ? "late" : t.margin_min < 1 ? "at_risk" : t.margin_min < 5 ? "tight" : "ok";
      if ((t.risk === "late" || t.risk === "at_risk") && !t.hold) {
        const k = `deadline|${t.id}`; live.add(k);
        upsert(k, { rule: "deadline_risk", severity: t.risk === "late" ? "critical" : "warning", source: "advisor", entity: { kind: "truck", id: t.id },
          title: `${t.id} will miss ${t.departs}`, detail: `At the current pace it is ready about ${t.eta}${t.margin_min !== null ? `, ${Math.abs(t.margin_min)} min ${t.margin_min < 0 ? "late" : "spare"}` : ""}.`,
          suggest: { label: `Prioritise ${t.id}`, text: `${t.id} will be about ${Math.max(1, Math.abs(t.margin_min ?? 2))} min late. Put it first?`, accept: `Prioritise ${t.id}`, command: `Prioritize ${t.id}` } }, now, nowMs);
      }
    }
    for (const r of f.robots) {
      const w = truth[r.id] || {};
      r.stalled = false; r.route_len = r.route?.length || 0;
      r.eta_drop = r.load ? addMin(now, Math.max(1, Math.round(r.route_len * 10 / 60))) : null;
      const letter = r.name.split(" ").pop();
      if (w.broken) { const k = `broken|${r.id}`; live.add(k); upsert(k, { rule: "breakdown", severity: "critical", source: "monitor", entity: { kind: "robot", id: r.id, cell: w.pos }, title: `${r.name} broke down`, detail: "Its pallets were shared out to the others. A technician is needed." }, now, nowMs); }
      if (w.offline) { const k = `hb|${r.id}`; live.add(k); upsert(k, { rule: "heartbeat_lost", severity: "critical", source: "monitor", entity: { kind: "robot", id: r.id, cell: w.pos }, title: `${r.name} stopped reporting`, detail: `No message for over 20 s. Its tasks are paused.` }, now, nowMs); }
      if (!w.broken && !w.offline && w.battery < 30 && w.status !== "charging") {
        const k = `batt|${r.id}`; live.add(k);
        upsert(k, { rule: "battery_low", severity: w.battery < 15 ? "critical" : "warning", source: "advisor", entity: { kind: "robot", id: r.id, cell: w.pos },
          title: `${r.name} battery at ${Math.round(w.battery)}%`, detail: `At this rate it runs out in about ${Math.max(1, Math.round(w.battery / 3))} min.`,
          suggest: { label: `Send ${letter} to charge`, text: `${letter} will run out before its route ends. Send it to charge now?`, accept: "Send to charge", command: `Send ${r.name} to charge` } }, now, nowMs);
      }
    }
    for (const c of m.world.obstacles) {
      const k = `obst|${c.join(",")}`; live.add(k);
      upsert(k, { rule: "aisle_blocked", severity: "warning", source: "monitor", entity: { kind: "cell", id: c.join(","), cell: c }, title: `Obstacle at (${c.join(", ")})`, detail: f.known_obstacles.some((o) => o[0] === c[0] && o[1] === c[1]) ? "Routes go around it. Someone should clear it." : "Not reported yet: the forklifts have not seen it." }, now, nowMs);
    }
    for (const k of alerts.keys()) if (k.startsWith("inj|")) live.add(k);   // injected by hand: live until resolved
    if (!alerts.has("llm")) { alerts.set("llm", { id: `AL-${++seq}`, rule: "llm_fallback", severity: "info", source: "command", entity: { kind: "system", id: "llm" }, title: "Built-in rules are reading orders", detail: "No language model key is set.", first_seen: now, last_seen: now, count: 1, state: "acked", acked_by: "system", resolved_at: null, escalated: false, suggestion: null }); }
    live.add("llm");
    for (const [k, a] of alerts) {
      if (!live.has(k) && a.state !== "resolved") { a.state = "resolved"; a.resolved_at = now; a._resolvedMs = nowMs; if (a.suggestion && a.suggestion.state === "open") a.suggestion.state = "expired"; }
      if (a.state === "resolved" && nowMs - (a._resolvedMs || nowMs) > 60000) alerts.delete(k);
    }
    f.alerts = [...alerts.values()].map(({ _resolvedMs, ...a }) => ({ ...a, suggestion: a.suggestion ? { ...a.suggestion } : null }));
    f.alerts_unacked = f.alerts.filter((a) => a.state === "raised" && a.severity !== "info").length;
    f.kpi.alerts_open = f.alerts.filter((a) => a.state !== "resolved" && a.severity !== "info").length;
    f.suggestions = f.alerts.filter((a) => a.suggestion && a.suggestion.state === "open" && a.state !== "resolved").map((a) => ({ ...a.suggestion, alert: a.id }));
    f.autonomy = { ...autonomy };
    f.health = { bus: "memory", bus_ok: true, llm: "built-in rules", llm_fallback: false };
    const el = Date.now() - stageAt;
    f.stage = lastReq && el < 1800 ? { stage: el < 600 ? "understanding" : el < 1200 ? "planning" : "sending", text: "", req: lastReq } : null;
    // chat: echo the request id, link the run, offer actions
    for (const c of m.chat) {
      if (c.role === "fleetmind" && !c.meta) {
        const run = [...m.timeline].reverse().find((e) => e.run != null)?.run;
        c.meta = { req: lastReq || undefined, run: run ?? undefined, actions: [{ label: "Why?", kind: "why" }] };
        if (/which shelf/i.test(c.text)) c.meta.choices = ["A", "B", "C"].map((s) => ({ label: `Shelf ${s}`, text: `Shelf ${s}` }));
        lastReq = null;
      }
    }
    const lowB = f.robots.find((r) => (truth[r.id]?.battery ?? 100) < 30 && truth[r.id]?.status !== "charging");
    const risk = f.trucks.find((t) => t.risk === "at_risk" || t.risk === "late");
    f.chips = [risk && `Add a forklift to ${risk.id}`, lowB && `Send ${lowB.name.split(" ").pop()} to charge`, f.trucks.find((t) => t.needed > t.loaded) && `When will ${f.trucks.find((t) => t.needed > t.loaded).id} be ready?`].filter(Boolean);
    if (!f.chips.length) delete f.chips;
    sinceTick = f.tick;
    return m;
  }
  function addMin(t, n) { const v = hm(t); if (v === null) return null; const x = (v + n) % 1440; return `${String(Math.floor(x / 60)).padStart(2, "0")}:${String(x % 60).padStart(2, "0")}`; }

  function intercept(msg) {
    if (msg.type === "command") { lastReq = msg.req; stageAt = Date.now(); return null; }
    if (msg.type === "alert") {
      const a = [...alerts.values()].find((x) => x.id === msg.id); if (!a) return { ok: false, error: "No such alert." };
      if (msg.action === "ack") { a.state = "acked"; a.acked_by = "supervisor"; }
      if (msg.action === "resolve") { a.state = "resolved"; a.resolved_at = app.st.snap?.fleet.time; a._resolvedMs = Date.now(); }
      return { ok: true, id: a.id };
    }
    if (msg.type === "suggestion") {
      const a = [...alerts.values()].find((x) => x.suggestion?.id === msg.id); if (!a) return { ok: false, error: "That suggestion has expired." };
      a.suggestion.state = msg.accept ? "accepted" : "ignored";
      if (msg.accept) { a.state = "acked"; a.acked_by = "supervisor"; setTimeout(() => app.send({ type: "command", text: a.suggestion.command, req: `mock${Date.now()}` }), 30); }
      return { ok: true, id: msg.id };
    }
    if (msg.type === "autonomy") {
      for (const r of msg.rule === "all" ? ["deadline", "charging"] : [msg.rule]) autonomy[r] = msg.level;
      return { ok: true };
    }
    if (msg.type === "digest") {
      const items = [...alerts.values()].filter((a) => a.severity !== "info").slice(-5).map((a) => `${a.title} (${a.state === "resolved" ? "resolved" : a.state === "acked" ? "acknowledged" : "open"})`);
      const k = app.st.snap?.fleet.kpi;
      return { ok: true, text: `While you were away: ${k?.delivered ?? 0} pallets loaded so far, ${items.length} alert${items.length === 1 ? "" : "s"}.`, items };
    }
    return null;
  }
  // From the console or a test: fleetmindApp.mock.inject({ severity, title, detail, entity, suggest: { label, text, accept, command } })
  let inj = 0;
  function inject(base) {
    const now = app.st.snap?.fleet.time || "", k = `inj|${++inj}`;
    upsert(k, { rule: "test", source: "advisor", severity: "warning", entity: { kind: "system", id: "test" }, title: "Test alert", detail: "", ...base }, now, Date.now());
    return alerts.get(k).id;
  }
  app.mock = { decorate, intercept, alerts, autonomy, inject };
  console.info("FleetMind UI mock is on (?mock): alerts, suggestions and the new messages are simulated in the page.");
}
