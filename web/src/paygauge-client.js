// Thin browser-side client for the PayGauge Soroban contract.
import {
  Address,
  BASE_FEE,
  Contract,
  Operation,
  TransactionBuilder,
  scValToNative,
  xdr,
  rpc,
} from '@stellar/stellar-sdk';
import { addr, decodeErrorCode } from './scval.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function hexToBytes(hex) {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.substr(i * 2, 2), 16);
  return out;
}

export class PayGaugeClient {
  constructor(cfg) {
    this.cfg = cfg;
    this.server = new rpc.Server(cfg.rpcUrl);
    this.passphrase = cfg.networkPassphrase;
  }

  baseBuilder(account) {
    return new TransactionBuilder(account, {
      fee: BASE_FEE,
      networkPassphrase: this.passphrase,
    });
  }

  /** Read-only simulation of a contract view (uses the demo owner as source). */
  async read(contractId, method, args = []) {
    return this.trySim(contractId, this.cfg.owner, method, args).then((r) => {
      if (!r.ok) {
        const err = new Error(r.error);
        err.code = r.code;
        throw err;
      }
      return r.native;
    });
  }

  /** Simulate without throwing. Returns { ok, native, code, error }. */
  async trySim(contractId, source, method, args = []) {
    try {
      const account = await this.server.getAccount(source);
      const tx = this.baseBuilder(account)
        .addOperation(new Contract(contractId).call(method, ...args))
        .setTimeout(60)
        .build();
      const sim = await this.server.simulateTransaction(tx);
      if (rpc.Api.isSimulationError(sim)) {
        const error = sim.error || 'simulation failed';
        return { ok: false, error, code: decodeErrorCode(error) };
      }
      const retval = sim.result?.retval;
      return { ok: true, native: retval ? scValToNative(retval) : undefined };
    } catch (e) {
      const error = String(e.message || e);
      return { ok: false, error, code: decodeErrorCode(error) };
    }
  }

  async waitForSuccess(hash, timeoutMs = 60_000) {
    const started = Date.now();
    for (;;) {
      const tx = await this.server.getTransaction(hash);
      if (tx.status === 'SUCCESS') return tx;
      if (tx.status === 'FAILED') {
        throw new Error(`Transaction ${hash} failed on-chain`);
      }
      if (Date.now() - started > timeoutMs) throw new Error(`Timed out waiting for ${hash}`);
      await sleep(1000);
    }
  }

  /** Simulate, sign with `signer` (Keypair) and submit a contract call. */
  async invoke(contractId, signer, method, args = []) {
    // Pre-flight simulation so policy rejections surface as clean errors.
    const pre = await this.trySim(contractId, signer.publicKey(), method, args);
    if (!pre.ok) {
      const err = new Error(pre.error);
      err.code = pre.code;
      err.fromSimulation = true;
      throw err;
    }
    const account = await this.server.getAccount(signer.publicKey());
    const tx = this.baseBuilder(account)
      .addOperation(new Contract(contractId).call(method, ...args))
      .setTimeout(90)
      .build();
    const prepared = await this.server.prepareTransaction(tx);
    prepared.sign(signer);
    const sent = await this.server.sendTransaction(prepared);
    if (sent.status === 'ERROR') {
      const err = new Error(`sendTransaction error: ${JSON.stringify(sent).slice(0, 300)}`);
      err.code = decodeErrorCode(JSON.stringify(sent));
      throw err;
    }
    const result = await this.waitForSuccess(sent.hash);
    let native;
    try {
      native = result.returnValue ? scValToNative(result.returnValue) : undefined;
    } catch {
      native = undefined;
    }
    return { hash: sent.hash, native };
  }

  /** Deploy a fresh PayGauge vault owned by `ownerKp` (constructor: owner, token). */
  async deployVault(ownerKp) {
    const account = await this.server.getAccount(ownerKp.publicKey());
    const salt = crypto.getRandomValues(new Uint8Array(32));
    const tx = this.baseBuilder(account)
      .addOperation(
        Operation.createCustomContract({
          address: Address.fromString(ownerKp.publicKey()),
          wasmHash: hexToBytes(this.cfg.wasmHash),
          salt,
          constructorArgs: [addr(ownerKp.publicKey()), addr(this.cfg.token)],
        }),
      )
      .setTimeout(120)
      .build();
    const prepared = await this.server.prepareTransaction(tx);
    prepared.sign(ownerKp);
    const sent = await this.server.sendTransaction(prepared);
    if (sent.status === 'ERROR') {
      throw new Error(`deploy error: ${JSON.stringify(sent).slice(0, 300)}`);
    }
    const result = await this.waitForSuccess(sent.hash);
    const contractId = scValToNative(result.returnValue);
    return { hash: sent.hash, contractId };
  }

  async friendbot(publicKey) {
    const res = await fetch(`https://friendbot.stellar.org/?addr=${encodeURIComponent(publicKey)}`);
    const text = await res.text();
    if (!res.ok && !/already|exists|createAccount/i.test(text)) {
      throw new Error(`Friendbot failed (${res.status})`);
    }
  }

  /** Wait until RPC can see an account (Friendbot funding propagates in a few seconds). */
  async waitForAccount(publicKey, tries = 12) {
    for (let i = 0; i < tries; i++) {
      try {
        await this.server.getAccount(publicKey);
        return true;
      } catch {
        await sleep(1500);
      }
    }
    return false;
  }
}

export { xdr };
