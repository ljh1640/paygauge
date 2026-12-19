// ScVal helpers for the PayGauge browser dashboard.
import { Address, nativeToScVal, scValToNative, xdr } from '@stellar/stellar-sdk';

export const STROOPS = 10_000_000n;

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

export const ERROR_HINTS = {
  1: 'Only the vault owner can do that.',
  2: 'The amount must be greater than zero.',
  3: 'That agent is not registered in this vault.',
  4: 'That agent already exists.',
  5: 'This agent is paused by the owner.',
  6: 'This agent was revoked by the owner and can never spend again.',
  7: 'This agent’s policy has expired.',
  8: 'Payment is larger than the per-transaction limit.',
  9: 'Payment would exceed the agent’s daily limit.',
  10: 'Payment would exceed the agent’s remaining lifetime budget.',
  11: 'The vault balance is too low for this payment.',
  12: 'This agent may only pay its allow-listed merchant.',
  13: 'The policy values are invalid.',
  14: 'The memo is longer than 120 bytes.',
};

export function decodeErrorCode(message) {
  const m = /Error\(Contract, #(\d+)\)/.exec(String(message || ''));
  return m ? Number(m[1]) : undefined;
}

export function errorLabel(code) {
  return code ? `${ERROR_NAMES[code] || 'UnknownError'} (#${code})` : 'UnknownError';
}

export function errorHint(code) {
  return ERROR_HINTS[code] || '';
}

export const i128 = (v) => nativeToScVal(BigInt(v), { type: 'i128' });
export const u64 = (v) => nativeToScVal(BigInt(v), { type: 'u64' });
export const str = (v) => nativeToScVal(String(v), { type: 'string' });
export const addr = (v) => Address.fromString(v).toScVal();

function cmpBytes(a, b) {
  const len = Math.min(a.length, b.length);
  for (let i = 0; i < len; i++) {
    if (a[i] !== b[i]) return a[i] - b[i];
  }
  return a.length - b.length;
}

/** Build a ScMap (Soroban struct) with symbols sorted the way the host requires. */
export function structScVal(fields) {
  const enc = new TextEncoder();
  const entries = Object.entries(fields).map(([k, v]) => ({
    k,
    kb: enc.encode(k),
    entry: new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol(k), val: v }),
  }));
  entries.sort((a, b) => cmpBytes(a.kb, b.kb));
  return xdr.ScVal.scvMap(entries.map((e) => e.entry));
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

export const toStroops = (xlm) => BigInt(Math.round(Number(xlm) * 1e7));
export const fromStroops = (v) => Number(BigInt(v)) / 1e7;

export function fmtXlm(stroops, maxDigits = 4) {
  const n = Number(BigInt(stroops)) / 1e7;
  return n.toLocaleString('en-US', { maximumFractionDigits: maxDigits });
}

export function toBig(v) {
  if (typeof v === 'bigint') return v;
  if (v === null || v === undefined) return 0n;
  return BigInt(v);
}

export { scValToNative };
