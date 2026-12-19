// Shared Node helpers for talking to the PayGauge contract on Stellar testnet.
// (The browser dashboard re-implements the same ScVal encoding in web/src/scval.js.)
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  Address,
  BASE_FEE,
  Contract,
  Keypair,
  Networks,
  TransactionBuilder,
  rpc,
  nativeToScVal,
  scValToNative,
  xdr,
} from '@stellar/stellar-sdk';

export const RPC_URL = process.env.SOROBAN_RPC_URL || 'https://soroban-testnet.stellar.org';
export const NETWORK_PASSPHRASE = Networks.TESTNET;
export const FRIENDBOT_URL = 'https://friendbot.stellar.org';
/** Native XLM Stellar Asset Contract on testnet. */
export const NATIVE_SAC = 'CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC';
export const STROOPS_PER_XLM = 10_000_000n;

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(__dirname, '..', '..');
export const WASM_PATH = path.join(REPO_ROOT, 'build', 'paygauge.wasm');

export const toStroops = (xlm) => BigInt(Math.round(Number(xlm) * 1e7));
export const fromStroops = (v) => Number(BigInt(v)) / 1e7;

// ---------------------------------------------------------------------------
// ScVal builders
// ---------------------------------------------------------------------------

export const i128 = (v) => nativeToScVal(BigInt(v), { type: 'i128' });
export const u64 = (v) => nativeToScVal(BigInt(v), { type: 'u64' });
export const u32 = (v) => nativeToScVal(Number(v), { type: 'u32' });
export const str = (v) => nativeToScVal(String(v), { type: 'string' });
export const addr = (v) => Address.fromString(v).toScVal();

/** Build a ScMap (Soroban struct) with keys sorted the way the host requires. */
export function structScVal(fields) {
  const entries = Object.entries(fields).map(
    ([k, v]) => new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol(k), val: v }),
  );
  entries.sort((a, b) =>
    Buffer.compare(Buffer.from(a.key.sym.toString()), Buffer.from(b.key.sym.toString())),
  );
  return xdr.ScVal.scvMap(entries);
}

export function policyScVal(p) {
  return structScVal({
    per_tx_limit: i128(p.per_tx_limit),
    daily_limit: i128(p.daily_limit),
    total_budget: i128(p.total_budget),
    expires_at: u64(p.expires_at ?? 0),
    merchant: p.merchant ? addr(p.merchant) : xdr.ScVal.scvVoid(),
  });
}

// ---------------------------------------------------------------------------
// Network helpers
// ---------------------------------------------------------------------------

export function getServer() {
  return new rpc.Server(RPC_URL);
}

export function loadKeypair(file) {
  const data = JSON.parse(fs.readFileSync(file, 'utf8'));
  return Keypair.fromSecret(data.secret);
}

export function saveKeypair(file, kp) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ public: kp.publicKey(), secret: kp.secret() }, null, 2));
}

/** Fund an account on testnet through Friendbot (10,000 XLM). */
export async function fundWithFriendbot(publicKey) {
  const res = await fetch(`${FRIENDBOT_URL}?addr=${encodeURIComponent(publicKey)}`);
  const text = await res.text();
  if (!res.ok && !text.includes('already funded') && !text.includes('op_already_exists')) {
    // Friendbot returns 400 when the account already exists; treat that as fine.
    if (!/createAccount|already|exists/i.test(text)) {
      throw new Error(`Friendbot failed (${res.status}): ${text.slice(0, 300)}`);
    }
  }
  return true;
}

export async function waitForSuccess(server, hash, { timeoutMs = 60_000 } = {}) {
  const started = Date.now();
  for (;;) {
    const tx = await server.getTransaction(hash);
    if (tx.status === 'SUCCESS') return tx;
    if (tx.status === 'FAILED') {
      throw new Error(`Transaction ${hash} failed: ${JSON.stringify(tx).slice(0, 800)}`);
    }
    if (Date.now() - started > timeoutMs) {
      throw new Error(`Timed out waiting for transaction ${hash}`);
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
}

/**
 * Simulate a contract call (no fee, no signature). Returns
 * { retval, native } and throws when the simulation reports a contract error.
 */
export async function simulateCall(server, sourcePublicKey, contractId, method, args = []) {
  const account = await server.getAccount(sourcePublicKey);
  const contract = new Contract(contractId);
  const tx = new TransactionBuilder(account, {
    fee: BASE_FEE,
    networkPassphrase: NETWORK_PASSPHRASE,
  })
    .addOperation(contract.call(method, ...args))
    .setTimeout(60)
    .build();
  const sim = await server.simulateTransaction(tx);
  if (rpc.Api.isSimulationError(sim)) {
    const err = new Error(sim.error || 'simulation failed');
    err.simulation = sim;
    throw err;
  }
  const retval = sim.result?.retval;
  return { retval, native: retval ? scValToNative(retval) : undefined, simulation: sim };
}

/** Like simulateCall but returns { ok, error } instead of throwing. */
export async function trySimulate(server, sourcePublicKey, contractId, method, args = []) {
  try {
    const out = await simulateCall(server, sourcePublicKey, contractId, method, args);
    return { ok: true, ...out };
  } catch (e) {
    const message = String(e.message || e);
    const m = message.match(/Error\(Contract, #(\d+)\)/);
    return { ok: false, error: message, code: m ? Number(m[1]) : undefined };
  }
}

/** Build, simulate, sign and submit a contract call. */
export async function invokeContract(server, signer, contractId, method, args = []) {
  const account = await server.getAccount(signer.publicKey());
  const contract = new Contract(contractId);
  const tx = new TransactionBuilder(account, {
    fee: BASE_FEE,
    networkPassphrase: NETWORK_PASSPHRASE,
  })
    .addOperation(contract.call(method, ...args))
    .setTimeout(60)
    .build();
  const prepared = await server.prepareTransaction(tx);
  prepared.sign(signer);
  const sent = await server.sendTransaction(prepared);
  if (sent.status === 'ERROR' || sent.status === 'DUPLICATE') {
    if (sent.status === 'ERROR') {
      throw new Error(`sendTransaction error: ${JSON.stringify(sent).slice(0, 800)}`);
    }
  }
  const result = await waitForSuccess(server, sent.hash);
  let native;
  try {
    native = result.returnValue ? scValToNative(result.returnValue) : undefined;
  } catch {
    native = undefined;
  }
  return { hash: sent.hash, native, result };
}

/** Build, sign and submit any transaction using a closure that adds operations. */
export async function submitTx(server, signer, addOps) {
  const account = await server.getAccount(signer.publicKey());
  let builder = new TransactionBuilder(account, {
    fee: BASE_FEE,
    networkPassphrase: NETWORK_PASSPHRASE,
  });
  builder = addOps(builder).setTimeout(120);
  let tx = builder.build();
  tx = await server.prepareTransaction(tx);
  tx.sign(signer);
  const sent = await server.sendTransaction(tx);
  if (sent.status === 'ERROR') {
    throw new Error(`sendTransaction error: ${JSON.stringify(sent).slice(0, 800)}`);
  }
  const result = await waitForSuccess(server, sent.hash);
  return { hash: sent.hash, result };
}

export function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest();
}

/** Contract error codes, mirroring the contracterror enum in lib.rs. */
export const ERROR_NAMES = {
  1: 'NotAuthorized',
  2: 'InvalidAmount',
  3: 'AgentNotFound',
  4: 'AgentAlreadyExists',
  5: 'AgentPaused',
  6: 'AgentRevoked',
  7: 'AgentExpired',
  8: 'PerTxLimitExceeded',
  9: 'DailyLimitExceeded',
  10: 'BudgetExceeded',
  11: 'InsufficientVaultBalance',
  12: 'MerchantNotAllowed',
  13: 'InvalidPolicy',
  14: 'MemoTooLong',
};

export function errorName(code) {
  return code ? `${ERROR_NAMES[code] || 'UnknownError'}(#${code})` : 'UnknownError';
}
