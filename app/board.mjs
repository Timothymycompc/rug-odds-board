// The board's live layer: today's odds read from devnet, and a trade panel on each market that a visitor can use with
// their own devnet wallet. The page reads fine without it (the numbers the phone published); this adds what's live.
// It runs the same trade plan as `rugodds trade` on the phone (lib/tradeplan.mjs): the same checks, the same dry run on
// the chain first, the same 1% price limit. It talks only to Solana devnet and PREDICT's devnet faucet, holds no key,
// and sends nothing a visitor didn't approve in their own wallet.
import { createRpc } from "../lib/rpc.mjs";
import { createChain } from "../lib/chain.mjs";
import * as pm from "../lib/pmamm.mjs";
import * as tp from "../lib/tradeplan.mjs";
import { checkSigned, unsignedWire } from "../lib/walletsign.mjs";
import { askFaucet, nextAsk } from "../lib/faucet.mjs";
import { watchWallets, walletLook, connect, disconnect, signWire, walletWhy, openInWallet, onAccountChange } from "./wallets.mjs";

const DATA = JSON.parse(document.getElementById("rug-odds-data")?.textContent || "{}");
const MUSDC = pm.DEVNET_MUSDC;
const rpc = createRpc({ fetchImpl: (u, i) => fetch(u, i), maxCalls: 5000 });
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
  const meter = card.querySelector(".meter");
  if (meter && m.live.price != null) { meter.style.setProperty("--p", (m.live.price * 100).toFixed(1)); meter.setAttribute("aria-valuenow", (m.live.price * 100).toFixed(0)); const lab = meter.querySelector("[data-yes]"); if (lab) lab.textContent = `YES ${pct(m.live.price, 0)}`; const nl = meter.querySelector("[data-no]"); if (nl) nl.textContent = `NO ${pct(1 - m.live.price, 0)}`; }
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
  } catch (e) { if (!silent) toastBar(`Couldn't connect: ${walletWhy(e)}.`); }
}
async function leave() {
  if (state.wallet) await disconnect(state.wallet);
  Object.assign(state, { wallet: null, account: null, owner: null, sol: null, money: null });
  store.set("rugodds.wallet", null);
  paintBar(); changed();
}
function toastBar(text) {
  const t = bar.querySelector(".toast") ?? bar.appendChild(h("div", { class: "toast", role: "status" }));
  t.textContent = text;
  clearTimeout(toastBar.timer); toastBar.timer = setTimeout(() => t.remove(), 7000);
}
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
    const low = (state.money != null && state.money < 1) || (state.sol != null && state.sol < tp.MIN_SOL_TRADE);
    // On a phone the bar keeps to one line: the balance, play money when it's needed, and a menu for the rest.
    fill(bar,
      h("span", { class: "who" }, look.icon ? h("img", { src: look.icon, alt: "", width: 18, height: 18 }) : null, h("b", { class: "ph-hide" }, short(state.owner)),
        h("span", { class: "bal" }, state.money == null ? "…" : `${num(state.money)} mUSDC`), h("span", { class: "bal muted ph-hide" }, state.sol == null ? "" : `${num(state.sol, 3)} SOL`)),
      h("span", { class: "acts" },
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
    toastBar((state.money ?? 0) > before ? `${num(state.money - before)} mUSDC arrived. Pick a side on any market below.` : "Asked, but nothing has arrived yet. It can take a minute; the balance above updates by itself.");
  } else {
    let sol = "";
    if ((state.sol ?? 0) < tp.MIN_SOL_TRADE) {
      try { await chain.rpc.call("requestAirdrop", [state.owner, 1_000_000_000]); sol = " Devnet sent 1 SOL for fees; it shows in a few seconds."; setTimeout(refreshWallet, 6000); }
      catch { sol = " For devnet SOL, faucet.solana.com gives it free."; }
    }
    // When to try again: the faucet's own answer if the browser may read it, else an hour after this wallet last got some here.
    const next = r.retryAfterS ? new Date(Date.now() + r.retryAfterS * 1000) : nextAsk(store.get(lastKey), new Date());
    const at = next ? next.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }) : null;
    const why = r.kind === "busy" ? `Not yet: PREDICT's faucet gives play money once an hour per wallet${at ? `. Try again after ${at}` : ""}.`
      : r.kind === "network" ? "PREDICT's faucet didn't answer this page. Try again in a minute." : `PREDICT's faucet said no this time (it answered ${r.status ?? "nothing"}).`;
    toastBar(`${why}${sol}`);
  }
  paintBar();
}

// ---- a trade panel ----------------------------------------------------------------------------------------------------
function panelFor(m, root) {
  const ui = { side: "yes", amount: 25, quote: null, quoting: 0, busy: false, held: null };
  const status = h("div", { class: "status", role: "status", "aria-live": "polite" });
  const quoteEl = h("div", { class: "quote" });
  const amount = h("input", { type: "number", inputmode: "decimal", min: tp.TRADE_BOUNDS[0], max: tp.TRADE_BOUNDS[1], step: "any", value: ui.amount, "aria-label": "Amount in mUSDC", id: `amt-${m.address}` });
  const sideBtn = (side) => h("button", { type: "button", class: `side ${side}`, "aria-pressed": side === ui.side ? "true" : "false", onclick: () => { ui.side = side; paint(); requote(); } },
    h("b", {}, side === "yes" ? "YES" : "NO"), h("span", {}, side === "yes" ? (m.rule === "path" ? "it falls 90%" : "it loses most") : "it holds"), h("i", { "data-c": side }));
  const yesB = sideBtn("yes"), noB = sideBtn("no");
  const chips = h("span", { class: "chips" }, [5, 25, 100].map((v) => h("button", { type: "button", class: "chip", onclick: () => { amount.value = v; ui.amount = v; paint(); requote(); } }, `${v}`)));
  const go = h("button", { type: "button", class: "btn primary go", onclick: () => act() });
  const head = h("b", {}, "Take a side");
  const holdings = h("div", { class: "holdings muted" });
  amount.addEventListener("input", () => { ui.amount = Number(amount.value); paint(); requote(); });
  fill(root,
    h("div", { class: "trade-h" }, head, h("span", { class: "muted" }, "with free devnet play money")),
    h("div", { class: "sides" }, yesB, noB),
    h("label", { class: "amt", for: `amt-${m.address}` }, h("span", {}, "Amount"), h("span", { class: "field" }, amount, h("em", {}, "mUSDC")), chips),
    quoteEl, go, status, holdings);

  let timer = null;
  function requote() { clearTimeout(timer); ui.quote = null; timer = setTimeout(quote, 350); paint(); }
  async function quote() {
    if (!state.owner || !m.live?.market || m.live.resolved || ui.busy) return;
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
    const stop = ui.quote?.stop;
    if (stop?.kind === "no-money" || stop?.kind === "no-sol") return getMoney();
    if (!ui.quote?.q || ui.busy) return;
    ui.busy = true; paint();
    try {
      say("Checking the price again…");
      const checked = tp.checkTrade({ side: ui.side, amount: ui.amount });
      await readLive(m);
      const q = await tp.quoteTrade({ chain, owner: state.owner, address: m.address, market: m.live.market, side: ui.side, raw: checked.raw, slip: checked.slip, k: m.k, moneyName: () => "mUSDC" });
      say("Approve it in your wallet…");
      const sent = await chain.send({ payer: state.owner, instructions: q.instructions, sign: signer(q.instructions), onEvent: (e) => { if (e.type === "sent") say("Sent. Waiting for devnet to confirm…"); } });
      await Promise.all([readLive(m), refreshWallet(), readHoldings()]);
      paintLive(m);
      say(h("span", {}, h("b", {}, `Done: you bought ${num(q.shares)} ${ui.side.toUpperCase()} for ${num(q.paid)} mUSDC. `), link(explorer("tx", sent.signature), "See it on the explorer")), "good");
      ui.quote = null; requote();
    } catch (e) { say(`Nothing was traded: ${plain(e instanceof tp.TradeStop ? e.message : walletWhy(e))}.`, "bad"); }
    ui.busy = false; paint();
  }
  async function collect() {
    if (ui.busy) return;
    ui.busy = true; paint();
    try {
      say("Approve it in your wallet…");
      const instructions = tp.claimInstructions({ owner: state.owner, address: m.address, market: m.live.market });
      const sim = await chain.simulate({ payer: state.owner, instructions });
      if (!sim.ok) throw new Error(`the dry run failed: ${sim.why}`);
      const before = state.money ?? 0;
      const sent = await chain.send({ payer: state.owner, instructions, sign: signer(instructions) });
      await Promise.all([refreshWallet(), readHoldings()]);
      say(h("span", {}, h("b", {}, `Collected ${num((state.money ?? 0) - before)} mUSDC. `), link(explorer("tx", sent.signature), "See it on the explorer")), "good");
    } catch (e) { say(`Nothing was collected: ${plain(walletWhy(e))}.`, "bad"); }
    ui.busy = false; paint();
  }
  function say(what, tone = "") { status.className = `status ${tone}`; fill(status, what); }

  function paint() {
    const live = m.live, p = live?.price;
    yesB.setAttribute("aria-pressed", String(ui.side === "yes")); noB.setAttribute("aria-pressed", String(ui.side === "no"));
    yesB.querySelector("i").textContent = cents(p); noB.querySelector("i").textContent = p == null ? "?" : cents(1 - p);
    const closed = live?.resolved || (live?.market && Date.now() / 1000 >= Number(live.market.endTs));
    root.classList.toggle("over", !!(closed || live?.missing));
    head.textContent = live?.resolved ? `Settled ${String(live.won ?? "").toUpperCase()}`.trim() : closed || live?.missing ? "Trading has closed" : "Take a side";
    for (const el of [yesB, noB, amount, ...chips.children]) el.disabled = !!closed || ui.busy;
    go.disabled = ui.busy;
    const usd = Number(ui.amount);
    holdings.textContent = ui.held && (ui.held.yes || ui.held.no) ? `You hold ${num(ui.held.yes)} YES and ${num(ui.held.no)} NO in this market.` : "";
    if (live?.missing) { fill(quoteEl, h("p", { class: "muted" }, "This market isn't on devnet any more.")); go.hidden = true; return; }
    if (live?.resolved) {
      const won = live.won, mine = ui.held ? ui.held[won] : 0;
      fill(quoteEl, h("p", {}, `Each ${won.toUpperCase()} share pays 1 mUSDC; ${won === "yes" ? "NO" : "YES"} pays nothing.`));
      go.hidden = !state.owner || !(ui.held && (ui.held.yes || ui.held.no));
      go.textContent = mine ? `Collect ${num(mine)} mUSDC` : "Clear out my shares";
      return;
    }
    if (closed) { fill(quoteEl, h("p", { class: "muted" }, "The window is over, so this market takes no more trades. It settles by its rule once the last price candle closes.")); go.hidden = true; return; }
    go.hidden = false;
    if (!state.owner) {
      fill(quoteEl, h("p", { class: "muted" }, p == null ? "Connect a wallet to see exactly what you'd get." : `${ui.side.toUpperCase()} costs about ${cents(ui.side === "yes" ? p : 1 - p)} a share now. Connect a wallet to see exactly what you'd get.`));
      go.textContent = state.wallets.length ? "Connect wallet" : "How to connect"; return;
    }
    if (state.devnet === false) { fill(quoteEl, h("p", { class: "bad" }, "Trading is off: this page couldn't confirm it's on devnet.")); go.disabled = true; go.textContent = "Trading is off"; return; }
    const stop = ui.quote?.stop;
    if (stop) {
      const fix = stop.kind === "no-money" ? "Get play money" : stop.kind === "no-sol" ? "Get play money" : null;
      const said = plain(stop.message);
      fill(quoteEl, h("p", { class: "bad" }, stop.kind === "no-money" ? `Your wallet holds ${num(stop.held ?? 0)} mUSDC; this trade needs ${num(usd)}. Tap Get play money for free mUSDC.` : stop.kind === "no-sol" ? "Your wallet needs a little devnet SOL for the fee. Get play money asks for some too." : `${said[0]?.toUpperCase() ?? ""}${said.slice(1)}.`));
      go.textContent = fix ?? "Can't trade this"; go.disabled = !fix || ui.busy; return;
    }
    const q = ui.quote?.q;
    if (!q) { fill(quoteEl, h("p", { class: "muted" }, Number.isFinite(usd) && usd >= 1 ? "Asking devnet what you'd get…" : `Enter ${tp.TRADE_BOUNDS[0]} to ${num(tp.TRADE_BOUNDS[1], 0)} mUSDC.`)); go.textContent = `Buy ${ui.side.toUpperCase()}`; go.disabled = true; return; }
    const S = q.side.toUpperCase();
    fill(quoteEl,
      h("p", { class: "big" }, `${num(q.shares)} ${S} shares for ${num(q.paid)} mUSDC`),
      h("p", {}, `If it ${q.side === "yes" ? (m.rule === "path" ? "falls 90%" : "loses most") : "holds"}, they pay `, h("b", {}, `${num(q.pays_if_right)} mUSDC`), ` (${num(q.pays_if_right - q.paid)} more than you put in). If not, they pay nothing.`),
      h("p", { class: "muted small" }, `${cents(q.avg_price)} a share on average${q.price_before != null && q.price_after != null ? `; YES moves ${pct(q.price_before)} → ${pct(q.price_after)}` : ""}. Fee ${q.fee_pct}%. Price limit: at least ${num(q.min_shares)} shares, or nothing trades.`));
    go.textContent = `Buy ${S} for ${num(q.paid)} mUSDC`;
  }
  listeners.add(() => { paint(); });
  // A new wallet, new money or a new price all change the quote: ask again (a quote is never older than what it shows).
  listeners.add(async () => {
    const key = `${state.money}|${state.sol}|${m.live?.price}|${m.live?.resolved}`;
    if (state.owner !== ui.lastOwner) { ui.lastOwner = state.owner; ui.lastKey = key; ui.quote = null; await readHoldings(); requote(); }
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

// ---- countdowns ------------------------------------------------------------------------------------------------------
function tick() {
  for (const el of document.querySelectorAll("[data-ends]")) {
    const left = Number(el.dataset.ends) * 1000 - Date.now();
    if (left <= 0) { el.textContent = "window over"; continue; }
    const hrs = Math.floor(left / 3.6e6), min = Math.floor((left % 3.6e6) / 6e4);
    el.textContent = hrs >= 48 ? `ends in ${Math.round(hrs / 24)} days` : hrs ? `ends in ${hrs} h ${min} min` : `ends in ${min} min`;
  }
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
  tick(); setInterval(tick, 30_000);
  readAll();
  setInterval(() => { if (document.visibilityState === "visible") { readAll(); if (state.owner) refreshWallet(); } }, 45_000);
}
start();
