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

const EXPLORER = "https://studio.genlayer.com/api/explorer/transactions/";
const RPC = "https://studio.genlayer.com/api";
const RAW = "https://raw.githubusercontent.com/richeroveis/arena-veritas/main/docs/evidence";

const FUND_AVT = 10n ** 16n;        // 0.01 GEN -> AVT vault
const PRIZE = 2n * 10n ** 15n;      // 0.002 AVT per bracket
const BOND = 10n ** 15n;            // 0.001 GEN bond
const SURPLUS = 5n * 10n ** 14n;    // 0.0005 GEN overpayment surplus
const PROTEST_BOND = 10n ** 15n;    // 0.001 GEN protest bond
const SOFT_FAIL_VAL = 10n ** 16n;   // 0.01 GEN soft-fail test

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
            result: v.result ? Buffer.from(v.result, "base64").toString("utf8").replace(/[^\x20-\x7e]/g, ".").slice(0, 120) : null,
          }));
          const distinctResults = [...new Set(votes.map((v) => v.result).filter((x) => x && x !== "idle"))];
          const consensusStatus = t.consensus_status ?? t.consensus_data?.consensus_status ?? null;
          log(`${label} -> ${t.status} consensus=${consensusStatus ?? "?"} results=${JSON.stringify(distinctResults)}`);
          return {
            label,
            hash,
            status: t.status,
            consensus_status: consensusStatus,
            to_address: t.to_address ?? null,
            contract_address: t.data?.contract_address ?? t.to_address ?? null,
            votes,
            distinct_results: distinctResults,
            raw_tx: t,
          };
        }
      }
    } catch {
      // retry on transient network blip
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

async function sendWrite(client, address, label, fn, args, value = 0n) {
  log(`estimating & sending ${label}...`);
  let est;
  try {
    est = await client.estimateTransactionFeesForWrite({ address, functionName: fn, args, value });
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
    address,
    functionName: fn,
    args,
    value,
    fees: { distribution: est.distribution, feeValue: est.feeValue },
  });
  const rec = await waitFinalized(hash, label);
  assertTxOk(rec);
  return rec;
}

const txs = [];
const codeBuf = fs.readFileSync(path.join(root, "contracts/arena_veritas.py"));
const codeLf = codeBuf.toString("utf8").replace(/\r\n/g, "\n");
const localSha = crypto.createHash("sha256").update(Buffer.from(codeLf, "utf8")).digest("hex");
log(`local LF sha256: ${localSha}`);

log("deploying ArenaVeritas to studionet...");
const feePolicy = await org.getCurrentFeePolicy();
const budgetFloor = BigInt(feePolicy?.executionBudgetFloor ?? 80_000_000_000_000n);
const deployFees = await org.estimateTransactionFees({
  leaderTimeunitsAllocation: 125n,
  validatorTimeunitsAllocation: 250n,
  executionBudgetPerRound: budgetFloor + 20_000_000_000_000n,
  totalMessageFees: 0n,
  appealRounds: 1n,
  rotations: [1n, 1n],
});
const deployHash = await org.deployContract({
  code: codeLf,
  args: [addrArg("0x" + "11".repeat(20)), "AVT"],
  fees: { distribution: deployFees.distribution, feeValue: deployFees.feeValue },
});
const deployRec = await waitFinalized(deployHash, "deploy");
assertTxOk(deployRec);
const ADDRESS = deployRec.contract_address || deployRec.to_address;
if (!ADDRESS) throw new Error("Deploy did not return contract address");
log(`DEPLOYED AT: ${ADDRESS}`);
txs.push({ label: "deploy", hash: deployHash, status: deployRec.status, distinct_results: deployRec.distinct_results });

// Verify deployed on-chain code sha256 matches local LF sha256
const codeRpc = await fetch(RPC, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "gen_getContractCode", params: [ADDRESS] }),
}).then((r) => r.json());
const chainCode = Buffer.from(codeRpc.result, "base64");
const chainSha = crypto.createHash("sha256").update(chainCode).digest("hex");
log(`chain code sha256: ${chainSha} (match=${chainSha === localSha})`);
if (chainSha !== localSha) throw new Error("Deployed code sha256 mismatch!");

// 1. Fund AVT prize vault
const fundRec = await sendWrite(org, ADDRESS, "fund_prize_vault_payable", "fund_prize_vault_payable", [], FUND_AVT);
txs.push({ label: fundRec.label, hash: fundRec.hash, status: fundRec.status, distinct_results: fundRec.distinct_results });

// 2. Register two brackets
const regCs2 = await sendWrite(org, ADDRESS, "register_cs2", "register_tournament_payable", [
  "cs2-grand-final-v3",
  "CS2 Major Grand Final v3",
  "CS2",
  PRIZE,
  BOND,
  PROTEST_BOND,
  `${RAW}/cs2-telemetry.html`,
  `${RAW}/cs2-rulebook.html`,
  SUB_W, MATCH_W, PROTEST_W, VTO_W,
  addrArg(fa._addr), addrArg(fb._addr),
], 0n);
txs.push({ label: regCs2.label, hash: regCs2.hash, status: regCs2.status, distinct_results: regCs2.distinct_results });

const regVoid = await sendWrite(org, ADDRESS, "register_void", "register_tournament_payable", [
  "void-bracket-v3",
  "Void No-Contest Bracket v3",
  "Valorant",
  PRIZE,
  BOND,
  PROTEST_BOND,
  `${RAW}/valorant-telemetry.html`,
  `${RAW}/valorant-rulebook.html`,
  SUB_W, MATCH_W, PROTEST_W, VTO_W,
  addrArg(fa._addr), addrArg(fb._addr),
], 0n);
txs.push({ label: regVoid.label, hash: regVoid.hash, status: regVoid.status, distinct_results: regVoid.distinct_results });

// 3. Post competitor bonds (finalistA overpays by SURPLUS on cs2)
for (const [label, c, mid, val] of [
  ["bond_cs2_a", fa, "cs2-grand-final-v3", BOND + SURPLUS],
  ["bond_cs2_b", fb, "cs2-grand-final-v3", BOND],
  ["bond_void_a", fa, "void-bracket-v3", BOND],
]) {
  const rec = await sendWrite(c, ADDRESS, label, "post_competitor_bond_payable", [mid], val);
  txs.push({ label: rec.label, hash: rec.hash, status: rec.status, distinct_results: rec.distinct_results });
}

// 4. Submit telemetry
const subRec = await sendWrite(fa, ADDRESS, "submit_telemetry_cs2_a", "submit_tournament_telemetry", ["cs2-grand-final-v3", "finalistA demo tick hash verified"]);
txs.push({ label: subRec.label, hash: subRec.hash, status: subRec.status, distinct_results: subRec.distinct_results });

// 5. Soft-fail payable rejection by bystander + real EOA eth_getBalance claim proof
const sfRec = await sendWrite(bs, ADDRESS, "soft_fail_bystander", "post_competitor_bond_payable", ["cs2-grand-final-v3"], SOFT_FAIL_VAL);
txs.push({ label: sfRec.label, hash: sfRec.hash, status: sfRec.status, distinct_results: sfRec.distinct_results });

const rejReason = await bs.readContract({ address: ADDRESS, functionName: "get_last_payable_rejection", args: [addrArg(bs._addr)] });
const refBalBs = await bs.readContract({ address: ADDRESS, functionName: "get_refundable_balance", args: [addrArg(bs._addr)] });
log(`bystander rejection="${rejReason}" refundable=${refBalBs}`);
if (rejReason !== "caller is not a listed finalist") throw new Error("Unexpected soft-fail reason: " + rejReason);

const bsBefore = await ethBalance(bs._addr);
const claimBsRec = await sendWrite(bs, ADDRESS, "claim_refundable_bystander", "claim_refundable_balance", []);
txs.push({ label: claimBsRec.label, hash: claimBsRec.hash, status: claimBsRec.status, distinct_results: claimBsRec.distinct_results });
await sleep(5000);
const bsAfter = await ethBalance(bs._addr);
const bsDelta = bsAfter - bsBefore;
log(`EOA eth_getBalance proof (bystander): before=${bsBefore} after=${bsAfter} delta=${bsDelta} wei`);
if (bsDelta <= 0n) throw new Error(`EOA balance did not increase! delta=${bsDelta}`);

// 6. Wait for match_close_epoch on cs2-grand-final-v3 and run live consensus verification
let cs2View = await org.readContract({ address: ADDRESS, functionName: "get_match", args: ["cs2-grand-final-v3"] });
const nowSec = () => Math.floor(Date.now() / 1000);
while (nowSec() < Number(cs2View.match_close_epoch) + 5) {
  const waitS = Number(cs2View.match_close_epoch) + 5 - nowSec();
  log(`waiting ${waitS}s for cs2 match_close_epoch...`);
  await sleep(Math.min(waitS, 15) * 1000);
}

const verRec = await sendWrite(org, ADDRESS, "verify_cs2", "verify_match_telemetry", ["cs2-grand-final-v3"]);
txs.push({ label: verRec.label, hash: verRec.hash, status: verRec.status, consensus_status: verRec.consensus_status, distinct_results: verRec.distinct_results });

// 7. Wait for submission_close_epoch on void-bracket-v3, mark void & refund
let voidView = await org.readContract({ address: ADDRESS, functionName: "get_match", args: ["void-bracket-v3"] });
while (nowSec() < Number(voidView.submission_close_epoch) + 5) {
  const waitS = Number(voidView.submission_close_epoch) + 5 - nowSec();
  log(`waiting ${waitS}s for void submission_close_epoch...`);
  await sleep(Math.min(waitS, 20) * 1000);
}
const markVoidRec = await sendWrite(org, ADDRESS, "mark_void_no_contest", "mark_void_no_contest", ["void-bracket-v3"]);
txs.push({ label: markVoidRec.label, hash: markVoidRec.hash, status: markVoidRec.status, distinct_results: markVoidRec.distinct_results });
const refundVoidRec = await sendWrite(org, ADDRESS, "claim_abandoned_void", "claim_abandoned_match_refund", ["void-bracket-v3"]);
txs.push({ label: refundVoidRec.label, hash: refundVoidRec.hash, status: refundVoidRec.status, distinct_results: refundVoidRec.distinct_results });

// 8. Wait for protest_deadline_epoch on cs2-grand-final-v3, settle, and claim EOA refunds
cs2View = await org.readContract({ address: ADDRESS, functionName: "get_match", args: ["cs2-grand-final-v3"] });
while (nowSec() < Number(cs2View.protest_deadline_epoch) + 5) {
  const waitS = Number(cs2View.protest_deadline_epoch) + 5 - nowSec();
  log(`waiting ${waitS}s for cs2 protest_deadline_epoch...`);
  await sleep(Math.min(waitS, 20) * 1000);
}
const settleRec = await sendWrite(org, ADDRESS, "settle_cs2", "claim_tournament_settlement", ["cs2-grand-final-v3"]);
txs.push({ label: settleRec.label, hash: settleRec.hash, status: settleRec.status, distinct_results: settleRec.distinct_results });

// Claim finalistA and finalistB refundable balances with EOA balance proof
const faBefore = await ethBalance(fa._addr);
const claimFaRec = await sendWrite(fa, ADDRESS, "claim_refundable_fa", "claim_refundable_balance", []);
txs.push({ label: claimFaRec.label, hash: claimFaRec.hash, status: claimFaRec.status, distinct_results: claimFaRec.distinct_results });
await sleep(5000);
const faAfter = await ethBalance(fa._addr);
log(`EOA eth_getBalance proof (finalistA): before=${faBefore} after=${faAfter} delta=${faAfter - faBefore} wei`);

const fbBefore = await ethBalance(fb._addr);
const claimFbRec = await sendWrite(fb, ADDRESS, "claim_refundable_fb", "claim_refundable_balance", []);
txs.push({ label: claimFbRec.label, hash: claimFbRec.hash, status: claimFbRec.status, distinct_results: claimFbRec.distinct_results });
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
  deploy_tx: deployHash,
  contract_sha256: chainSha,
  runner_pin: "py-genlayer:1jb45aa8ynh2a9c9xn3b7qqh8sm5q93hwfp7jqmwsfhh8jpz09h6",
  explorer_url: `https://explorer-studio.genlayer.com/address/${ADDRESS}`,
  eoa_payout_proofs: {
    bystander: { address: bs._addr, before_wei: bsBefore.toString(), after_wei: bsAfter.toString(), delta_wei: bsDelta.toString(), tx: claimBsRec.hash },
    finalistA: { address: fa._addr, before_wei: faBefore.toString(), after_wei: faAfter.toString(), delta_wei: (faAfter - faBefore).toString(), tx: claimFaRec.hash },
    finalistB: { address: fb._addr, before_wei: fbBefore.toString(), after_wei: fbAfter.toString(), delta_wei: (fbAfter - fbBefore).toString(), tx: claimFbRec.hash },
  },
  transactions: txs,
  final_summary: summary,
  final_leaderboard: leaderboard,
  updated_at: new Date().toISOString(),
};
fs.writeFileSync(path.join(root, "evidence/studionet_live_lifecycle.json"), JSON.stringify(evidence, bigintJson, 2));
fs.writeFileSync(path.join(root, "frontend/.env"), `VITE_CONTRACT_ADDRESS=${ADDRESS}\nVITE_RPC_URL=https://rpc.testnet-chain.genlayer.com\nVITE_CHAIN_ID=61999\n`);
log("ALL LIVE STUDIONET GATES VERIFIED AND EVIDENCE SAVED!");
