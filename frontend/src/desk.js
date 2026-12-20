// GenLayer desk wiring. Uses genlayer-js v2.2+ and @genlayer/transaction-kit
// with no local ABI override: calls are made by function name and decoded by
// the SDK against the chain schema.
import { createAccount, createClient, generatePrivateKey } from "genlayer-js";
import { studionet } from "genlayer-js/chains";
import { createTransactionKit } from "@genlayer/transaction-kit";
import { CalldataAddress } from "genlayer-calldata";

const ADDRESS = import.meta.env.VITE_CONTRACT_ADDRESS;

// GenVM Address parameters are their own calldata type: 20 raw bytes wrapped by
// the SDK class. A plain hex string is encoded as text and the chain reverts,
// so every address argument goes through this helper.
export function addrArg(address) {
  const hex = String(address).replace(/^0x/, "").toLowerCase();
  if (!/^[0-9a-f]{40}$/.test(hex)) throw new Error("not an address: " + address);
  const bytes = new Uint8Array(20);
  for (let i = 0; i < 20; i += 1) bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return new CalldataAddress(bytes);
}

export let client = createClient({ chain: studionet });
export let txKit = null;
export let wallet = null; // { address, source: "burner" | "metamask" }

// Initial page load budget: 2 RPC calls (leaderboard + custody summary).
export async function loadDeskSnapshot() {
  const [leaderboard, summary] = await Promise.all([
    client.readContract({ address: ADDRESS, functionName: "get_tournament_leaderboard", args: [] }),
    client.readContract({ address: ADDRESS, functionName: "get_custody_accounting_summary", args: [] }),
  ]);
  return { leaderboard, summary };
}

export async function read(method, args = []) {
  return client.readContract({ address: ADDRESS, functionName: method, args });
}

export async function loadWalletLedger(address) {
  const holder = addrArg(address);
  const [avt, refundable, rejection] = await Promise.all([
    read("get_avt_balance", [holder]),
    read("get_refundable_balance", [holder]),
    read("get_last_payable_rejection", [holder]),
  ]);
  return { avt, refundable, rejection };
}

export async function connectBurner() {
  // A fresh in-memory competitor wallet. The key never leaves this tab and is
  // never written to storage, so it cannot be reused after a reload.
  const account = createAccount(generatePrivateKey());
  client = createClient({ chain: studionet, account });
  txKit = null;
  wallet = { address: account.address, source: "burner" };
  return wallet;
}

export async function connectMetaMask() {
  if (!window.ethereum) throw new Error("MetaMask not detected");
  const accounts = await window.ethereum.request({ method: "eth_requestAccounts" });
  const account = accounts[0];
  client = createClient({ chain: studionet, account, provider: window.ethereum });
  txKit = createTransactionKit({
    chain: studionet,
    provider: window.ethereum,
    account,
    allowUnverified: true,
  });
  wallet = { address: account, source: "metamask" };
  return wallet;
}

export async function act(method, args = [], value = 0n, wait = false) {
  if (!wallet) throw new Error("connect a wallet first");
  if (wallet.source === "metamask" && txKit) {
    const tx = { kind: "write", address: ADDRESS, method, args };
    const quote = await txKit.estimate({ preset: "standard", userValue: value }, tx);
    const { genlayerTxId } = await txKit.submit(quote, tx);
    if (wait) {
      const tracked = await txKit.track(genlayerTxId, () => {}, { until: "finalized" });
      return { hash: genlayerTxId, status: tracked.statusName ?? tracked.phase, gasless: Boolean(quote.gasless) };
    }
    return { hash: genlayerTxId, feeValue: quote.feeValue?.toString() ?? "0", gasless: Boolean(quote.gasless) };
  }

  let fees;
  try {
    const estimate = await client.estimateTransactionFeesForWrite({
      address: ADDRESS,
      functionName: method,
      args,
      value,
    });
    if (estimate?.feeValue && estimate.feeValue > 0n) {
      fees = { distribution: estimate.distribution, feeValue: estimate.feeValue };
    }
  } catch {
    try {
      const policy = await client.getCurrentFeePolicy();
      const floor = BigInt(policy?.executionBudgetFloor ?? 80_000_000_000_000n);
      const estimate = await client.estimateTransactionFees({
        leaderTimeunitsAllocation: 125n,
        validatorTimeunitsAllocation: 250n,
        executionBudgetPerRound: floor + 10_000_000_000_000n,
        totalMessageFees: 0n,
        appealRounds: 1n,
        rotations: [1n, 1n],
      });
      fees = { distribution: estimate.distribution, feeValue: estimate.feeValue };
    } catch {
      // Gasless fallback if fee policy is disabled.
    }
  }

  const hash = await client.writeContract({
    address: ADDRESS,
    functionName: method,
    args,
    value,
    ...(fees ? { fees } : {}),
  });
  if (wait) {
    const receipt = await client.waitForTransactionReceipt({ hash });
    return { hash, status: receipt?.status_name ?? receipt?.status };
  }
  return { hash };
}

// Defensive wei parsing helpers so missing/undefined RPC fields never throw
// raw BigInt(undefined) TypeErrors inside click handlers or render loops.
export function parseWei(value, fallback = 0n) {
  if (typeof value === "bigint") return value;
  if (value === null || value === undefined || value === "") return fallback;
  if (typeof value === "number") {
    if (!Number.isFinite(value) || !Number.isInteger(value) || value < 0) return fallback;
    return BigInt(value);
  }
  const text = String(value).trim();
  if (!/^\d+$/.test(text)) return fallback;
  return BigInt(text);
}

export function requirePositiveWei(value, fieldName) {
  if (value === null || value === undefined || value === "") {
    throw new Error(`Missing required field '${fieldName}' from contract view`);
  }
  const parsed = parseWei(value, -1n);
  if (parsed <= 0n) {
    throw new Error(`Invalid '${fieldName}' value: ${String(value)}`);
  }
  return parsed;
}

export function normalizeBracketRow(row) {
  return {
    ...row,
    prize_pool_avt: parseWei(row?.prize_pool_avt),
    bond_required_wei: row?.bond_required_wei === undefined || row?.bond_required_wei === null
      ? undefined
      : parseWei(row.bond_required_wei),
    bond_a_wei: parseWei(row?.bond_a_wei),
    bond_b_wei: parseWei(row?.bond_b_wei),
    protest_bond_wei: row?.protest_bond_wei === undefined || row?.protest_bond_wei === null
      ? undefined
      : parseWei(row.protest_bond_wei),
    protest_bond_escrow_wei: parseWei(row?.protest_bond_escrow_wei),
    champion_payout_avt: parseWei(row?.champion_payout_avt),
    runner_up_payout_avt: parseWei(row?.runner_up_payout_avt),
    bond_slash_wei: parseWei(row?.bond_slash_wei),
  };
}

export function buildActionRequest(actionName, row, callerAddress = "") {
  if (!row || !row.match_id) throw new Error("Select a valid bracket first");
  const isCaller = (addr) => Boolean(
    callerAddress && addr && String(callerAddress).toLowerCase() === String(addr).toLowerCase(),
  );
  switch (actionName) {
    case "bond":
      return {
        method: "post_competitor_bond_payable",
        args: [row.match_id],
        value: requirePositiveWei(row.bond_required_wei, "bond_required_wei"),
      };
    case "submit":
      return {
        method: "submit_tournament_telemetry",
        args: [row.match_id, "broadcast desk replay note"],
        value: 0n,
      };
    case "protest": {
      const target = row.finalist_a && row.finalist_b
        ? (isCaller(row.finalist_a) ? "FINALIST_B" : "FINALIST_A")
        : "";
      if (!target) throw new Error("Cannot determine protest target slot");
      return {
        method: "file_anti_cheat_protest_payable",
        args: [row.match_id, target, "suspected input automation in finals ticks"],
        value: requirePositiveWei(row.protest_bond_wei, "protest_bond_wei"),
      };
    }
    case "verify":
      return { method: "verify_match_telemetry", args: [row.match_id], value: 0n };
    case "settle":
      return { method: "claim_tournament_settlement", args: [row.match_id], value: 0n };
    case "abandon":
      return { method: "claim_abandoned_match_refund", args: [row.match_id], value: 0n };
    default:
      throw new Error(`Unknown desk action: ${actionName}`);
  }
}

export const contractAddress = ADDRESS;
