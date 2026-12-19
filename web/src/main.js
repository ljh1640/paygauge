// PayGauge browser dashboard: live testnet demo vault + in-browser sandbox.
import { Keypair } from '@stellar/stellar-sdk';
import { PayGaugeClient } from './paygauge-client.js';
import {
  STROOPS,
  addr,
  decodeErrorCode,
  errorHint,
  errorLabel,
  fmtXlm,
  i128,
  policyScVal,
  str,
  toStroops,
} from './scval.js';

const cfg = window.PAYGAUGE_CONFIG;
const client = new PayGaugeClient(cfg);

const state = {
  demo: {
    loading: true,
    error: null,
    stats: null,
    agents: [],
    recent: [],
    busy: null,
    flash: null,
    sessionTxs: [],
  },
  sandbox: null,
  sandboxLog: [],
  launching: false,
};

// ---------------------------------------------------------------------------
// Formatting helpers
// ---------------------------------------------------------------------------

const esc = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const short = (a) => (a && a.length > 12 ? `${a.slice(0, 5)}…${a.slice(-5)}` : a || '');

const explorer = {
  contract: (id) => `${cfg.explorerBase}/contract/${id}`,
  tx: (hash) => `${cfg.explorerBase}/tx/${hash}`,
  account: (id) => `${cfg.explorerBase}/account/${id}`,
};

const merchantInfo = (address) => cfg.merchants[address] || { label: short(address), emoji: '🏪' };

const agentInfo = (address) => cfg.agents[address] || {};

function fmtTime(ts) {
  const d = new Date(Number(ts) * 1000);
  return d.toLocaleString('en-US', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}

function timeAgo(ts) {
  const diff = Math.max(0, Math.floor(Date.now() / 1000 - Number(ts)));
  if (diff < 60) return 'just now';
  if (diff < 3600) return `${Math.floor(diff / 60)} min ago`;
  if (diff < 86400) return `${Math.floor(diff / 3600)} h ago`;
  return `${Math.floor(diff / 86400)} d ago`;
}

function isExpired(agent) {
  const exp = agent.policy.expires_at;
  return exp && exp !== 0n && BigInt(Math.floor(Date.now() / 1000)) > BigInt(exp);
}

// ---------------------------------------------------------------------------
// Rendering: vault overview + agent cards
// ---------------------------------------------------------------------------

function statsHtml(stats, contractId) {
  return `
    <div class="stats-grid">
      <div class="stat stat-primary">
        <div class="stat-label">Vault balance</div>
        <div class="stat-value">${fmtXlm(stats.balance)} <span class="unit">XLM</span></div>
        <div class="stat-sub">Native Stellar Asset Contract held by <a href="${explorer.contract(contractId)}" target="_blank" rel="noopener">${short(contractId)}</a></div>
      </div>
      <div class="stat">
        <div class="stat-label">Total paid by agents</div>
        <div class="stat-value">${fmtXlm(stats.total_spent)} <span class="unit">XLM</span></div>
        <div class="stat-sub">${stats.payment_count} on-chain payment${Number(stats.payment_count) === 1 ? '' : 's'}</div>
      </div>
      <div class="stat">
        <div class="stat-label">Agents</div>
        <div class="stat-value">${stats.agent_count}</div>
        <div class="stat-sub">owner <a href="${explorer.account(stats.owner)}" target="_blank" rel="noopener">${short(stats.owner)}</a></div>
      </div>
    </div>`;
}

function agentStatus(agent) {
  if (agent.revoked) return { cls: 'revoked', text: 'Revoked' };
  if (agent.paused) return { cls: 'paused', text: 'Paused' };
  if (isExpired(agent)) return { cls: 'expired', text: 'Expired' };
  return { cls: 'active', text: 'Active' };
}

function barHtml(label, used, limit, hint) {
  const usedN = Number(used);
  const limitN = Number(limit);
  const hasCap = limitN > 0;
  const pct = hasCap ? Math.min(100, (usedN / limitN) * 100) : 0;
  const cls = pct >= 100 ? 'bar-full' : pct >= 75 ? 'bar-high' : '';
  return `
    <div class="meter">
      <div class="meter-head">
        <span>${esc(label)}</span>
        <span class="meter-num">${fmtXlm(used)} ${hasCap ? `/ ${fmtXlm(limit)} XLM` : 'XLM spent'}</span>
      </div>
      <div class="meter-track">${hasCap ? `<div class="meter-fill ${cls}" style="width:${pct}%"></div>` : '<div class="meter-fill meter-none" style="width:100%"></div>'}</div>
      ${hint ? `<div class="meter-hint">${esc(hint)}</div>` : ''}
    </div>`;
}

function payWidgetHtml(agent, scope, idx) {
  const info = scope === 'demo' ? agentInfo(agent.address) : { label: 'Sandbox agent', emoji: '🧪' };
  const allowed = agent.policy.merchant;
  const active = !agent.revoked && !agent.paused && !isExpired(agent);
  const merchantOptions = Object.entries(cfg.merchants)
    .map(([address, m]) => {
      const mark = allowed && allowed === address ? ' ✓ allow-listed' : allowed && allowed !== address ? ' (blocked for this agent)' : '';
      return `<option value="${address}">${esc(m.emoji)} ${esc(m.label)}${mark}</option>`;
    })
    .join('');
  const busy = state[scope]?.busy === `pay:${agent.address}`;
  return `
    <form class="pay-form" data-form="pay" data-scope="${scope}" data-agent="${agent.address}" autocomplete="off">
      <div class="pay-title">${info.emoji} Have this agent pay</div>
      <div class="pay-grid">
        <label class="field">
          <span>Merchant</span>
          <select name="merchant">${merchantOptions}</select>
        </label>
        <label class="field field-amount">
          <span>Amount (XLM)</span>
          <div class="amount-row">
            <input name="amount" type="number" min="0.01" step="any" value="1" required />
            <div class="chips">
              ${[0.5, 1, 2, 4, 5]
                .map((v) => `<button type="button" class="chip" data-action="set-amount" data-amount="${v}">${v}</button>`)
                .join('')}
            </div>
          </div>
        </label>
        <label class="field field-memo">
          <span>Memo</span>
          <input name="memo" type="text" maxlength="120" value="test payment" placeholder="what is this for?" />
        </label>
      </div>
      <button type="submit" class="btn btn-primary" ${busy || !active ? 'disabled' : ''}>
        ${busy ? 'Signing & submitting…' : active ? `Sign & pay as ${esc(info.label || 'agent')}` : 'Agent cannot spend right now'}
      </button>
      <div class="pay-note">Signed in your browser with the agent’s testnet key. The contract checks every limit on-chain before tokens move.</div>
    </form>`;
}

function agentCardHtml(agent, scope, idx) {
  const info = scope === 'demo' ? agentInfo(agent.address) : { label: 'Sandbox agent', role: 'Your freshly deployed agent', emoji: '🧪' };
  const st = agentStatus(agent);
  const p = agent.policy;
  const remaining = p.total_budget - agent.spent;
  const canPay = scope === 'demo' ? !!cfg.agents[agent.address] : true;
  const expiry = p.expires_at && p.expires_at !== 0n ? fmtTime(p.expires_at) : 'never';
  const allow = p.merchant ? `${merchantInfo(p.merchant).emoji} ${merchantInfo(p.merchant).label}` : 'any merchant';
  return `
    <article class="agent-card status-${st.cls}">
      <header class="agent-head">
        <div class="agent-id">
          <div class="agent-emoji">${info.emoji || '🤖'}</div>
          <div>
            <div class="agent-name">${esc(info.label || 'Agent')} <span class="pill pill-${st.cls}">${st.text}</span></div>
            <div class="agent-role">${esc(info.role || '')}</div>
          </div>
        </div>
        <a class="addr" href="${explorer.account(agent.address)}" target="_blank" rel="noopener" title="${esc(agent.address)}">${short(agent.address)}</a>
      </header>

      <div class="policy-chips">
        <span class="pchip">≤ ${fmtXlm(p.per_tx_limit)} XLM <small>per tx</small></span>
        <span class="pchip">${p.daily_limit > 0n ? `≤ ${fmtXlm(p.daily_limit)} XLM <small>per day</small>` : 'no daily cap'}</span>
        <span class="pchip">${fmtXlm(p.total_budget)} XLM <small>lifetime budget</small></span>
        <span class="pchip">${esc(allow)} <small>merchant</small></span>
        <span class="pchip">${esc(expiry)} <small>expiry</small></span>
      </div>

      <div class="meters">
        ${barHtml('Spent today', agent.spent_today, p.daily_limit, p.daily_limit > 0n ? 'Resets at 00:00 UTC' : 'No daily cap on this agent')}
        ${barHtml('Lifetime budget', agent.spent, p.total_budget, `${fmtXlm(remaining)} XLM still spendable · ${agent.tx_count} payment${Number(agent.tx_count) === 1 ? '' : 's'}`)}
      </div>

      ${canPay ? payWidgetHtml(agent, scope, idx) : ''}
    </article>`;
}

function flashHtml(flash, scope) {
  if (!flash) return '';
  if (flash.kind === 'ok') {
    return `
      <div class="flash flash-ok">
        <div class="flash-icon">✓</div>
        <div class="flash-body">
          <strong>Payment settled on Stellar testnet</strong>
          <div>${esc(flash.amount)} XLM → ${esc(merchantInfo(flash.merchant).emoji)} ${esc(merchantInfo(flash.merchant).label)} · “${esc(flash.memo)}”</div>
          <a href="${explorer.tx(flash.hash)}" target="_blank" rel="noopener">tx ${esc(flash.hash.slice(0, 16))}… ↗</a>
        </div>
        <button class="flash-x" data-action="dismiss-flash" data-scope="${scope}" aria-label="Dismiss">×</button>
      </div>`;
  }
  return `
    <div class="flash flash-blocked">
      <div class="flash-icon">⛔</div>
      <div class="flash-body">
        <strong>Blocked on-chain: ${esc(flash.code ? errorLabel(flash.code) : 'Error')}</strong>
        <div>${esc(flash.code ? errorHint(flash.code) : flash.message)}</div>
        <div class="flash-sub">Attempted ${esc(flash.amount)} XLM → ${esc(merchantInfo(flash.merchant).label)} · nothing was transferred.</div>
      </div>
      <button class="flash-x" data-action="dismiss-flash" data-scope="${scope}" aria-label="Dismiss">×</button>
    </div>`;
}

function activityHtml(ctx, contractId, agentOverride = null) {
  const rows =
    ctx.recent && ctx.recent.length
      ? ctx.recent
          .map((r) => {
            const a =
              agentOverride && r.agent === agentOverride.address
                ? agentOverride
                : cfg.agents[r.agent] || { label: `Agent ${short(r.agent)}`, emoji: '🤖' };
            const m = merchantInfo(r.merchant);
            return `
              <li class="feed-row">
                <div class="feed-main">
                  <span class="feed-actor">${a.emoji || '🤖'} ${esc(a.label || short(r.agent))}</span>
                  <span class="feed-arrow">→</span>
                  <span class="feed-merchant">${m.emoji} ${esc(m.label)}</span>
                </div>
                <div class="feed-meta">
                  <span class="feed-memo">“${esc(r.memo)}”</span>
                  <span class="feed-time" title="${fmtTime(r.timestamp)}">${timeAgo(r.timestamp)}</span>
                  <span class="feed-amount">${fmtXlm(r.amount)} XLM</span>
                </div>
              </li>`;
          })
          .join('')
      : '<li class="feed-empty">No payments yet.</li>';
  const session =
    ctx.sessionTxs && ctx.sessionTxs.length
      ? `
        <div class="session-txs">
          <div class="session-title">Your transactions this session</div>
          <ul>
            ${ctx.sessionTxs
              .map(
                (t) => `<li><span>${esc(t.label)}</span><a href="${explorer.tx(t.hash)}" target="_blank" rel="noopener">${esc(t.hash.slice(0, 12))}… ↗</a></li>`,
              )
              .join('')}
          </ul>
        </div>`
      : '';
  return `
    <div class="feed-wrap">
      <div class="feed-head">
        <h3>On-chain activity</h3>
        <span class="feed-note">Newest first · stored inside the contract (<code>recent_payments</code>), last 20</span>
      </div>
      <ul class="feed">${rows}</ul>
      ${session}
    </div>`;
}

// ---------------------------------------------------------------------------
// Demo section
// ---------------------------------------------------------------------------

function renderDemo() {
  const root = document.getElementById('demo-vault');
  const d = state.demo;
  if (d.loading && !d.stats && !d.error) {
    root.innerHTML = `<div class="loading">Reading vault state from Stellar testnet…</div>`;
    return;
  }
  if (d.error && !d.stats) {
    root.innerHTML = `<div class="error-box">Could not load the demo vault: ${esc(d.error)} <button class="btn btn-small" data-action="refresh-demo">Retry</button></div>`;
    return;
  }
  root.innerHTML = `
    ${statsHtml(d.stats, cfg.contractId)}
    ${flashHtml(d.flash, 'demo')}
    <div class="agents-grid">
      ${d.agents.map((a, i) => agentCardHtml(a, 'demo', i)).join('')}
    </div>
    ${activityHtml(d, cfg.contractId)}`;
}

// ---------------------------------------------------------------------------
// Sandbox section
// ---------------------------------------------------------------------------

function sandboxFormHtml() {
  const merchantOptions = [
    `<option value="">Any merchant (no allowlist)</option>`,
    ...Object.entries(cfg.merchants).map(
      ([address, m]) => `<option value="${address}">Only ${esc(m.emoji)} ${esc(m.label)}</option>`,
    ),
  ].join('');
  return `
    <form class="sandbox-form card" data-form="launch" autocomplete="off">
      <div class="sandbox-intro">
        <h3>🧪 Launch a real vault of your own</h3>
        <p>Generates an owner + agent keypair <strong>inside this browser tab</strong> (never sent anywhere), funds both through Friendbot, deploys a brand-new PayGauge contract from the on-chain WASM, deposits 30 testnet XLM and creates your agent with the policy you choose. Takes ~20–30 seconds.</p>
      </div>
      <div class="sandbox-fields">
        <label class="field"><span>Per-transaction limit (XLM)</span><input name="perTx" type="number" min="0.01" step="any" value="1" required /></label>
        <label class="field"><span>Daily limit (XLM · 0 = none)</span><input name="daily" type="number" min="0" step="any" value="3" required /></label>
        <label class="field"><span>Lifetime budget (XLM)</span><input name="total" type="number" min="0.01" step="any" value="10" required /></label>
        <label class="field"><span>Merchant allowlist</span><select name="merchant">${merchantOptions}</select></label>
      </div>
      <button type="submit" class="btn btn-primary" ${state.launching ? 'disabled' : ''}>${state.launching ? 'Launching…' : 'Launch sandbox vault on testnet'}</button>
      ${sandboxLogHtml()}
    </form>`;
}

function sandboxLogHtml() {
  if (!state.sandboxLog.length) return '';
  return `<pre class="sandbox-log">${state.sandboxLog.map((l) => esc(l)).join('\n')}</pre>`;
}

function ownerPanelHtml(sb) {
  const busy = sb.busy;
  const ownerFlash = sb.ownerFlash;
  const flash = ownerFlash
    ? `<div class="flash ${ownerFlash.kind === 'ok' ? 'flash-ok' : 'flash-blocked'}">
         <div class="flash-icon">${ownerFlash.kind === 'ok' ? '✓' : '⛔'}</div>
         <div class="flash-body"><strong>${esc(ownerFlash.title)}</strong><div>${esc(ownerFlash.note)}</div>${ownerFlash.hash ? `<a href="${explorer.tx(ownerFlash.hash)}" target="_blank" rel="noopener">tx ${esc(ownerFlash.hash.slice(0, 16))}… ↗</a>` : ''}</div>
       </div>`
    : '';
  const agent = sb.agents[0];
  const p = agent?.policy;
  const merchantOptions = [
    `<option value="">Any merchant</option>`,
    ...Object.entries(cfg.merchants).map(([address, m]) => `<option value="${address}" ${p?.merchant === address ? 'selected' : ''}>Only ${esc(m.emoji)} ${esc(m.label)}</option>`),
  ].join('');
  return `
    <div class="card owner-panel">
      <h3>🔐 Owner controls <span class="owner-addr" title="${esc(sb.ownerKp.publicKey())}">${short(sb.ownerKp.publicKey())}</span></h3>
      <p class="owner-note">Signed with the sandbox owner key held in this tab. Every action is a real testnet transaction.</p>
      ${flash}
      <div class="owner-buttons">
        <button class="btn btn-ghost" data-action="owner-op" data-op="pause" ${busy || agent?.paused || agent?.revoked ? 'disabled' : ''}>⏸ Pause agent</button>
        <button class="btn btn-ghost" data-action="owner-op" data-op="resume" ${busy || !agent?.paused || agent?.revoked ? 'disabled' : ''}>▶ Resume agent</button>
        <button class="btn btn-danger" data-action="owner-op" data-op="revoke" ${busy || agent?.revoked ? 'disabled' : ''}>⛔ Revoke permanently</button>
      </div>
      <form class="owner-form" data-form="set-policy">
        <div class="owner-form-title">Update policy</div>
        <div class="sandbox-fields">
          <label class="field"><span>Per tx (XLM)</span><input name="perTx" type="number" min="0.01" step="any" value="${p ? fmtXlm(p.per_tx_limit) : 1}" required /></label>
          <label class="field"><span>Daily (XLM, 0 = none)</span><input name="daily" type="number" min="0" step="any" value="${p ? fmtXlm(p.daily_limit) : 3}" required /></label>
          <label class="field"><span>Budget (XLM)</span><input name="total" type="number" min="0.01" step="any" value="${p ? fmtXlm(p.total_budget) : 10}" required /></label>
          <label class="field"><span>Allowlist</span><select name="merchant">${merchantOptions}</select></label>
        </div>
        <button type="submit" class="btn btn-ghost" ${busy || agent?.revoked ? 'disabled' : ''}>Update policy</button>
      </form>
      <form class="owner-form" data-form="withdraw">
        <div class="owner-form-title">Withdraw unspent funds</div>
        <div class="withdraw-row">
          <input name="amount" type="number" min="0.01" step="any" placeholder="XLM" required />
          <button type="submit" class="btn btn-ghost" ${busy ? 'disabled' : ''}>Withdraw to owner</button>
        </div>
      </form>
    </div>`;
}

function renderSandbox() {
  const root = document.getElementById('sandbox-root');
  const sb = state.sandbox;
  if (!sb) {
    root.innerHTML = sandboxFormHtml();
    return;
  }
  root.innerHTML = `
    <div class="sandbox-banner">
      <div>
        <strong>Sandbox vault live on testnet</strong> · contract
        <a href="${explorer.contract(sb.contractId)}" target="_blank" rel="noopener">${short(sb.contractId)}</a>
        · deploy tx <a href="${explorer.tx(sb.deployHash)}" target="_blank" rel="noopener">${esc(sb.deployHash.slice(0, 10))}…</a>
      </div>
      <button class="btn btn-small" data-action="reset-sandbox">Discard &amp; start over</button>
    </div>
    ${sandboxLogHtml()}
    ${sb.stats ? statsHtml(sb.stats, sb.contractId) : '<div class="loading">Loading sandbox vault…</div>'}
    ${flashHtml(sb.flash, 'sandbox')}
    <div class="agents-grid single">
      ${sb.agents.map((a, i) => agentCardHtml(a, 'sandbox', i)).join('')}
    </div>
    ${ownerPanelHtml(sb)}
    ${activityHtml(sb, sb.contractId, { address: sb.agentKp.publicKey(), label: 'Sandbox agent', emoji: '🧪' })}`;
}

// ---------------------------------------------------------------------------
// State refresh
// ---------------------------------------------------------------------------

function render() {
  renderDemo();
  renderSandbox();
}

async function refresh(scope) {
  const ctx = scope === 'demo' ? state.demo : state.sandbox;
  const contractId = scope === 'demo' ? cfg.contractId : state.sandbox.contractId;
  try {
    const [stats, agents, recent] = await Promise.all([
      client.read(contractId, 'stats'),
      client.read(contractId, 'list_agents'),
      client.read(contractId, 'recent_payments'),
    ]);
    ctx.stats = stats;
    ctx.agents = agents;
    ctx.recent = recent;
    ctx.error = null;
  } catch (e) {
    ctx.error = String(e.message || e);
  }
  if (scope === 'demo') state.demo.loading = false;
  render();
}

// ---------------------------------------------------------------------------
// Actions
// ---------------------------------------------------------------------------

async function handlePay(form) {
  const scope = form.dataset.scope;
  const agentAddress = form.dataset.agent;
  const ctx = scope === 'demo' ? state.demo : state.sandbox;
  const contractId = scope === 'demo' ? cfg.contractId : state.sandbox.contractId;
  const agentKp = scope === 'demo' ? Keypair.fromSecret(cfg.agents[agentAddress].secret) : state.sandbox.agentKp;
  const merchant = form.elements.merchant.value;
  const amount = Number(form.elements.amount.value);
  const memo = (form.elements.memo.value || '').trim() || 'agent payment';

  if (!Number.isFinite(amount) || amount <= 0) {
    ctx.flash = { kind: 'blocked', agent: agentAddress, amount, merchant, message: 'Enter a positive XLM amount.' };
    render();
    return;
  }
  ctx.busy = `pay:${agentAddress}`;
  ctx.flash = null;
  render();
  try {
    const res = await client.invoke(contractId, agentKp, 'pay', [
      addr(agentAddress),
      addr(merchant),
      i128(toStroops(amount)),
      str(memo),
    ]);
    const label = scope === 'demo' ? agentInfo(agentAddress).label : 'Sandbox agent';
    ctx.flash = { kind: 'ok', agent: agentAddress, amount, merchant, memo, hash: res.hash };
    ctx.sessionTxs.unshift({
      label: `Pay ${amount} XLM → ${merchantInfo(merchant).label} (${label})`,
      hash: res.hash,
      time: Date.now(),
    });
  } catch (e) {
    const code = e.code || decodeErrorCode(e.message);
    ctx.flash =
      code !== undefined
        ? { kind: 'blocked', agent: agentAddress, amount, merchant, memo, code }
        : { kind: 'blocked', agent: agentAddress, amount, merchant, memo, message: String(e.message || e) };
  } finally {
    ctx.busy = null;
    await refresh(scope);
  }
}

async function launchSandbox(form) {
  if (state.launching) return;
  const perTx = Number(form.elements.perTx.value);
  const daily = Number(form.elements.daily.value);
  const total = Number(form.elements.total.value);
  const merchant = form.elements.merchant.value || null;
  if (!(perTx > 0 && total > 0 && daily >= 0) || total > 10000 || perTx > 10000) {
    state.sandboxLog = ['Please enter valid positive limits (and a budget of at most 10,000 XLM).'];
    render();
    return;
  }
  state.launching = true;
  state.sandboxLog = [];
  const log = (line) => {
    state.sandboxLog.push(line);
    render();
  };
  render();

  const ownerKp = Keypair.random();
  const agentKp = Keypair.random();
  try {
    log(`1/5  Generated fresh keypairs: owner ${short(ownerKp.publicKey())}, agent ${short(agentKp.publicKey())}`);
    await Promise.all([client.friendbot(ownerKp.publicKey()), client.friendbot(agentKp.publicKey())]);
    log('2/5  Friendbot is funding both accounts with 10,000 testnet XLM…');
    const [o, a] = await Promise.all([
      client.waitForAccount(ownerKp.publicKey()),
      client.waitForAccount(agentKp.publicKey()),
    ]);
    if (!o || !a) throw new Error('Friendbot funding did not arrive in time — try again.');
    log('3/5  Deploying a new PayGauge vault from WASM hash ' + cfg.wasmHash.slice(0, 12) + '…');
    const { contractId, hash: deployHash } = await client.deployVault(ownerKp);
    log(`     Vault contract: ${contractId}`);
    log('4/5  Depositing 30 XLM from the owner into the vault…');
    const deposit = await client.invoke(contractId, ownerKp, 'deposit', [
      addr(ownerKp.publicKey()),
      i128(toStroops(30)),
    ]);
    log(`     deposit tx ${deposit.hash.slice(0, 16)}…`);
    log('5/5  Creating your agent with the chosen policy…');
    const policy = {
      per_tx_limit: toStroops(perTx),
      daily_limit: toStroops(daily),
      total_budget: toStroops(total),
      expires_at: 0,
      merchant,
    };
    const created = await client.invoke(contractId, ownerKp, 'create_agent', [
      addr(ownerKp.publicKey()),
      addr(agentKp.publicKey()),
      policyScVal(policy),
    ]);
    log(`     create_agent tx ${created.hash.slice(0, 16)}…`);
    log('✓ Sandbox vault is live. Try a payment below — then pause, revoke or withdraw as the owner.');

    state.sandbox = {
      ownerKp,
      agentKp,
      contractId,
      deployHash,
      depositHash: deposit.hash,
      createHash: created.hash,
      stats: null,
      agents: [],
      recent: [],
      flash: null,
      ownerFlash: null,
      sessionTxs: [],
      busy: null,
    };
    state.launching = false;
    await refresh('sandbox');
  } catch (e) {
    state.launching = false;
    state.sandboxLog.push(`✗ Launch failed: ${String(e.message || e)}`);
    render();
  }
}

async function ownerOp(op, form) {
  const sb = state.sandbox;
  if (!sb || sb.busy) return;
  sb.busy = op;
  sb.ownerFlash = null;
  render();
  const owner = sb.ownerKp.publicKey();
  const agent = sb.agentKp.publicKey();
  try {
    let res;
    let title;
    let note;
    if (op === 'pause') {
      res = await client.invoke(sb.contractId, sb.ownerKp, 'pause', [addr(owner), addr(agent)]);
      title = 'Agent paused';
      note = 'Payments are now rejected on-chain with AgentPaused until you resume.';
    } else if (op === 'resume') {
      res = await client.invoke(sb.contractId, sb.ownerKp, 'resume', [addr(owner), addr(agent)]);
      title = 'Agent resumed';
      note = 'The agent can spend again within its policy.';
    } else if (op === 'revoke') {
      res = await client.invoke(sb.contractId, sb.ownerKp, 'revoke', [addr(owner), addr(agent)]);
      title = 'Agent revoked permanently';
      note = 'This cannot be undone: the agent can never spend again, and its policy is locked.';
    } else if (op === 'set-policy') {
      const perTx = Number(form.elements.perTx.value);
      const daily = Number(form.elements.daily.value);
      const total = Number(form.elements.total.value);
      const merchant = form.elements.merchant.value || null;
      const policy = {
        per_tx_limit: toStroops(perTx),
        daily_limit: toStroops(daily),
        total_budget: toStroops(total),
        expires_at: 0,
        merchant,
      };
      res = await client.invoke(sb.contractId, sb.ownerKp, 'set_policy', [
        addr(owner),
        addr(agent),
        policyScVal(policy),
      ]);
      title = 'Policy updated';
      note = `New limits: per tx ${perTx} XLM · daily ${daily || '∞'} XLM · budget ${total} XLM.`;
    } else if (op === 'withdraw') {
      const amount = Number(form.elements.amount.value);
      res = await client.invoke(sb.contractId, sb.ownerKp, 'withdraw', [
        addr(owner),
        addr(owner),
        i128(toStroops(amount)),
      ]);
      title = 'Funds withdrawn';
      note = `Sent ${amount} XLM from the vault back to the owner account.`;
    }
    sb.ownerFlash = { kind: 'ok', title, note, hash: res.hash };
    sb.sessionTxs.unshift({ label: `Owner: ${title}`, hash: res.hash, time: Date.now() });
  } catch (e) {
    const code = e.code || decodeErrorCode(e.message);
    sb.ownerFlash = {
      kind: 'blocked',
      title: code ? errorLabel(code) : 'Owner action failed',
      note: code ? errorHint(code) : String(e.message || e),
    };
  } finally {
    sb.busy = null;
    await refresh('sandbox');
  }
}

// ---------------------------------------------------------------------------
// Event wiring
// ---------------------------------------------------------------------------

document.addEventListener('click', (ev) => {
  const btn = ev.target.closest('[data-action]');
  if (!btn) return;
  const action = btn.dataset.action;
  if (action === 'set-amount') {
    const form = btn.closest('form');
    if (form) form.elements.amount.value = btn.dataset.amount;
  } else if (action === 'refresh-demo') {
    state.demo.loading = !state.demo.stats;
    render();
    refresh('demo');
  } else if (action === 'dismiss-flash') {
    const scope = btn.dataset.scope;
    if (scope === 'demo') state.demo.flash = null;
    else if (state.sandbox) state.sandbox.flash = null;
    render();
  } else if (action === 'owner-op') {
    ownerOp(btn.dataset.op);
  } else if (action === 'reset-sandbox') {
    state.sandbox = null;
    state.sandboxLog = [];
    render();
  }
});

document.addEventListener('submit', (ev) => {
  const form = ev.target.closest('form[data-form]');
  if (!form) return;
  ev.preventDefault();
  const kind = form.dataset.form;
  if (kind === 'pay') handlePay(form);
  else if (kind === 'launch') launchSandbox(form);
  else if (kind === 'set-policy') ownerOp('set-policy', form);
  else if (kind === 'withdraw') ownerOp('withdraw', form);
});

// ---------------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------------

const links = document.getElementById('hero-links');
if (links) {
  links.innerHTML = `
    <a class="hero-link" href="${explorer.contract(cfg.contractId)}" target="_blank" rel="noopener">Contract ${short(cfg.contractId)} ↗</a>
    <a class="hero-link" href="https://github.com/ljh1640/paygauge" target="_blank" rel="noopener">Source on GitHub ↗</a>`;
}

render();
refresh('demo');
