// Records a tour of the control room as it is, with nothing drawn on top but the pointer.
//   node tools/record_tour.mjs <control room address> <out.mp4> [pictures folder]
// Needs playwright-core, Chrome and ffmpeg. Use a server of its own: the tour starts the warehouse again.
import { chromium } from "playwright-core";
import { spawnSync } from "node:child_process";
import fs from "node:fs"; import os from "node:os"; import path from "node:path";

const [,, url = "http://localhost:8790", out = "tour.mp4", shots = ""] = process.argv;
const W = 1600, H = 900, dir = fs.mkdtempSync(path.join(os.tmpdir(), "fm-tour-")), frames = [], errors = [];
const b = await chromium.launch({ channel: "chrome", headless: true, args: ["--use-angle=d3d11", "--enable-gpu", "--ignore-gpu-blocklist"] });
const c = await b.newContext({ viewport: { width: W, height: H }, colorScheme: "light" }), p = await c.newPage();
p.on("pageerror", (e) => errors.push(String(e))); p.on("console", (m) => m.type() === "error" && errors.push(m.text()));
const wait = (ms) => p.waitForTimeout(ms), send = (m) => p.evaluate((x) => fleetmindApp.send(x), m);
const until = (f, a) => p.waitForFunction(f, a, { timeout: 25000, polling: 100 });
async function pointer() {
  await p.evaluate(() => {
    const d = document.createElement("div"); d.innerHTML = `<svg width="22" height="28" viewBox="0 0 22 28"><path d="M2 2v20l5.2-4.8 3.6 8.4 4-1.7-3.6-8.2H18z" fill="#000" stroke="#fff" stroke-width="1.8"/></svg>`;
    d.style.cssText = "position:fixed;z-index:9999;left:760px;top:560px;pointer-events:none"; document.body.append(d);
    addEventListener("pointermove", (e) => { d.style.left = e.clientX - 2 + "px"; d.style.top = e.clientY - 2 + "px"; }, true);
  });
}
const go = async (s) => { const e = p.locator(s).first(); await e.waitFor({ state: "visible", timeout: 15000 }); const r = await e.boundingBox(); await p.mouse.move(r.x + r.width / 2, r.y + r.height / 2, { steps: 26 }); await wait(160); };
const click = async (s) => { await go(s); await p.mouse.down(); await p.mouse.up(); };
const shot = async (n) => { if (shots) await p.screenshot({ path: path.join(shots, n + ".png") }); };
const say = async (t) => { await click("#chatInput"); await p.keyboard.type(t, { delay: 24 }); await wait(250); await p.keyboard.press("Enter"); };
const start = async (site) => { await p.goto(url); await until(() => window.fleetmindApp?.st?.snap && document.getElementById("connecting").hidden); await send({ type: "control", action: "layout", value: site }); await until((s) => fleetmindApp.st.init.id === s, site); await send({ type: "control", action: "speed", value: 5 }); await wait(2500); await pointer(); };

if (shots) fs.mkdirSync(shots, { recursive: true });
await start("crossdock");
const cdp = await c.newCDPSession(p); let on = true;
cdp.on("Page.screencastFrame", (f) => { cdp.send("Page.screencastFrameAck", { sessionId: f.sessionId }).catch(() => {}); if (!on) return;
  const file = path.join(dir, `${String(frames.length).padStart(6, "0")}.jpg`); fs.writeFileSync(file, Buffer.from(f.data, "base64")); frames.push([file, f.metadata.timestamp]); });
await cdp.send("Page.startScreencast", { format: "jpeg", quality: 92, maxWidth: W, maxHeight: H, everyNthFrame: 1 });

// an order in plain words, and what the agents did with it
await wait(1500); await say("Move 8 pallets from shelf A to Truck 2 with 2 forklifts"); await wait(6500); await shot("1-order");
await say("Load 5 pallets from shelf H onto Truck 3"); await wait(5000);
// something goes wrong and nobody types anything
const id = await p.evaluate(() => fleetmindApp.busyRobot((r) => !r.broken)); await send({ type: "event", kind: "breakdown", robot: id });
await until(() => fleetmindApp.debug.brief().front?.kind === "problem"); await wait(6500); await shot("3-breakdown");
await click('#brief [data-alert-act="ack"]'); await wait(1600);
// the same floor from above, then both
await click('[data-floor="2d"]'); await wait(3200); await shot("4-top-view"); await click('[data-floor="both"]'); await wait(3000); await click('[data-floor="3d"]'); await wait(1200);
// the exact lines
await click("#dock .logsbtn"); await wait(2000); await click("#logFilter"); await p.keyboard.type("planner", { delay: 60 }); await wait(2500); await shot("5-logs"); await p.fill("#logFilter", ""); await click("#dock .logsbtn"); await wait(900);
await click('[data-cam="docks"]'); await wait(4000); await shot("6-docks"); await click('[data-cam="overview"]'); await wait(1800);
// the end of the shift on one page
await p.goto(url + "/handover"); await wait(1500); await pointer(); await p.mouse.move(820, 520, { steps: 12 }); await wait(2500); await shot("7-handover"); await p.mouse.wheel(0, 420); await wait(2500);
// the real site
on = false; await start("footwear"); await send({ type: "command", text: "Move 12 pallets from shelf A to Truck 1 with 6 forklifts" }); await wait(9000); on = true;
await wait(4000); await shot("8-real-site");
// the plans that were tried for a bigger order, and what each solver reported
await say("Move 24 pallets from shelf K to Truck 2 with 6 forklifts"); await wait(4500); await click('#dock [data-dock="solver"]'); await wait(1200); await click('.phead:has([data-tab="solver"]) [data-w="max"]'); await wait(6000); await shot("2-solver");
await p.getByRole("button", { name: "Output", exact: true }).or(p.getByRole("tab", { name: "Output", exact: true })).first().click(); await wait(3500); await shot("2-solver-output"); await click('#dock [data-dock="solver"]'); await wait(1500); await click("#themeBtn"); await wait(4000); await shot("9-dark"); await wait(500);

const end = frames.at(-1)[1]; await cdp.send("Page.stopScreencast"); await b.close();
// real pauses while a page loads are cut to a third of a second
const list = frames.map(([f, t], i) => `file '${f.replaceAll("\\", "/")}'\nduration ${Math.min(i + 1 < frames.length ? frames[i + 1][1] - t : 0.4, frames[i + 1] && frames[i + 1][1] - t > 5 ? 0.33 : 9).toFixed(4)}`).join("\n") + `\nfile '${frames.at(-1)[0].replaceAll("\\", "/")}'\n`;
fs.writeFileSync(path.join(dir, "list.txt"), list);
const r = spawnSync("ffmpeg", ["-y", "-loglevel", "error", "-f", "concat", "-safe", "0", "-i", path.join(dir, "list.txt"), "-vf", "fps=30,format=yuv420p", "-c:v", "libx264", "-crf", "21", "-preset", "slow", "-movflags", "+faststart", out], { encoding: "utf8" });
fs.rmSync(dir, { recursive: true }); console.log(r.status === 0 ? `${out}: ${frames.length} frames` : r.stderr, errors.length ? errors : "no page errors"); process.exit(r.status || (errors.length ? 1 : 0));
