extern crate std;

use super::*;
use soroban_sdk::{
    testutils::{Address as _, Events as _, Ledger as _},
    token::{StellarAssetClient, TokenClient},
};

/// 1 XLM in stroops (7 decimals).
const XLM: i128 = 10_000_000;
/// A realistic starting timestamp (Nov 2026) so day buckets behave normally.
const T0: u64 = 1_795_000_000;

struct Setup {
    env: Env,
    owner: Address,
    token: Address,
    contract: Address,
    alice: Address,
    bob: Address,
    merchant: Address,
    other_merchant: Address,
}

fn setup_with_auth(mock_auths: bool) -> Setup {
    let env = Env::default();
    // Minting the test asset always needs admin auth.
    env.mock_all_auths();
    env.ledger().set_timestamp(T0);
    let owner = Address::generate(&env);
    let token_admin = Address::generate(&env);
    let sac = env.register_stellar_asset_contract_v2(token_admin);
    let token = sac.address();
    StellarAssetClient::new(&env, &token).mint(&owner, &(100_000 * XLM));
    let contract = env.register(PayGauge, (&owner, &token));
    let alice = Address::generate(&env);
    let bob = Address::generate(&env);
    let merchant = Address::generate(&env);
    let other_merchant = Address::generate(&env);
    if !mock_auths {
        env.mock_auths(&[]);
    }
    Setup {
        env,
        owner,
        token,
        contract,
        alice,
        bob,
        merchant,
        other_merchant,
    }
}

fn setup() -> Setup {
    setup_with_auth(true)
}

impl Setup {
    fn client(&self) -> PayGaugeClient<'_> {
        PayGaugeClient::new(&self.env, &self.contract)
    }

    fn token_client(&self) -> TokenClient<'_> {
        TokenClient::new(&self.env, &self.token)
    }

    fn balance_of(&self, who: &Address) -> i128 {
        self.token_client().balance(who)
    }

    fn memo(&self, text: &str) -> String {
        String::from_str(&self.env, text)
    }

    /// Fund the vault with 1,000 XLM and create `alice` with the given policy.
    fn fund_and_create_alice(&self, policy: Policy) -> Agent {
        self.client().deposit(&self.owner, &(1_000 * XLM));
        self.client().create_agent(&self.owner, &self.alice, &policy)
    }
}

fn policy(per_tx: i128, daily: i128, total: i128) -> Policy {
    Policy {
        per_tx_limit: per_tx * XLM,
        daily_limit: daily * XLM,
        total_budget: total * XLM,
        expires_at: 0,
        merchant: None,
    }
}

fn next_day(ts: u64) -> u64 {
    (ts / DAY_SECONDS + 1) * DAY_SECONDS + 60
}

// -------------------------------------------------------------------------
// Vault basics
// -------------------------------------------------------------------------

#[test]
fn initial_state_is_empty() {
    let s = setup();
    let client = s.client();
    assert_eq!(client.owner(), s.owner);
    assert_eq!(client.token(), s.token);
    assert_eq!(client.balance(), 0);
    assert_eq!(client.list_agents().len(), 0);
    assert_eq!(client.recent_payments().len(), 0);

    let stats = client.stats();
    assert_eq!(stats.balance, 0);
    assert_eq!(stats.total_spent, 0);
    assert_eq!(stats.payment_count, 0);
    assert_eq!(stats.agent_count, 0);
}

#[test]
fn deposit_and_withdraw_move_tokens() {
    let s = setup();
    let client = s.client();
    let owner_before = s.balance_of(&s.owner);

    let bal = client.deposit(&s.owner, &(500 * XLM));
    assert_eq!(bal, 500 * XLM);
    assert_eq!(s.balance_of(&s.contract), 500 * XLM);
    assert_eq!(s.balance_of(&s.owner), owner_before - 500 * XLM);
    assert_eq!(client.stats().balance, 500 * XLM);

    let left = client.withdraw(&s.owner, &s.owner, &(120 * XLM));
    assert_eq!(left, 380 * XLM);
    assert_eq!(s.balance_of(&s.contract), 380 * XLM);

    // Withdrawing to a third party works too.
    client.withdraw(&s.owner, &s.merchant, &(80 * XLM));
    assert_eq!(s.balance_of(&s.merchant), 80 * XLM);
    assert_eq!(client.balance(), 300 * XLM);
}

#[test]
fn deposit_rejects_non_owner_and_bad_amount() {
    let s = setup();
    let client = s.client();

    assert!(matches!(
        client.try_deposit(&s.bob, &(10 * XLM)),
        Err(Ok(Error::NotAuthorized))
    ));
    assert!(matches!(
        client.try_deposit(&s.owner, &0),
        Err(Ok(Error::InvalidAmount))
    ));
    assert!(matches!(
        client.try_deposit(&s.owner, &(-5)),
        Err(Ok(Error::InvalidAmount))
    ));
    assert_eq!(client.balance(), 0);
}

#[test]
fn withdraw_rejects_non_owner_and_overdraft() {
    let s = setup();
    let client = s.client();
    client.deposit(&s.owner, &(100 * XLM));

    assert!(matches!(
        client.try_withdraw(&s.bob, &s.bob, &(10 * XLM)),
        Err(Ok(Error::NotAuthorized))
    ));
    assert!(matches!(
        client.try_withdraw(&s.owner, &s.owner, &(101 * XLM)),
        Err(Ok(Error::InsufficientVaultBalance))
    ));
    assert!(matches!(
        client.try_withdraw(&s.owner, &s.owner, &0),
        Err(Ok(Error::InvalidAmount))
    ));
    assert_eq!(client.balance(), 100 * XLM);
}

// -------------------------------------------------------------------------
// Agent lifecycle
// -------------------------------------------------------------------------

#[test]
fn create_agent_stores_policy_and_lists_it() {
    let s = setup();
    let client = s.client();
    client.deposit(&s.owner, &(1_000 * XLM));

    let mut p = policy(10, 25, 100);
    p.expires_at = T0 + 7 * DAY_SECONDS;
    p.merchant = Some(s.merchant.clone());
    let record = client.create_agent(&s.owner, &s.alice, &p);

    assert_eq!(record.address, s.alice);
    assert_eq!(record.policy, p);
    assert_eq!(record.spent, 0);
    assert_eq!(record.tx_count, 0);
    assert!(!record.paused);
    assert!(!record.revoked);
    assert_eq!(record.created_at, T0);

    let loaded = client.get_agent(&s.alice);
    assert_eq!(loaded, record);
    assert_eq!(client.remaining_budget(&s.alice), 100 * XLM);

    let agents = client.list_agents();
    assert_eq!(agents.len(), 1);
    assert_eq!(agents.get(0).unwrap().address, s.alice);
    assert_eq!(client.stats().agent_count, 1);
}

#[test]
fn create_agent_rejects_duplicate_and_invalid_policy() {
    let s = setup();
    let client = s.client();
    client.create_agent(&s.owner, &s.alice, &policy(10, 25, 100));

    assert!(matches!(
        client.try_create_agent(&s.owner, &s.alice, &policy(1, 1, 1)),
        Err(Ok(Error::AgentAlreadyExists))
    ));

    // zero per-tx limit
    assert!(matches!(
        client.try_create_agent(&s.owner, &s.bob, &policy(0, 25, 100)),
        Err(Ok(Error::InvalidPolicy))
    ));
    // negative daily limit
    assert!(matches!(
        client.try_create_agent(&s.owner, &s.bob, &policy(10, -1, 100)),
        Err(Ok(Error::InvalidPolicy))
    ));
    // zero budget
    assert!(matches!(
        client.try_create_agent(&s.owner, &s.bob, &policy(10, 25, 0)),
        Err(Ok(Error::InvalidPolicy))
    ));
    // expiry in the past
    let mut expired = policy(10, 25, 100);
    expired.expires_at = T0;
    assert!(matches!(
        client.try_create_agent(&s.owner, &s.bob, &expired),
        Err(Ok(Error::InvalidPolicy))
    ));

    // non-owner cannot create agents
    assert!(matches!(
        client.try_create_agent(&s.bob, &s.bob, &policy(10, 25, 100)),
        Err(Ok(Error::NotAuthorized))
    ));
    assert_eq!(client.list_agents().len(), 1);
}

// -------------------------------------------------------------------------
// Payments
// -------------------------------------------------------------------------

#[test]
fn pay_transfers_tokens_and_updates_counters() {
    let s = setup();
    let client = s.client();
    let agent = s.fund_and_create_alice(policy(10, 25, 100));
    assert_eq!(agent.spent, 0);

    let rec = client.pay(&s.alice, &s.merchant, &(4 * XLM), &s.memo("coffee beans"));

    assert_eq!(rec.agent, s.alice);
    assert_eq!(rec.merchant, s.merchant);
    assert_eq!(rec.amount, 4 * XLM);
    assert_eq!(rec.memo, s.memo("coffee beans"));
    assert_eq!(rec.timestamp, T0);

    assert_eq!(s.balance_of(&s.merchant), 4 * XLM);
    assert_eq!(client.balance(), 996 * XLM);

    let updated = client.get_agent(&s.alice);
    assert_eq!(updated.spent, 4 * XLM);
    assert_eq!(updated.spent_today, 4 * XLM);
    assert_eq!(updated.tx_count, 1);
    assert_eq!(client.remaining_budget(&s.alice), 96 * XLM);

    let stats = client.stats();
    assert_eq!(stats.total_spent, 4 * XLM);
    assert_eq!(stats.payment_count, 1);
    assert_eq!(stats.balance, 996 * XLM);

    let recent = client.recent_payments();
    assert_eq!(recent.len(), 1);
    assert_eq!(recent.get(0).unwrap(), rec);
}

#[test]
fn pay_rejects_per_tx_over_limit() {
    let s = setup();
    let client = s.client();
    s.fund_and_create_alice(policy(10, 100, 100));

    // Exactly at the limit is allowed.
    client.pay(&s.alice, &s.merchant, &(10 * XLM), &s.memo("at limit"));
    // One stroop over is rejected.
    assert!(matches!(
        client.try_pay(&s.alice, &s.merchant, &(10 * XLM + 1), &s.memo("too much")),
        Err(Ok(Error::PerTxLimitExceeded))
    ));

    assert_eq!(client.get_agent(&s.alice).spent, 10 * XLM);
    assert_eq!(client.get_agent(&s.alice).tx_count, 1);
    assert_eq!(s.balance_of(&s.merchant), 10 * XLM);
}

#[test]
fn pay_rejects_daily_over_limit_and_resets_next_day() {
    let s = setup();
    let client = s.client();
    s.fund_and_create_alice(policy(10, 15, 100));

    client.pay(&s.alice, &s.merchant, &(10 * XLM), &s.memo("first"));
    assert!(matches!(
        client.try_pay(&s.alice, &s.merchant, &(6 * XLM), &s.memo("over daily")),
        Err(Ok(Error::DailyLimitExceeded))
    ));
    // The rest of today's allowance still works.
    client.pay(&s.alice, &s.merchant, &(5 * XLM), &s.memo("second"));
    assert_eq!(client.get_agent(&s.alice).spent_today, 15 * XLM);

    // Next UTC day the daily counter starts over; lifetime budget continues.
    s.env.ledger().set_timestamp(next_day(T0));
    let normalized = client.get_agent(&s.alice);
    assert_eq!(normalized.spent_today, 0);
    assert_eq!(normalized.spent, 15 * XLM);

    client.pay(&s.alice, &s.merchant, &(10 * XLM), &s.memo("next day"));
    let after = client.get_agent(&s.alice);
    assert_eq!(after.spent_today, 10 * XLM);
    assert_eq!(after.spent, 25 * XLM);
}

#[test]
fn pay_rejects_budget_exceeded() {
    let s = setup();
    let client = s.client();
    s.fund_and_create_alice(policy(10, 0, 12));

    client.pay(&s.alice, &s.merchant, &(10 * XLM), &s.memo("big"));
    assert!(matches!(
        client.try_pay(&s.alice, &s.merchant, &(3 * XLM), &s.memo("over budget")),
        Err(Ok(Error::BudgetExceeded))
    ));
    client.pay(&s.alice, &s.merchant, &(2 * XLM), &s.memo("last"));
    assert_eq!(client.remaining_budget(&s.alice), 0);
    assert_eq!(client.get_agent(&s.alice).spent, 12 * XLM);
}

#[test]
fn pay_rejects_when_vault_is_short() {
    let s = setup();
    let client = s.client();
    // No deposit: policy allows 50 XLM but the vault holds nothing.
    client.create_agent(&s.owner, &s.alice, &policy(50, 50, 50));
    assert!(matches!(
        client.try_pay(&s.alice, &s.merchant, &(1 * XLM), &s.memo("empty vault")),
        Err(Ok(Error::InsufficientVaultBalance))
    ));

    client.deposit(&s.owner, &(2 * XLM));
    assert!(matches!(
        client.try_pay(&s.alice, &s.merchant, &(3 * XLM), &s.memo("short")),
        Err(Ok(Error::InsufficientVaultBalance))
    ));
    client.pay(&s.alice, &s.merchant, &(2 * XLM), &s.memo("fits"));
    assert_eq!(client.balance(), 0);
}

#[test]
fn pay_rejects_unknown_agent_bad_amount_and_long_memo() {
    let s = setup();
    let client = s.client();
    client.deposit(&s.owner, &(100 * XLM));

    assert!(matches!(
        client.try_pay(&s.bob, &s.merchant, &(1 * XLM), &s.memo("who")),
        Err(Ok(Error::AgentNotFound))
    ));

    client.create_agent(&s.owner, &s.alice, &policy(10, 10, 100));
    assert!(matches!(
        client.try_pay(&s.alice, &s.merchant, &0, &s.memo("zero")),
        Err(Ok(Error::InvalidAmount))
    ));
    assert!(matches!(
        client.try_pay(&s.alice, &s.merchant, &(-1), &s.memo("neg")),
        Err(Ok(Error::InvalidAmount))
    ));

    let long = "x".repeat((MAX_MEMO_LEN + 1) as usize);
    let long_memo = String::from_str(&s.env, &long);
    assert!(matches!(
        client.try_pay(&s.alice, &s.merchant, &(1 * XLM), &long_memo),
        Err(Ok(Error::MemoTooLong))
    ));
}

// -------------------------------------------------------------------------
// Owner controls
// -------------------------------------------------------------------------

#[test]
fn pause_blocks_payments_and_resume_restores_them() {
    let s = setup();
    let client = s.client();
    s.fund_and_create_alice(policy(10, 25, 100));

    let paused = client.pause(&s.owner, &s.alice);
    assert!(paused.paused);
    assert!(matches!(
        client.try_pay(&s.alice, &s.merchant, &(1 * XLM), &s.memo("paused")),
        Err(Ok(Error::AgentPaused))
    ));

    // Only the owner can resume.
    assert!(matches!(
        client.try_resume(&s.bob, &s.alice),
        Err(Ok(Error::NotAuthorized))
    ));

    let resumed = client.resume(&s.owner, &s.alice);
    assert!(!resumed.paused);
    client.pay(&s.alice, &s.merchant, &(1 * XLM), &s.memo("resumed"));
    assert_eq!(client.get_agent(&s.alice).spent, 1 * XLM);
}

#[test]
fn revoke_is_permanent() {
    let s = setup();
    let client = s.client();
    s.fund_and_create_alice(policy(10, 25, 100));

    let revoked = client.revoke(&s.owner, &s.alice);
    assert!(revoked.revoked);

    assert!(matches!(
        client.try_pay(&s.alice, &s.merchant, &(1 * XLM), &s.memo("revoked")),
        Err(Ok(Error::AgentRevoked))
    ));
    assert!(matches!(
        client.try_resume(&s.owner, &s.alice),
        Err(Ok(Error::AgentRevoked))
    ));
    assert!(matches!(
        client.try_set_policy(&s.owner, &s.alice, &policy(50, 50, 500)),
        Err(Ok(Error::AgentRevoked))
    ));
    assert!(matches!(
        client.try_revoke(&s.owner, &s.alice),
        Err(Ok(Error::AgentRevoked))
    ));

    // The owner can still withdraw every unspent token.
    client.withdraw(&s.owner, &s.owner, &(1_000 * XLM));
    assert_eq!(client.balance(), 0);
}

#[test]
fn expiry_blocks_payments() {
    let s = setup();
    let client = s.client();
    let mut p = policy(10, 25, 100);
    p.expires_at = T0 + 3_600;
    s.fund_and_create_alice(p);

    client.pay(&s.alice, &s.merchant, &(1 * XLM), &s.memo("before deadline"));

    s.env.ledger().set_timestamp(T0 + 3_601);
    assert!(matches!(
        client.try_pay(&s.alice, &s.merchant, &(1 * XLM), &s.memo("after deadline")),
        Err(Ok(Error::AgentExpired))
    ));
    assert_eq!(client.get_agent(&s.alice).spent, 1 * XLM);
}

#[test]
fn merchant_allowlist_is_enforced() {
    let s = setup();
    let client = s.client();
    let mut p = policy(10, 25, 100);
    p.merchant = Some(s.merchant.clone());
    s.fund_and_create_alice(p);

    assert!(matches!(
        client.try_pay(&s.alice, &s.other_merchant, &(1 * XLM), &s.memo("wrong shop")),
        Err(Ok(Error::MerchantNotAllowed))
    ));
    client.pay(&s.alice, &s.merchant, &(1 * XLM), &s.memo("right shop"));
    assert_eq!(s.balance_of(&s.other_merchant), 0);
    assert_eq!(s.balance_of(&s.merchant), 1 * XLM);
}

#[test]
fn set_policy_keeps_history_and_enforces_new_limits() {
    let s = setup();
    let client = s.client();
    s.fund_and_create_alice(policy(10, 25, 100));
    client.pay(&s.alice, &s.merchant, &(8 * XLM), &s.memo("before"));

    let updated = client.set_policy(&s.owner, &s.alice, &policy(3, 50, 20));
    assert_eq!(updated.spent, 8 * XLM);
    assert_eq!(updated.tx_count, 1);
    assert_eq!(updated.policy.per_tx_limit, 3 * XLM);

    // 4 XLM now exceeds the new per-tx limit of 3.
    assert!(matches!(
        client.try_pay(&s.alice, &s.merchant, &(4 * XLM), &s.memo("over per tx")),
        Err(Ok(Error::PerTxLimitExceeded))
    ));
    client.pay(&s.alice, &s.merchant, &(3 * XLM), &s.memo("fits new policy"));
    assert_eq!(client.get_agent(&s.alice).spent, 11 * XLM);

    // New budget of 20 leaves 9 XLM.
    assert_eq!(client.remaining_budget(&s.alice), 9 * XLM);

    // Tightening the daily limit below what was already spent today blocks
    // further spending until the next UTC day.
    client.set_policy(&s.owner, &s.alice, &policy(3, 12, 20));
    assert!(matches!(
        client.try_pay(&s.alice, &s.merchant, &(2 * XLM), &s.memo("over new daily")),
        Err(Ok(Error::DailyLimitExceeded))
    ));
    s.env.ledger().set_timestamp(next_day(T0));
    client.pay(&s.alice, &s.merchant, &(2 * XLM), &s.memo("next day ok"));
    assert_eq!(client.get_agent(&s.alice).spent, 13 * XLM);

    assert!(matches!(
        client.try_set_policy(&s.bob, &s.alice, &policy(1, 1, 1)),
        Err(Ok(Error::NotAuthorized))
    ));
}

// -------------------------------------------------------------------------
// Multiple agents, recent payments, events, auth
// -------------------------------------------------------------------------

#[test]
fn multiple_agents_are_isolated() {
    let s = setup();
    let client = s.client();
    client.deposit(&s.owner, &(1_000 * XLM));
    client.create_agent(&s.owner, &s.alice, &policy(10, 20, 50));
    client.create_agent(&s.owner, &s.bob, &policy(5, 5, 15));

    client.pay(&s.alice, &s.merchant, &(7 * XLM), &s.memo("alice buys"));
    client.pay(&s.bob, &s.merchant, &(4 * XLM), &s.memo("bob buys"));

    let alice = client.get_agent(&s.alice);
    let bob = client.get_agent(&s.bob);
    assert_eq!(alice.spent, 7 * XLM);
    assert_eq!(bob.spent, 4 * XLM);
    assert_eq!(alice.tx_count, 1);
    assert_eq!(bob.tx_count, 1);

    // Bob's tighter policy does not leak into Alice's.
    assert!(matches!(
        client.try_pay(&s.bob, &s.merchant, &(2 * XLM), &s.memo("over bob daily")),
        Err(Ok(Error::DailyLimitExceeded))
    ));
    client.pay(&s.alice, &s.merchant, &(10 * XLM), &s.memo("alice again"));

    let agents = client.list_agents();
    assert_eq!(agents.len(), 2);
    assert_eq!(agents.get(0).unwrap().address, s.alice);
    assert_eq!(agents.get(1).unwrap().address, s.bob);
    assert_eq!(client.stats().payment_count, 3);
    assert_eq!(client.stats().total_spent, 21 * XLM);
}

#[test]
fn recent_payments_ring_buffer_is_newest_first_and_capped() {
    let s = setup();
    let client = s.client();
    s.fund_and_create_alice(policy(10, 100, 100));

    for i in 0..(MAX_RECENT_PAYMENTS + 3) {
        let label = std::format!("p{}", i);
        client.pay(
            &s.alice,
            &s.merchant,
            &(1 * XLM),
            &String::from_str(&s.env, &label),
        );
    }

    let recent = client.recent_payments();
    assert_eq!(recent.len(), MAX_RECENT_PAYMENTS);
    // Newest first: the last payment made was p22.
    assert_eq!(
        recent.get(0).unwrap().memo,
        String::from_str(&s.env, "p22")
    );
    assert_eq!(
        recent.last().unwrap().memo,
        String::from_str(&s.env, "p3")
    );
    // Lifetime counters still reflect every payment.
    assert_eq!(client.stats().payment_count, MAX_RECENT_PAYMENTS + 3);
    assert_eq!(client.get_agent(&s.alice).tx_count, MAX_RECENT_PAYMENTS + 3);
}

#[test]
fn events_are_published_for_state_changes() {
    use soroban_sdk::Event as _;
    let s = setup();
    let client = s.client();

    fn assert_last_event_is<T: soroban_sdk::Event>(s: &Setup, expected: T) {
        // Only events from our own contract (sub-calls such as the token
        // contract's `transfer` event are filtered out).
        let events = s.env.events().all().filter_by_contract(&s.contract);
        assert_eq!(events.events().len(), 1);
        assert_eq!(events, [expected.to_xdr(&s.env, &s.contract)]);
    }

    // `Events::all()` returns the events of the most recent invocation only.
    client.deposit(&s.owner, &(1_000 * XLM));
    assert_last_event_is(
        &s,
        Deposited {
            from: s.owner.clone(),
            amount: 1_000 * XLM,
            balance: 1_000 * XLM,
        },
    );

    client.create_agent(&s.owner, &s.alice, &policy(10, 25, 100));
    assert_last_event_is(
        &s,
        AgentCreated {
            agent: s.alice.clone(),
            per_tx_limit: 10 * XLM,
            daily_limit: 25 * XLM,
            total_budget: 100 * XLM,
            expires_at: 0,
        },
    );

    let memo = s.memo("event");
    client.pay(&s.alice, &s.merchant, &(2 * XLM), &memo);
    assert_last_event_is(
        &s,
        Paid {
            agent: s.alice.clone(),
            merchant: s.merchant.clone(),
            amount: 2 * XLM,
            memo: memo.clone(),
            spent_after: 2 * XLM,
            remaining_budget: 98 * XLM,
        },
    );

    client.pause(&s.owner, &s.alice);
    assert_last_event_is(
        &s,
        AgentPaused {
            agent: s.alice.clone(),
        },
    );
    client.resume(&s.owner, &s.alice);
    assert_last_event_is(
        &s,
        AgentResumed {
            agent: s.alice.clone(),
        },
    );
    client.revoke(&s.owner, &s.alice);
    assert_last_event_is(
        &s,
        AgentRevoked {
            agent: s.alice.clone(),
        },
    );
    client.withdraw(&s.owner, &s.owner, &(10 * XLM));
    assert_last_event_is(
        &s,
        Withdrawn {
            to: s.owner.clone(),
            amount: 10 * XLM,
            balance: 988 * XLM,
        },
    );
}

#[test]
fn every_state_changing_call_requires_authorization() {
    // No mocked auths: every privileged call must fail.
    let s = setup_with_auth(false);
    let client = s.client();

    assert!(client.try_deposit(&s.owner, &(10 * XLM)).is_err());
    assert!(client
        .try_create_agent(&s.owner, &s.alice, &policy(10, 25, 100))
        .is_err());

    // Set up state with mocked auths, then switch auth off again.
    s.env.mock_all_auths();
    client.deposit(&s.owner, &(100 * XLM));
    client.create_agent(&s.owner, &s.alice, &policy(10, 25, 100));

    // Explicitly test with an empty mock auth list.
    s.env.mock_all_auths();
    s.env.mock_auths(&[]);
    assert!(client
        .try_pay(&s.alice, &s.merchant, &(1 * XLM), &s.memo("no sig"))
        .is_err());
    assert!(client
        .try_withdraw(&s.owner, &s.owner, &(1 * XLM))
        .is_err());
    assert!(client.try_pause(&s.owner, &s.alice).is_err());
    assert!(client.try_revoke(&s.owner, &s.alice).is_err());
}
