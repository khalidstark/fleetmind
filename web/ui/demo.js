// The guided demo: six captioned steps on two warehouses.
import { app } from "./core.js";
import { $, esc, sleep } from "./util.js";

function caption(step, text) {
  const c = $("caption");
  if (!text) { c.hidden = true; return; }
  c.hidden = false; c.innerHTML = `<small>Guided demo, step ${step} of 6. </small>${esc(text)}`;
}
async function until(pred, maxMs) {
  const t0 = Date.now();
  while (Date.now() - t0 < maxMs) { if (app.st.snap && pred(app.st.snap)) return true; await sleep(150); }
  return false;
}
function setLabel(on) {
  for (const id of ["demoBtn", "demoMenuBtn"]) $(id).textContent = on ? "Stop demo" : "Play guided demo";
  $("demoBtn").classList.toggle("on", on);
}
export function stopDemo() {
  if (app.st.demo) app.st.demo.cancelled = true;
  if (app.st.demo) app.send({ type: "control", action: "speed", value: 1 });
  app.st.demo = null; caption(0, ""); setLabel(false);
}
export async function runDemo() {
  const me = { cancelled: false }; app.st.demo = me;
  if ($("uses").open) $("uses").close();
  const alive = () => !me.cancelled;
  const pause = async (ms) => { await sleep(ms); return alive(); };
  setLabel(true);
  app.emit("show-map");
  app.send({ type: "control", action: "layout", value: "crossdock" });
  await until((s) => s.fleet.tick < 3 && app.st.init && app.st.init.id === "crossdock", 4000);
  app.send({ type: "control", action: "speed", value: 7 });      // the demo is timed for this; real time would take minutes
  caption(1, "The supervisor types two orders in plain English. No routing software, no engineer.");
  if (!(await pause(2000))) return;
  app.say("Move 8 pallets from shelf A to Truck 2 with 2 forklifts");
  if (!(await pause(2400))) return;
  app.say("Load 5 pallets from shelf H onto Truck 3");
  await until((s) => s.fleet.kpi.delivered >= 1, 25000);
  if (!alive()) return;
  caption(2, "Plans change: Truck 2's driver is stuck in traffic. One sentence re-plans the whole fleet.");
  if (!(await pause(1800))) return;
  app.say("Truck 2 is late, prioritize Truck 3");
  if (!(await pause(7000))) return;
  caption(3, "Someone leaves a pallet in an aisle. Nobody tells FleetMind. Watch a forklift find it and the plan change.");
  if (!(await pause(1200))) return;
  app.send({ type: "event", kind: "block_route" });
  const before = app.st.snap.fleet.known_obstacles.length;
  await until((s) => s.fleet.known_obstacles.length > before, 20000);
  if (!(await pause(6000))) return;
  caption(4, "A forklift breaks down mid-shift. Its pallets are shared out and the others drive around it.");
  if (!(await pause(1200))) return;
  const victim = app.busyRobot((r) => !r.broken && !r.load) || app.busyRobot((r) => !r.broken);
  if (victim) app.send({ type: "event", kind: "breakdown", robot: victim });
  if (!(await pause(8000))) return;
  caption(5, "The supervisor can simply ask.");
  if (!(await pause(800))) return;
  app.say("When will Truck 3 be ready?");
  if (!(await pause(8000))) return;
  caption(6, "A completely different warehouse: only the map file changes. Same agents, no code changes.");
  if (!(await pause(2200))) return;
  app.send({ type: "control", action: "layout", value: "megahub" });
  await until(() => app.st.init && app.st.init.id === "megahub", 4000);
  if (!(await pause(1500))) return;
  for (const c of app.st.init.scenario.commands.slice(0, 3)) { app.say(c); if (!(await pause(1600))) return; }
  if (!(await pause(9000))) return;
  app.say(app.st.init.scenario.commands[3]);
  if (!(await pause(5000))) return;
  app.send({ type: "event", kind: "block_route" });
  if (!(await pause(14000))) return;
  if (alive()) { stopDemo(); $("uses").showModal(); }
}
const toggle = () => (app.st.demo ? stopDemo() : runDemo());
$("demoBtn").addEventListener("click", toggle);
$("demoMenuBtn").addEventListener("click", toggle);
