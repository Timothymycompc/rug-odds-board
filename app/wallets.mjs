// Finding and using a visitor's Solana wallet on the board, through the Wallet Standard (github.com/wallet-standard):
// Phantom, Solflare, Backpack and most others announce themselves this way, with no package needed. Rug Odds asks a
// wallet for two things only: to connect (the visitor's address) and to sign one transaction it shows them. Rug Odds
// sends the signed transaction to devnet itself, after checking it (lib/walletsign.mjs).
const CONNECT = "standard:connect", DISCONNECT = "standard:disconnect", EVENTS = "standard:events", SIGN = "solana:signTransaction";
export const DEVNET = "solana:devnet";

// Every wallet that has registered or registers later. onChange runs when the list changes.
export function watchWallets(onChange) {
  const found = new Map();
  const register = (...wallets) => {
    for (const w of wallets) if (w && w.features?.[CONNECT] && w.features?.[SIGN] && !found.has(w.name)) found.set(w.name, w);
    onChange([...found.values()]);
    return () => {};
  };
  const api = Object.freeze({ register });
  window.addEventListener("wallet-standard:register-wallet", (e) => { try { e.detail(api); } catch {} });
  try { window.dispatchEvent(new CustomEvent("wallet-standard:app-ready", { detail: api })); } catch {}
  return () => [...found.values()];
}

// A short, safe description of a wallet for a button: its name and its icon (a data: image only).
export const walletLook = (w) => ({ name: String(w.name).slice(0, 40), icon: typeof w.icon === "string" && w.icon.startsWith("data:image/") ? w.icon : null, devnet: (w.chains ?? []).includes(DEVNET) });

export async function connect(wallet) {
  const r = await wallet.features[CONNECT].connect();
  const account = (r?.accounts ?? wallet.accounts ?? []).find((a) => (a.chains ?? []).some((c) => String(c).startsWith("solana:"))) ?? (r?.accounts ?? wallet.accounts ?? [])[0];
  if (!account) throw new Error("the wallet didn't share an account");
  return account;
}
export async function disconnect(wallet) { try { await wallet.features[DISCONNECT]?.disconnect(); } catch {} }
export function onAccountChange(wallet, fn) {
  try { return wallet.features[EVENTS]?.on("change", (p) => { if (p.accounts) fn(p.accounts[0] ?? null); }) ?? (() => {}); } catch { return () => {}; }
}

// Asks the wallet to sign unsigned wire bytes for devnet. -> the signed wire bytes.
export async function signWire(wallet, account, wire) {
  const [out] = await wallet.features[SIGN].signTransaction({ account, transaction: wire, chain: DEVNET });
  if (!out?.signedTransaction) throw new Error("the wallet gave nothing back");
  return Uint8Array.from(out.signedTransaction);
}

// A plain reason for a wallet error a person can act on.
export function walletWhy(e) {
  const m = String(e?.message ?? e ?? "");
  if (/reject|denied|cancel|declin|closed/i.test(m) || e?.code === 4001) return "you said no in the wallet, so nothing was sent";
  if (/locked/i.test(m)) return "the wallet is locked; unlock it and try again";
  return m.slice(0, 160) || "the wallet didn't answer";
}

// Links that open this page inside a phone wallet's own browser, where it can connect.
export const openInWallet = (href) => [
  ["Phantom", `https://phantom.app/ul/browse/${encodeURIComponent(href)}?ref=${encodeURIComponent(new URL(href).origin)}`],
  ["Solflare", `https://solflare.com/ul/v1/browse/${encodeURIComponent(href)}?ref=${encodeURIComponent(new URL(href).origin)}`],
];
