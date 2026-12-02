// What Rug Odds asks the devnet chain, on its paced RPC client (lib/rpc.mjs): balances, accounts, a fresh blockhash,
// a dry run (simulateTransaction) and a send that waits for the chain to confirm. Before anything is signed it checks
// it is talking to devnet (the genesis hash), so a mainnet address in a key file can never get a signature.
import { compileMessage, unsignedTransaction, tokenAccount, wireSize, toBase64, fromBase64, MAX_TX_BYTES } from "./solcore.mjs";

// Devnet's genesis hash (solana.com/docs/references/clusters; also what getGenesisHash answers on devnet).
export const DEVNET_GENESIS = "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG";
export const LAMPORTS = 1_000_000_000;

export class ChainError extends Error {
  constructor(message, { kind = "chain", logs = null, signature = null } = {}) { super(message); this.kind = kind; this.logs = logs; this.signature = signature; }
}

// signWithKeys(message, keypairs) -> { wire, signature }: how the phone signs (lib/sol.mjs signTransaction). The board's
// trade panel gives send() a sign function instead, which asks the visitor's wallet; this file holds no key and runs in
// a browser as it is.
export function createChain(rpc, { clock = { now: () => Date.now(), sleep: (ms) => new Promise((r) => setTimeout(r, ms)) }, signWithKeys = null } = {}) {
  let checked = false;
  const chain = {
    rpc,
    async isDevnet() {
      if (checked) return true;
      const g = await rpc.call("getGenesisHash");
      if (g !== DEVNET_GENESIS) throw new ChainError(`this RPC isn't devnet (its genesis is ${g}); Rug Odds only ever signs on devnet`, { kind: "not-devnet" });
      checked = true;
      return true;
    },
    async sol(address) { return (await rpc.call("getBalance", [address, { commitment: "confirmed" }])).value / LAMPORTS; },
    // Raw units and the token's own decimals; 0 when the account isn't there yet.
    async tokens(owner, mint) {
      const ata = tokenAccount(owner, mint);
      try {
        const r = await rpc.call("getTokenAccountBalance", [ata, { commitment: "confirmed" }]);
        return { account: ata, raw: BigInt(r.value.amount), decimals: r.value.decimals, ui: Number(r.value.uiAmountString ?? r.value.uiAmount ?? 0) };
      } catch (e) {
        if (e.kind === "rpc" && /could not find account|Invalid param: could not find/i.test(e.message)) return { account: ata, raw: 0n, decimals: null, ui: 0 };
        throw e;
      }
    },
    // The account's bytes, or null when there's no such account.
    async account(address) {
      const r = await rpc.call("getAccountInfo", [address, { encoding: "base64", commitment: "confirmed" }]);
      if (!r?.value) return null;
      return { data: fromBase64(r.value.data[0]), owner: r.value.owner, lamports: r.value.lamports, slot: r.context?.slot ?? null };
    },
    async rentFor(bytes) { return rpc.call("getMinimumBalanceForRentExemption", [bytes, { commitment: "confirmed" }]); },
    async blockhash() {
      const r = await rpc.call("getLatestBlockhash", [{ commitment: "confirmed" }]);
      return { blockhash: r.value.blockhash, lastValidBlockHeight: r.value.lastValidBlockHeight };
    },
    async slotTime() {
      const slot = await rpc.call("getSlot", [{ commitment: "confirmed" }]);
      const t = await rpc.call("getBlockTime", [slot]).catch(() => null);
      return { slot, time: t };
    },
    // A dry run: the chain runs the transaction without anyone's signature and changes nothing. read: addresses whose
    // state after the run comes back too (how a trade learns what it would get before anything is signed).
    async simulate({ payer, instructions, read = [] }) {
      await chain.isDevnet();
      const { blockhash } = await chain.blockhash();
      const msg = fits(compileMessage({ payer, instructions, blockhash }));
      const cfg = { encoding: "base64", sigVerify: false, replaceRecentBlockhash: true, commitment: "confirmed", ...(read.length ? { accounts: { encoding: "base64", addresses: read } } : {}) };
      const r = await rpc.call("simulateTransaction", [unsignedTransaction(msg), cfg]);
      const v = r.value ?? {};
      const accounts = read.length ? (v.accounts ?? []).map((a) => (a ? { data: fromBase64(a.data[0]), owner: a.owner, lamports: a.lamports } : null)) : [];
      return { ok: !v.err, err: v.err ?? null, logs: v.logs ?? [], units: v.unitsConsumed ?? null, why: v.err ? explain(v.err, v.logs) : null, accounts };
    },
    // The transactions that touched an address, oldest first (devnet keeps the most recent ones; failed ones left out).
    async history(address, limit = 100) {
      const r = await rpc.call("getSignaturesForAddress", [address, { limit, commitment: "confirmed" }]);
      return (r ?? []).filter((x) => !x.err).map((x) => x.signature).reverse();
    },
    // A confirmed transaction as the chain keeps it (instructions, logs, error), or null when devnet doesn't have it.
    async transaction(signature) {
      return rpc.call("getTransaction", [signature, { encoding: "json", commitment: "confirmed", maxSupportedTransactionVersion: 0 }]);
    },
    // What the chain knows of a signature now: { state: "landed", slot, confirmed } | { state: "failed", why } |
    // { state: "none" }. history: also look past the most recent blocks (for a transaction from an earlier run).
    async status(signature, history = true) {
      const st = await rpc.call("getSignatureStatuses", [[signature], { searchTransactionHistory: history }]);
      const s = st?.value?.[0];
      if (!s) return { state: "none" };
      if (s.err) return { state: "failed", why: explain(s.err) };
      return { state: "landed", slot: s.slot, confirmed: s.confirmationStatus === "confirmed" || s.confirmationStatus === "finalized" };
    },
    // Waits until the chain says a signature was confirmed (-> { signature, slot }), ran and failed (throws "failed"),
    // or can no longer run because its blockhash is past (throws "expired", only after one more look with history, in
    // case it ran while the answer was being lost). rebroadcast(): sends the same signed bytes again every few looks
    // while the blockhash is still good, which the chain takes once however many copies reach it.
    async confirm(signature, lastValidBlockHeight, { rebroadcast = null } = {}) {
      for (let i = 0; ; i++) {
        const s = await chain.status(signature, false);
        if (s.state === "failed") throw new ChainError(`it ran and failed: ${s.why}`, { kind: "failed", signature });
        if (s.state === "landed" && s.confirmed) return { signature, slot: s.slot };
        if (i % 5 === 4 && s.state === "none") {
          const h = await rpc.call("getBlockHeight", [{ commitment: "confirmed" }]);
          if (h > lastValidBlockHeight) {
            const again = await chain.status(signature, true);
            if (again.state === "failed") throw new ChainError(`it ran and failed: ${again.why}`, { kind: "failed", signature });
            if (again.state === "landed") { if (again.confirmed) return { signature, slot: again.slot }; }
            else throw new ChainError("it wasn't confirmed before its blockhash ran out, so it didn't happen; run the command again", { kind: "expired", signature });
          } else if (rebroadcast) await rebroadcast().catch(() => {});
        }
        await clock.sleep(1500);
      }
    },
    // Signs (with keypairs on the phone, or with sign: the visitor's wallet), sends, and waits until the chain says
    // confirmed (or the blockhash runs out). sign(message) -> { wire, signature }; it must sign exactly these bytes.
    // beforeSend({ signature, lastValidBlockHeight }) runs once it's signed and before it leaves, so the caller can write
    // down what's about to happen (lib/journal.mjs) and a later run can look it up if this one loses the answer.
    // Losing the signal never turns into a wrong "it failed": anything but the RPC's own "no" (the chain's dry run of it
    // before sending) is looked up on the chain. If the signal is gone for good before the chain answers, it throws
    // kind "unknown" with the signature: it may or may not have run, and nothing is assumed either way.
    async send({ payer, instructions, keypairs, sign = null, onEvent = () => {}, beforeSend = null }) {
      await chain.isDevnet();
      const { blockhash, lastValidBlockHeight } = await chain.blockhash();
      const msg = fits(compileMessage({ payer, instructions, blockhash }));
      if (!sign && !signWithKeys) throw new Error("nothing to sign with");
      const signed = sign ? await sign(msg) : signWithKeys(msg, keypairs);
      const signature = signed.signature;
      onEvent({ type: "signed", signature });
      if (beforeSend) await beforeSend({ signature, lastValidBlockHeight });
      const wire = toBase64(signed.wire);
      const push = (again = false) => rpc.call("sendTransaction", [wire, again ? { encoding: "base64", skipPreflight: true, maxRetries: 0 } : { encoding: "base64", preflightCommitment: "confirmed", maxRetries: 3 }]);
      try { await push(); }
      catch (e) {
        // The RPC's own "no" comes from its dry run of the transaction. If the signal cut an earlier answer and the client
        // sent the same bytes again, that dry run says it already ran: the chain is asked before anything is called refused.
        const ran = e.kind === "rpc" ? await chain.status(signature, true).catch(() => null) : null;
        if (e.kind === "rpc" && ran?.state !== "landed") throw new ChainError(`the chain refused it before it ran: ${e.message}`, { kind: "refused", logs: e.data?.logs ?? null, signature });
        if (e.kind === "budget") throw new ChainError(`it wasn't sent: ${e.message}`, { kind: "budget", signature });
        // No answer to the send itself: it may have left before the signal went. The chain says which.
        onEvent({ type: "unsure", signature, why: e.message });
      }
      onEvent({ type: "sent", signature });
      try { return await chain.confirm(signature, lastValidBlockHeight, { rebroadcast: () => push(true) }); }
      catch (e) {
        if (e instanceof ChainError) throw e;
        throw new ChainError(`the signal went before devnet said whether it ran (${e.message}), so it may or may not have; nothing is assumed. Run the same command again: it looks this transaction up on the chain first and doesn't repeat it if it went through`, { kind: "unknown", signature });
      }
    },
    async airdrop(address, sol = 1) {
      await chain.isDevnet();
      const sig = await rpc.call("requestAirdrop", [address, Math.round(sol * LAMPORTS), { commitment: "confirmed" }]);
      for (let i = 0; i < 40; i++) {
        const s = (await rpc.call("getSignatureStatuses", [[sig]])).value?.[0];
        if (s?.err) throw new ChainError(`the airdrop failed: ${JSON.stringify(s.err)}`, { signature: sig });
        if (s?.confirmationStatus === "confirmed" || s?.confirmationStatus === "finalized") return { signature: sig };
        await clock.sleep(1500);
      }
      throw new ChainError("the airdrop wasn't confirmed within a minute; check the balance in a while", { kind: "expired", signature: sig });
    },
  };
  return chain;
}

function fits(msg) {
  const n = wireSize(msg);
  if (n > MAX_TX_BYTES) throw new ChainError(`the transaction would be ${n} bytes and Solana takes at most ${MAX_TX_BYTES}, so nothing was sent`, { kind: "too-big" });
  return msg;
}

// The pm-AMM program's own error numbers in words. Each one's name in the program's interface file is beside it, and
// tests/pmamm.test.mjs checks every number here against that file.
export const PM_ERRORS = {
  6000: ["MarketAlreadyResolved", "the market has already been settled"],
  6001: ["MarketNotResolved", "the market isn't settled yet"],
  6002: ["MarketExpired", "the market's window has ended, so it takes no more trades"],
  6003: ["MarketNotExpired", "the market's window hasn't ended yet"],
  6004: ["InsufficientLiquidity", "the market or the wallet doesn't hold enough for that"],
  6005: ["InsufficientOutput", "the price moved past your limit before the trade ran (nothing was traded)"],
  6006: ["InsufficientBalance", "the wallet doesn't hold enough of that side"],
  6007: ["SlippageExceeded", "the price moved past your limit before the trade ran (nothing was traded)"],
  6008: ["Unauthorized", "only the market's opener can do that"],
  6009: ["InvalidPrice", "the starting price is out of range"],
  6013: ["InvalidBudget", "that amount isn't allowed"],
  6015: ["InsufficientVault", "the market's vault doesn't hold enough for that"],
  6016: ["InvalidName", "the market's name is too long or empty"],
};
export function explain(err, logs = []) {
  const custom = err?.InstructionError?.[1]?.Custom;
  if (custom != null) return PM_ERRORS[custom] ? `${PM_ERRORS[custom][1]} (program error ${custom})` : `program error ${custom}`;
  const text = JSON.stringify(err);
  if (/InsufficientFundsForRent|insufficient lamports|InsufficientFunds/i.test(text + (logs ?? []).join(" "))) return "the wallet doesn't hold enough devnet SOL for this (rugodds wallet says how to get some)";
  if (/AccountNotFound/.test(text)) return "the wallet has no devnet SOL yet (rugodds wallet says how to get some)";
  if ((logs ?? []).some((l) => /insufficient funds/i.test(l))) return "the wallet doesn't hold enough play dollars for this";
  return text;
}
