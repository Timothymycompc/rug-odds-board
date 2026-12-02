// The PREDICT pm-AMM program (Paradigm's pm-AMM, Moallemi and Robinson 2024), as Rug Odds uses it on devnet.
// Written from the program's own interface file (vendor/pm_amm.idl.json, MIT, from @pm-amm/sdk 0.2.0), so Rug Odds
// needs no package. tests/pmamm.test.mjs checks every instruction below against that file: its 8-byte tag, its
// accounts in order with which sign and which are written, and its arguments.
//
// What the program allows (its README, read 2026-12-01): anyone can open a market; only the market's opener (its
// authority) can resolve it, after it ends; there is no oracle. Rug Odds is that opener, and it resolves by a rule
// written into the market's name and the page, read the same way for every market (lib/outcome.mjs).
// Browser-safe (no Node): the public board's trade panel builds its instructions from this same file.
import { findAddress, addressBytes, tokenAccount, ix, u16, u64, i64, u128, str, utf8, fromUtf8, readU16, readU64, readI64, toBase58 as b58of, SYSTEM_PROGRAM, TOKEN_PROGRAM, RENT_SYSVAR } from "./solcore.mjs";

export const PROGRAM_ID = "GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y"; // devnet and mainnet (@pm-amm/sdk llms.txt)
export const DEVNET_MUSDC = "3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ"; // the devnet play dollar, 6 decimals (same)
export const PROTOCOL_DAO = "4qXyczAr5DuBVaHUwmZT5Xt6hgQ6RwqBYcFGtrv8QEph"; // gets half of each 2% swap fee
export const METAPLEX = "metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s";
export const SWAP_FEE_BPS = 200;
export const CU_HEAVY = 1_400_000; // what @pm-amm/sdk asks for on a market open, a launch or a swap
export const CU_DEFAULT = 400_000;
export const NAME_MAX_BYTES = 64;
export const DECIMALS = 6;

const TAG = {
  initialize_market: [35, 35, 189, 193, 155, 48, 170, 203],
  deposit_liquidity: [245, 99, 59, 25, 151, 71, 233, 249],
  resolve_market: [155, 23, 80, 173, 46, 74, 23, 239],
  withdraw_liquidity: [149, 158, 33, 185, 47, 243, 253, 31],
  claim_winnings: [161, 215, 24, 59, 14, 236, 242, 221],
  swap: [248, 198, 158, 145, 225, 117, 135, 200],
  accrue: [23, 76, 128, 149, 229, 247, 72, 228],
};
export const ACCOUNT_TAG = { Market: [219, 190, 213, 55, 0, 227, 198, 154], LpPosition: [105, 241, 37, 200, 224, 2, 252, 90] };
export const SIDE = { yes: 0, no: 1 };
export const DIRECTION = { usdcToYes: 0, usdcToNo: 1, yesToUsdc: 2, noToUsdc: 3, yesToNo: 4, noToYes: 5 };

// ---- addresses ----------------------------------------------------------------------------------------------------
export const marketAddress = (marketId, programId = PROGRAM_ID) => findAddress(["market", u64(marketId)], programId)[0];
export const yesMint = (market, programId = PROGRAM_ID) => findAddress(["yes_mint", addressBytes(market)], programId)[0];
export const noMint = (market, programId = PROGRAM_ID) => findAddress(["no_mint", addressBytes(market)], programId)[0];
export const marketVault = (market, programId = PROGRAM_ID) => findAddress(["vault", addressBytes(market)], programId)[0];
export const lpPosition = (market, owner, programId = PROGRAM_ID) => findAddress(["lp", addressBytes(market), addressBytes(owner)], programId)[0];
export const metadataAddress = (mint) => findAddress(["metadata", addressBytes(METAPLEX), addressBytes(mint)], METAPLEX)[0];

const w = (address) => ({ address, signer: false, writable: true });
const r = (address) => ({ address, signer: false, writable: false });
const s = (address, writable = true) => ({ address, signer: true, writable });

// A market id the way @pm-amm/sdk makes one: a random 48-bit number.
export function newMarketId(random = (n) => crypto.getRandomValues(new Uint8Array(n))) {
  let n = 0;
  for (const b of random(6)) n = n * 256 + b;
  return n;
}

// ---- instructions ---------------------------------------------------------------------------------------------------
export function initializeMarketIx({ authority, marketId, endTs, name, initialPriceBps, collateralMint = DEVNET_MUSDC, programId = PROGRAM_ID }) {
  const bytes = utf8(name).length;
  if (bytes < 1 || bytes > NAME_MAX_BYTES) throw new Error(`a market's name must be 1 to ${NAME_MAX_BYTES} bytes (this one is ${bytes})`);
  if (!(Number.isInteger(initialPriceBps) && initialPriceBps >= 100 && initialPriceBps <= 9900)) throw new Error("the starting price must be 100 to 9900 basis points (1% to 99%)");
  const market = marketAddress(marketId, programId);
  const yes = yesMint(market, programId), no = noMint(market, programId);
  return ix(programId, [
    s(authority), w(market), r(collateralMint), w(yes), w(no), w(marketVault(market, programId)),
    w(metadataAddress(yes)), w(metadataAddress(no)), r(METAPLEX), r(SYSTEM_PROGRAM), r(TOKEN_PROGRAM), r(RENT_SYSVAR),
  ], [...TAG.initialize_market, ...u64(marketId), ...i64(endTs), ...str(name), ...u16(initialPriceBps)]);
}

// amount in raw units (6 decimals: 1 play dollar = 1_000_000).
export function depositLiquidityIx({ signer, market, amount, collateralMint = DEVNET_MUSDC, programId = PROGRAM_ID }) {
  return ix(programId, [
    s(signer), w(market), r(collateralMint), w(marketVault(market, programId)), w(tokenAccount(signer, collateralMint)),
    w(lpPosition(market, signer, programId)), r(SYSTEM_PROGRAM), r(TOKEN_PROGRAM),
  ], [...TAG.deposit_liquidity, ...u64(amount)]);
}

export function resolveMarketIx({ signer, market, side, programId = PROGRAM_ID }) {
  if (!(side in SIDE)) throw new Error('side must be "yes" or "no"');
  return ix(programId, [s(signer, false), w(market)], [...TAG.resolve_market, SIDE[side]]);
}

export function withdrawLiquidityIx({ signer, market, shares, collateralMint = DEVNET_MUSDC, programId = PROGRAM_ID }) {
  const yes = yesMint(market, programId), no = noMint(market, programId);
  return ix(programId, [
    s(signer), w(market), r(collateralMint), w(yes), w(no), w(lpPosition(market, signer, programId)),
    w(tokenAccount(signer, yes)), w(tokenAccount(signer, no)), r(TOKEN_PROGRAM),
  ], [...TAG.withdraw_liquidity, ...u128(shares)]);
}

export function claimWinningsIx({ signer, market, collateralMint = DEVNET_MUSDC, programId = PROGRAM_ID }) {
  const yes = yesMint(market, programId), no = noMint(market, programId);
  return ix(programId, [
    s(signer), r(market), r(collateralMint), w(yes), w(no), w(marketVault(market, programId)),
    w(tokenAccount(signer, yes)), w(tokenAccount(signer, no)), w(tokenAccount(signer, collateralMint)), r(TOKEN_PROGRAM),
  ], [...TAG.claim_winnings, ...u64(1)]); // the amount is ignored on chain: it burns all and pays the winning side
}

// A trade. creator: the market's authority; leave it out when the trader is the creator (the program's optional
// account then takes the program's own id, which is how Anchor marks an empty optional account).
export function swapIx({ signer, market, direction, amountIn, minOutput, creator, collateralMint = DEVNET_MUSDC, programId = PROGRAM_ID }) {
  if (!(direction in DIRECTION)) throw new Error(`direction must be one of ${Object.keys(DIRECTION).join(", ")}`);
  const yes = yesMint(market, programId), no = noMint(market, programId);
  const creatorAccount = creator && creator !== signer ? w(tokenAccount(creator, collateralMint)) : r(programId);
  return ix(programId, [
    s(signer), w(market), r(collateralMint), w(yes), w(no), w(marketVault(market, programId)),
    w(tokenAccount(signer, collateralMint)), w(tokenAccount(signer, yes)), w(tokenAccount(signer, no)),
    w(tokenAccount(PROTOCOL_DAO, collateralMint)), creatorAccount, r(TOKEN_PROGRAM),
  ], [...TAG.swap, DIRECTION[direction], ...u64(amountIn), ...u64(minOutput)]);
}

export const accrueIx = ({ market, programId = PROGRAM_ID }) => ix(programId, [w(market)], [...TAG.accrue]);

// ---- reading accounts ----------------------------------------------------------------------------------------------
function reader(buf) {
  let o = 0;
  const take = (n) => { const b = buf.subarray(o, o + n); if (b.length < n) throw new Error("the account is shorter than a market"); o += n; return b; };
  return {
    pubkey: () => b58of(take(32)),
    u8: () => take(1)[0],
    bool: () => take(1)[0] === 1,
    u16: () => readU16(take(2), 0),
    u64: () => readU64(take(8), 0),
    i64: () => readI64(take(8), 0),
    u128: () => { const b = take(16); return readU64(b, 0) + (readU64(b, 8) << 64n); },
    bytes: (n) => take(n),
    get at() { return o; },
  };
}

const sameTag = (buf, tag) => tag.every((b, i) => buf[i] === b);

// A market account: its 8-byte tag, then 421 bytes of fields (the chain may add spare room after). Numbers stay BigInt.
export function decodeMarket(data) {
  const buf = Uint8Array.from(data);
  if (!sameTag(buf, ACCOUNT_TAG.Market)) throw new Error("that account isn't a pm-AMM market");
  const rd = reader(buf.subarray(8));
  const m = {
    authority: rd.pubkey(), marketId: rd.u64(), collateralMint: rd.pubkey(), yesMint: rd.pubkey(), noMint: rd.pubkey(),
    vault: rd.pubkey(), startTs: rd.i64(), endTs: rd.i64(), lZero: rd.u128(), reserveYes: rd.u128(), reserveNo: rd.u128(),
    lastAccrualTs: rd.i64(), cumYesPerShare: rd.u128(), cumNoPerShare: rd.u128(), totalYesDistributed: rd.u64(),
    totalNoDistributed: rd.u64(), totalLpShares: rd.u128(), resolved: rd.bool(), winningSide: rd.u8(), bump: rd.u8(),
    name: null, initialPriceBps: null, group: null,
  };
  const nameBytes = rd.bytes(64);
  const end = nameBytes.indexOf(0);
  m.name = fromUtf8(nameBytes.subarray(0, end >= 0 ? end : 64));
  m.initialPriceBps = rd.u16();
  m.group = rd.pubkey();
  m.unclaimedExcessYes = rd.u64();
  m.unclaimedExcessNo = rd.u64();
  return m;
}

export function decodeLpPosition(data) {
  const buf = Uint8Array.from(data);
  if (!sameTag(buf, ACCOUNT_TAG.LpPosition)) throw new Error("that account isn't a pm-AMM LP position");
  const rd = reader(buf.subarray(8));
  return { owner: rd.pubkey(), market: rd.pubkey(), shares: rd.u128(), collateralDeposited: rd.u64(), yesCheckpoint: rd.u128(), noCheckpoint: rd.u128(), bump: rd.u8(), excessYes: rd.u64(), excessNo: rd.u64() };
}

// ---- the market's price -------------------------------------------------------------------------------------------
// The pm-AMM prices YES at P = Φ((y − x) / L_eff), with x the YES reserve, y the NO reserve, and
// L_eff = L₀·√(T − t) shrinking as the end T comes closer (@pm-amm/sdk README and its math module). The program's
// own unit for L₀·√(T − t) isn't in the published interface. Rug Odds doesn't guess it: it measures it once, on its own
// market, right after opening, where the price is the starting price it set itself:
//   k = (y − x) / (Φ⁻¹(p₀) · L₀ · √(T − t_accrual))
// and then reads every later price as Φ((y − x) / (k · L₀ · √(T − t_accrual))). A market opened at exactly 50% can't
// be measured this way (y − x is 0), so Rug Odds never opens one at 5000 basis points (lib/prior.mjs moves it to 4999).
export const capitalPhi = (z) => {
  if (z < -8) return 0;
  if (z > 8) return 1;
  // Abramowitz and Stegun 7.1.26, the same as @pm-amm/sdk's math (good to about 1e-7).
  const a1 = 0.254829592, a2 = -0.284496736, a3 = 1.421413741, a4 = -1.453152027, a5 = 1.061405429, p = 0.3275911;
  const sign = z < 0 ? -1 : 1;
  const x = Math.abs(z) / Math.SQRT2;
  const t = 1 / (1 + p * x);
  const erf = 1 - ((((a5 * t + a4) * t + a3) * t + a2) * t + a1) * t * Math.exp(-x * x);
  return 0.5 * (1 + sign * erf);
};

// Inverse normal (Acklam's), good to about 1e-9.
export function phiInv(p) {
  if (!(p > 0 && p < 1)) throw new Error("a probability strictly between 0 and 1");
  const a = [-39.69683028665376, 220.9460984245205, -275.9285104469687, 138.357751867269, -30.66479806614716, 2.506628277459239];
  const b = [-54.47609879822406, 161.5858368580409, -155.6989798598866, 66.80131188771972, -13.28068155288572];
  const c = [-0.007784894002430293, -0.3223964580411365, -2.400758277161838, -2.549732539343734, 4.374664141464968, 2.938163982698783];
  const d = [0.007784695709041462, 0.3224671290700398, 2.445134137142996, 3.754408661907416];
  const lo = 0.02425, hi = 1 - lo;
  if (p < lo) { const q = Math.sqrt(-2 * Math.log(p)); return (((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) / ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1); }
  if (p > hi) { const q = Math.sqrt(-2 * Math.log(1 - p)); return -(((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) / ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1); }
  const q = p - 0.5, r2 = q * q;
  return (((((a[0] * r2 + a[1]) * r2 + a[2]) * r2 + a[3]) * r2 + a[4]) * r2 + a[5]) * q / (((((b[0] * r2 + b[1]) * r2 + b[2]) * r2 + b[3]) * r2 + b[4]) * r2 + 1);
}

const SCALE = 2 ** 48;
const num = (v) => Number(v) / SCALE; // only ratios are used, so the fixed-point scale cancels out

// The unit factor k, measured on a market whose price is known to be p0 (see above). null when it can't be.
export function measureScale(market, p0) {
  const spread = num(market.reserveNo) - num(market.reserveYes);
  const left = Number(market.endTs - market.lastAccrualTs);
  const l0 = num(market.lZero);
  if (!(left > 0 && l0 > 0) || !(p0 > 0 && p0 < 1) || Math.abs(p0 - 0.5) < 1e-6) return null;
  const k = spread / (phiInv(p0) * l0 * Math.sqrt(left));
  return Number.isFinite(k) && k > 0 ? k : null;
}

// The market's YES price now (0 to 1), from its reserves and the measured k. null when it can't be read.
export function priceNow(market, k) {
  if (market.resolved) return market.winningSide === SIDE.yes ? 1 : 0;
  const left = Number(market.endTs - market.lastAccrualTs);
  const l0 = num(market.lZero);
  if (!(k > 0 && left > 0 && l0 > 0)) return null;
  return capitalPhi((num(market.reserveNo) - num(market.reserveYes)) / (k * l0 * Math.sqrt(left)));
}
