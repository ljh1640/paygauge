# PayGauge — spending-policy vaults for AI agent wallets on Stellar

> **Give your AI agent a wallet. Not your keys.**

PayGauge is a **Soroban smart contract on Stellar** that lets an AI agent pay for things from your vault **without ever holding your funds**. You deposit XLM (or any Stellar Asset Contract token) once, set the rules for each agent, and every payment the agent attempts is checked **on-chain** before a single stroop moves:

| Rule | What it enforces |
| --- | --- |
| `per_tx_limit` | maximum amount in a single payment |
| `daily_limit` | maximum spent per UTC day (`0` = no daily cap) |
| `total_budget` | lifetime allowance for that agent |
| `expires_at` | unix timestamp after which the agent can no longer spend (`0` = never) |
| `merchant` | optional single-merchant allowlist (`None` = any merchant) |

The owner keeps custody at all times: **deposit**, **withdraw**, **pause / resume**, **set_policy** and **revoke** are owner-only and take effect immediately. A revoked agent can never spend again and its policy is locked. Every payment emits a `paid` event and is also stored in a small on-chain ring buffer (`recent_payments`, last 20) so the dashboard shows honest, verifiable history without an indexer.

- 🛰️ **Live dashboard:** https://ljh1640.github.io/paygauge/
- 📦 **Source:** https://github.com/ljh1640/paygauge
- 🔎 **Contract (Stellar testnet):** [`CAN76X5XSANLC3QXRCW6ETRW5N7V22AWBU5WR4P7HW3F65KINV2NDRKT`](https://stellar.expert/explorer/testnet/contract/CAN76X5XSANLC3QXRCW6ETRW5N7V22AWBU5WR4P7HW3F65KINV2NDRKT)

Built for **Stellar Hacks: Full Orbit** (DoraHacks, deadline 2026-12-30 05:00 KST).

---

## The problem

AI agents (research assistants, shopping agents, MCP tool runners) are starting to pay for things — API calls, compute, data, real-world purchases. Today you either hand the agent your card / wallet key (unlimited blast radius) or you approve every tiny payment by hand.

PayGauge sits in between: the agent gets its **own** key that can only call `pay(...)`, and the contract itself is the guardrail. If the agent goes rogue, loops, or is prompt-injected, the worst it can do is spend what the policy allows — and the owner can pause or revoke it with one transaction.

**Who it is for:** anyone running autonomous agents that pay APIs/tools, families or teams giving a "pocket money" agent to a bot, and developers building agent wallets on Stellar who want on-chain spending controls instead of trusting an off-chain middleware.

---

## How it works

```
Owner ──deposit()──────────────────────────────▶ ┌──────────────────────────┐
Owner ──create_agent(agent, policy) / pause /  │     PayGauge contract     │
        resume / revoke / set_policy ─────────▶ │  (Soroban, Rust)          │
                                                 │  • policy checks on-chain │
Agent ──pay(agent, merchant, amount, memo) ────▶ │  • token.transfer(vault→  │
 (agent's own key signs)                         │      merchant)             │
                                                 │  • emits `paid`, records  │
                                                 └────────────┬──────────────┘
                                                              │ XLM (SAC)
                                                              ▼
                                                          Merchant
```

### Policy checklist in `pay()` (in order)

1. `amount > 0` and memo ≤ 120 bytes
2. agent exists (`AgentNotFound`), not revoked (`AgentRevoked`), not paused (`AgentPaused`)
3. not expired (`AgentExpired`)
4. `amount ≤ per_tx_limit` (`PerTxLimitExceeded`)
5. if a merchant allowlist is set, `merchant == allowed` (`MerchantNotAllowed`)
6. daily bucket rollover at `timestamp / 86_400`, then `spent_today + amount ≤ daily_limit` when the cap is non-zero (`DailyLimitExceeded`)
7. `spent + amount ≤ total_budget` (`BudgetExceeded`)
8. vault token balance ≥ `amount` (`InsufficientVaultBalance`)
9. transfer from the contract to the merchant via the Stellar Asset Contract, update counters, emit `paid`, return a `PaymentRecord`

Rejections are **typed contract errors** (`Error(Contract, #8)` …) that the dashboard turns into human-readable reasons. Nothing is transferred on a rejection.

### Contract API (17 exported functions)

| Function | Auth | Purpose |
| --- | --- | --- |
| `__constructor(owner, token)` | deployer | sets vault owner + asset (SAC address) |
| `deposit(from, amount)` | owner | transfer tokens into the vault |
| `withdraw(owner, to, amount)` | owner | withdraw unspent funds |
| `create_agent(owner, agent, policy)` | owner | register an agent and its policy |
| `set_policy(owner, agent, policy)` | owner | change limits, keeps spend history |
| `pause(owner, agent)` / `resume(owner, agent)` | owner | freeze / unfreeze an agent |
| `revoke(owner, agent)` | owner | permanent kill switch |
| `pay(agent, merchant, amount, memo)` | agent | policy-checked payment from the vault |
| `owner()` `token()` `balance()` | view | vault metadata / live token balance |
| `get_agent(agent)` `list_agents()` `remaining_budget(agent)` | view | agent records (daily counters normalised to today) |
| `recent_payments()` `stats()` | view | on-chain activity feed + aggregate totals |

Events: `paid`, `agent_created`, `policy_updated`, `agent_paused`, `agent_resumed`, `agent_revoked`, `deposited`, `withdrawn`.

Storage layout: owner/token/agent list/aggregates/recent payments in instance storage; per-agent records in persistent storage with TTL extension on every write.

---

## On-chain deployment (Stellar testnet, protocol 30)

| Item | Value |
| --- | --- |
| Network | Stellar Testnet (`Test SDF Network ; September 2015`) |
| RPC | `https://soroban-testnet.stellar.org` |
| **Contract ID** | `CAN76X5XSANLC3QXRCW6ETRW5N7V22AWBU5WR4P7HW3F65KINV2NDRKT` |
| Vault token | native XLM SAC `CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC` |
| Vault owner | `GA5TU6YHWVRECATIRO4FXE3TRJN3R3TXPFBKQXY3WC22QGZQENSFFDJC` |
| WASM hash | `a5b6a1772b7458278254c2bc742f848ba52d1c90dc0b6567df4aa02dcaf4ba3e` (16,349 bytes, `build/paygauge.wasm`) |
| Upload WASM tx | [`e1017a3fe6326f32641dc69a09bcb9c2d52753259630f920660a608f86abb7b0`](https://stellar.expert/explorer/testnet/tx/e1017a3fe6326f32641dc69a09bcb9c2d52753259630f920660a608f86abb7b0) |
| Deploy (constructor) tx | [`7f47d17498d50d6451439ea945aaa66d384bbd7e40ee0c0545165534585de838`](https://stellar.expert/explorer/testnet/tx/7f47d17498d50d6451439ea945aaa66d384bbd7e40ee0c0545165534585de838) |
| Initial deposit (100 XLM) tx | [`d6940c48caec9c77356ebc5e5cc3559e2b318ae2819354553f412717ec5816e6`](https://stellar.expert/explorer/testnet/tx/d6940c48caec9c77356ebc5e5cc3559e2b318ae2819354553f412717ec5816e6) |
| `create_agent` Scout tx | [`12bc1429653bcfb2967a5d7ddf75bb554ed12b4cb0908bf9fc4709d4cd22df69`](https://stellar.expert/explorer/testnet/tx/12bc1429653bcfb2967a5d7ddf75bb554ed12b4cb0908bf9fc4709d4cd22df69) |
| `create_agent` Roast tx | [`3e7ef57e6ef8188a1bcf1a8eeb770aa77047f1890c6affd47fd1c6bcddddc331`](https://stellar.expert/explorer/testnet/tx/3e7ef57e6ef8188a1bcf1a8eeb770aa77047f1890c6affd47fd1c6bcddddc331) |
| `pay` 1.5 XLM → Galactic Cloud API | [`63a5e6e5f605b3fce690749712b305d740a24618d80acf4e658ea0896b556b60`](https://stellar.expert/explorer/testnet/tx/63a5e6e5f605b3fce690749712b305d740a24618d80acf4e658ea0896b556b60) |
| `pay` 0.75 XLM → Stellar Data Feed | [`b99a898d01a381b01f8d21eade2aaa9dc9c1c6873f660a39d2e4ed37a1609690`](https://stellar.expert/explorer/testnet/tx/b99a898d01a381b01f8d21eade2aaa9dc9c1c6873f660a39d2e4ed37a1609690) |
| `pay` 2 XLM → Orbit Compute | [`9d73eea93199dd6bcb67da46be266c43110f7d2ddb3fb96310c3b22947fe2510`](https://stellar.expert/explorer/testnet/tx/9d73eea93199dd6bcb67da46be266c43110f7d2ddb3fb96310c3b22947fe2510) |
| `pay` 1.25 XLM → Kimhae Roasters | [`bc8d5929fbda85ca701269697ae74d333cddaeef3c7829f0c752f736d3cc1e3d`](https://stellar.expert/explorer/testnet/tx/bc8d5929fbda85ca701269697ae74d333cddaeef3c7829f0c752f736d3cc1e3d) |

Demo vault agents (testnet only):

- **Scout** (research agent) `GDIQZBQ4RUH5XJHZYX7C4KMH7WMNV3MQHBM6TTDF6V2SUIBDVNZKD2JF` — 4 XLM/tx, 8 XLM/day, 30 XLM lifetime budget, any merchant.
- **Roast** (coffee runner) `GBZC2UJT27VNDEKQGXU6XQA5FNYALGHHNM5CQFVHZMXMPZ2L3G2MCHWB` — 2 XLM/tx, 3 XLM/day, 10 XLM lifetime budget, **only** Kimhae Roasters (`GDNBPX6FID2GYWHXLMX3O3GOENMVTJSVYZN2JZSQU4A4CGO2N667QFCD`).

Blocked attempts (e.g. Scout trying 5 XLM when its per-tx limit is 4 XLM, Roast paying a non-allow-listed merchant) return the typed contract error in simulation, so the dashboard shows the rejection without submitting a transaction.

### Verification log (2026-12-19, Stellar testnet)

- **Unit tests:** `cargo test` → **21 passed, 0 failed** (limits, daily rollover, budget, expiry, allowlist, pause/resume/revoke, set_policy, vault balance, ring buffer, event encoding, authorization).
- **Integration test on a fresh vault:** `node scripts/integration-testnet.mjs` → **29 / 29 checks passed** on contract `CAADGP7WHN6N73JU7OAGCW46LK3CAIMXXAX2REG2KRJJSIPARFJFO3IN` (deploy tx `0521f7487e0d0c174869aba53705224f11ab1758547ef85bf00e42bd75af1d32`, deposit `f91756efb4d0e28e462938db8708a3c2cd62df0b4375739d07c9d30aafc99b66`, 1st payment `78ce7ef2515d0f7b4df3a330f417c860154dd8123fd6acc2e816d928c254dc6d`, …). Full report: [`artifacts/testnet-integration-report.json`](artifacts/testnet-integration-report.json).
- **Dashboard click-through on the demo vault `CAN76X5X…2NDRKT`:**
  - Scout paid **1 XLM → Kimhae Roasters** from the browser: tx [`a30d0f6f6863f4834b6117313bdb4ee97a373ff903ffd9b75e6ab59b002c6f52`](https://stellar.expert/explorer/testnet/tx/a30d0f6f6863f4834b6117313bdb4ee97a373ff903ffd9b75e6ab59b002c6f52) (balance 94.5 → 93.5 XLM, Scout 5.25 / 8 XLM today).
  - Scout **5 XLM** → blocked with `PerTxLimitExceeded (#8)`; nothing transferred, counters unchanged.
  - Roast → **Galactic Cloud API** → blocked with `MerchantNotAllowed (#12)`.
- **Sandbox launched from the browser** (fresh keys, Friendbot funded, deployed from the on-chain WASM): contract `CAZT7BUEA3I2CLKMKQ3A6TNNKSOR5V7MWMMGQ2E5ZQ3D45GLWBGT3MEB`, deploy tx [`77b00d9a7bcf4126934bc46da58012bbc4b477bb969a826c5b5fd7395b0639ff`](https://stellar.expert/explorer/testnet/tx/77b00d9a7bcf4126934bc46da58012bbc4b477bb969a826c5b5fd7395b0639ff), then agent paid 0.5 XLM ([`8c0e89268529fa2809d63a6871dc60ab9f33e7292b6ef74c54740d9278e4f614`](https://stellar.expert/explorer/testnet/tx/8c0e89268529fa2809d63a6871dc60ab9f33e7292b6ef74c54740d9278e4f614)), owner paused ([`44f119469ff86917214cf7f557c6390d4394464b12ed182c0f27ccc6bd799259`](https://stellar.expert/explorer/testnet/tx/44f119469ff86917214cf7f557c6390d4394464b12ed182c0f27ccc6bd799259)), resumed ([`5656fec367afcc1702a08eaed28835785fa7a2495435196830a8b8a3275cc012`](https://stellar.expert/explorer/testnet/tx/5656fec367afcc1702a08eaed28835785fa7a2495435196830a8b8a3275cc012)), revoked ([`8b3940a69acd2a3966466dbfe61df6ecdb81c26f7c0a1dfee429f8857cf52054`](https://stellar.expert/explorer/testnet/tx/8b3940a69acd2a3966466dbfe61df6ecdb81c26f7c0a1dfee429f8857cf52054)) and withdrew 1 XLM ([`f971089cecd864ffa84ab52bc029ca66d11b6ce6a1c2293ffc7b344c4e2ed51b`](https://stellar.expert/explorer/testnet/tx/f971089cecd864ffa84ab52bc029ca66d11b6ce6a1c2293ffc7b344c4e2ed51b)).

---

## How to run

### Prerequisites

- Rust **1.91+** with the `wasm32v1-none` target (`rustup target add wasm32v1-none`)
- [`stellar-cli`](https://github.com/stellar/stellar-cli) **v30+** (`stellar contract build` is required by soroban-sdk v30)
- Node.js **20+** (tested on Node 24) for the scripts and the web dashboard

No secrets are needed to read the deployed contract, run the tests, or open the dashboard. Environment variables are only needed for the optional deploy scripts (`OWNER_SECRET`, or `--key-file`), and testnet keys are generated on the fly if you provide neither.

### 1. Build and test the contract

```bash
rustup target add wasm32v1-none
stellar contract build --manifest-path contracts/paygauge/Cargo.toml --out-dir build
cargo test --manifest-path contracts/paygauge/Cargo.toml      # 21 unit tests
```

`build/paygauge.wasm` is already committed in this repo, along with its hash in `web/config.js`.

### 2. Deploy your own vault (optional)

```bash
npm install
node scripts/deploy-testnet.mjs                       # fresh owner key via Friendbot, uploads WASM, deploys + deposits 100 XLM
node scripts/seed-demo.mjs --deployment <your-deployment.json> --key-file <your-key.json> --keys <keys.json>
node scripts/integration-testnet.mjs --wasm build/paygauge.wasm   # end-to-end testnet scenario on a brand-new vault
```

`scripts/deploy-testnet.mjs` writes a summary with the contract ID and transaction hashes. Keep owner key files out of git (`.gitignore` covers `*.secret.json`, `.env`, `keys/`).

### 3. Run the dashboard locally

```bash
node scripts/build-web.mjs        # bundles web/src → docs/app.bundle.js
python3 -m http.server 8080 --directory docs
# open http://localhost:8080
```

Any static file server works — the dashboard talks directly to the public Soroban testnet RPC from the browser and needs no backend. GitHub Pages serves `/docs` on `main`: https://ljh1640.github.io/paygauge/

---

## What the dashboard does

- **Live vault (top):** reads `stats`, `list_agents` and `recent_payments` directly from the deployed contract. Each agent card shows its policy, live meters (spent today / daily limit, lifetime spent / budget) and a **“Have this agent pay”** form. Pressing *Sign & pay* signs with that demo agent’s throwaway testnet key and submits a real transaction — or shows the on-chain rejection (e.g. `PerTxLimitExceeded (#8)`) when you try an amount the policy forbids.
- **Launch your own vault (sandbox):** generates an owner + agent keypair in your browser tab, funds them via Friendbot, deploys a brand-new PayGauge contract from the on-chain WASM, deposits 30 testnet XLM and creates your agent with the limits you choose. You then get **owner controls** (pause, resume, revoke, update policy, withdraw) that sign real transactions with the in-tab owner key.
- Everything is testnet. Testnet XLM has no real value. The demo agents’ keys in `web/config.js` are intentionally public **burner testnet keys** so judges can press the buttons; the demo vault owner’s key is not in the repo. Please don’t reuse these keys anywhere real.

---

## Repository layout

```
contracts/paygauge/   Soroban contract (Rust, soroban-sdk v30): src/lib.rs, src/test.rs (21 tests)
build/paygauge.wasm   built contract (16 KB, 17 exported functions)
scripts/              Node tooling: deploy-testnet.mjs, seed-demo.mjs, integration-testnet.mjs, build-web.mjs
web/                  dashboard source (vanilla JS + @stellar/stellar-sdk, bundled by esbuild)
docs/                 built static site served by GitHub Pages
artifacts/            testnet integration test report (29/29 checks)
```

---

## Design notes and honest status

**Finished and verified on testnet**

- Contract logic, 21 unit tests (limits, daily rollover, budget, expiry, allowlist, pause/resume/revoke, set_policy, vault balance, ring buffer, events, authorization), real deploy + payments on testnet, dashboard reading and writing the deployed vault, in-browser sandbox deploying new vaults.
- `scripts/integration-testnet.mjs` exercises the full happy path **and** the rejection paths on a freshly deployed vault using a fresh keypair (prints every tx hash).

**Limitations / not done (upfront)**

- The contract is **unaudited** and deployed on **testnet only**; no mainnet deployment.
- Daily limit uses **UTC day buckets** derived from the ledger timestamp; there is no rolling 24 h window.
- The merchant allowlist per agent is a **single optional address**. Multi-merchant allowlists or category budgets are not implemented.
- `recent_payments` keeps the last 20 payments on-chain; the dashboard does not run an indexer, so older history is only in emitted `paid` events / explorer history.
- The dashboard does not connect Freighter/Varial wallets; the demo uses embedded burner keys and the sandbox uses in-tab generated keys. A production UI would connect a wallet for owner actions.
- Token support is whatever SAC address is passed to the constructor (native XLM and any SAC token); the UI shows "XLM" labels for simplicity.

---

## License

MIT — see [LICENSE](LICENSE).
