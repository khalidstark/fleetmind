// Cloudflare front door for the FleetMind control room.
// Every request, including the /ws WebSocket, goes to ONE container, so everyone who opens the
// link watches and commands the same warehouse. The container sleeps after 15 minutes without
// traffic and starts again (about 20-40 s) on the next visit.
import { DurableObject } from "cloudflare:workers";

interface Env {
  FLEETMIND: DurableObjectNamespace<FleetMindContainer>;
  FLEETMIND_LAYOUT?: string;
  MODEL_API_KEY?: string;
  ANTHROPIC_API_KEY?: string;
}

const PORT = 8080;
const IDLE_MS = 15 * 60 * 1000;

export class FleetMindContainer extends DurableObject<Env> {
  private starting: Promise<void> | undefined;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    const c = ctx.container!;
    if (c.running) void ctx.blockConcurrencyWhile(() => c.setInactivityTimeout(IDLE_MS));
  }

  async fetch(request: Request): Promise<Response> {
    try {
      this.starting ??= this.startAndWait().finally(() => (this.starting = undefined));
      await this.starting;
    } catch (e) {
      console.error("container did not start", e);
      return new Response(WAKING_PAGE, { status: 503, headers: { "content-type": "text/html; charset=utf-8", "retry-after": "10" } });
    }
    const url = new URL(request.url);
    url.protocol = "http:";
    url.host = "container";
    const forwarded = new Request(url, request);
    forwarded.headers.delete("host");
    return this.ctx.container!.getTcpPort(PORT).fetch(forwarded);
  }

  private async startAndWait(): Promise<void> {
    const c = this.ctx.container!;
    if (!c.running) {
      const env: Record<string, string> = { FLEETMIND_LAYOUT: this.env.FLEETMIND_LAYOUT || "footwear" };
      if (this.env.MODEL_API_KEY) env.MODEL_API_KEY = this.env.MODEL_API_KEY;
      if (this.env.ANTHROPIC_API_KEY) env.ANTHROPIC_API_KEY = this.env.ANTHROPIC_API_KEY;
      // Internet access is for the language model API; without a key FleetMind uses its rule parser.
      c.start({ image: c.images.base, instance: "standard-1", enableInternet: true, env });
    }
    await c.setInactivityTimeout(IDLE_MS);
    const port = c.getTcpPort(PORT);
    let last: unknown;
    for (let i = 0; i < 300; i++) {  // up to ~2 minutes for a cold start
      try {
        const r = await port.fetch("http://container/api/state", { signal: AbortSignal.timeout(2000) });
        await r.body?.cancel();
        if (r.ok) return;
        last = new Error(`status ${r.status}`);
      } catch (e) {
        last = e;
      }
      await scheduler.wait(400);
    }
    throw new Error("FleetMind did not become ready", { cause: last });
  }
}

const WAKING_PAGE = `<!doctype html><meta charset="utf-8"><meta http-equiv="refresh" content="8">
<title>FleetMind is waking up</title>
<body style="margin:0;height:100vh;display:grid;place-items:center;background:#111418;color:#fff;font:18px system-ui">
<div style="text-align:center"><b style="font-size:28px">FleetMind is waking up…</b><p>The warehouse starts in a few seconds. This page reloads by itself.</p></div>`;

export default {
  fetch(request: Request, env: Env): Promise<Response> {
    return env.FLEETMIND.getByName("control-room").fetch(request);
  },
} satisfies ExportedHandler<Env>;
