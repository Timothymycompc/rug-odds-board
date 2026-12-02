// Solana JSON-RPC for Rug Odds, on devnet (where its markets live), paced well under the free public limits.
// Rug Odds' own copy of research's client (2026-12-01): it doesn't use research's code.
//
// Limits (solana.com/docs/references/clusters, read 2026-11-28; devnet's public endpoint has the same ones):
//   100 requests per 10 s per IP, 40 per 10 s for one RPC method, 40 connections.
// Rug Odds uses 40% of each: 40 per 10 s in all, 16 per 10 s of any one method, 4 open at once.
// A 429 waits what the server asks (Retry-After) or a growing pause, then tries again, at most 4 times.
// A run on Rug Odds' own paid devnet key (--paid, lib/paidkey.mjs) uses 40% of that plan's rate instead.
// Every run also has a call limit: at the limit, calls stop with kind "budget" and the step that hit it keeps what it
// read and says it was cut short. With a paid key, error text never carries the key.
// Sending a signed transaction again after a dropped connection is safe: the chain takes one signature once.
import { scrub } from "./scrub.mjs";

export const PUBLIC_RPC = "https://api.devnet.solana.com";
export const CLUSTER = "devnet";
export const PACE = {
  windowMs: 10_000,
  perWindow: 40,
  perMethod: 16,
  maxInFlight: 4,
  source: "solana.com/docs/references/clusters (read 2026-11-28): 100 per 10 s per IP, 40 per 10 s per method, 40 connections. Rug Odds uses 40% of each.",
};
export const MAX_RETRIES = 4;

export const realClock = {
  now: () => Date.now(),
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
};

// Waits its turn so that no window ever holds more than the pace allows.
export class Pacer {
  constructor(pace = PACE, clock = realClock) {
    this.pace = { ...pace };
    this.clock = clock;
    this.started = []; // [time, method]
    this.inFlight = 0;
    this.pausedUntil = 0;
    this.line = Promise.resolve();
  }
  countIn(method, now) {
    const from = now - this.pace.windowMs;
    this.started = this.started.filter(([t]) => t > from);
    return { all: this.started.length, method: this.started.filter(([, m]) => m === method).length };
  }
  // Resolves when a request of this method may start; the caller must call release() when it ends.
  take(method) {
    const turn = this.line.then(async () => {
      for (;;) {
        const now = this.clock.now();
        if (now < this.pausedUntil) { await this.clock.sleep(this.pausedUntil - now); continue; }
        const c = this.countIn(method, now);
        if (c.all < this.pace.perWindow && c.method < this.pace.perMethod && this.inFlight < this.pace.maxInFlight) {
          this.started.push([now, method]);
          this.inFlight++;
          return;
        }
        if (this.inFlight >= this.pace.maxInFlight) { await this.clock.sleep(25); continue; }
        const oldest = this.started.filter(([, m]) => c.method >= this.pace.perMethod ? m === method : true)[0];
        await this.clock.sleep(Math.max(5, oldest[0] + this.pace.windowMs - now + 1));
      }
    });
    this.line = turn.catch(() => {});
    return turn;
  }
  release() { this.inFlight = Math.max(0, this.inFlight - 1); }
  pause(ms) { this.pausedUntil = Math.max(this.pausedUntil, this.clock.now() + ms); }
}

// How long a 429 asks us to wait.
export function waitFor429(headers, attempt) {
  const ra = headers?.get?.("retry-after");
  if (ra) {
    const s = Number(ra);
    if (Number.isFinite(s)) return Math.min(60_000, Math.max(1000, s * 1000));
    const d = Date.parse(ra);
    if (Number.isFinite(d)) return Math.min(60_000, Math.max(1000, d - Date.now()));
  }
  return Math.min(30_000, 2000 * 2 ** attempt);
}

export class RpcError extends Error {
  constructor(message, kind) { super(message); this.kind = kind; }
}

// rpc.call(method, params) -> result. onEvent gets { type: "sent" | "limited" | "failed", ... } for live progress.
export function createRpc({ url = PUBLIC_RPC, pace = PACE, fetchImpl = globalThis.fetch, clock = realClock, onEvent: emit = () => {}, timeoutMs = 45_000, maxCalls = Infinity, secret = false } = {}) {
  const pacer = new Pacer(pace, clock);
  const clean = (t) => (secret ? scrub(t, url) : String(t));
  // RUG_ODDS_NO_NETWORK=1 (rugodds test sets it): the real network is never used, so an offline test can't reach out
  // even by mistake. A test's own fake fetch still works.
  const noNetwork = globalThis.process?.env?.RUG_ODDS_NO_NETWORK === "1" && fetchImpl === globalThis.fetch;
  const onEvent = (e) => emit(e.reason ? { ...e, reason: clean(e.reason) } : e);
  let id = 0;
  let calls = 0;
  async function call(method, params = []) {
    for (let attempt = 0; ; attempt++) {
      if (noNetwork) throw new RpcError(`${method}: this run has no network (RUG_ODDS_NO_NETWORK=1), so nothing was sent`, "offline");
      if (calls >= maxCalls) throw new RpcError(`${method}: the run reached its limit of ${maxCalls.toLocaleString("en-US")} calls`, "budget");
      await pacer.take(method);
      calls++;
      let res;
      try {
        onEvent({ type: "sent", method });
        res = await fetchImpl(url, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }),
          signal: AbortSignal.timeout(method === "getBlock" ? Math.max(timeoutMs, 90_000) : timeoutMs),
        });
      } catch (e) {
        pacer.release();
        onEvent({ type: "failed", method, reason: String(e?.message ?? e) });
        if (attempt < 1) { await clock.sleep(3000); continue; } // one quiet retry for a dropped connection
        throw new RpcError(clean(`${method} couldn't reach the RPC (${String(e?.message ?? e)})`), "offline");
      }
      pacer.release();
      if (res.status === 429) {
        const waitMs = waitFor429(res.headers, attempt);
        onEvent({ type: "limited", method, waitMs, attempt: attempt + 1 });
        if (attempt >= MAX_RETRIES - 1) throw new RpcError(`${method}: the RPC kept saying slow down (429) after ${MAX_RETRIES} tries`, "busy");
        pacer.pause(waitMs);
        continue;
      }
      if (!res.ok) {
        onEvent({ type: "failed", method, reason: `HTTP ${res.status}` });
        throw new RpcError(`${method} answered HTTP ${res.status}`, "http");
      }
      const body = await res.json();
      if (body.error) {
        const err = new RpcError(clean(`${method}: ${body.error.message ?? JSON.stringify(body.error)}`), "rpc");
        err.code = body.error.code;
        if (body.error.data?.logs) err.data = { logs: body.error.data.logs.map((l) => clean(l)), err: body.error.data.err ?? null };
        throw err;
      }
      return body.result;
    }
  }
  return { call, pacer, get calls() { return calls; }, left: () => maxCalls - calls, maxCalls, url };
}

export const hostOf = (url) => { try { return new URL(url).host; } catch { return "unknown"; } };
