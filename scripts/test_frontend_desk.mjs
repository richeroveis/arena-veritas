// Automated smoke test for ArenaVeritas frontend desk action builders and
// defensive wei parsing. Verifies the Steward rejection regression:
// selecting an OPEN bracket returned by the leaderboard as a listed finalist
// builds POST ANTI-CHEAT BOND with a valid BigInt bond_required_wei and zero
// BigInt(undefined) TypeErrors.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(__dirname, "..");

const deskSrc = fs.readFileSync(path.join(root, "frontend/src/desk.js"), "utf8");
const mainSrc = fs.readFileSync(path.join(root, "frontend/src/main.js"), "utf8");

// Ensure no raw BigInt(row.*) or BigInt(r.*) remains in source files.
assert.equal(/BigInt\((row|r)\./.test(deskSrc), false, "Raw BigInt(row/r.*) found in desk.js");
assert.equal(/BigInt\((row|r)\./.test(mainSrc), false, "Raw BigInt(row/r.*) found in main.js");

// Dynamically extract and evaluate the pure helper functions from desk.js.
const helperStart = deskSrc.indexOf("export function parseWei");
const helperEnd = deskSrc.indexOf("export const contractAddress");
assert.ok(helperStart > 0 && helperEnd > helperStart, "Helper exports not found in desk.js");
const helperCode = deskSrc.slice(helperStart, helperEnd);
const modUrl = "data:text/javascript;base64," + Buffer.from(helperCode, "utf8").toString("base64");
const { parseWei, requirePositiveWei, normalizeBracketRow, buildActionRequest } = await import(modUrl);

const FINALIST_A = "0xFa502b70Aca68C3a540302ba2115F3579C4cacDc";
const FINALIST_B = "0x38963bB05305cC22f357Dc87ef287e6f132941A5";

// 1. Open bracket from leaderboard with stringified wei values (RPC shape).
const openRaw = {
  match_id: "open-smoke-v4",
  title: "Open Bracket Smoke Test",
  game: "CS2",
  organizer: "0x154a452b0755EE812014C1405B15D905BA06f9c7",
  finalist_a: FINALIST_A,
  finalist_b: FINALIST_B,
  status: "OPEN",
  prize_pool_avt: "2000000000000000",
  bond_required_wei: "1000000000000000",
  bond_a_wei: "0",
  bond_b_wei: "0",
  protest_bond_wei: "1000000000000000",
  protest_bond_escrow_wei: "0",
  champion_payout_avt: "0",
  runner_up_payout_avt: "0",
  bond_slash_wei: "0",
  can_post_bond: true,
};

const normalized = normalizeBracketRow(openRaw);
assert.equal(normalized.bond_required_wei, 1000000000000000n);
assert.equal(normalized.protest_bond_wei, 1000000000000000n);
assert.equal(normalized.prize_pool_avt, 2000000000000000n);

// 2. Listed finalist clicks POST ANTI-CHEAT BOND on the open leaderboard row.
const bondTx = buildActionRequest("bond", normalized, FINALIST_A);
assert.equal(bondTx.method, "post_competitor_bond_payable");
assert.deepEqual(bondTx.args, ["open-smoke-v4"]);
assert.equal(typeof bondTx.value, "bigint");
assert.equal(bondTx.value, 1000000000000000n);

// 3. Verify all other desk action builders succeed cleanly.
const submitTx = buildActionRequest("submit", normalized, FINALIST_A);
assert.equal(submitTx.method, "submit_tournament_telemetry");
assert.equal(submitTx.value, 0n);

const protestTx = buildActionRequest("protest", normalized, FINALIST_A);
assert.equal(protestTx.method, "file_anti_cheat_protest_payable");
assert.equal(protestTx.args[1], "FINALIST_B");
assert.equal(protestTx.value, 1000000000000000n);

assert.equal(buildActionRequest("verify", normalized, FINALIST_A).method, "verify_match_telemetry");
assert.equal(buildActionRequest("settle", normalized, FINALIST_A).method, "claim_tournament_settlement");
assert.equal(buildActionRequest("abandon", normalized, FINALIST_A).method, "claim_abandoned_match_refund");

// 4. Defensive check: missing bond_required_wei throws contextual Error (not TypeError).
const missingBond = normalizeBracketRow({ ...openRaw, bond_required_wei: undefined });
assert.equal(missingBond.bond_required_wei, undefined);
assert.throws(
  () => buildActionRequest("bond", missingBond, FINALIST_A),
  (err) => err instanceof Error && !(err instanceof TypeError) && /Missing required field 'bond_required_wei'/.test(err.message),
);

assert.equal(parseWei(undefined), 0n);
assert.equal(parseWei(null), 0n);
assert.equal(parseWei("42"), 42n);
assert.equal(parseWei(42n), 42n);
assert.throws(() => requirePositiveWei(undefined, "protest_bond_wei"), /Missing required field/);

console.log("PASS: all frontend desk action & BigInt safety checks passed");
