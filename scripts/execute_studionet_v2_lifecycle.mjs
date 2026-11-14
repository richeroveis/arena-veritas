import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createRequire } from "node:module";
import dotenv from "dotenv";
import { toBytes } from "viem";
import { generatePrivateKey } from "viem/accounts";
import { createAccount, createClient } from "genlayer-js";
import { studionet } from "genlayer-js/chains";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(__dirname, "..");
dotenv.config({ path: path.join(root, ".env") });

const require_ = createRequire(import.meta.url);
const distDir = path.dirname(require_.resolve("genlayer-js"));
let CalldataAddress = null;
for (const f of fs.readdirSync(distDir).filter((x) => /^chunk-.*\.js$/.test(x))) {
  const mod = await import(pathToFileURL(path.join(distDir, f)).href);
  if (typeof mod.CalldataAddress === "function") { CalldataAddress = mod.CalldataAddress; break; }
}
const addr = (a) => new CalldataAddress(toBytes(a));

const ADDRESS = "0x893C24Af85d0feA6cEEEC25f7995F40F8828A0A4";
const RAW = "https://raw.githubusercontent.com/richeroveis/arena-veritas/main/docs/evidence";

const orgAccount = createAccount(process.env.GENLAYER_PRIVATE_KEY);
const mkClient = (acc) => Object.assign(createClient({ chain: studionet, account: acc }), { _addr: acc.address });
const org = mkClient(orgAccount);

const burnersFile = path.join(root, "evidence/_burners_v2.json");
let burners;
if (fs.existsSync(burnersFile)) {
  burners = JSON.parse(fs.readFileSync(burnersFile, "utf8"));
} else {
  burners = {
    finalistA: { pk: generatePrivateKey() },
    finalistB: { pk: generatePrivateKey() },
    bystander: { pk: generatePrivateKey() },
  };
  burners.finalistA.address = createAccount(burners.finalistA.pk).address;
  burners.finalistB.address = createAccount(burners.finalistB.pk).address;
  burners.bystander.address = createAccount(burners.bystander.pk).address;
  fs.writeFileSync(burnersFile, JSON.stringify(burners, null, 2));
}

const fa = mkClient(createAccount(burners.finalistA.pk));
const fb = mkClient(createAccount(burners.finalistB.pk));
const bs = mkClient(createAccount(burners.bystander.pk));

console.log("Signers:");
console.log("  Organizer:", org._addr);
console.log("  Finalist A:", fa._addr);
console.log("  Finalist B:", fb._addr);
console.log("  Bystander / Claimant:", bs._addr);

async function bal(address) {
  return BigInt(await org.request({ method: "eth_getBalance", params: [address, "latest"] }));
}

async function waitTx(hash, label = "") {
  console.log(`[${new Date().toISOString().slice(11, 19)}] Waiting for ${label || "tx"} ${hash}...`);
  for (let i = 0; i < 90; i++) {
    const tx = await org.request({ method: "eth_getTransactionByHash", params: [hash] });
    if (tx && tx.status && /FINALIZED|FAILED|ERROR/.test(tx.status)) {
      console.log(`  -> ${label || hash} status: ${tx.status}`);
      return tx;
    }
    await new Promise((r) => setTimeout(r, 4000));
  }
  throw new Error(`Timeout waiting for ${hash}`);
}

async function read(fn, args = []) {
  return await org.readContract({ address: ADDRESS, functionName: fn, args });
}

// 1. Ensure burners are funded
console.log("\n--- Checking Signer Balances ---");
const neededWei = 2000000000000000n; // 0.002 GEN
for (const [name, client] of [["finalistA", fa], ["finalistB", fb], ["bystander", bs]]) {
  const b = await bal(client._addr);
  console.log(`  ${name} (${client._addr}): ${b.toString()} wei`);
  if (b < neededWei) {
    const toSend = neededWei - b;
    console.log(`  Funding ${name} with ${toSend} wei...`);
    const h = await org.sendTransaction({ to: client._addr, value: toSend });
    await waitTx(h, `fund_${name}`);
  }
}

// 2. Fund prize vault
console.log("\n--- Stage 1: Fund Prize Vault Payable ---");
const FUND_AMOUNT = 3000000000000000n; // 0.003 GEN
const fundTx = await org.writeContract({
  address: ADDRESS,
  functionName: "fund_prize_vault_payable",
  args: [],
  value: FUND_AMOUNT,
});
const fundReceipt = await waitTx(fundTx, "fund_prize_vault");

// 3. Register bracket
console.log("\n--- Stage 2: Register CS2 Bracket ---");
const PRIZE = 1000000000000000n; // 0.001 AVT
const BOND = 1000000000000000n;  // 0.001 GEN
const PROTEST_BOND = 1000000000000000n;

const regTx = await org.writeContract({
  address: ADDRESS,
  functionName: "register_tournament_payable",
  args: [
    "cs2v2", "CS2 Major Grand Final v2", "CS2",
    PRIZE, BOND, PROTEST_BOND,
    `${RAW}/cs2-major-telemetry.html`, `${RAW}/av-rulebook.html`,
    300n, 60n, 300n, 3600n,
    addr(fa._addr), addr(fb._addr),
  ],
  value: 0n,
});
const regReceipt = await waitTx(regTx, "register_cs2v2");

// 4. Competitor bonds
console.log("\n--- Stage 3: Post Competitor Bonds ---");
const bondATx = await fa.writeContract({
  address: ADDRESS,
  functionName: "post_competitor_bond_payable",
  args: ["cs2v2"],
  value: BOND + 500000000000000n, // overpay by 0.0005 GEN to test partial withdraw
});
const bondAReceipt = await waitTx(bondATx, "bond_cs2v2_a_overpay");

const bondBTx = await fb.writeContract({
  address: ADDRESS,
  functionName: "post_competitor_bond_payable",
  args: ["cs2v2"],
  value: BOND,
});
const bondBReceipt = await waitTx(bondBTx, "bond_cs2v2_b");

// 5. Submit telemetry
console.log("\n--- Stage 4: Submit Match Telemetry ---");
const subATx = await fa.writeContract({
  address: ADDRESS,
  functionName: "submit_tournament_telemetry",
  args: ["cs2v2", "tick verified 16-14 grand final clean run"],
});
const subAReceipt = await waitTx(subATx, "submit_telemetry_a");

// 6. Soft-fail payable: bystander attempts to post bond
console.log("\n--- Stage 5: Soft-Fail Payable (Bystander) ---");
const bystanderDeposit = 1000000000000000n; // 0.001 GEN
const softTx = await bs.writeContract({
  address: ADDRESS,
  functionName: "post_competitor_bond_payable",
  args: ["cs2v2"],
  value: bystanderDeposit,
});
const softReceipt = await waitTx(softTx, "softfail_bystander");
const bystanderClaim = await read("get_refundable_balance", [addr(bs._addr)]);
const lastRejection = await read("get_last_payable_rejection", [addr(bs._addr)]);
console.log("  Bystander refundable claim:", bystanderClaim.toString(), "wei");
console.log("  Bystander last rejection:", lastRejection);

// 7. CRITICAL STEWARD VERIFICATION: EOA Balance Increase Proof
console.log("\n--- Stage 6: Claim Refundable Balance & Real Native GEN EOA Balance Increase ---");
const bsBalBefore = await bal(bs._addr);
console.log("  Claimant EOA (bystander) balance BEFORE withdrawal:", bsBalBefore.toString(), "wei");

const claimTx = await bs.writeContract({
  address: ADDRESS,
  functionName: "claim_refundable_balance",
  args: [],
});
const claimReceipt = await waitTx(claimTx, "claim_refundable_balance");

// Wait 4 seconds for canonical balance state
await new Promise((r) => setTimeout(r, 4000));
const bsBalAfter = await bal(bs._addr);
console.log("  Claimant EOA (bystander) balance AFTER withdrawal:", bsBalAfter.toString(), "wei");

const bsDelta = bsBalAfter - bsBalBefore;
console.log("  >> CLAIMANT EOA BALANCE DELTA (after - before):", bsDelta.toString(), "wei (", (Number(bsDelta)/1e18).toFixed(6), "GEN )");
console.log("  >> DELTA > 0 VERIFIED:", bsDelta > 0n);
console.log("  >> EXACT VALUE DELIVERED:", bsDelta === bystanderDeposit);

// 8. Partial withdraw surplus proof: finalist A withdraws surplus
console.log("\n--- Stage 7: Withdraw Refund Partial Surplus (Finalist A) ---");
const faBalBefore = await bal(fa._addr);
const surplusWei = 500000000000000n; // 0.0005 GEN
const withdrawTx = await fa.writeContract({
  address: ADDRESS,
  functionName: "withdraw_refund",
  args: [surplusWei],
});
const withdrawReceipt = await waitTx(withdrawTx, "withdraw_refund_surplus");
await new Promise((r) => setTimeout(r, 4000));
const faBalAfter = await bal(fa._addr);
const faDelta = faBalAfter - faBalBefore;
console.log("  Finalist A EOA balance BEFORE:", faBalBefore.toString(), "AFTER:", faBalAfter.toString());
console.log("  >> FINALIST A BALANCE DELTA:", faDelta.toString(), "wei");
console.log("  >> EXACT SURPLUS DELIVERED:", faDelta === surplusWei);

// 9. Accounting summary
console.log("\n--- Stage 8: Custody Accounting Summary ---");
const summary = await read("get_custody_accounting_summary");
console.log("  Summary:", JSON.stringify(summary, (k, v) => typeof v === "bigint" ? v.toString() : v, 2));

const lifecycleData = {
  project: "ArenaVeritas",
  contract_address: ADDRESS,
  chain: "studionet",
  chain_id: 61999,
  deploy_tx: "0x39f200f30ca53b8721c0e076de2706ca2abafab9a9cc0f01afeb37a67f3ce2fb",
  contract_sha256: "be3d35a2d27cc21dc157a086c1e99e28dc85cb7771dc2cbc3b9ca602c3abe4f0",
  runner_pin: "py-genlayer:1jb45aa8ynh2a9c9xn3b7qqh8sm5q93hwfp7jqmwsfhh8jpz09h6",
  explorer_base: "https://explorer-studio.genlayer.com/tx/",
  signers: {
    organizer: org._addr,
    finalist_a: fa._addr,
    finalist_b: fb._addr,
    bystander: bs._addr,
  },
  eoa_native_payout_proof: {
    claimant_eoa: bs._addr,
    claim_amount_wei: bystanderDeposit.toString(),
    claim_amount_gen: (Number(bystanderDeposit) / 1e18).toFixed(6),
    soft_fail_tx: softTx,
    claim_withdrawal_tx: claimTx,
    eth_getBalance_before_wei: bsBalBefore.toString(),
    eth_getBalance_after_wei: bsBalAfter.toString(),
    balance_delta_wei: bsDelta.toString(),
    payout_mechanism: "@gl.evm.contract_interface with IEoaRecipient.emit_transfer(value=amount)",
    delivery_established: bsDelta === bystanderDeposit,
  },
  surplus_withdrawal_proof: {
    claimant_eoa: fa._addr,
    withdraw_amount_wei: surplusWei.toString(),
    withdraw_tx: withdrawTx,
    eth_getBalance_before_wei: faBalBefore.toString(),
    eth_getBalance_after_wei: faBalAfter.toString(),
    balance_delta_wei: faDelta.toString(),
    delivery_established: faDelta === surplusWei,
  },
  transactions: [
    { label: "deploy", tx: "0x39f200f30ca53b8721c0e076de2706ca2abafab9a9cc0f01afeb37a67f3ce2fb", status: "FINALIZED" },
    { label: "fund_prize_vault", tx: fundTx, status: fundReceipt.status },
    { label: "register_cs2v2", tx: regTx, status: regReceipt.status },
    { label: "bond_cs2v2_a_overpay", tx: bondATx, status: bondAReceipt.status },
    { label: "bond_cs2v2_b", tx: bondBTx, status: bondBReceipt.status },
    { label: "submit_telemetry_a", tx: subATx, status: subAReceipt.status },
    { label: "softfail_bystander", tx: softTx, status: softReceipt.status, refundable_wei: bystanderDeposit.toString() },
    { label: "claim_refundable_balance", tx: claimTx, status: claimReceipt.status, delivered_wei: bystanderDeposit.toString() },
    { label: "withdraw_refund_surplus", tx: withdrawTx, status: withdrawReceipt.status, delivered_wei: surplusWei.toString() },
  ],
  final_summary: summary,
  completed_at: new Date().toISOString(),
};

fs.writeFileSync(path.join(root, "evidence/studionet_live_lifecycle.json"), JSON.stringify(lifecycleData, (k, v) => typeof v === "bigint" ? v.toString() : v, 2));
console.log("\n>>> LIFECYCLE COMPLETED AND SAVED TO evidence/studionet_live_lifecycle.json <<<");
