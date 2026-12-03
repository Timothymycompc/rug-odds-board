// PREDICT's devnet faucet: free mUSDC (the hackathon's devnet play dollar) for any wallet, so a visitor to the board, a
// judge or this phone can take a side with nothing but a devnet wallet. One POST with the wallet's address; it gives at
// most once an hour per address (its own limit, as the hackathon's projects describe it). It sends mUSDC only, no SOL:
// a new wallet on the phone got 1,000 mUSDC and 0 SOL from it (2026-12-02).
// Nothing is signed and no key is sent. What arrived is read from the chain afterwards, not taken from the answer.
// The same file runs on the phone (rugodds faucet) and in a visitor's browser (the board's "Get play money" button).
export const FAUCET = { url: "https://pm-amm-devnet.vercel.app/api/faucet", host: "pm-amm-devnet.vercel.app", name: "PREDICT's devnet faucet", everyMs: 3_600_000 };

// -> { ok: true, status } or { ok: false, kind, status?, why, retryAfterS? }
//   kind: "busy" (asked too often), "refused" (said no), "offline" (this run has no network), "network" (no answer;
//   in a browser this is also how a faucet that doesn't take calls from other sites shows up).
export async function askFaucet({ address, fetchImpl = globalThis.fetch, timeoutMs = 30_000 } = {}) {
  if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(String(address))) return { ok: false, kind: "refused", why: "that isn't a Solana address" };
  if (globalThis.process?.env?.RUG_ODDS_NO_NETWORK === "1" && fetchImpl === globalThis.fetch) return { ok: false, kind: "offline", why: "this run has no network (RUG_ODDS_NO_NETWORK=1), so nothing was sent" };
  const ctl = typeof AbortController === "function" ? new AbortController() : null;
  const timer = ctl ? setTimeout(() => ctl.abort(), timeoutMs) : null;
  let res;
  try {
    res = await fetchImpl(FAUCET.url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ wallet: address }), signal: ctl?.signal });
  } catch (e) {
    return { ok: false, kind: "network", why: e?.name === "AbortError" ? `no answer in ${Math.round(timeoutMs / 1000)} s` : "it didn't answer" };
  } finally { if (timer) clearTimeout(timer); }
  if (res.ok) return { ok: true, status: res.status };
  const retry = Number(res.headers?.get?.("retry-after"));
  const retryAfterS = Number.isFinite(retry) && retry > 0 ? Math.round(retry) : null;
  if (res.status === 429) return { ok: false, kind: "busy", status: 429, retryAfterS, why: `it gives once an hour per wallet${retryAfterS ? `; try again in about ${Math.ceil(retryAfterS / 60)} min` : ""}` };
  return { ok: false, kind: "refused", status: res.status, why: `it answered ${res.status}` };
}

// Whether the faucet answers a page on another site at all, without asking it for anything: one POST with no wallet in
// it, which can't give anything to anyone. The board's page check (#check) runs it twice, once as the board's own JSON
// request (which a browser first clears with the faucet, a "preflight") and once as plain text (which needs no
// preflight), so a visitor or a judge can see which way, if either, reaches it from their browser.
// -> { answered: true, status, said } or { answered: false, why }
export async function probeFaucet({ fetchImpl = globalThis.fetch, plainText = false, timeoutMs = 15_000 } = {}) {
  const ctl = typeof AbortController === "function" ? new AbortController() : null;
  const timer = ctl ? setTimeout(() => ctl.abort(), timeoutMs) : null;
  try {
    const res = await fetchImpl(FAUCET.url, { method: "POST", headers: { "content-type": plainText ? "text/plain;charset=UTF-8" : "application/json" }, body: JSON.stringify({ wallet: "" }), signal: ctl?.signal });
    let said = "";
    try { said = String(await res.text()).replace(/\s+/g, " ").trim().slice(0, 140); } catch {}
    return { answered: true, status: res.status, said };
  } catch (e) {
    return { answered: false, why: e?.name === "AbortError" ? `no answer in ${Math.round(timeoutMs / 1000)} s` : "the browser got no answer it may read" };
  } finally { if (timer) clearTimeout(timer); }
}

// When this wallet may ask again, from the last time it asked (ISO), or null when it may ask now.
export function nextAsk(lastIso, now = new Date()) {
  const last = Date.parse(lastIso ?? "");
  if (!Number.isFinite(last)) return null;
  const next = last + FAUCET.everyMs;
  return next > now.getTime() ? new Date(next) : null;
}

// Devnet SOL, for fees and the rent the chain keeps with each new account. Devnet's public RPC stopped giving it away on
// 2026-11-03: requestAirdrop answers HTTP 410, "The RPC faucet is closed on this cluster" (solana.com cookbook,
// "Airdrops and faucets", read 2026-12-02). So it now comes from a person: another devnet wallet, or the Solana
// Foundation's web faucet, which has its own human check.
export const SOL_FAUCET = { url: "https://faucet.solana.com/", host: "faucet.solana.com", closedSince: "2026-11-03" };
export const solHow = (address) => `send devnet SOL to ${address} from another devnet wallet, or get it free at ${SOL_FAUCET.host} (devnet's own airdrop closed on Nov 3, 2026)`;
// Whether an airdrop's error is devnet saying its RPC faucet is closed (as opposed to busy or out of reach).
export const airdropClosed = (e) => /\b410\b|faucet is closed/i.test(String(e?.message ?? e));
