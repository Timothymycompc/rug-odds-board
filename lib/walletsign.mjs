// Signing with a visitor's wallet on the board: Rug Odds builds the transaction, the wallet signs it, and before it is
// sent the signed copy is read back and held against what was built. The swap, its price limit and every account must
// be exactly as built; a wallet may add only compute-budget instructions (a priority fee), which some do. Anything
// else, and nothing is sent. The fee payer must be the connected address; devnet itself checks the signature.
import { decodeTransaction, toBase58, COMPUTE_BUDGET_PROGRAM, shortvec } from "./solcore.mjs";

const same = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);

// The unsigned wire bytes a wallet is handed: one empty signature, then the message.
export function unsignedWire(message) {
  const n = message.signers.length;
  return Uint8Array.from([...shortvec(n), ...new Array(64 * n).fill(0), ...message.bytes]);
}

// -> { ok: true, wire, signature, changed } or { ok: false, why }
export function checkSigned({ built, signedWire, owner }) {
  let tx;
  try { tx = decodeTransaction(signedWire); } catch (e) { return { ok: false, why: `the wallet gave back something that isn't a transaction (${e.message})` }; }
  const got = tx.decoded, want = built;
  if (got.signers[0] !== owner) return { ok: false, why: "the wallet signed for a different account than the one connected" };
  const sig = tx.signatures[0];
  if (!sig || sig.every((v) => v === 0)) return { ok: false, why: "the wallet didn't sign it" };
  const changed = !same(tx.message, want.bytes);
  if (changed) {
    const wanted = want.instructions;
    const ours = got.instructions.filter((i) => i.programId !== COMPUTE_BUDGET_PROGRAM || wanted.some((w) => w.programId === COMPUTE_BUDGET_PROGRAM && same(w.data, i.data)));
    const extra = got.instructions.filter((i) => !ours.includes(i));
    if (ours.length !== wanted.length) return { ok: false, why: "the wallet changed the instructions, so Rug Odds didn't send it" };
    for (let i = 0; i < wanted.length; i++) {
      const w = wanted[i], g = ours[i];
      if (g.programId !== w.programId || !same(g.data, w.data) || g.accounts.length !== w.keys.length || g.accounts.some((a, j) => a !== w.keys[j].address)) return { ok: false, why: "the wallet changed the trade, so Rug Odds didn't send it" };
    }
    if (extra.some((i) => i.accounts.length)) return { ok: false, why: "the wallet added instructions that touch accounts, so Rug Odds didn't send it" };
  }
  return { ok: true, wire: Uint8Array.from(signedWire), signature: toBase58(sig), changed };
}
