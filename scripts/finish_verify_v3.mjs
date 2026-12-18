import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import dotenv from "dotenv";
import { createAccount, createClient } from "genlayer-js";
import { studionet } from "genlayer-js/chains";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(__dirname, "..");
dotenv.config({ path: path.join(root, ".env") });

const ADDRESS = "0x0e41Cc4fBB9b55a2e39f5948EC40E53C878484AC";
const EXPLORER = "https://studio.genlayer.com/api/explorer/transactions/";
const RPC = "https://studio.genlayer.com/api";
const RAW = "https://raw.githubusercontent.com/richeroveis/arena-veritas/main/docs/evidence";

const PRIZE = 2n * 10n ** 15n;
const BOND = 10n ** 15n;
const SURPLUS = 5n * 10n ** 14n;
const PROTEST_BOND = 10n ** 15n;
const SOFT_FAIL_VAL = 10n ** 16n;

const SUB_W = 300n;
const MATCH_W = 60n;
const PROTEST_W = 300n;
const VTO_W = 3600n;

const FINAL_STATES = new Set(["FINALIZED", "REJECTED", "ERROR", "FAILED"]);
const log = (m) => console.log(new Date().toISOString().slice(11, 19), m);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const burners = JSON.parse(fs.readFileSync(path.join(root, "evidence/_burners.json"), "utf8"));
const mk = (pk) => {
  const account = createAccount(pk);
  return Object.assign(createClient({ chain: studionet, account }), { _addr: account.address });
};
const org = mk(process.env.GENLAYER_PRIVATE_KEY);
const fa = mk(burners.finalistA.pk);
const fb = mk(burners.finalistB.pk);
const bs = mk(burners.bystander.pk);

async function loadCalldataAddress() {
  const require = createRequire(import.meta.url);
  const distDir = path.dirname(require.resolve("genlayer-js"));
  for (const file of fs.readdirSync(distDir).filter((f) => /^chunk-.*\.js$/.test(f))) {
    const full = path.join(distDir, file);
    if (/CalldataAddress = class/.test(fs.readFileSync(full, "utf8"))) {
      const mod = await import(pathToFileURL(full).href);
      if (mod.CalldataAddress) return mod.CalldataAddress;
    }
  }
  throw new Error("CalldataAddress not found in genlayer-js dist");
}
const CalldataAddress = await loadCalldataAddress();
const addrArg = (hex) => {
  const clean = String(hex).replace(/^0x/, "").toLowerCase();
  const bytes = new Uint8Array(20);
  for (let i = 0; i < 20; i += 1) bytes[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  return new CalldataAddress(bytes);
};

async function ethBalance(addr) {
  const res = await fetch(RPC, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_getBalance", params: [addr, "latest"] }),
  }).then((r) => r.json());
  return BigInt(res.result);
}

async function waitFinalized(hash, label) {
  for (let i = 0; i < 150; i += 1) {
    try {
      const r = await fetch(EXPLORER + hash);
      if (r.ok) {
        const j = await r.json();
        const t = j?.transaction;
        if (t && FINAL_STATES.has(String(t.status))) {
          const votes = (t.consensus_data?.validators ?? []).map((v) => ({
            address: v.address ?? null,
            vote: v.vote ?? null,
            result: v.result ? Buffer.from(v.result, "base64").toString("utf8").replace(/[^\x20-\x7e]/g, ".").slice(0, 140) : null,
          }));
          const distinctResults = [...new Set(votes.map((v) => v.result).filter((x) => x && x !== "idle"))];
          const consensusStatus = t.consensus_status ?? t.consensus_data?.consensus_status ?? null;
          log(`${label} -> ${t.status} consensus=${consensusStatus ?? "?"} results=${JSON.stringify(distinctResults)}`);
          return { label, hash, status: t.status, consensus_status: consensusStatus, votes, distinct_results: distinctResults };
        }
      }
    } catch {
      // retry
    }
    await sleep(5000);
  }
  throw new Error(`Timeout waiting for ${label} (${hash})`);
}

function assertTxOk(rec) {
  if (rec.status !== "FINALIZED") throw new Error(`${rec.label} not FINALIZED: ${rec.status}`);
  if (rec.distinct_results.some((r) => r.includes("exit_code 1") || r.includes("invalid_contract") || r.includes("VM_ERROR"))) {
    throw new Error(`${rec.label} execution failed: ${JSON.stringify(rec.distinct_results)}`);
  }
}

async function sendWrite(client, label, fn, args, value = 0n) {
  log(`estimating & sending ${label}...`);
  let est;
  try {
    est = await client.estimateTransactionFeesForWrite({ address: ADDRESS, functionName: fn, args, value });
  } catch {
    const policy = await client.getCurrentFeePolicy();
    const floor = BigInt(policy?.executionBudgetFloor ?? 80_000_000_000_000n);
    est = await client.estimateTransactionFees({
      leaderTimeunitsAllocation: 125n,
      validatorTimeunitsAllocation: 250n,
      executionBudgetPerRound: floor + 10_000_000_000_000n,
      totalMessageFees: 0n,
      appealRounds: 1n,
      rotations: [1n, 1n],
    });
  }
  const hash = await client.writeContract({
    address: ADDRESS,
    functionName: fn,
    args,
    value,
    fees: { distribution: est.distribution, feeValue: est.feeValue },
  });
  const rec = await waitFinalized(hash, label);
  assertTxOk(rec);
  return rec;
}

const codeLf = fs.readFileSync(path.join(root, "contracts/arena_veritas.py"), "utf8").replace(/\r\n/g, "\n");
const localSha = crypto.createHash("sha256").update(Buffer.from(codeLf, "utf8")).digest("hex");

const txs = [];

// 1. Register cs2-major-v3 and valorant-void-v3 with live reachable evidence URLs
for (const [label, mid, title, game, tele] of [
  ["register_cs2_major", "cs2-major-v3", "CS2 Major Grand Final v3", "CS2", `${RAW}/cs2-major-telemetry.html`],
  ["register_val_void", "valorant-void-v3", "Valorant Sovereign Void v3", "Valorant", `${RAW}/valorant-sovereign-telemetry.html`],
]) {
  const rec = await sendWrite(org, label, "register_tournament_payable", [
    mid, title, game, PRIZE, BOND, PROTEST_BOND,
    tele, `${RAW}/av-rulebook.html`,
    SUB_W, MATCH_W, PROTEST_W, VTO_W,
    addrArg(fa._addr), addrArg(fb._addr),
  ], 0n);
  txs.push(rec);
}

// 2. Post bonds (finalistA overpays by SURPLUS on cs2-major-v3)
for (const [label, c, mid, val] of [
  ["bond_cs2_a", fa, "cs2-major-v3", BOND + SURPLUS],
  ["bond_cs2_b", fb, "cs2-major-v3", BOND],
  ["bond_void_a", fa, "valorant-void-v3", BOND],
]) {
  txs.push(await sendWrite(c, label, "post_competitor_bond_payable", [mid], val));
}

// 3. Submit telemetry
txs.push(await sendWrite(fa, "submit_telemetry_cs2_a", "submit_tournament_telemetry", ["cs2-major-v3", "finalistA demo tick hash verified"]));

// 4. Soft-fail payable rejection + real EOA eth_getBalance claim proof (bystander)
txs.push(await sendWrite(bs, "soft_fail_bystander", "post_competitor_bond_payable", ["cs2-major-v3"], SOFT_FAIL_VAL));
const bsBefore = await ethBalance(bs._addr);
const claimBsRec = await sendWrite(bs, "claim_refundable_bystander", "claim_refundable_balance", []);
txs.push(claimBsRec);
await sleep(5000);
const bsAfter = await ethBalance(bs._addr);
const bsDelta = bsAfter - bsBefore;
log(`EOA eth_getBalance proof (bystander): before=${bsBefore} after=${bsAfter} delta=${bsDelta} wei`);
if (bsDelta <= 0n) throw new Error(`Bystander EOA balance did not increase: ${bsDelta}`);

// 5. Wait for match_close_epoch on cs2-major-v3 and run live consensus verify_match_telemetry
let cs2View = await org.readContract({ address: ADDRESS, functionName: "get_match", args: ["cs2-major-v3"] });
const nowSec = () => Math.floor(Date.now() / 1000);
while (nowSec() < Number(cs2View.match_close_epoch) + 5) {
  const waitS = Number(cs2View.match_close_epoch) + 5 - nowSec();
  log(`waiting ${waitS}s for cs2-major-v3 match_close_epoch...`);
  await sleep(Math.min(waitS, 15) * 1000);
}
const verRec = await sendWrite(org, "verify_cs2_major", "verify_match_telemetry", ["cs2-major-v3"]);
txs.push(verRec);

// 6. Wait for submission_close_epoch on valorant-void-v3, mark void & refund
let voidView = await org.readContract({ address: ADDRESS, functionName: "get_match", args: ["valorant-void-v3"] });
while (nowSec() < Number(voidView.submission_close_epoch) + 5) {
  const waitS = Number(voidView.submission_close_epoch) + 5 - nowSec();
  log(`waiting ${waitS}s for valorant-void-v3 submission_close_epoch...`);
  await sleep(Math.min(waitS, 20) * 1000);
}
txs.push(await sendWrite(org, "mark_void_no_contest", "mark_void_no_contest", ["valorant-void-v3"]));
txs.push(await sendWrite(org, "claim_abandoned_void", "claim_abandoned_match_refund", ["valorant-void-v3"]));

// 7. Wait for protest_deadline_epoch on cs2-major-v3, settle, and claim EOA refunds
cs2View = await org.readContract({ address: ADDRESS, functionName: "get_match", args: ["cs2-major-v3"] });
while (nowSec() < Number(cs2View.protest_deadline_epoch) + 5) {
  const waitS = Number(cs2View.protest_deadline_epoch) + 5 - nowSec();
  log(`waiting ${waitS}s for cs2-major-v3 protest_deadline_epoch...`);
  await sleep(Math.min(waitS, 20) * 1000);
}
txs.push(await sendWrite(org, "settle_cs2_major", "claim_tournament_settlement", ["cs2-major-v3"]));

const faBefore = await ethBalance(fa._addr);
const claimFaRec = await sendWrite(fa, "claim_refundable_fa", "claim_refundable_balance", []);
txs.push(claimFaRec);
await sleep(5000);
const faAfter = await ethBalance(fa._addr);
log(`EOA eth_getBalance proof (finalistA): before=${faBefore} after=${faAfter} delta=${faAfter - faBefore} wei`);

const fbBefore = await ethBalance(fb._addr);
const claimFbRec = await sendWrite(fb, "claim_refundable_fb", "claim_refundable_balance", []);
txs.push(claimFbRec);
await sleep(5000);
const fbAfter = await ethBalance(fb._addr);
log(`EOA eth_getBalance proof (finalistB): before=${fbBefore} after=${fbAfter} delta=${fbAfter - fbBefore} wei`);

const summary = await org.readContract({ address: ADDRESS, functionName: "get_custody_accounting_summary", args: [] });
const leaderboard = await org.readContract({ address: ADDRESS, functionName: "get_tournament_leaderboard", args: [] });

const bigintJson = (_k, v) => (typeof v === "bigint" ? v.toString() : v);
const evidence = {
  project: "ArenaVeritas",
  contract_address: ADDRESS,
  chain: "studionet",
  chain_id: 61999,
  contract_sha256: localSha,
  runner_pin: "py-genlayer:1jb45aa8ynh2a9c9xn3b7qqh8sm5q93hwfp7jqmwsfhh8jpz09h6",
  explorer_url: `https://explorer-studio.genlayer.com/address/${ADDRESS}`,
  eoa_payout_proofs: {
    bystander: { address: bs._addr, before_wei: bsBefore.toString(), after_wei: bsAfter.toString(), delta_wei: bsDelta.toString(), tx: claimBsRec.hash },
    finalistA: { address: fa._addr, before_wei: faBefore.toString(), after_wei: faAfter.toString(), delta_wei: (faAfter - faBefore).toString(), tx: claimFaRec.hash },
    finalistB: { address: fb._addr, before_wei: fbBefore.toString(), after_wei: fbAfter.toString(), delta_wei: (fbAfter - fbBefore).toString(), tx: claimFbRec.hash },
  },
  transactions: txs.map((t) => ({ label: t.label, hash: t.hash, status: t.status, consensus_status: t.consensus_status, distinct_results: t.distinct_results })),
  final_summary: summary,
  final_leaderboard: leaderboard,
  updated_at: new Date().toISOString(),
};
fs.writeFileSync(path.join(root, "evidence/studionet_live_lifecycle.json"), JSON.stringify(evidence, bigintJson, 2));
fs.writeFileSync(path.join(root, "frontend/.env"), `VITE_CONTRACT_ADDRESS=${ADDRESS}\nVITE_RPC_URL=https://rpc.testnet-chain.genlayer.com\nVITE_CHAIN_ID=61999\n`);
log("ALL LIVE STUDIONET GATES VERIFIED AND EVIDENCE SAVED!");
