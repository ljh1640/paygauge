#!/usr/bin/env node
// End-to-end integration test against a REAL Stellar testnet deployment.
//
//   node scripts/integration-testnet.mjs [--wasm build/paygauge.wasm] [--out report.json]
//
// Generates throwaway keys, funds them with Friendbot, deploys a fresh PayGauge
// vault, and walks through the full policy matrix — checking that allowed
// payments settle and forbidden ones come back with the right contract error.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  Address,
  Keypair,
  Operation,
  scValToNative,
  xdr,
} from '@stellar/stellar-sdk';
import {
  NATIVE_SAC,
  WASM_PATH,
  addr,
  errorName,
  fundWithFriendbot,
  getServer,
  invokeContract,
  i128,
  policyScVal,
  sha256,
  str,
  submitTx,
  toStroops,
  trySimulate,
} from './lib/paygauge.mjs';

function arg(name, fallback = undefined) {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

const wasmPath = path.resolve(arg('wasm', WASM_PATH));
const outFile = arg('out');
const server = getServer();
const wasm = fs.readFileSync(wasmPath);
const wasmHash = sha256(wasm);

const checks = [];
function record(name, pass, detail) {
  checks.push({ name, pass, detail });
  console.log(`${pass ? '✅' : '❌'} ${name}${detail ? ` — ${detail}` : ''}`);
}

async function expectOk(name, fn) {
  try {
    const out = await fn();
    record(name, true, out?.hash ? `tx ${out.hash.slice(0, 12)}…` : '');
    return out;
  } catch (e) {
    record(name, false, String(e.message || e).slice(0, 200));
    return null;
  }
}

async function expectError(name, fn, expectedCode) {
  try {
    await fn();
    record(name, false, `unexpectedly succeeded (expected ${errorName(expectedCode)})`);
  } catch (e) {
    const message = String(e.message || e);
    const m = /Error\(Contract, #(\d+)\)/.exec(message);
    const code = m ? Number(m[1]) : undefined;
    const pass = code === expectedCode;
    record(name, pass, `got ${code ? errorName(code) : message.slice(0, 120)}`);
  }
}

async function simError(contractId, source, method, args) {
  const r = await trySimulate(server, source, contractId, method, args);
  if (r.ok) return null;
  return r.code;
}

console.log(`WASM ${wasmPath} (${wasm.length} bytes, hash ${wasmHash.toString('hex')})`);
const report = { startedAt: new Date().toISOString(), wasmHash: wasmHash.toString('hex'), txs: {}, checks };

// --- keys ---------------------------------------------------------------
const owner = Keypair.random();
const alice = Keypair.random(); // first agent
const bob = Keypair.random(); // second agent
const merchant = Keypair.random();
const otherMerchant = Keypair.random();
const carol = Keypair.random(); // expiring agent

for (const kp of [owner, alice, bob, merchant, otherMerchant, carol]) {
  await fundWithFriendbot(kp.publicKey());
}
await new Promise((r) => setTimeout(r, 2500));
console.log(`owner  ${owner.publicKey()}`);
console.log(`alice  ${alice.publicKey()}`);

// --- upload wasm if needed ------------------------------------------------
let uploaded = false;
try {
  const existing = await server.getContractWasmByHash(wasmHash);
  if (existing && (existing.length || existing.byteLength)) uploaded = true;
} catch {
  /* not uploaded */
}
if (!uploaded) {
  const up = await expectOk('upload WASM', () =>
    submitTx(server, owner, (b) => b.addOperation(Operation.uploadContractWasm({ wasm }))),
  );
  if (up) report.txs.upload = up.hash;
}

// --- deploy fresh vault ---------------------------------------------------
let contractId;
{
  const salt = crypto.randomBytes(32);
  const dep = await expectOk('deploy vault (constructor: owner, native XLM SAC)', () =>
    submitTx(server, owner, (b) =>
      b.addOperation(
        Operation.createCustomContract({
          address: Address.fromString(owner.publicKey()),
          wasmHash,
          salt,
          constructorArgs: [addr(owner.publicKey()), addr(NATIVE_SAC)],
        }),
      ),
    ),
  );
  if (!dep) {
    console.error('Deployment failed, aborting.');
    process.exit(1);
  }
  contractId = scValToNative(dep.result.returnValue);
  report.contractId = contractId;
  report.txs.deploy = dep.hash;
  console.log(`contract ${contractId}`);
}

const ownerAddr = () => addr(owner.publicKey());
const payArgs = (agent, to, xlm, memo) => [addr(agent.publicKey()), addr(to.publicKey()), i128(toStroops(xlm)), str(memo)];

// --- vault funding ----------------------------------------------------------
await expectOk('owner deposits 25 XLM', () =>
  invokeContract(server, owner, contractId, 'deposit', [ownerAddr(), i128(toStroops(25))]),
).then((r) => r && (report.txs.deposit = r.hash));

// --- agent creation -----------------------------------------------------------
const alicePolicy = {
  per_tx_limit: toStroops(5),
  daily_limit: toStroops(8),
  total_budget: toStroops(12),
  expires_at: 0,
  merchant: null,
};
await expectOk('create agent alice (5/tx, 8/day, 12 budget)', () =>
  invokeContract(server, owner, contractId, 'create_agent', [ownerAddr(), addr(alice.publicKey()), policyScVal(alicePolicy)]),
).then((r) => r && (report.txs.createAgentAlice = r.hash));

await expectError(
  'duplicate agent is rejected',
  () => invokeContract(server, owner, contractId, 'create_agent', [ownerAddr(), addr(alice.publicKey()), policyScVal(alicePolicy)]),
  4,
);

// --- happy path payments --------------------------------------------------------
await expectOk('alice pays 3 XLM → merchant', () =>
  invokeContract(server, alice, contractId, 'pay', payArgs(alice, merchant, 3, 'integration 1')),
).then((r) => r && (report.txs.pay3 = r.hash));

// Alice spent 3 of 8 daily → 5 left.
let code = await simError(contractId, alice.publicKey(), 'pay', payArgs(alice, merchant, 6, 'over per-tx'));
record('policy: 6 XLM over 5 XLM per-tx limit → PerTxLimitExceeded (#8)', code === 8, `code=${code}`);

await expectOk('alice pays 4 XLM → merchant (spent today 7 / 8)', () =>
  invokeContract(server, alice, contractId, 'pay', payArgs(alice, merchant, 4, 'integration 2')),
).then((r) => r && (report.txs.pay4 = r.hash));

code = await simError(contractId, alice.publicKey(), 'pay', payArgs(alice, merchant, 2, 'over daily'));
record('policy: 2 XLM would exceed 8 XLM daily limit → DailyLimitExceeded (#9)', code === 9, `code=${code}`);

// --- set_policy: allowlist + higher daily cap -----------------------------------
const alicePolicy2 = {
  per_tx_limit: toStroops(5),
  daily_limit: toStroops(20),
  total_budget: toStroops(12),
  expires_at: 0,
  merchant: merchant.publicKey(),
};
await expectOk('owner set_policy: allowlist merchant + daily 20', () =>
  invokeContract(server, owner, contractId, 'set_policy', [ownerAddr(), addr(alice.publicKey()), policyScVal(alicePolicy2)]),
).then((r) => r && (report.txs.setPolicy = r.hash));

code = await simError(contractId, alice.publicKey(), 'pay', payArgs(alice, otherMerchant, 1, 'blocked merchant'));
record('policy: non-allow-listed merchant → MerchantNotAllowed (#12)', code === 12, `code=${code}`);

await expectOk('alice pays 1 XLM → allow-listed merchant (lifetime spent 8 / 12)', () =>
  invokeContract(server, alice, contractId, 'pay', payArgs(alice, merchant, 1, 'integration 3')),
).then((r) => r && (report.txs.pay1 = r.hash));

// --- pause / resume / revoke --------------------------------------------------------
await expectOk('owner pauses alice', () =>
  invokeContract(server, owner, contractId, 'pause', [ownerAddr(), addr(alice.publicKey())]),
);
code = await simError(contractId, alice.publicKey(), 'pay', payArgs(alice, merchant, 1, 'while paused'));
record('policy: paused agent → AgentPaused (#5)', code === 5, `code=${code}`);

await expectOk('owner resumes alice', () =>
  invokeContract(server, owner, contractId, 'resume', [ownerAddr(), addr(alice.publicKey())]),
);
code = await simError(contractId, alice.publicKey(), 'pay', payArgs(alice, merchant, 5, 'over budget'));
record('policy: 5 XLM would exceed remaining 4 XLM budget → BudgetExceeded (#10)', code === 10, `code=${code}`);

await expectOk('owner revokes alice', () =>
  invokeContract(server, owner, contractId, 'revoke', [ownerAddr(), addr(alice.publicKey())]),
).then((r) => r && (report.txs.revoke = r.hash));
code = await simError(contractId, alice.publicKey(), 'pay', payArgs(alice, merchant, 1, 'while revoked'));
record('policy: revoked agent → AgentRevoked (#6)', code === 6, `code=${code}`);
code = await simError(contractId, owner.publicKey(), 'resume', [ownerAddr(), addr(alice.publicKey())]);
record('revoked agent cannot be resumed → AgentRevoked (#6)', code === 6, `code=${code}`);

// --- second agent + vault balance checks ----------------------------------------------
await expectOk('create agent bob (5/tx, no daily cap, 5 budget)', () =>
  invokeContract(server, owner, contractId, 'create_agent', [
    ownerAddr(),
    addr(bob.publicKey()),
    policyScVal({ per_tx_limit: toStroops(5), daily_limit: 0n, total_budget: toStroops(5), expires_at: 0, merchant: null }),
  ]),
);

// Vault holds 25 − 8 = 17 XLM; withdraw 17 to leave it empty.
await expectOk('owner withdraws all 17 XLM', () =>
  invokeContract(server, owner, contractId, 'withdraw', [ownerAddr(), ownerAddr(), i128(toStroops(17))]),
).then((r) => r && (report.txs.withdraw = r.hash));

code = await simError(contractId, bob.publicKey(), 'pay', payArgs(bob, merchant, 1, 'empty vault'));
record('policy: vault too low → InsufficientVaultBalance (#11)', code === 11, `code=${code}`);

await expectOk('owner deposits 5 XLM again', () =>
  invokeContract(server, owner, contractId, 'deposit', [ownerAddr(), i128(toStroops(5))]),
);
await expectOk('bob pays 2 XLM → merchant', () =>
  invokeContract(server, bob, contractId, 'pay', payArgs(bob, merchant, 2, 'integration bob')),
).then((r) => r && (report.txs.payBob = r.hash));

// --- expiry ------------------------------------------------------------------------
const now = BigInt((await server.getLatestLedger()).closeTime ?? Math.floor(Date.now() / 1000));
const expPolicy = {
  per_tx_limit: toStroops(5),
  daily_limit: toStroops(0),
  total_budget: toStroops(5),
  expires_at: now + 25n,
  merchant: null,
};
await expectOk('create agent carol with 25-second expiry', () =>
  invokeContract(server, owner, contractId, 'create_agent', [ownerAddr(), addr(carol.publicKey()), policyScVal(expPolicy)]),
);
await expectOk('carol pays 1 XLM before expiry', () =>
  invokeContract(server, carol, contractId, 'pay', payArgs(carol, merchant, 1, 'before expiry')),
);
console.log('   waiting ~28s for the ledger clock to pass carol’s expiry…');
await new Promise((r) => setTimeout(r, 28_000));
code = await simError(contractId, carol.publicKey(), 'pay', payArgs(carol, merchant, 1, 'after expiry'));
record('policy: expired agent → AgentExpired (#7)', code === 7, `code=${code}`);

// --- final on-chain state ------------------------------------------------------------
const stats = await trySimulate(server, owner.publicKey(), contractId, 'stats');
const aliceView = await trySimulate(server, owner.publicKey(), contractId, 'get_agent', [addr(alice.publicKey())]);
const recent = await trySimulate(server, owner.publicKey(), contractId, 'recent_payments');
report.finalStats = stats.ok ? JSON.parse(JSON.stringify(stats.native, (k, v) => (typeof v === 'bigint' ? v.toString() : v))) : null;
const s = report.finalStats;
record(
  'final vault stats: balance 2 XLM, 11 XLM spent over 5 payments, 3 agents',
  !!s && s.balance === '20000000' && s.total_spent === '110000000' && s.payment_count === 5 && s.agent_count === 3,
  JSON.stringify(s),
);
record(
  'recent_payments holds all 5 payments, newest first (carol’s 1 XLM)',
  recent.ok && recent.native.length === 5 && recent.native[0].amount === '10000000' && recent.native[0].memo === 'before expiry',
  recent.ok ? `${recent.native.length} records` : String(recent.error),
);
record(
  'alice record: revoked, spent 8 XLM, 3 payments',
  aliceView.ok && aliceView.native.revoked === true && aliceView.native.spent === '80000000' && aliceView.native.tx_count === 3,
  aliceView.ok ? `spent=${aliceView.native.spent} tx=${aliceView.native.tx_count} revoked=${aliceView.native.revoked}` : String(aliceView.error),
);

const passed = checks.filter((c) => c.pass).length;
const failed = checks.length - passed;
report.finishedAt = new Date().toISOString();
report.passed = passed;
report.failed = failed;
console.log(`\n${passed} passed, ${failed} failed · contract ${contractId}`);
if (outFile) fs.writeFileSync(outFile, JSON.stringify(report, null, 2));
process.exit(failed === 0 ? 0 : 1);
