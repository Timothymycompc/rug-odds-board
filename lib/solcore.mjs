// The browser-safe part of Rug Odds' Solana code: program-derived addresses, token accounts, instructions, and
// building and serializing a transaction. No keys and no Node: the same file runs on the phone (lib/sol.mjs adds the
// keys and signing there) and in a visitor's browser on the public board, so both build the very same bytes.
// Checked byte for byte against @solana/web3.js 1.98.4 and @solana/spl-token 0.4.14 (tests/sol.test.mjs).
import { sha256 } from "./sha256.mjs";
import { encode as b58, decode as unb58, isAddress } from "./b58.mjs";

export { isAddress, b58 as toBase58, unb58 as fromBase58 };

export const SYSTEM_PROGRAM = "11111111111111111111111111111111";
export const TOKEN_PROGRAM = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
export const ATA_PROGRAM = "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL";
export const COMPUTE_BUDGET_PROGRAM = "ComputeBudget111111111111111111111111111111";
export const RENT_SYSVAR = "SysvarRent111111111111111111111111111111111";


// ---- bytes ---------------------------------------------------------------------------------------------------------
export const utf8 = (s) => new TextEncoder().encode(String(s));
export const fromUtf8 = (b) => new TextDecoder().decode(b);
export function concat(parts) {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}
export function toBase64(bytes) {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}
export const fromBase64 = (text) => Uint8Array.from(atob(text), (c) => c.charCodeAt(0));
// Little-endian numbers read back out of account data (a Uint8Array or a Node Buffer).
const viewOf = (b) => new DataView(b.buffer, b.byteOffset, b.byteLength);
export const readU16 = (b, at) => viewOf(b).getUint16(at, true);
export const readU32 = (b, at) => viewOf(b).getUint32(at, true);
export const readU64 = (b, at) => viewOf(b).getBigUint64(at, true);
export const readI64 = (b, at) => viewOf(b).getBigInt64(at, true);

// ---- addresses a program owns (no key; the program signs for them) ------------------------------------------------
const P = 2n ** 255n - 19n;
const D = (-121665n * modInv(121666n)) % P + P;
function modPow(b, e, m) { let r = 1n; b %= m; while (e > 0n) { if (e & 1n) r = (r * b) % m; b = (b * b) % m; e >>= 1n; } return r; }
function modInv(a) { return modPow(((a % P) + P) % P, P - 2n, P); }

// Whether 32 bytes are a point on the ed25519 curve (a real key could exist for it). A program-derived address must
// not be one. Same test as the chain's own (curve25519-dalek decompress: is (y²-1)/(d·y²+1) a square mod p).
export function onCurve(bytes) {
  let y = 0n;
  for (let i = 31; i >= 0; i--) y = (y << 8n) | BigInt(bytes[i]);
  y &= (1n << 255n) - 1n;
  y %= P;
  const y2 = (y * y) % P;
  const u = (y2 - 1n + P) % P;
  const v = (D * y2 + 1n) % P;
  const x2 = (u * modInv(v)) % P;
  if (x2 === 0n) return true;
  return modPow(x2, (P - 1n) / 2n, P) === 1n;
}

const PDA_MARKER = utf8("ProgramDerivedAddress");
// [address, bump]: the first bump from 255 down whose hash is off the curve.
export function findAddress(seeds, programId) {
  const prog = unb58(programId);
  const parts = seeds.map((s) => (typeof s === "string" ? utf8(s) : Uint8Array.from(s)));
  for (const p of parts) if (p.length > 32) throw new Error("a seed is longer than 32 bytes");
  for (let bump = 255; bump >= 0; bump--) {
    const h = sha256(concat([...parts, Uint8Array.of(bump), prog, PDA_MARKER]));
    if (!onCurve(h)) return [b58(h), bump];
  }
  throw new Error("no program address found for these seeds");
}

export const addressBytes = (a) => {
  const b = unb58(a);
  if (b.length !== 32) throw new Error(`${a} isn't a Solana address`);
  return b;
};

// The usual token account of an owner for a mint (the associated token account).
export const tokenAccount = (owner, mint) => findAddress([addressBytes(owner), addressBytes(TOKEN_PROGRAM), addressBytes(mint)], ATA_PROGRAM)[0];

// ---- instructions everyone uses -----------------------------------------------------------------------------------
// keys: [{ address, signer, writable }]
export const ix = (programId, keys, data) => ({ programId, keys, data: Uint8Array.from(data) });

// Makes the token account if it isn't there; does nothing if it is (CreateIdempotent).
export const createTokenAccountIx = (payer, owner, mint) => ix(ATA_PROGRAM, [
  { address: payer, signer: true, writable: true },
  { address: tokenAccount(owner, mint), signer: false, writable: true },
  { address: owner, signer: false, writable: false },
  { address: mint, signer: false, writable: false },
  { address: SYSTEM_PROGRAM, signer: false, writable: false },
  { address: TOKEN_PROGRAM, signer: false, writable: false },
], [1]);

export const computeLimitIx = (units) => ix(COMPUTE_BUDGET_PROGRAM, [], [2, ...u32(units)]);

// A new account, paid for by payer, owned by a program (SystemInstruction::CreateAccount). Both sign.
export const createAccountIx = (payer, account, lamports, space, owner) => ix(SYSTEM_PROGRAM, [
  { address: payer, signer: true, writable: true },
  { address: account, signer: true, writable: true },
], [...u32(0), ...u64(lamports), ...u64(space), ...addressBytes(owner)]);

// A token's mint (the Token program's InitializeMint2: no rent account needed, no freeze authority).
export const MINT_SIZE = 82;
export const initializeMintIx = (mint, decimals, authority) => ix(TOKEN_PROGRAM, [
  { address: mint, signer: false, writable: true },
], [20, decimals, ...addressBytes(authority), 0]);

// New tokens of a mint into a token account (the Token program's MintTo).
export const mintToIx = (mint, destination, authority, amount) => ix(TOKEN_PROGRAM, [
  { address: mint, signer: false, writable: true },
  { address: destination, signer: false, writable: true },
  { address: authority, signer: true, writable: false },
], [7, ...u64(amount)]);

// ---- little-endian numbers and Anchor's string --------------------------------------------------------------------
const le = (size, put) => { const b = new Uint8Array(size); put(new DataView(b.buffer)); return [...b]; };
const inRange = (v, lo, hi, what) => { if (v < lo || v > hi) throw new RangeError(`${v} is out of range for ${what}`); return v; };
export function u16(n) { return le(2, (d) => d.setUint16(0, inRange(Number(n), 0, 0xffff, "u16"), true)); }
export function u32(n) { return le(4, (d) => d.setUint32(0, inRange(Number(n), 0, 0xffffffff, "u32"), true)); }
export function u64(n) { return le(8, (d) => d.setBigUint64(0, inRange(BigInt(n), 0n, 2n ** 64n - 1n, "u64"), true)); }
export function i64(n) { return le(8, (d) => d.setBigInt64(0, inRange(BigInt(n), -(2n ** 63n), 2n ** 63n - 1n, "i64"), true)); }
export function u128(n) { const v = BigInt(n); if (v < 0n || v >= 1n << 128n) throw new Error("out of range for u128"); return [...u64(v & ((1n << 64n) - 1n)), ...u64(v >> 64n)]; }
export function str(s) { const b = utf8(String(s)); return [...u32(b.length), ...b]; }

export function shortvec(n) {
  const out = [];
  let v = n;
  for (;;) { let elem = v & 0x7f; v >>= 7; if (v === 0) { out.push(elem); break; } elem |= 0x80; out.push(elem); }
  return out;
}

// ---- a legacy transaction ------------------------------------------------------------------------------------------
// Account order: the fee payer first, then signers that write, signers that only read, others that write, others that
// only read. Program ids are read-only accounts. Inside a group, the order they first appear in.
export function compileMessage({ payer, instructions, blockhash }) {
  const metas = new Map();
  const add = (address, signer, writable) => {
    const m = metas.get(address) ?? { address, signer: false, writable: false, at: metas.size };
    m.signer ||= signer; m.writable ||= writable;
    metas.set(address, m);
  };
  add(payer, true, true);
  for (const i of instructions) { for (const k of i.keys) add(k.address, k.signer, k.writable); add(i.programId, false, false); }
  const group = (m) => (m.address === payer ? -1 : m.signer ? (m.writable ? 0 : 1) : m.writable ? 2 : 3);
  const keys = [...metas.values()].sort((a, b) => group(a) - group(b) || a.at - b.at);
  const index = new Map(keys.map((k, i) => [k.address, i]));
  const header = [
    keys.filter((k) => k.signer).length,
    keys.filter((k) => k.signer && !k.writable).length,
    keys.filter((k) => !k.signer && !k.writable).length,
  ];
  const bytes = [...header, ...shortvec(keys.length)];
  for (const k of keys) bytes.push(...addressBytes(k.address));
  bytes.push(...addressBytes(blockhash));
  bytes.push(...shortvec(instructions.length));
  for (const i of instructions) {
    bytes.push(index.get(i.programId));
    bytes.push(...shortvec(i.keys.length), ...i.keys.map((k) => index.get(k.address)));
    bytes.push(...shortvec(i.data.length), ...i.data);
  }
  return { bytes: Uint8Array.from(bytes), signers: keys.filter((k) => k.signer).map((k) => k.address), keys };
}

// How many bytes the signed transaction takes on the wire. Solana takes at most 1232 (its packet size).
export const MAX_TX_BYTES = 1232;
export const wireSize = (message) => shortvec(message.signers.length).length + 64 * message.signers.length + message.bytes.length;

// An unsigned copy for a simulation (the chain is asked not to check signatures).
export function unsignedTransaction(message) {
  const n = message.signers.length;
  const wire = Uint8Array.from([...shortvec(n), ...new Array(64 * n).fill(0), ...message.bytes]);
  return toBase64(wire);
}


// ---- reading a transaction back --------------------------------------------------------------------------------------
// The board hands a visitor's wallet the unsigned bytes and gets signed bytes back. Before anything is sent, the signed
// copy is read back here and checked against what was built (lib/walletsign.mjs), so a wallet can't quietly change it.
export function readShortvec(b, at) {
  let n = 0, shift = 0, i = at;
  for (;;) { if (i >= b.length) throw new Error("the transaction ends early"); const v = b[i++]; n |= (v & 0x7f) << shift; if (!(v & 0x80)) break; shift += 7; if (shift > 21) throw new Error("bad length"); }
  return [n, i];
}
// A legacy message's parts: header, account keys, blockhash, instructions (program id and accounts by address).
export function decodeMessage(bytes) {
  const b = bytes instanceof Uint8Array ? bytes : Uint8Array.from(bytes);
  if (b[0] & 0x80) throw new Error("a versioned (v0) message; Rug Odds builds legacy ones");
  const header = [b[0], b[1], b[2]];
  let [nKeys, at] = readShortvec(b, 3);
  const keys = [];
  for (let i = 0; i < nKeys; i++, at += 32) { if (at + 32 > b.length) throw new Error("the transaction ends early"); keys.push(b58(b.subarray(at, at + 32))); }
  if (at + 32 > b.length) throw new Error("the transaction ends early");
  const blockhash = b58(b.subarray(at, at + 32)); at += 32;
  let nIx; [nIx, at] = readShortvec(b, at);
  const instructions = [];
  for (let i = 0; i < nIx; i++) {
    const p = b[at++];
    let nAcc; [nAcc, at] = readShortvec(b, at);
    const accounts = [...b.subarray(at, at + nAcc)]; at += nAcc;
    let nData; [nData, at] = readShortvec(b, at);
    const data = b.slice(at, at + nData); at += nData;
    if (p >= keys.length || accounts.some((a) => a >= keys.length) || data.length !== nData) throw new Error("the transaction points past its accounts");
    instructions.push({ programId: keys[p], accounts: accounts.map((a) => keys[a]), data });
  }
  if (at !== b.length) throw new Error("extra bytes after the instructions");
  return { header, keys, blockhash, instructions, signers: keys.slice(0, header[0]) };
}
// A wire transaction: its signatures and its message bytes.
export function decodeTransaction(wire) {
  const b = wire instanceof Uint8Array ? wire : Uint8Array.from(wire);
  const [n, at] = readShortvec(b, 0);
  const sigs = [];
  for (let i = 0; i < n; i++) sigs.push(b.slice(at + 64 * i, at + 64 * (i + 1)));
  const message = b.slice(at + 64 * n);
  if (sigs.some((s) => s.length !== 64)) throw new Error("the transaction ends early");
  return { signatures: sigs, message, decoded: decodeMessage(message) };
}
