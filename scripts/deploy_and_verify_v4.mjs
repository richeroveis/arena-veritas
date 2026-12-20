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

// Generous window so open-desk-v4 stays OPEN for Steward testing.
const OPEN_SUB_W = 86400n;
const OPEN_MATCH_W = 3600n;
const OPEN_PROTEST_W = 3600n;
const OPEN_VTO_W = 86400n;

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
          const voteNames = votes.map((v) => v.vote).filter(Boolean);
          const consensusStatus = t.consensus_status ?? t.consensus_data?.consensus_status ?? null;
          log(`${label} -> ${t.status} votes=${JSON.stringify(voteNames)} results=${JSON.stringify(distinctResults)}`);
          return {
            label,
            hash,
            status: t.status,
            consensus_status: consensusStatus,
            votes: voteNames,
            to_address: t.to_address ?? null,
            contract_address: t.data?.contract_address ?? t.to_address ?? null,
            distinct_results: distinctResults,
          };
        }
      }
    } catch {
      // retry transient blip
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

async function fallbackFees(client, extra = 10_000_000_000_000n) {
  const policy = await client.getCurrentFeePolicy();
  const floor = BigInt(policy?.executionBudgetFloor ?? 80_000_000_000_000n);
  return client.estimateTransactionFees({
    leaderTimeunitsAllocation: 125n,
    validatorTimeunitsAllocation: 250n,
    executionBudgetPerRound: floor + extra,
    totalMessageFees: 0n,
    appealRounds: 1n,
    rotations: [1n, 1n],
  });
}

async function sendWrite(client, address, label, fn, args, value = 0n) {
  log(`estimating & sending ${label}...`);
  let est;
  try {
    est = await client.estimateTransactionFeesForWrite({ address, functionName: fn, args, value });
  } catch {
    est = await fallbackFees(client);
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
const codeLf = fs.readFileSync(path.join(root, "contracts/arena_veritas.py"), "utf8").replace(/\r\n/g, "\n");
const localSha = crypto.createHash("sha256").update(Buffer.from(codeLf, "utf8")).digest("hex");
log(`local LF sha256: ${localSha}`);

// 1. Deploy fixed contract
log("deploying ArenaVeritas v4 to studionet...");
const deployFees = await fallbackFees(org, 20_000_000_000_000n);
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
txs.push({ label: "deploy", hash: deployHash, status: deployRec.status, votes: deployRec.votes, distinct_results: deployRec.distinct_results });

// Verify on-chain code SHA-256
const codeRpc = await fetch(RPC, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "gen_getContractCode", params: [ADDRESS] }),
}).then((r) => r.json());
const chainSha = crypto.createHash("sha256").update(Buffer.from(codeRpc.result, "base64")).digest("hex");
log(`chain code sha256: ${chainSha} (match=${chainSha === localSha})`);
if (chainSha !== localSha) throw new Error("Deployed code sha256 mismatch!");

// 2. Fund AVT prize vault
txs.push(await sendWrite(org, ADDRESS, "fund_prize_vault_payable", "fund_prize_vault_payable", [], FUND_AVT));

// 3. Register cs2-major-v4 (will be activated via leaderboard bond_required_wei & settled)
//    and open-desk-v4 (stays OPEN on leaderboard for Steward click-through testing).
txs.push(await sendWrite(org, ADDRESS, "register_cs2_major", "register_tournament_payable", [
  "cs2-major-v4",
  "CS2 Major Grand Final v4",
  "CS2",
  PRIZE,
  BOND,
  PROTEST_BOND,
  `${RAW}/cs2-major-telemetry.html`,
  `${RAW}/av-rulebook.html`,
  SUB_W, MATCH_W, PROTEST_W, VTO_W,
  addrArg(fa._addr), addrArg(fb._addr),
], 0n));

txs.push(await sendWrite(org, ADDRESS, "register_open_desk", "register_tournament_payable", [
  "open-desk-v4",
  "Valorant Open Desk Bracket v4",
  "Valorant",
  PRIZE,
  BOND,
  PROTEST_BOND,
  `${RAW}/valorant-sovereign-telemetry.html`,
  `${RAW}/av-rulebook.html`,
  OPEN_SUB_W, OPEN_MATCH_W, OPEN_PROTEST_W, OPEN_VTO_W,
  addrArg(fa._addr), addrArg(fb._addr),
], 0n));

// 4. Read leaderboard and explicitly assert bond_required_wei is present & non-null on both OPEN brackets!
const openLeaderboard = await org.readContract({ address: ADDRESS, functionName: "get_tournament_leaderboard", args: [] });
const cs2Open = openLeaderboard.find((r) => r.match_id === "cs2-major-v4");
const deskOpen = openLeaderboard.find((r) => r.match_id === "open-desk-v4");
if (!cs2Open || cs2Open.bond_required_wei === undefined || cs2Open.bond_required_wei === null) {
  throw new Error("CRITICAL: cs2-major-v4 missing bond_required_wei on leaderboard!");
}
if (!deskOpen || deskOpen.bond_required_wei === undefined || deskOpen.bond_required_wei === null) {
  throw new Error("CRITICAL: open-desk-v4 missing bond_required_wei on leaderboard!");
}
const lbBondWei = BigInt(cs2Open.bond_required_wei);
log(`LIVE LEADERBOARD PROOF: cs2-major-v4 bond_required_wei=${lbBondWei} status=${cs2Open.status} | open-desk-v4 bond_required_wei=${deskOpen.bond_required_wei} status=${deskOpen.status}`);
if (lbBondWei !== BOND) throw new Error(`Unexpected bond_required_wei: ${lbBondWei}`);

// 5. Listed finalists post bond using the EXACT bond_required_wei returned by the leaderboard!
txs.push(await sendWrite(fa, ADDRESS, "bond_cs2_a_from_lb", "post_competitor_bond_payable", ["cs2-major-v4"], lbBondWei + SURPLUS));
txs.push(await sendWrite(fb, ADDRESS, "bond_cs2_b_from_lb", "post_competitor_bond_payable", ["cs2-major-v4"], lbBondWei));

const activatedRow = await org.readContract({ address: ADDRESS, functionName: "get_match", args: ["cs2-major-v4"] });
log(`after finalist bonds: cs2-major-v4 status=${activatedRow.status} bond_required_wei=${activatedRow.bond_required_wei} bond_a=${activatedRow.bond_a_wei} bond_b=${activatedRow.bond_b_wei}`);
if (activatedRow.status !== "ACTIVE") throw new Error(`Expected ACTIVE, got ${activatedRow.status}`);

// 6. Submit telemetry
txs.push(await sendWrite(fa, ADDRESS, "submit_telemetry_cs2_a", "submit_tournament_telemetry", ["cs2-major-v4", "finalistA demo tick hash verified"]));

// 7. Soft-fail payable rejection by bystander + real EOA eth_getBalance claim proof
txs.push(await sendWrite(bs, ADDRESS, "soft_fail_bystander", "post_competitor_bond_payable", ["cs2-major-v4"], SOFT_FAIL_VAL));
const rejReason = await bs.readContract({ address: ADDRESS, functionName: "get_last_payable_rejection", args: [addrArg(bs._addr)] });
log(`bystander rejection="${rejReason}"`);
if (rejReason !== "caller is not a listed finalist") throw new Error("Unexpected soft-fail reason: " + rejReason);

const bsBefore = await ethBalance(bs._addr);
const claimBsRec = await sendWrite(bs, ADDRESS, "claim_refundable_bystander", "claim_refundable_balance", []);
txs.push(claimBsRec);
await sleep(5000);
const bsAfter = await ethBalance(bs._addr);
const bsDelta = bsAfter - bsBefore;
log(`EOA eth_getBalance proof (bystander): before=${bsBefore} after=${bsAfter} delta=${bsDelta} wei`);
if (bsDelta <= 0n) throw new Error(`Bystander EOA balance did not increase: ${bsDelta}`);

// 8. Wait for match_close_epoch and execute live consensus verification
let cs2View = await org.readContract({ address: ADDRESS, functionName: "get_match", args: ["cs2-major-v4"] });
const nowSec = () => Math.floor(Date.now() / 1000);
while (nowSec() < Number(cs2View.match_close_epoch) + 5) {
  const waitS = Number(cs2View.match_close_epoch) + 5 - nowSec();
  log(`waiting ${waitS}s for cs2-major-v4 match_close_epoch...`);
  await sleep(Math.min(waitS, 15) * 1000);
}
txs.push(await sendWrite(org, ADDRESS, "verify_cs2_major", "verify_match_telemetry", ["cs2-major-v4"]));

// 9. Wait for protest_deadline_epoch and settle
cs2View = await org.readContract({ address: ADDRESS, functionName: "get_match", args: ["cs2-major-v4"] });
while (nowSec() < Number(cs2View.protest_deadline_epoch) + 5) {
  const waitS = Number(cs2View.protest_deadline_epoch) + 5 - nowSec();
  log(`waiting ${waitS}s for cs2-major-v4 protest_deadline_epoch...`);
  await sleep(Math.min(waitS, 20) * 1000);
}
txs.push(await sendWrite(org, ADDRESS, "settle_cs2_major", "claim_tournament_settlement", ["cs2-major-v4"]));

// 10. Claim finalistA and finalistB refundable balances with EOA eth_getBalance proofs
const faBefore = await ethBalance(fa._addr);
const claimFaRec = await sendWrite(fa, ADDRESS, "claim_refundable_fa", "claim_refundable_balance", []);
txs.push(claimFaRec);
await sleep(5000);
const faAfter = await ethBalance(fa._addr);
log(`EOA eth_getBalance proof (finalistA): before=${faBefore} after=${faAfter} delta=${faAfter - faBefore} wei`);

const fbBefore = await ethBalance(fb._addr);
const claimFbRec = await sendWrite(fb, ADDRESS, "claim_refundable_fb", "claim_refundable_balance", []);
txs.push(claimFbRec);
await sleep(5000);
const fbAfter = await ethBalance(fb._addr);
log(`EOA eth_getBalance proof (finalistB): before=${fbBefore} after=${fbAfter} delta=${fbAfter - fbBefore} wei`);

const summary = await org.readContract({ address: ADDRESS, functionName: "get_custody_accounting_summary", args: [] });
const finalLeaderboard = await org.readContract({ address: ADDRESS, functionName: "get_tournament_leaderboard", args: [] });

if (!summary.avt_invariant_balanced || !summary.native_invariant_balanced) {
  throw new Error("Final custody invariant unbalanced!");
}
if (BigInt(summary.refundable_total_wei) !== 0n) {
  throw new Error(`Expected 0 refundable residue, got ${summary.refundable_total_wei}`);
}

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
  leaderboard_bond_required_proof: {
    cs2_major_v4: { status_at_read: cs2Open.status, bond_required_wei: cs2Open.bond_required_wei.toString() },
    open_desk_v4: { status_at_read: deskOpen.status, bond_required_wei: deskOpen.bond_required_wei.toString() },
    activated_status: activatedRow.status,
  },
  eoa_payout_proofs: {
    bystander: { address: bs._addr, before_wei: bsBefore.toString(), after_wei: bsAfter.toString(), delta_wei: bsDelta.toString(), tx: claimBsRec.hash },
    finalistA: { address: fa._addr, before_wei: faBefore.toString(), after_wei: faAfter.toString(), delta_wei: (faAfter - faBefore).toString(), tx: claimFaRec.hash },
    finalistB: { address: fb._addr, before_wei: fbBefore.toString(), after_wei: fbAfter.toString(), delta_wei: (fbAfter - fbBefore).toString(), tx: claimFbRec.hash },
  },
  transactions: txs.map((t) => ({ label: t.label, hash: t.hash, status: t.status, votes: t.votes ?? [], distinct_results: t.distinct_results })),
  final_summary: summary,
  final_leaderboard: finalLeaderboard,
  updated_at: new Date().toISOString(),
};
fs.writeFileSync(path.join(root, "evidence/studionet_live_lifecycle.json"), JSON.stringify(evidence, bigintJson, 2));
fs.writeFileSync(path.join(root, "frontend/.env"), `VITE_CONTRACT_ADDRESS=${ADDRESS}\nVITE_RPC_URL=https://rpc.testnet-chain.genlayer.com\nVITE_CHAIN_ID=61999\n`);
log("ALL LIVE STUDIONET V4 GATES VERIFIED AND EVIDENCE SAVED!");
