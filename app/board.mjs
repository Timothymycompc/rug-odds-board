// The board's live layer: today's odds read from devnet, and a trade panel on each market that a visitor can use with
// their own devnet wallet. The page reads fine without it (the numbers the phone published); this adds what's live.
// It runs the same trade plan as `rugodds trade` on the phone (lib/tradeplan.mjs): the same checks, the same dry run on
// the chain first, the same 1% price limit. It talks only to Solana devnet and PREDICT's devnet faucet, holds no key,
// and sends nothing a visitor didn't approve in their own wallet. Devnet SOL for fees is a link to faucet.solana.com,
// which the visitor opens themselves (devnet's own airdrop has been closed since Nov 3, 2026).
//
// Signal that comes and goes (a phone between towers, a café's Wi-Fi sign-in page) is waited out for a few minutes
// with a notice at the top, and a trade or collect whose answer it took is written down in this browser first, then
// looked up on devnet before the next one, so a dropped answer never turns into a second trade.
import { createRpc } from "../lib/rpc.mjs";
import { createChain } from "../lib/chain.mjs";
import * as pm from "../lib/pmamm.mjs";
import * as tp from "../lib/tradeplan.mjs";
import { checkSigned, unsignedWire } from "../lib/walletsign.mjs";
import { askFaucet, nextAsk, probeFaucet, FAUCET, SOL_FAUCET } from "../lib/faucet.mjs";
import { watchWallets, walletLook, connect, disconnect, signWire, walletWhy, openInWallet, onAccountChange } from "./wallets.mjs";

const DATA = JSON.parse(document.getElementById("rug-odds-data")?.textContent || "{}");
const MUSDC = pm.DEVNET_MUSDC;
const OFFLINE_WAIT_MS = 3 * 60_000; // a visitor is waiting at the screen: a few minutes, then say so
const rpc = createRpc({ fetchImpl: (u, i) => fetch(u, i), maxCalls: 5000, offlineWaitMs: OFFLINE_WAIT_MS, onEvent: (e) => { if (e.type === "offline") netNote(false); else if (e.type === "online") netNote(true); } });
const chain = createChain(rpc);
const explorer = (kind, id) => `https://explorer.solana.com/${kind}/${id}?cluster=devnet`;
const short = (a) => (a ? `${a.slice(0, 4)}…${a.slice(-4)}` : "");
const pct = (p, d = 1) => (p == null || !Number.isFinite(p) ? "?" : `${(p * 100).toFixed(d)}%`);
const cents = (p) => (p == null || !Number.isFinite(p) ? "?" : `${Math.round(p * 100)}¢`);
const num = (v, d = 2) => Number(v).toLocaleString("en-US", { maximumFractionDigits: d });
// Messages from the shared files can end with a step for the phone ("(rugodds airdrop)"); a visitor gets the words alone.
const plain = (s) => String(s ?? "").replace(/\s*\((?:see |with )?rugodds [^)]*\)/g, "").replace(/[;.]?\s*(?:collect with|get free devnet sol with|run):?\s*rugodds\b.*$/i, "").trim();
const store = { get: (k) => { try { return localStorage.getItem(k); } catch { return null; } }, set: (k, v) => { try { v == null ? localStorage.removeItem(k) : localStorage.setItem(k, v); } catch {} } };

// ---- tiny DOM helpers (text only: nothing from the chain is ever read as HTML) ----------------------------------------
function h(tag, attrs = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs ?? {})) {
    if (v == null || v === false) continue;
    if (k === "class") el.className = v;
    else if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
    else el.setAttribute(k, v === true ? "" : String(v));
  }
  for (const c of kids.flat(Infinity)) if (c != null && c !== false) el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  return el;
}
const link = (href, text) => h("a", { href, target: "_blank", rel: "noopener noreferrer" }, text);
const fill = (el, ...kids) => { el.replaceChildren(...kids.flat(Infinity).filter((k) => k != null && k !== false)); return el; };

// ---- state ------------------------------------------------------------------------------------------------------
const state = { wallets: [], wallet: null, account: null, owner: null, sol: null, money: null, markets: new Map(), devnet: null };
const listeners = new Set();
const changed = () => { for (const f of listeners) try { f(); } catch (e) { console.error(e); } };

// ---- live prices ------------------------------------------------------------------------------------------------
async function readLive(m) {
  try {
    const acc = await chain.account(m.address);
    if (!acc) { m.live = { missing: true }; return; }
    const mk = pm.decodeMarket(acc.data);
    m.live = { market: mk, price: m.k ? pm.priceNow(mk, m.k) : null, at: Date.now(), resolved: mk.resolved, won: mk.resolved ? (mk.winningSide === pm.SIDE.yes ? "yes" : "no") : null };
  } catch (e) { m.live = { ...(m.live ?? {}), error: String(e.message ?? e) }; }
}
async function readAll() {
  await Promise.all([...state.markets.values()].map(readLive));
  for (const m of state.markets.values()) paintLive(m);
  changed();
}
function paintLive(m) {
  const card = document.getElementById(`m-${m.address}`);
  if (!card || !m.live) return;
  const now = card.querySelector("[data-live=price]");
  if (now && m.live.price != null) {
    fill(now, pct(m.live.price), " ", h("small", { class: "live" }, "live"));
    const k = now.closest("div")?.previousElementSibling; if (k && m.status === "open") k.textContent = "Market odds now";
  }
  const big = card.querySelector("[data-live=big]");
  if (big && m.live.price != null && m.status === "open") { big.textContent = pct(m.live.price, 0); const tag = card.querySelector("[data-live=tag]"); if (tag) tag.hidden = false; }
  const meter = card.querySelector(".meter");
  if (meter && m.live.price != null) { meter.style.setProperty("--p", (m.live.price * 100).toFixed(1)); meter.setAttribute("aria-valuenow", (m.live.price * 100).toFixed(0)); const lab = meter.querySelector("[data-yes]"); if (lab) lab.textContent = `YES ${pct(m.live.price, 0)}`; const nl = meter.querySelector("[data-no]"); if (nl) nl.textContent = `NO ${pct(1 - m.live.price, 0)}`; }
}

// ---- signal -----------------------------------------------------------------------------------------------------------
// One line under the top bar while devnet can't be reached: what's happening, and that nothing is lost.
const netEl = (() => { const w = document.querySelector(".wbar"); if (!w) return null; const el = h("div", { class: "netnote", role: "status", "aria-live": "polite", hidden: true }); w.append(el); return el; })();
function netNote(up) {
  if (!netEl) return;
  clearTimeout(netNote.timer);
  if (!up) { netEl.className = "netnote down"; netEl.hidden = false; fill(netEl, h("b", {}, "No connection. "), "Trying again by itself; nothing you did is lost."); return; }
  if (netEl.hidden) return;
  netEl.className = "netnote up"; fill(netEl, h("b", {}, "Back online. "), "Carrying on.");
  netNote.timer = setTimeout(() => { netEl.hidden = true; }, 3000);
}
const offline = () => rpc.outage.down || navigator.onLine === false;

// ---- a trade the signal cut off -------------------------------------------------------------------------------------
// Written down in this browser just before it leaves (chain.send's beforeSend), and cleared once devnet answers. One
// still written down is looked up on devnet before the next trade or collect, so a lost answer is never a second trade.
const pendingKey = (owner) => `rugodds.pending.${owner}`;
const readPending = (owner) => { try { return JSON.parse(store.get(pendingKey(owner)) ?? "null"); } catch { return null; } };
const notePending = (x) => async ({ signature, lastValidBlockHeight }) => store.set(pendingKey(state.owner), JSON.stringify({ ...x, signature, lastValid: lastValidBlockHeight, at: Date.now() }));
const clearPending = (owner, signature = null) => { const p = readPending(owner); if (p && (!signature || p.signature === signature)) store.set(pendingKey(owner), null); };
// -> null when nothing is written down, else { outcome: "landed" | "failed" | "dropped", p }. Throws while devnet can't be
// reached, and the note stays for the next look.
async function settleLastTrade(owner = state.owner) {
  const p = owner ? readPending(owner) : null;
  if (!p?.signature) return null;
  let outcome;
  const seen = await chain.status(p.signature, true);
  if (seen.state === "landed") outcome = "landed";
  else if (seen.state === "failed") outcome = "failed";
  else {
    try { await chain.confirm(p.signature, p.lastValid ?? 0); outcome = "landed"; }
    catch (e) { if (e.kind === "failed") outcome = "failed"; else if (e.kind === "expired") outcome = "dropped"; else throw e; }
  }
  clearPending(owner, p.signature);
  return { outcome, p };
}
const what = (p) => (p.kind === "claim" ? `collect in ${p.title}` : `trade (${String(p.side).toUpperCase()} for ${num(p.paid)} mUSDC in ${p.title})`);
const lastSaid = ({ outcome, p }) => (outcome === "landed" ? `Your last ${what(p)} went through after all, though the signal took its answer.` : `Your last ${what(p)} didn't go through, so nothing changed.`);
// Looks up a trade the signal cut off, says what became of it, and refreshes what it changed.
async function checkLastTrade() {
  try {
    const r = await settleLastTrade();
    if (!r) return null;
    toastBar(lastSaid(r));
    await refreshWallet();
    for (const m of state.markets.values()) if (m.address === r.p.market) { await readLive(m); paintLive(m); }
    changed();
    return r;
  } catch { return null; } // still no signal: it stays written down
}

// ---- the wallet bar -----------------------------------------------------------------------------------------------
const bar = document.getElementById("walletbar");
const help = document.getElementById("wallethelp");
async function refreshWallet() {
  if (!state.owner) return;
  try {
    const [sol, money] = await Promise.all([chain.sol(state.owner), chain.tokens(state.owner, MUSDC)]);
    state.sol = sol; state.money = tp.fromRaw(money.raw);
  } catch (e) { state.walletError = String(e.message ?? e); }
  paintBar(); changed();
}
async function useWallet(w, { silent = false } = {}) {
  try {
    const account = await (silent ? w.features["standard:connect"].connect({ silent: true }).then((r) => r?.accounts?.[0] ?? null) : connect(w));
    if (!account) return;
    state.wallet = w; state.account = account; state.owner = account.address;
    store.set("rugodds.wallet", w.name);
    onAccountChange(w, (a) => { state.account = a; state.owner = a?.address ?? null; state.sol = state.money = null; paintBar(); changed(); refreshWallet(); });
    paintBar(); changed();
    if (state.devnet == null) { try { await chain.isDevnet(); state.devnet = true; } catch (e) { state.devnet = false; state.walletError = String(e.message ?? e); } }
    await refreshWallet();
    checkLastTrade();
  } catch (e) { if (!silent) toastBar(`Couldn't connect: ${walletWhy(e)}.`); }
}
async function leave() {
  if (state.wallet) await disconnect(state.wallet);
  Object.assign(state, { wallet: null, account: null, owner: null, sol: null, money: null });
  store.set("rugodds.wallet", null);
  paintBar(); changed();
}
function toastBar(...what) {
  const t = bar.querySelector(".toast") ?? bar.appendChild(h("div", { class: "toast", role: "status" }));
  fill(t, ...what);
  clearTimeout(toastBar.timer); toastBar.timer = setTimeout(() => t.remove(), 9000);
}
const solLink = (text = "Get devnet SOL") => h("a", { href: SOL_FAUCET.url, target: "_blank", rel: "noopener noreferrer", class: "btn primary getsol" }, text);
function chooser() {
  if (!state.wallets.length) { showHelp(true); return; }
  if (state.wallets.length === 1) { useWallet(state.wallets[0]); return; }
  const menu = h("div", { class: "menu", role: "menu" }, state.wallets.map((w) => { const l = walletLook(w); return h("button", { type: "button", role: "menuitem", onclick: () => { menu.remove(); useWallet(w); } }, l.icon ? h("img", { src: l.icon, alt: "", width: 20, height: 20 }) : null, l.name); }));
  bar.querySelector(".menu")?.remove();
  bar.append(menu);
  setTimeout(() => document.addEventListener("click", function off(e) { if (!menu.contains(e.target)) { menu.remove(); document.removeEventListener("click", off); } }), 0);
}
function showHelp(open) {
  if (!help) return;
  help.hidden = !open;
  if (open) help.scrollIntoView({ behavior: "smooth", block: "nearest" });
}
function paintBar() {
  if (!bar) return;
  const keep = bar.querySelector(".toast");
  bar.querySelector(".menu")?.remove();
  if (!state.owner) {
    fill(bar, h("span", { class: "who muted ph-hide" }, state.wallets.length ? "Trade with play money from your own wallet" : "No Solana wallet found in this browser"),
      h("button", { type: "button", class: "btn primary", onclick: chooser }, state.wallets.length ? "Connect wallet" : "How to connect"));
  } else {
    const look = walletLook(state.wallet);
    const lowSol = state.sol != null && state.sol < tp.MIN_SOL_TRADE;
    const low = (state.money != null && state.money < 1) && !lowSol;
    // On a phone the bar keeps to one line: the balance, play money when it's needed, and a menu for the rest.
    fill(bar,
      h("span", { class: "who" }, look.icon ? h("img", { src: look.icon, alt: "", width: 18, height: 18 }) : null, h("b", { class: "ph-hide" }, short(state.owner)),
        h("span", { class: "bal" }, state.money == null ? "…" : `${num(state.money)} mUSDC`), h("span", { class: "bal muted ph-hide" }, state.sol == null ? "" : `${num(state.sol, 3)} SOL`)),
      h("span", { class: "acts" },
        lowSol ? solLink() : null,
        h("button", { type: "button", class: `btn getmoney ${low ? "primary" : "ph-hide"}`, onclick: getMoney }, "Get play money"),
        h("button", { type: "button", class: "btn quiet ph-hide", onclick: leave }, "Disconnect"),
        h("button", { type: "button", class: "btn quiet more ph-only", "aria-label": "Wallet", "aria-haspopup": "menu", onclick: walletMenu }, "•••")));
    if (state.devnet === false) bar.append(h("div", { class: "toast bad" }, "This page couldn't confirm it's talking to devnet, so trading is off."));
  }
  if (keep) bar.append(keep);
}
// The phone's wallet menu: which wallet, its SOL for fees, play money and disconnect.
function walletMenu() {
  if (bar.querySelector(".menu")) { bar.querySelector(".menu").remove(); return; }
  const menu = h("div", { class: "menu", role: "menu" },
    h("div", { class: "mhead" }, h("b", {}, short(state.owner)), h("span", { class: "muted" }, ` · ${state.sol == null ? "?" : num(state.sol, 3)} SOL for fees`)),
    h("button", { type: "button", role: "menuitem", onclick: () => { menu.remove(); getMoney(); } }, "Get play money"),
    h("button", { type: "button", role: "menuitem", onclick: () => { menu.remove(); window.open(SOL_FAUCET.url, "_blank", "noopener"); } }, "Get devnet SOL for fees"),
    h("button", { type: "button", role: "menuitem", onclick: () => { menu.remove(); leave(); } }, "Disconnect"));
  bar.append(menu);
  setTimeout(() => document.addEventListener("click", function off(e) { if (!menu.contains(e.target)) { menu.remove(); document.removeEventListener("click", off); } }), 0);
}

// ---- play money -----------------------------------------------------------------------------------------------------
async function getMoney() {
  if (!state.owner) return chooser();
  const btn = bar.querySelector(".getmoney");
  if (btn) { btn.disabled = true; btn.textContent = "Asking…"; btn.classList.remove("ph-hide"); }
  const before = state.money ?? 0;
  const r = await askFaucet({ address: state.owner, fetchImpl: (u, i) => fetch(u, i) });
  const lastKey = `rugodds.faucet.${state.owner}`;
  if (r.ok) {
    store.set(lastKey, new Date().toISOString());
    toastBar("PREDICT's faucet said yes. Waiting for it to arrive…");
    for (let i = 0; i < 12; i++) { await new Promise((res) => setTimeout(res, 2500)); await refreshWallet(); if ((state.money ?? 0) > before) break; }
    const arrived = (state.money ?? 0) > before;
    if ((state.sol ?? 0) < tp.MIN_SOL_TRADE) toastBar(arrived ? `${num(state.money - before)} mUSDC arrived. ` : "Asked; the mUSDC can take a minute. ", `Trading also needs about ${tp.MIN_SOL_TRADE} devnet SOL for fees, which PREDICT's faucet doesn't give: `, link(SOL_FAUCET.url, `get some free at ${SOL_FAUCET.host}`), ".");
    else toastBar(arrived ? `${num(state.money - before)} mUSDC arrived. Pick a side on any market below.` : "Asked, but nothing has arrived yet. It can take a minute; the balance above updates by itself.");
  } else {
    const sol = (state.sol ?? 0) < tp.MIN_SOL_TRADE ? ` Your wallet also needs about ${tp.MIN_SOL_TRADE} devnet SOL for fees: ${SOL_FAUCET.host} gives it free.` : "";
    // When to try again: the faucet's own answer if the browser may read it, else an hour after this wallet last got some here.
    const next = r.retryAfterS ? new Date(Date.now() + r.retryAfterS * 1000) : nextAsk(store.get(lastKey), new Date());
    const at = next ? next.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }) : null;
    const why = r.kind === "busy" ? `Not yet: PREDICT's faucet gives play money once an hour per wallet${at ? `. Try again after ${at}` : ""}.`
      : r.kind === "network" ? "PREDICT's faucet didn't answer this page. Try again in a minute." : `PREDICT's faucet said no this time (it answered ${r.status ?? "nothing"}).`;
    toastBar(`${why}${sol}`);
  }
  paintBar();
}

// What a failed trade or collect says. The signal taking the answer is not a failure: it may have gone through, and the
// page looks it up before the next one. No signal before anything was sent means nothing happened.
function lostSaid(e, word, nothing) {
  if (e?.kind === "unknown") return [`The signal went before devnet answered, so this page can't tell yet whether your ${word} went through. It checks devnet before you ${word} again, so nothing happens twice.`, "bad"];
  if (e?.signature) clearPending(state.owner, e.signature); // devnet answered: refused, failed or too late
  if (e?.kind === "offline") return [`${nothing}: there's no connection right now. Try again once you're back online.`, "bad"];
  return [`${nothing}: ${plain(e instanceof tp.TradeStop ? e.message : walletWhy(e))}.`, "bad"];
}

// ---- a trade panel ----------------------------------------------------------------------------------------------------
function panelFor(m, root) {
  // No side is picked until the visitor taps YES or NO; the tap opens the amount and the quote under the two buttons.
  const ui = { side: null, amount: 25, quote: null, quoting: 0, busy: false, held: null };
  const status = h("div", { class: "status", role: "status", "aria-live": "polite" });
  const quoteEl = h("div", { class: "quote" });
  const bodyId = `tb-${m.address}`;
  const amount = h("input", { type: "number", inputmode: "decimal", min: tp.TRADE_BOUNDS[0], max: tp.TRADE_BOUNDS[1], step: "any", value: ui.amount, "aria-label": "Amount in mUSDC", id: `amt-${m.address}` });
  const sideBtn = (side) => h("button", { type: "button", class: `side ${side}`, "aria-pressed": "false", "aria-expanded": "false", "aria-controls": bodyId, onclick: () => { ui.side = ui.side === side ? null : side; ui.quote = null; paint(); requote(); } },
    h("b", {}, side === "yes" ? "YES" : "NO"), h("span", {}, side === "yes" ? (m.rule === "path" ? "it crashes" : "it loses most") : "it holds"), h("i", { "data-c": side }));
  const yesB = sideBtn("yes"), noB = sideBtn("no");
  const chips = h("span", { class: "chips" }, [5, 25, 100].map((v) => h("button", { type: "button", class: "chip", onclick: () => { amount.value = v; ui.amount = v; paint(); requote(); } }, `${v}`)));
  const go = h("button", { type: "button", class: "btn go", onclick: () => act() });
  const holdings = h("div", { class: "holdings muted" });
  const warn = h("p", { class: "bad", hidden: true }, "Already decided YES by its rule, so a NO share here can only pay nothing.");
  const amtRow = h("label", { class: "amt", for: `amt-${m.address}` }, h("span", {}, "Amount"), h("span", { class: "field" }, amount, h("em", {}, "mUSDC")), chips);
  const body = h("div", { class: "tbody", id: bodyId, hidden: true }, warn, amtRow, quoteEl, go);
  amount.addEventListener("input", () => { ui.amount = Number(amount.value); paint(); requote(); });
  fill(root, h("div", { class: "sides" }, yesB, noB), body, status, holdings);

  let timer = null;
  function requote() { clearTimeout(timer); ui.quote = null; timer = setTimeout(quote, 350); paint(); }
  async function quote() {
    if (!ui.side || !state.owner || !m.live?.market || m.live.resolved || ui.busy) return;
    let checked; try { checked = tp.checkTrade({ side: ui.side, amount: ui.amount }); } catch (e) { ui.quote = { stop: e }; paint(); return; }
    const n = ++ui.quoting;
    try {
      const q = await tp.quoteTrade({ chain, owner: state.owner, address: m.address, market: m.live.market, side: ui.side, raw: checked.raw, slip: checked.slip, k: m.k, moneyName: () => "mUSDC" });
      if (n === ui.quoting) ui.quote = { q, at: Date.now() };
    } catch (e) { if (n === ui.quoting) ui.quote = { stop: e }; }
    paint();
  }
  async function readHoldings() {
    if (!state.owner || !m.live?.market) { ui.held = null; return; }
    try {
      const [y, n] = await Promise.all([chain.tokens(state.owner, m.live.market.yesMint), chain.tokens(state.owner, m.live.market.noMint)]);
      ui.held = { yes: tp.fromRaw(y.raw), no: tp.fromRaw(n.raw) };
    } catch { ui.held = null; }
  }
  async function act() {
    if (!state.owner) return chooser();
    if (m.live?.resolved) return collect();
    if (!ui.side) return;
    const stop = ui.quote?.stop;
    if (stop?.kind === "no-sol") { window.open(SOL_FAUCET.url, "_blank", "noopener"); return; }
    if (stop?.kind === "no-money") return getMoney();
    if (!ui.quote?.q || ui.busy) return;
    ui.busy = true; paint();
    try {
      if (readPending(state.owner)) {
        say("Checking whether your last trade went through first…");
        const last = await settleLastTrade();
        if (last) {
          await Promise.all([readLive(m), refreshWallet(), readHoldings()]); paintLive(m);
          if (last.outcome === "landed" && last.p.kind === "buy" && last.p.market === m.address && last.p.side === ui.side && last.p.paid === Number(ui.amount)) {
            say(`${lastSaid(last)} Nothing more was bought; press again to buy more.`, "good");
            ui.busy = false; ui.quote = null; paint(); requote(); return;
          }
          toastBar(lastSaid(last));
        }
      }
      say("Checking the price again…");
      const checked = tp.checkTrade({ side: ui.side, amount: ui.amount });
      await readLive(m);
      const q = await tp.quoteTrade({ chain, owner: state.owner, address: m.address, market: m.live.market, side: ui.side, raw: checked.raw, slip: checked.slip, k: m.k, moneyName: () => "mUSDC" });
      say("Approve it in your wallet…");
      const sent = await chain.send({ payer: state.owner, instructions: q.instructions, sign: signer(q.instructions), onEvent: (e) => { if (e.type === "sent") say("Sent. Waiting for devnet to confirm…"); },
        beforeSend: notePending({ kind: "buy", market: m.address, side: ui.side, paid: Number(ui.amount), title: m.title }) });
      clearPending(state.owner, sent.signature);
      await Promise.all([readLive(m), refreshWallet(), readHoldings()]);
      paintLive(m);
      say(h("span", {}, h("b", {}, `Done: you bought ${num(q.shares)} ${ui.side.toUpperCase()} for ${num(q.paid)} mUSDC. `), link(explorer("tx", sent.signature), "See it on the explorer")), "good");
      ui.quote = null; requote();
    } catch (e) { say(...lostSaid(e, "trade", "Nothing was traded")); }
    ui.busy = false; paint();
  }
  async function collect() {
    if (ui.busy) return;
    ui.busy = true; paint();
    try {
      if (readPending(state.owner)) {
        say("Checking whether your last collect went through first…");
        const last = await settleLastTrade();
        if (last) {
          await Promise.all([refreshWallet(), readHoldings()]);
          if (last.outcome === "landed" && last.p.kind === "claim" && last.p.market === m.address) { say(lastSaid(last), "good"); ui.busy = false; paint(); return; }
          toastBar(lastSaid(last));
        }
      }
      say("Approve it in your wallet…");
      const instructions = tp.claimInstructions({ owner: state.owner, address: m.address, market: m.live.market });
      const sim = await chain.simulate({ payer: state.owner, instructions });
      if (!sim.ok) throw new Error(`the dry run failed: ${sim.why}`);
      const before = state.money ?? 0;
      const sent = await chain.send({ payer: state.owner, instructions, sign: signer(instructions), beforeSend: notePending({ kind: "claim", market: m.address, title: m.title }) });
      clearPending(state.owner, sent.signature);
      await Promise.all([refreshWallet(), readHoldings()]);
      say(h("span", {}, h("b", {}, `Collected ${num((state.money ?? 0) - before)} mUSDC. `), link(explorer("tx", sent.signature), "See it on the explorer")), "good");
    } catch (e) { say(...lostSaid(e, "collect", "Nothing was collected")); }
    ui.busy = false; paint();
  }
  function say(what, tone = "") { status.className = `status ${tone}`; fill(status, what); }

  function paint() {
    const live = m.live, p = live?.price ?? m.price ?? m.start_p;
    for (const [btn, side] of [[yesB, "yes"], [noB, "no"]]) { btn.setAttribute("aria-pressed", String(ui.side === side)); btn.setAttribute("aria-expanded", String(ui.side === side)); }
    yesB.querySelector("i").textContent = cents(p); noB.querySelector("i").textContent = p == null ? "?" : cents(1 - p);
    const closed = live?.resolved || (live?.market && Date.now() / 1000 >= Number(live.market.endTs));
    const held = ui.held && (ui.held.yes || ui.held.no);
    // Once a market stops trading, the card's own lines say why; this part shows only what a visitor can still do here.
    root.hidden = !!closed && !(live?.resolved && state.owner && held);
    root.classList.toggle("over", !!(closed || live?.missing));
    body.hidden = !(ui.side || closed || live?.missing);
    warn.hidden = !(m.decided === "yes" && ui.side === "no" && !closed);
    amtRow.hidden = !!(closed || live?.missing);
    for (const el of [yesB, noB, amount, ...chips.children]) el.disabled = !!closed || ui.busy;
    go.disabled = ui.busy;
    go.className = `btn go ${live?.resolved ? "primary" : ui.side ?? ""}`;
    const usd = Number(ui.amount);
    holdings.textContent = held ? `You hold ${num(ui.held.yes)} YES and ${num(ui.held.no)} NO in this market.` : "";
    if (live?.missing) { fill(quoteEl, h("p", { class: "muted" }, "This market isn't on devnet any more.")); go.hidden = true; return; }
    if (live?.resolved) {
      const won = live.won, mine = ui.held ? ui.held[won] : 0;
      fill(quoteEl, h("p", {}, `Settled ${won.toUpperCase()}: each ${won.toUpperCase()} share pays 1 mUSDC, and ${won === "yes" ? "NO" : "YES"} pays nothing.`));
      go.hidden = !state.owner || !held;
      go.textContent = mine ? `Collect ${num(mine)} mUSDC` : "Clear out my shares";
      return;
    }
    if (closed) { go.hidden = true; return; }
    if (!ui.side) return;
    go.hidden = false;
    const S = ui.side.toUpperCase();
    if (!state.owner) {
      fill(quoteEl, h("p", { class: "muted" }, p == null ? "Connect a wallet to see exactly what you'd get." : `${S} costs about ${cents(ui.side === "yes" ? p : 1 - p)} a share now and pays 1 if you're right. Connect a devnet wallet to see exactly what you'd get.`));
      go.textContent = state.wallets.length ? "Connect wallet" : "How to connect"; return;
    }
    if (state.devnet === false) { fill(quoteEl, h("p", { class: "bad" }, "Trading is off: this page couldn't confirm it's on devnet.")); go.disabled = true; go.textContent = "Trading is off"; return; }
    const stop = ui.quote?.stop;
    if (stop) {
      const fix = stop.kind === "no-money" ? "Get play money" : stop.kind === "no-sol" ? "Get devnet SOL" : null;
      const said = plain(stop.message);
      fill(quoteEl, h("p", { class: "bad" }, stop.kind === "no-money" ? `Your wallet holds ${num(stop.held ?? 0)} mUSDC; this trade needs ${num(usd)}. Tap Get play money for free mUSDC.` : stop.kind === "no-sol" ? `Your wallet needs about ${tp.MIN_SOL_TRADE} devnet SOL for the fee and its first share accounts. ${SOL_FAUCET.host} gives it free; this updates once it arrives.` : `${said[0]?.toUpperCase() ?? ""}${said.slice(1)}.`));
      go.textContent = fix ?? "Can't trade this"; go.disabled = !fix || ui.busy; return;
    }
    const q = ui.quote?.q;
    if (!q) { fill(quoteEl, h("p", { class: "muted" }, Number.isFinite(usd) && usd >= 1 ? "Asking devnet what you'd get…" : `Enter ${tp.TRADE_BOUNDS[0]} to ${num(tp.TRADE_BOUNDS[1], 0)} mUSDC.`)); go.textContent = `Buy ${S}`; go.disabled = true; return; }
    fill(quoteEl,
      h("p", { class: "big" }, `${num(q.shares)} ${S} shares for ${num(q.paid)} mUSDC`),
      h("p", {}, `If it ${q.side === "yes" ? (m.rule === "path" ? "crashes 90%" : "loses most") : "holds"}, they pay `, h("b", {}, `${num(q.pays_if_right)} mUSDC`), ` (${num(q.pays_if_right - q.paid)} more than you put in). If not, they pay nothing.`),
      h("p", { class: "muted small" }, `${cents(q.avg_price)} a share on average${q.price_before != null && q.price_after != null ? `; YES moves ${pct(q.price_before)} → ${pct(q.price_after)}` : ""}. Fee ${q.fee_pct}%. Price limit: at least ${num(q.min_shares)} shares, or nothing trades.`));
    go.textContent = `Buy ${S} for ${num(q.paid)} mUSDC`;
  }
  listeners.add(() => { paint(); });
  // A new wallet, new money or a new price all change the quote: ask again (a quote is never older than what it shows).
  listeners.add(async () => {
    const key = `${state.money}|${state.sol}|${m.live?.price}|${m.live?.resolved}`;
    // What the wallet holds here is read again when the wallet changes, and when the market's state first arrives or
    // settles (a returning visitor's wallet can reconnect before the market is read, and Collect needs both).
    const heldKey = `${state.owner}|${!!m.live?.market}|${m.live?.resolved}`;
    if (heldKey !== ui.heldKey) { ui.heldKey = heldKey; await readHoldings(); paint(); }
    if (state.owner !== ui.lastOwner) { ui.lastOwner = state.owner; ui.lastKey = key; ui.quote = null; requote(); }
    else if (key !== ui.lastKey && !ui.busy) { ui.lastKey = key; if (state.owner) requote(); }
  });
  paint();
  return { requote };
}

// The wallet signs, Rug Odds checks what came back, then devnet gets it.
const signer = (instructions) => async (msg) => {
  const signedWire = await signWire(state.wallet, state.account, unsignedWire(msg));
  const c = checkSigned({ built: { ...msg, instructions }, signedWire, owner: state.owner });
  if (!c.ok) throw new Error(c.why);
  return { wire: c.wire, signature: c.signature };
};

// ---- countdowns, and how old the phone's last publish is --------------------------------------------------------------
const agoText = (ms) => { const min = Math.floor(ms / 6e4); return min < 1 ? "just now" : min < 60 ? `${min} min ago` : min < 48 * 60 ? `${Math.floor(min / 60)} h ago` : `${Math.floor(min / 1440)} days ago`; };
// The phone publishes after each hourly pass; past this, a visitor should know the charts stopped there.
const STALE_MS = 3 * 3.6e6;
function freshness() {
  const made = Date.parse(DATA.made_at ?? "");
  if (!Number.isFinite(made)) return;
  const ago = Math.max(0, Date.now() - made);
  for (const el of document.querySelectorAll("[data-made]")) el.textContent = `updated ${agoText(ago)}`;
  for (const el of document.querySelectorAll("[data-at]")) { const t = Date.parse(el.dataset.at); if (Number.isFinite(t)) el.textContent = agoText(Math.max(0, Date.now() - t)); }
  const note = document.querySelector("[data-stale]");
  if (!note) return;
  const open = [...state.markets.values()].some((m) => m.status === "open" || m.status === "ended");
  note.hidden = !(open && ago > STALE_MS);
  if (!note.hidden) note.textContent = `The phone that runs these markets last published ${agoText(ago)}, so the charts and token moves below stop there. Odds marked LIVE are read from devnet now.`;
}
function tick() {
  freshness();
  for (const el of document.querySelectorAll("[data-ends]")) {
    const left = Number(el.dataset.ends) * 1000 - Date.now();
    if (left <= 0) { const chip = el.closest(".st"); if (chip) { chip.className = "st wait"; chip.textContent = "Settling"; } else el.textContent = "window over"; continue; }
    const hrs = Math.floor(left / 3.6e6), min = Math.floor((left % 3.6e6) / 6e4);
    el.textContent = hrs >= 48 ? `${Math.round(hrs / 24)} days left` : hrs ? `${hrs}h ${min}m left` : `${min}m left`;
  }
}
// Each market's end time in the visitor's own time zone ("Thu 9:36 PM CST"), with the UTC time on hover.
function localTimes() {
  for (const el of document.querySelectorAll("time[data-local]")) {
    const t = new Date(el.getAttribute("datetime"));
    if (!Number.isFinite(t.getTime())) continue;
    el.title = el.textContent;
    const soon = Math.abs(t - Date.now()) < 6 * 864e5;
    try { el.textContent = t.toLocaleString([], soon ? { weekday: "short", hour: "numeric", minute: "2-digit", timeZoneName: "short" } : { month: "short", day: "numeric", hour: "numeric", minute: "2-digit", timeZoneName: "short" }).replace(",", ""); } catch {}
  }
}

// ---- the page check (#check) -------------------------------------------------------------------------------------------
// Opening the board at #check shows, in words, whether this browser reaches the two services the board talks to:
// Solana devnet (the live odds, trades) and PREDICT's faucet (play money). It sends nothing that could change anything.
async function pageCheck() {
  const list = h("ul");
  const box = h("section", { class: "check", id: "check", "aria-live": "polite" }, h("h2", {}, "Page check"),
    h("p", { class: "muted" }, "What this browser can reach, read just now. Nothing here changes anything: the faucet is asked with no wallet in the request, so it can't send anything."), list);
  document.querySelector("footer")?.before(box);
  box.scrollIntoView({ block: "start" });
  const line = (label, text, good) => list.append(h("li", {}, h("b", {}, `${label}: `), h("span", { class: good == null ? "" : good ? "good" : "bad" }, text)));
  line("When", `${new Date().toISOString().replace("T", " ").slice(0, 16)} UTC, from ${location.host}`);
  try { const slot = await rpc.call("getSlot", [{ commitment: "confirmed" }]); line("Solana devnet", `answers this page (slot ${slot})`, true); }
  catch (e) { line("Solana devnet", `didn't answer this page (${plain(e.message ?? e)})`, false); }
  const said = (r) => (r.said ? `; it said: ${r.said}` : "");
  const json = await probeFaucet({ fetchImpl: (u, i) => fetch(u, i) });
  line(`${FAUCET.name}, as the board asks it`, json.answered ? `answers this page (HTTP ${json.status} to a request with no wallet${said(json)})` : `doesn't answer this page: ${json.why}. Browsers block a request like this when the other site doesn't allow pages on other sites to make it.`, json.answered);
  const text = await probeFaucet({ fetchImpl: (u, i) => fetch(u, i), plainText: true });
  line(`${FAUCET.name}, as plain text`, text.answered ? `answers this page (HTTP ${text.status}${said(text)})` : `doesn't answer this page: ${text.why}.`, text.answered);
  line("Wallets in this browser", state.wallets.length ? state.wallets.map((w) => w.name).join(", ") : "none found (a wallet app's own browser, or an extension, adds one)", state.wallets.length ? true : null);
}

// ---- start --------------------------------------------------------------------------------------------------------------
function start() {
  document.documentElement.classList.add("js");
  for (const m of DATA.markets ?? []) state.markets.set(m.address, { ...m });
  for (const m of state.markets.values()) {
    const root = document.querySelector(`#m-${CSS.escape(m.address)} .trade`);
    if (!root) continue;
    if (m.collateral_mint !== MUSDC) { fill(root, h("p", { class: "muted" }, "This market runs on Rug Odds' own play dollars, which only its phone holds, so it can't be traded from here. Markets in mUSDC can.")); continue; }
    panelFor(m, root);
  }
  if (help) {
    const links = help.querySelector("[data-open-in]");
    if (links) fill(links, openInWallet(location.href).map(([name, href], i) => [i ? " · " : "", h("a", { href }, `Open this page in ${name}`)]));
    help.querySelector("[data-close]")?.addEventListener("click", () => showHelp(false));
  }
  state.wallets = [];
  watchWallets((ws) => {
    state.wallets = ws;
    paintBar(); changed();
    const last = store.get("rugodds.wallet");
    if (!state.owner && last) { const w = ws.find((x) => x.name === last); if (w) useWallet(w, { silent: true }); }
  });
  paintBar();
  localTimes(); tick(); setInterval(tick, 30_000);
  if (location.hash === "#check") pageCheck();
  readAll();
  setInterval(() => { if (document.visibilityState === "visible" && !offline()) { readAll(); if (state.owner) refreshWallet(); } }, 45_000);
  // The browser's own word on the signal: say it at once, and catch up as soon as it's back.
  addEventListener("offline", () => netNote(false));
  addEventListener("online", () => { netNote(true); readAll(); if (state.owner) { refreshWallet(); checkLastTrade(); } });
  // Back from faucet.solana.com in another tab: the SOL may be in.
  document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible" && state.owner && !offline()) refreshWallet(); });
}
start();
