#!/usr/bin/env node
// Seed the public demo vault on testnet: two agents, four merchants, a few payments.
//
//   node scripts/seed-demo.mjs --deployment ../paygauge-secrets/deployment.json \
//        --key-file ../paygauge-secrets/owner.json --keys ../paygauge-secrets/demo-keys.json
import fs from 'node:fs';
import path from 'node:path';
import {
  Keypair,
} from '@stellar/stellar-sdk';
import {
  addr,
  errorName,
  fromStroops,
  getServer,
  fundWithFriendbot,
  invokeContract,
  i128,
  loadKeypair,
  policyScVal,
  saveKeypair,
  str,
  toStroops,
  trySimulate,
} from './lib/paygauge.mjs';

function arg(name, fallback = undefined) {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

const deploymentFile = path.resolve(arg('deployment', '/workspace/work/paygauge-secrets/deployment.json'));
const keyFile = path.resolve(arg('key-file', '/workspace/work/paygauge-secrets/owner.json'));
const keysFile = path.resolve(arg('keys', '/workspace/work/paygauge-secrets/demo-keys.json'));
const configOut = arg('config-out');

const deployment = JSON.parse(fs.readFileSync(deploymentFile, 'utf8'));
const contractId = deployment.contractId;
const owner = loadKeypair(keyFile);
const server = getServer();

// ---------------------------------------------------------------------------
// Demo accounts: generated once, then reused.
// ---------------------------------------------------------------------------
let keys;
if (fs.existsSync(keysFile)) {
  const saved = JSON.parse(fs.readFileSync(keysFile, 'utf8'));
  keys = Object.fromEntries(Object.entries(saved).map(([k, v]) => [k, Keypair.fromSecret(v.secret)]));
} else {
  keys = {
    scout: Keypair.random(),
    roast: Keypair.random(),
    coffee: Keypair.random(),
    cloud: Keypair.random(),
    compute: Keypair.random(),
    data: Keypair.random(),
  };
  const toSave = Object.fromEntries(
    Object.entries(keys).map(([k, kp]) => [k, { public: kp.publicKey(), secret: kp.secret() }]),
  );
  fs.mkdirSync(path.dirname(keysFile), { recursive: true });
  fs.writeFileSync(keysFile, JSON.stringify(toSave, null, 2));
}

const P = (name) => keys[name].publicKey();

// Fund every demo account on testnet (Friendbot gives 10,000 XLM each).
for (const [name, kp] of Object.entries(keys)) {
  await fundWithFriendbot(kp.publicKey());
  console.log(`funded ${name}: ${kp.publicKey()}`);
}
await new Promise((r) => setTimeout(r, 2500));

const BASE_POLICY_SCOUT = {
  per_tx_limit: Number(toStroops(4)),
  daily_limit: Number(toStroops(8)),
  total_budget: Number(toStroops(30)),
  expires_at: 0,
  merchant: null,
};
const BASE_POLICY_ROAST = {
  per_tx_limit: Number(toStroops(2)),
  daily_limit: Number(toStroops(3)),
  total_budget: Number(toStroops(10)),
  expires_at: 0,
  merchant: P('coffee'),
};

// BigInt is needed for stroop amounts above Number.MAX_SAFE_INTEGER (4 XLM is fine
// in a Number, but keep the helper honest by passing BigInt).
const scoutPolicy = {
  per_tx_limit: toStroops(4),
  daily_limit: toStroops(8),
  total_budget: toStroops(30),
  expires_at: 0,
  merchant: null,
};
const roastPolicy = {
  per_tx_limit: toStroops(2),
  daily_limit: toStroops(3),
  total_budget: toStroops(10),
  expires_at: 0,
  merchant: P('coffee'),
};

const txLog = [];

async function createAgent(agentAddress, policy) {
  const res = await trySimulate(server, owner.publicKey(), contractId, 'create_agent', [
    addr(owner.publicKey()),
    addr(agentAddress),
    policyScVal(policy),
  ]);
  if (!res.ok) {
    if (/AgentAlreadyExists/.test(res.error)) {
      console.log('agent already exists, skipping:', agentAddress);
      return null;
    }
    throw new Error(`create_agent simulate failed: ${res.error}`);
  }
  const out = await invokeContract(server, owner, contractId, 'create_agent', [
    addr(owner.publicKey()),
    addr(agentAddress),
    policyScVal(policy),
  ]);
  console.log(`create_agent ${agentAddress.slice(0, 6)}… tx ${out.hash}`);
  txLog.push({ kind: 'create_agent', agent: agentAddress, hash: out.hash });
  return out;
}

async function pay(agentKey, agentAddress, merchant, xlm, memo) {
  const res = await trySimulate(server, agentAddress, contractId, 'pay', [
    addr(agentAddress),
    addr(merchant),
    i128(toStroops(xlm)),
    str(memo),
  ]);
  if (!res.ok) {
    console.log(`  (seed pay ${xlm} XLM "${memo}" skipped: ${errorName(res.code)})`);
    return null;
  }
  const out = await invokeContract(server, agentKey, contractId, 'pay', [
    addr(agentAddress),
    addr(merchant),
    i128(toStroops(xlm)),
    str(memo),
  ]);
  console.log(`pay ${xlm} XLM -> ${memo} tx ${out.hash}`);
  txLog.push({ kind: 'pay', agent: agentAddress, merchant, amount: xlm, memo, hash: out.hash });
  return out;
}

await createAgent(P('scout'), scoutPolicy);
await createAgent(P('roast'), roastPolicy);

// Seed payments (only if the vault has not been seeded yet — check payment_count).
const statsNow = await trySimulate(server, owner.publicKey(), contractId, 'stats');
const paymentCount = statsNow.ok ? statsNow.native.payment_count : 0;
if (Number(paymentCount) === 0) {
  await pay(keys.scout, P('scout'), P('cloud'), 1.5, 'llm inference');
  await pay(keys.scout, P('scout'), P('data'), 0.75, 'price feed');
  await pay(keys.scout, P('scout'), P('compute'), 2, 'batch job');
  await pay(keys.roast, P('roast'), P('coffee'), 1.25, 'ethiopia beans');
  // Demonstrate that the policy rejects what it should (no tx submitted).
  const blocked = await trySimulate(server, P('scout'), contractId, 'pay', [
    addr(P('scout')),
    addr(P('cloud')),
    i128(toStroops(5)),
    str('too big for one tx'),
  ]);
  console.log(`policy check — 5 XLM scout payment -> ${blocked.ok ? 'ALLOWED (unexpected)' : errorName(blocked.code)}`);
} else {
  console.log(`vault already has ${paymentCount} payments; skipping payment seed.`);
}

// Print final on-chain state.
const stats = await trySimulate(server, owner.publicKey(), contractId, 'stats');
const agents = await trySimulate(server, owner.publicKey(), contractId, 'list_agents');
const recent = await trySimulate(server, owner.publicKey(), contractId, 'recent_payments');
const pretty = (v) => JSON.stringify(v, (k, x) => (typeof x === 'bigint' ? x.toString() : x), 2);
console.log('stats:', pretty(stats.native));
console.log('agents:', pretty(agents.native));
console.log('recent:', pretty(recent.native));

// Write the browser demo config if requested.
if (configOut) {
  const config = {
    network: 'testnet',
    rpcUrl: 'https://soroban-testnet.stellar.org',
    networkPassphrase: 'Test SDF Network ; September 2015',
    contractId,
    owner: owner.publicKey(),
    token: deployment.token,
    wasmHash: deployment.wasmHash,
    merchants: {
      [P('coffee')]: { label: 'Kimhae Roasters', emoji: '☕' },
      [P('cloud')]: { label: 'Galactic Cloud API', emoji: '☁️' },
      [P('compute')]: { label: 'Orbit Compute', emoji: '🖥️' },
      [P('data')]: { label: 'Stellar Data Feed', emoji: '📈' },
    },
    agents: {
      [P('scout')]: { label: 'Scout', role: 'Research agent', emoji: '🛰️', secret: keys.scout.secret() },
      [P('roast')]: { label: 'Roast', role: 'Coffee runner (merchant-locked)', emoji: '☕', secret: keys.roast.secret() },
    },
    explorerBase: 'https://stellar.expert/explorer/testnet',
    seededTxs: txLog,
  };
  fs.writeFileSync(configOut, `// Generated by scripts/seed-demo.mjs — testnet demo data only.\n` +
    `// The agent keys below are throwaway testnet burner keys for the live demo.\n` +
    `window.PAYGAUGE_CONFIG = ${JSON.stringify(config, null, 2)};\n`);
  console.log(`browser config written to ${configOut}`);
}

const summaryFile = path.join(path.dirname(keysFile), 'demo-summary.json');
fs.writeFileSync(summaryFile, JSON.stringify({
  contractId,
  owner: owner.publicKey(),
  agents: { scout: P('scout'), roast: P('roast') },
  merchants: { coffee: P('coffee'), cloud: P('cloud'), compute: P('compute'), data: P('data') },
  txLog,
}, null, 2));
console.log(`summary written to ${summaryFile}`);
