// Taking a side in a pm-AMM market, the part that's the same wherever it runs: `rugodds trade` on the phone and the
// trade panel on the public board build, check and quote a trade with this one file, so both send the very same
// instructions, under the same limits, after the same dry run. It holds no key and needs no Node.
//
// Every trade runs first as a dry run that also reads back what the wallet would hold afterwards, so the quote is the
// chain's own answer, not an estimate. The real trade then carries a limit (the quote less the slippage allowed,
// 1% unless said), so if the price moves first, the program refuses it and nothing is traded.
// The program's fee is 2% of what you pay, half to PREDICT's DAO and half to the market's opener; when the opener
// trades its own market it keeps its half (the program's own rule).
import * as pm from "./pmamm.mjs";
import { createTokenAccountIx, computeLimitIx, tokenAccount, readU64 } from "./solcore.mjs";

export const TRADE_BOUNDS = [1, 10_000]; // play dollars a trade
export const SLIPPAGE_BOUNDS = [0.1, 20]; // percent
export const DEFAULT_SLIPPAGE = 1;
export const MIN_SOL_TRADE = 0.01; // up to five token accounts' rent the first time, and the fee
export const MONEY_DECIMALS = pm.DECIMALS; // the play money's 6 decimals: 1 play dollar = 1_000_000

export const toRaw = (n) => BigInt(Math.round(Number(n) * 10 ** MONEY_DECIMALS));
export const fromRaw = (r) => Number(BigInt(r)) / 10 ** MONEY_DECIMALS;

// A reason a trade can't go ahead. kind says which, so the phone and the page can each add their own next step.
export class TradeStop extends Error {
  constructor(kind, message, facts = {}) { super(message); this.kind = kind; Object.assign(this, facts); }
}

// The amount in a token account (its bytes 64 to 72), or 0 when there's no account.
export const amountOf = (data) => (data && data.length >= 72 ? readU64(data, 64) : 0n);

// What a person typed, checked: the side, the amount (play dollars) and the slippage (percent).
export function checkTrade({ side, amount, slippagePct = DEFAULT_SLIPPAGE }) {
  if (side !== "yes" && side !== "no") throw new TradeStop("side", "say which side: yes or no");
  const usd = Number(amount);
  if (!(usd >= TRADE_BOUNDS[0] && usd <= TRADE_BOUNDS[1])) throw new TradeStop("amount", `a trade is ${TRADE_BOUNDS[0]} to ${TRADE_BOUNDS[1]} play dollars`);
  const slip = Number(slippagePct);
  if (!(slip >= SLIPPAGE_BOUNDS[0] && slip <= SLIPPAGE_BOUNDS[1])) throw new TradeStop("slippage", `--slippage is ${SLIPPAGE_BOUNDS[0]} to ${SLIPPAGE_BOUNDS[1]} percent`);
  return { side, usd, raw: toRaw(usd), slip };
}

// The market at an address on devnet, read and decoded.
export async function readMarketAt(chain, address) {
  const a = await chain.account(address);
  if (!a) throw new TradeStop("no-market", `there's no market at ${address} on devnet`);
  if (a.owner && a.owner !== pm.PROGRAM_ID) throw new TradeStop("no-market", `${address} isn't a pm-AMM market`);
  return pm.decodeMarket(a.data);
}

// The instructions of one buy, in order: compute room, the token accounts the program needs (made only if missing),
// then the swap. creator: the market's opener, whose fee account is passed unless the trader is the opener.
export function tradeInstructions({ owner, address, market, side, raw, minOutput }) {
  return [
    computeLimitIx(pm.CU_HEAVY),
    createTokenAccountIx(owner, owner, market.yesMint),
    createTokenAccountIx(owner, owner, market.noMint),
    createTokenAccountIx(owner, owner, market.collateralMint),
    createTokenAccountIx(owner, pm.PROTOCOL_DAO, market.collateralMint),
    ...(market.authority !== owner ? [createTokenAccountIx(owner, market.authority, market.collateralMint)] : []),
    pm.swapIx({ signer: owner, market: address, direction: side === "yes" ? "usdcToYes" : "usdcToNo", amountIn: raw, minOutput, creator: market.authority, collateralMint: market.collateralMint }),
  ];
}

// The fewest shares the real trade may give: the dry run's quote less the slippage (rounded down).
export const minOutputFor = (got, slip) => (BigInt(got) * BigInt(Math.round((100 - slip) * 100))) / 10_000n;

// Checks the market and the wallet, runs the trade as a dry run and returns the chain's quote with the instructions
// to sign. k: the price scale (lib/pmamm.mjs), or null when there's none (the price then shows as unknown).
// moneyName(mint) names the market's money in messages.
export async function quoteTrade({ chain, owner, address, market: m, side, raw, slip, k = null, now = () => new Date(), moneyName = defaultMoneyName }) {
  if (m.resolved) throw new TradeStop("settled", `that market has settled ${m.winningSide === pm.SIDE.yes ? "YES" : "NO"}`, { won: m.winningSide === pm.SIDE.yes ? "yes" : "no" });
  if (Math.floor(now().getTime() / 1000) >= Number(m.endTs)) throw new TradeStop("ended", "that market's window has ended, so it takes no more trades");
  const sol = await chain.sol(owner);
  if (sol < MIN_SOL_TRADE) throw new TradeStop("no-sol", `the wallet holds ${sol} devnet SOL; a trade needs about ${MIN_SOL_TRADE}`, { sol });
  const money = await chain.tokens(owner, m.collateralMint);
  if (money.raw < raw) throw new TradeStop("no-money", `the wallet holds ${fromRaw(money.raw)} of ${moneyName(m.collateralMint)}; this trade needs ${fromRaw(raw)}`, { held: fromRaw(money.raw) });
  const before = k ? pm.priceNow(m, k) : null;

  const shareMint = side === "yes" ? m.yesMint : m.noMint;
  const shareAccount = tokenAccount(owner, shareMint);
  const held = (await chain.tokens(owner, shareMint)).raw;
  const sim = await chain.simulate({ payer: owner, instructions: tradeInstructions({ owner, address, market: m, side, raw, minOutput: 1n }), read: [shareAccount, address] });
  if (!sim.ok) throw new TradeStop("sim-failed", `the dry run failed: ${sim.why}`, { logs: sim.logs });
  const got = amountOf(sim.accounts[0]?.data) - held;
  if (got <= 0n) throw new TradeStop("no-shares", "the dry run ran but gave no shares, so nothing was sent");
  let after = null;
  try { after = k && sim.accounts[1] ? pm.priceNow(pm.decodeMarket(sim.accounts[1].data), k) : null; } catch {}
  const minOutput = minOutputFor(got, slip);
  const usd = fromRaw(raw);
  return {
    market: address, title: m.name, side, paid: usd, shares: fromRaw(got), min_shares: fromRaw(minOutput), avg_price: usd / fromRaw(got),
    price_before: before, price_after: after, pays_if_right: fromRaw(got), fee_pct: m.authority === owner ? 1 : 2, money: moneyName(m.collateralMint),
    units: sim.units ?? null, held_before: held, share_mint: shareMint, got_raw: got, minOutput,
    instructions: tradeInstructions({ owner, address, market: m, side, raw, minOutput }),
  };
}

// Collecting a settled market: what the wallet holds of each side, and the instructions that pay the winning side.
export function claimInstructions({ owner, address, market: m }) {
  return [
    createTokenAccountIx(owner, owner, m.yesMint),
    createTokenAccountIx(owner, owner, m.noMint),
    createTokenAccountIx(owner, owner, m.collateralMint),
    pm.claimWinningsIx({ signer: owner, market: address, collateralMint: m.collateralMint }),
  ];
}

export const MUSDC_NAME = "PREDICT mUSDC (devnet)";
export function defaultMoneyName(mint) { return mint === pm.DEVNET_MUSDC ? MUSDC_NAME : `the market's play money (${mint})`; }
