#![no_std]
//! PayGauge — a spending-policy vault for AI agent payments on Stellar (Soroban).
//!
//! The vault owner deposits a Stellar Asset (native XLM or any SAC token) once and
//! authorises one or more *agent* accounts to spend from it. Every payment an agent
//! makes is checked on-chain against the agent's policy:
//!
//! * `per_tx_limit`  — the most an agent may send in a single payment
//! * `daily_limit`   — the most an agent may send per UTC day (`0` = no daily cap)
//! * `total_budget`  — the lifetime allowance for that agent
//! * `expires_at`    — unix timestamp after which the agent can no longer spend (`0` = never)
//! * `merchant`      — optional single-merchant allowlist (`None` = any merchant)
//!
//! The owner keeps custody the whole time: they can top up, withdraw unspent
//! funds, pause/resume an agent, change its policy, or revoke it permanently.
//! The agent only ever holds its own key — never the vault's funds.
//!
//! Every payment emits a `paid` event and is also kept in a small on-chain ring
//! buffer (`recent_payments`) so dashboards can show honest, verifiable history.

use soroban_sdk::{
    contract, contracterror, contractevent, contractimpl, contracttype, token, Address, Env, String,
    Vec,
};

/// Length of a day in seconds (UTC buckets for the daily limit).
pub const DAY_SECONDS: u64 = 86_400;
/// How many recent payments are kept on-chain for dashboards.
pub const MAX_RECENT_PAYMENTS: u32 = 20;
/// Longest memo we accept (bytes).
pub const MAX_MEMO_LEN: u32 = 120;

const INSTANCE_TTL_THRESHOLD: u32 = 100_000;
const INSTANCE_TTL_EXTEND: u32 = 500_000;
const PERSISTENT_TTL_THRESHOLD: u32 = 100_000;
const PERSISTENT_TTL_EXTEND: u32 = 500_000;

/// A spending policy attached to one agent.
#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Policy {
    pub per_tx_limit: i128,
    pub daily_limit: i128,
    pub total_budget: i128,
    pub expires_at: u64,
    pub merchant: Option<Address>,
}

/// On-chain record for an agent and its live spending counters.
#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Agent {
    pub address: Address,
    pub policy: Policy,
    pub spent: i128,
    pub spent_today: i128,
    /// UTC day bucket (`timestamp / 86_400`) that `spent_today` belongs to.
    pub day: u64,
    pub tx_count: u32,
    pub paused: bool,
    pub revoked: bool,
    pub created_at: u64,
}

/// One completed payment, kept for the on-chain activity feed.
#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PaymentRecord {
    pub agent: Address,
    pub merchant: Address,
    pub amount: i128,
    pub memo: String,
    pub timestamp: u64,
}

/// Aggregate vault figures for dashboards.
#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct VaultStats {
    pub owner: Address,
    pub token: Address,
    pub balance: i128,
    pub total_spent: i128,
    pub payment_count: u32,
    pub agent_count: u32,
}

#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum DataKey {
    Owner,
    Token,
    Agents,
    Agent(Address),
    TotalSpent,
    PaymentCount,
    RecentPayments,
}

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum Error {
    NotAuthorized = 1,
    InvalidAmount = 2,
    AgentNotFound = 3,
    AgentAlreadyExists = 4,
    AgentPaused = 5,
    AgentRevoked = 6,
    AgentExpired = 7,
    PerTxLimitExceeded = 8,
    DailyLimitExceeded = 9,
    BudgetExceeded = 10,
    InsufficientVaultBalance = 11,
    MerchantNotAllowed = 12,
    InvalidPolicy = 13,
    MemoTooLong = 14,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Paid {
    #[topic]
    pub agent: Address,
    #[topic]
    pub merchant: Address,
    pub amount: i128,
    pub memo: String,
    pub spent_after: i128,
    pub remaining_budget: i128,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AgentCreated {
    #[topic]
    pub agent: Address,
    pub per_tx_limit: i128,
    pub daily_limit: i128,
    pub total_budget: i128,
    pub expires_at: u64,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PolicyUpdated {
    #[topic]
    pub agent: Address,
    pub per_tx_limit: i128,
    pub daily_limit: i128,
    pub total_budget: i128,
    pub expires_at: u64,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AgentPaused {
    #[topic]
    pub agent: Address,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AgentResumed {
    #[topic]
    pub agent: Address,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AgentRevoked {
    #[topic]
    pub agent: Address,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Deposited {
    #[topic]
    pub from: Address,
    pub amount: i128,
    pub balance: i128,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Withdrawn {
    #[topic]
    pub to: Address,
    pub amount: i128,
    pub balance: i128,
}

#[contract]
pub struct PayGauge;

#[contractimpl]
impl PayGauge {
    /// Deploy-time initialisation. `owner` is the only account that can move
    /// funds or change policies; `token` is the Stellar Asset Contract (SAC)
    /// the vault holds (the native XLM SAC or any other SAC token).
    pub fn __constructor(env: Env, owner: Address, token: Address) {
        env.storage().instance().set(&DataKey::Owner, &owner);
        env.storage().instance().set(&DataKey::Token, &token);
        env.storage()
            .instance()
            .set(&DataKey::Agents, &Vec::<Address>::new(&env));
        env.storage().instance().set(&DataKey::TotalSpent, &0_i128);
        env.storage().instance().set(&DataKey::PaymentCount, &0_u32);
        env.storage()
            .instance()
            .set(&DataKey::RecentPayments, &Vec::<PaymentRecord>::new(&env));
        Self::bump_instance(&env);
    }

    // ---------------------------------------------------------------------
    // Views
    // ---------------------------------------------------------------------

    pub fn owner(env: Env) -> Address {
        env.storage()
            .instance()
            .get(&DataKey::Owner)
            .expect("owner is set in constructor")
    }

    pub fn token(env: Env) -> Address {
        env.storage()
            .instance()
            .get(&DataKey::Token)
            .expect("token is set in constructor")
    }

    /// Live token balance held by the vault contract.
    pub fn balance(env: Env) -> i128 {
        let token = Self::token(env.clone());
        token::TokenClient::new(&env, &token).balance(&env.current_contract_address())
    }

    /// One agent's record, with `spent_today` normalised to the current UTC day.
    pub fn get_agent(env: Env, agent: Address) -> Result<Agent, Error> {
        let mut record = Self::load_agent(&env, &agent)?;
        let today = env.ledger().timestamp() / DAY_SECONDS;
        if record.day != today {
            record.day = today;
            record.spent_today = 0;
        }
        Ok(record)
    }

    /// Every agent ever created for this vault (newest last), normalised for the
    /// current UTC day.
    pub fn list_agents(env: Env) -> Vec<Agent> {
        let addresses: Vec<Address> = env
            .storage()
            .instance()
            .get(&DataKey::Agents)
            .unwrap_or_else(|| Vec::new(&env));
        let today = env.ledger().timestamp() / DAY_SECONDS;
        let mut out = Vec::new(&env);
        for addr in addresses.iter() {
            if let Some(mut record) = env
                .storage()
                .persistent()
                .get::<DataKey, Agent>(&DataKey::Agent(addr.clone()))
            {
                if record.day != today {
                    record.day = today;
                    record.spent_today = 0;
                }
                out.push_back(record);
            }
        }
        out
    }

    /// How much of `agent`'s lifetime budget is still spendable.
    pub fn remaining_budget(env: Env, agent: Address) -> Result<i128, Error> {
        let record = Self::load_agent(&env, &agent)?;
        Ok(record.policy.total_budget - record.spent)
    }

    /// Recent payments, newest first (at most `MAX_RECENT_PAYMENTS`).
    pub fn recent_payments(env: Env) -> Vec<PaymentRecord> {
        env.storage()
            .instance()
            .get(&DataKey::RecentPayments)
            .unwrap_or_else(|| Vec::new(&env))
    }

    /// Aggregate vault stats for dashboards.
    pub fn stats(env: Env) -> VaultStats {
        let owner = Self::owner(env.clone());
        let token = Self::token(env.clone());
        let balance =
            token::TokenClient::new(&env, &token).balance(&env.current_contract_address());
        let addresses: Vec<Address> = env
            .storage()
            .instance()
            .get(&DataKey::Agents)
            .unwrap_or_else(|| Vec::new(&env));
        VaultStats {
            owner,
            token,
            balance,
            total_spent: env
                .storage()
                .instance()
                .get(&DataKey::TotalSpent)
                .unwrap_or(0),
            payment_count: env
                .storage()
                .instance()
                .get(&DataKey::PaymentCount)
                .unwrap_or(0),
            agent_count: addresses.len(),
        }
    }

    // ---------------------------------------------------------------------
    // Owner: fund management
    // ---------------------------------------------------------------------

    /// Owner deposits `amount` of the vault token into the vault.
    pub fn deposit(env: Env, from: Address, amount: i128) -> Result<i128, Error> {
        Self::check_owner(&env, &from)?;
        from.require_auth();
        if amount <= 0 {
            return Err(Error::InvalidAmount);
        }
        let token = Self::token(env.clone());
        let client = token::TokenClient::new(&env, &token);
        let vault = env.current_contract_address();
        client.transfer(&from, &vault, &amount);
        let balance = client.balance(&vault);
        Deposited {
            from,
            amount,
            balance,
        }
        .publish(&env);
        Self::bump_instance(&env);
        Ok(balance)
    }

    /// Owner withdraws `amount` of unspent funds to `to`.
    pub fn withdraw(env: Env, owner: Address, to: Address, amount: i128) -> Result<i128, Error> {
        Self::check_owner(&env, &owner)?;
        owner.require_auth();
        if amount <= 0 {
            return Err(Error::InvalidAmount);
        }
        let token = Self::token(env.clone());
        let client = token::TokenClient::new(&env, &token);
        let vault = env.current_contract_address();
        let current = client.balance(&vault);
        if amount > current {
            return Err(Error::InsufficientVaultBalance);
        }
        client.transfer(&vault, &to, &amount);
        let balance = client.balance(&vault);
        Withdrawn {
            to,
            amount,
            balance,
        }
        .publish(&env);
        Self::bump_instance(&env);
        Ok(balance)
    }

    // ---------------------------------------------------------------------
    // Owner: agent management
    // ---------------------------------------------------------------------

    /// Register a new agent with its spending policy.
    pub fn create_agent(
        env: Env,
        owner: Address,
        agent: Address,
        policy: Policy,
    ) -> Result<Agent, Error> {
        Self::check_owner(&env, &owner)?;
        owner.require_auth();
        Self::validate_policy(&env, &policy)?;
        if env
            .storage()
            .persistent()
            .has(&DataKey::Agent(agent.clone()))
        {
            return Err(Error::AgentAlreadyExists);
        }
        let now = env.ledger().timestamp();
        let record = Agent {
            address: agent.clone(),
            policy: policy.clone(),
            spent: 0,
            spent_today: 0,
            day: now / DAY_SECONDS,
            tx_count: 0,
            paused: false,
            revoked: false,
            created_at: now,
        };
        Self::store_agent(&env, &record);
        let mut addresses: Vec<Address> = env
            .storage()
            .instance()
            .get(&DataKey::Agents)
            .unwrap_or_else(|| Vec::new(&env));
        addresses.push_back(agent.clone());
        env.storage().instance().set(&DataKey::Agents, &addresses);
        AgentCreated {
            agent,
            per_tx_limit: policy.per_tx_limit,
            daily_limit: policy.daily_limit,
            total_budget: policy.total_budget,
            expires_at: policy.expires_at,
        }
        .publish(&env);
        Self::bump_instance(&env);
        Ok(record)
    }

    /// Replace an agent's policy. Spend history is kept; the new budget is
    /// compared against the lifetime total already spent.
    pub fn set_policy(
        env: Env,
        owner: Address,
        agent: Address,
        policy: Policy,
    ) -> Result<Agent, Error> {
        Self::check_owner(&env, &owner)?;
        owner.require_auth();
        Self::validate_policy(&env, &policy)?;
        let mut record = Self::load_agent(&env, &agent)?;
        if record.revoked {
            return Err(Error::AgentRevoked);
        }
        record.policy = policy.clone();
        Self::store_agent(&env, &record);
        PolicyUpdated {
            agent,
            per_tx_limit: policy.per_tx_limit,
            daily_limit: policy.daily_limit,
            total_budget: policy.total_budget,
            expires_at: policy.expires_at,
        }
        .publish(&env);
        Self::bump_instance(&env);
        Ok(record)
    }

    /// Pause an agent — payments are rejected until resumed.
    pub fn pause(env: Env, owner: Address, agent: Address) -> Result<Agent, Error> {
        Self::check_owner(&env, &owner)?;
        owner.require_auth();
        let mut record = Self::load_agent(&env, &agent)?;
        if record.revoked {
            return Err(Error::AgentRevoked);
        }
        record.paused = true;
        Self::store_agent(&env, &record);
        AgentPaused { agent }.publish(&env);
        Ok(record)
    }

    /// Resume a paused agent.
    pub fn resume(env: Env, owner: Address, agent: Address) -> Result<Agent, Error> {
        Self::check_owner(&env, &owner)?;
        owner.require_auth();
        let mut record = Self::load_agent(&env, &agent)?;
        if record.revoked {
            return Err(Error::AgentRevoked);
        }
        record.paused = false;
        Self::store_agent(&env, &record);
        AgentResumed { agent }.publish(&env);
        Ok(record)
    }

    /// Permanently revoke an agent. A revoked agent can never spend again and
    /// its policy can no longer be changed.
    pub fn revoke(env: Env, owner: Address, agent: Address) -> Result<Agent, Error> {
        Self::check_owner(&env, &owner)?;
        owner.require_auth();
        let mut record = Self::load_agent(&env, &agent)?;
        if record.revoked {
            return Err(Error::AgentRevoked);
        }
        record.revoked = true;
        record.paused = false;
        Self::store_agent(&env, &record);
        AgentRevoked { agent }.publish(&env);
        Ok(record)
    }

    // ---------------------------------------------------------------------
    // Agent: spending
    // ---------------------------------------------------------------------

    /// Pay `merchant` from the vault on behalf of `agent`.
    ///
    /// The agent signs this call; the contract enforces the policy on-chain
    /// before any tokens move. Returns the stored `PaymentRecord`.
    pub fn pay(
        env: Env,
        agent: Address,
        merchant: Address,
        amount: i128,
        memo: String,
    ) -> Result<PaymentRecord, Error> {
        agent.require_auth();
        if amount <= 0 {
            return Err(Error::InvalidAmount);
        }
        if memo.len() > MAX_MEMO_LEN {
            return Err(Error::MemoTooLong);
        }
        let mut record = Self::load_agent(&env, &agent)?;
        if record.revoked {
            return Err(Error::AgentRevoked);
        }
        if record.paused {
            return Err(Error::AgentPaused);
        }
        let now = env.ledger().timestamp();
        let policy = record.policy.clone();
        if policy.expires_at != 0 && now > policy.expires_at {
            return Err(Error::AgentExpired);
        }
        if amount > policy.per_tx_limit {
            return Err(Error::PerTxLimitExceeded);
        }
        if let Some(allowed) = policy.merchant.clone() {
            if allowed != merchant {
                return Err(Error::MerchantNotAllowed);
            }
        }
        let today = now / DAY_SECONDS;
        if record.day != today {
            record.day = today;
            record.spent_today = 0;
        }
        if policy.daily_limit > 0 && record.spent_today + amount > policy.daily_limit {
            return Err(Error::DailyLimitExceeded);
        }
        if record.spent + amount > policy.total_budget {
            return Err(Error::BudgetExceeded);
        }

        let token = Self::token(env.clone());
        let client = token::TokenClient::new(&env, &token);
        let vault = env.current_contract_address();
        if client.balance(&vault) < amount {
            return Err(Error::InsufficientVaultBalance);
        }
        client.transfer(&vault, &merchant, &amount);

        record.spent += amount;
        record.spent_today += amount;
        record.tx_count += 1;
        Self::store_agent(&env, &record);

        let total_spent: i128 = env
            .storage()
            .instance()
            .get(&DataKey::TotalSpent)
            .unwrap_or(0)
            + amount;
        env.storage()
            .instance()
            .set(&DataKey::TotalSpent, &total_spent);
        let payment_count: u32 = env
            .storage()
            .instance()
            .get(&DataKey::PaymentCount)
            .unwrap_or(0)
            + 1;
        env.storage()
            .instance()
            .set(&DataKey::PaymentCount, &payment_count);

        let payment = PaymentRecord {
            agent: agent.clone(),
            merchant: merchant.clone(),
            amount,
            memo: memo.clone(),
            timestamp: now,
        };
        let mut recent: Vec<PaymentRecord> = env
            .storage()
            .instance()
            .get(&DataKey::RecentPayments)
            .unwrap_or_else(|| Vec::new(&env));
        recent.push_front(payment.clone());
        while recent.len() > MAX_RECENT_PAYMENTS {
            recent.pop_back();
        }
        env.storage()
            .instance()
            .set(&DataKey::RecentPayments, &recent);
        Self::bump_instance(&env);

        Paid {
            agent,
            merchant,
            amount,
            memo,
            spent_after: record.spent,
            remaining_budget: policy.total_budget - record.spent,
        }
        .publish(&env);

        Ok(payment)
    }

    // ---------------------------------------------------------------------
    // Internal helpers
    // ---------------------------------------------------------------------

    fn check_owner(env: &Env, who: &Address) -> Result<(), Error> {
        let owner: Address = env
            .storage()
            .instance()
            .get(&DataKey::Owner)
            .expect("owner is set in constructor");
        if who != &owner {
            return Err(Error::NotAuthorized);
        }
        Ok(())
    }

    fn validate_policy(env: &Env, policy: &Policy) -> Result<(), Error> {
        if policy.per_tx_limit <= 0 || policy.total_budget <= 0 || policy.daily_limit < 0 {
            return Err(Error::InvalidPolicy);
        }
        if policy.expires_at != 0 && policy.expires_at <= env.ledger().timestamp() {
            return Err(Error::InvalidPolicy);
        }
        Ok(())
    }

    fn load_agent(env: &Env, agent: &Address) -> Result<Agent, Error> {
        env.storage()
            .persistent()
            .get(&DataKey::Agent(agent.clone()))
            .ok_or(Error::AgentNotFound)
    }

    fn store_agent(env: &Env, record: &Agent) {
        let key = DataKey::Agent(record.address.clone());
        env.storage().persistent().set(&key, record);
        env.storage()
            .persistent()
            .extend_ttl(&key, PERSISTENT_TTL_THRESHOLD, PERSISTENT_TTL_EXTEND);
    }

    fn bump_instance(env: &Env) {
        env.storage()
            .instance()
            .extend_ttl(INSTANCE_TTL_THRESHOLD, INSTANCE_TTL_EXTEND);
    }
}

#[cfg(test)]
mod test;
