#!/usr/bin/env node
// Deploy PayGauge to Stellar testnet.
//
//   node scripts/deploy-testnet.mjs [--key-file path] [--wasm path] [--out path] [--token C...]
//
// Without --key-file / OWNER_SECRET a fresh testnet owner key is generated and
// printed. The owner key is the vault owner: keep it safe (testnet only here).
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  Address,
  Keypair,
  Operation,
  TransactionBuilder,
  scValToNative,
} from '@stellar/stellar-sdk';
import {
  NATIVE_SAC,
  NETWORK_PASSPHRASE,
  WASM_PATH,
  addr,
  getServer,
  fundWithFriendbot,
  i128,
  invokeContract,
  loadKeypair,
  saveKeypair,
  sha256,
  simulateCall,
  submitTx,
  toStroops,
} from './lib/paygauge.mjs';

function arg(name, fallback = undefined) {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

const wasmPath = path.resolve(arg('wasm', WASM_PATH));
const keyFile = arg('key-file', process.env.PAYGAUGE_OWNER_KEY_FILE);
const outFile = arg('out');
const tokenId = arg('token', NATIVE_SAC);

const wasm = fs.readFileSync(wasmPath);
const wasmHash = sha256(wasm);
console.log(`WASM: ${wasmPath} (${wasm.length} bytes)`);
console.log(`WASM hash: ${wasmHash.toString('hex')}`);

const server = getServer();

let owner;
if (process.env.OWNER_SECRET) {
  owner = Keypair.fromSecret(process.env.OWNER_SECRET);
} else if (keyFile && fs.existsSync(keyFile)) {
  owner = loadKeypair(keyFile);
} else {
  owner = Keypair.random();
  if (keyFile) saveKeypair(keyFile, owner);
}
console.log(`Owner: ${owner.publicKey()}`);

// Fund the owner on testnet (Friendbot gives 10,000 XLM).
await fundWithFriendbot(owner.publicKey());
// Friendbot funding needs a moment to be visible to the RPC.
await new Promise((r) => setTimeout(r, 2000));

// Sanity-check the token contract (the native XLM SAC on testnet).
try {
  const tokenName = await simulateCall(server, owner.publicKey(), tokenId, 'name');
  console.log(`Token ${tokenId}: name=${JSON.stringify(tokenName.native)}`);
} catch (e) {
  console.warn(`Warning: could not read token name (${String(e.message).slice(0, 160)})`);
}

// 1) Upload the WASM (skip if the code hash is already on-chain).
let uploaded = false;
try {
  const existing = await server.getContractWasmByHash(wasmHash);
  if (existing && (existing.length || existing.byteLength)) {
    uploaded = true;
    console.log('WASM already uploaded on-chain, reusing it.');
  }
} catch {
  // not uploaded yet
}
if (!uploaded) {
  const up = await submitTx(server, owner, (b) =>
    b.addOperation(Operation.uploadContractWasm({ wasm })),
  );
  console.log(`Uploaded WASM in tx: ${up.hash}`);
}

// 2) Deploy a fresh vault contract with constructor(owner, token).
const salt = crypto.randomBytes(32);
const startBalance = toStroops(100); // 100 XLM starting balance from the owner
const deploy = await submitTx(server, owner, (b) =>
  b.addOperation(
    Operation.createCustomContract({
      address: Address.fromString(owner.publicKey()),
      wasmHash,
      salt,
      constructorArgs: [addr(owner.publicKey()), addr(tokenId)],
    }),
  ),
);
console.log(`Deploy tx: ${deploy.hash}`);
console.log(`Return value: ${deploy.result.returnValue?.toXDR('hex')}`);

let contractId;
try {
  const rv = scValToNative(deploy.result.returnValue);
  contractId = typeof rv === 'string' ? rv : rv?.contractId || String(rv);
} catch (e) {
  console.error('Could not decode contract id:', e.message);
  process.exit(1);
}
if (!contractId.startsWith('C')) {
  console.error('Unexpected contract id:', contractId);
  process.exit(1);
}
console.log(`Contract ID: ${contractId}`);

// 3) Seed the vault with starting funds.
const dep = await invokeContract(server, owner, contractId, 'deposit', [
  addr(owner.publicKey()),
  i128(startBalance),
]);
console.log(`Deposit tx: ${dep.hash} -> balance ${dep.native} stroops`);
const stats = await simulateCall(server, owner.publicKey(), contractId, 'stats');
console.log('On-chain stats:', JSON.stringify(stats.native, (k, v) => (typeof v === 'bigint' ? v.toString() : v)));

const summary = {
  network: 'testnet',
  rpc: 'https://soroban-testnet.stellar.org',
  contractId,
  owner: owner.publicKey(),
  token: tokenId,
  wasmHash: wasmHash.toString('hex'),
  deployTx: deploy.hash,
  depositTx: dep.hash,
  uploadedTx: uploaded ? null : undefined,
  deployedAt: new Date().toISOString(),
};
if (outFile) {
  fs.writeFileSync(outFile, JSON.stringify(summary, null, 2));
  console.log(`Summary written to ${outFile}`);
}
console.log(JSON.stringify(summary, null, 2));
