//! Timelocked bytecode upgrades: `set_code` stages, `apply_code_upgrade`
//! switches after the timelock, `cancel_code_upgrade` drops the proposal.

#![cfg(test)]

use crate::{
    CodeUpgradeCancelled, CodeUpgradeProposed, DisputeContract, DisputeContractClient,
    DisputeError, PendingCodeUpgrade, CODE_UPGRADE_TIMELOCK_SECONDS,
};
use soroban_sdk::{
    testutils::{Address as _, Events as _, Ledger},
    Address, BytesN, Env, Event as _, Vec,
};

const START: u64 = 1_000;

struct Fx {
    env: Env,
    dispute: Address,
    admin: Address,
}

fn setup() -> Fx {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().set_timestamp(START);
    let admin = Address::generate(&env);
    let mut arbitrators = Vec::new(&env);
    arbitrators.push_back(Address::generate(&env));
    let dispute = env.register(DisputeContract, (&admin,));
    DisputeContractClient::new(&env, &dispute).init(&admin, &arbitrators, &1);
    Fx {
        env,
        dispute,
        admin,
    }
}

impl Fx {
    fn c(&self) -> DisputeContractClient<'_> {
        DisputeContractClient::new(&self.env, &self.dispute)
    }

    fn hash(&self, byte: u8) -> BytesN<32> {
        BytesN::from_array(&self.env, &[byte; 32])
    }
}

#[test]
fn set_code_only_stages_the_upgrade() {
    let f = setup();
    assert!(f.c().pending_code_upgrade().is_none());

    f.c().set_code(&f.hash(7));

    // Read the event log first: it only holds the latest invocation.
    let proposed = CodeUpgradeProposed {
        admin: f.admin.clone(),
        new_wasm_hash: f.hash(7),
        effective_at: START + CODE_UPGRADE_TIMELOCK_SECONDS,
    }
    .to_xdr(&f.env, &f.dispute);
    assert!(f.env.events().all().events().contains(&proposed));
    assert_eq!(
        f.c().pending_code_upgrade(),
        Some(PendingCodeUpgrade {
            new_wasm_hash: f.hash(7),
            effective_at: START + CODE_UPGRADE_TIMELOCK_SECONDS,
        })
    );
}

#[test]
fn apply_before_the_timelock_ends_is_rejected() {
    let f = setup();
    f.c().set_code(&f.hash(7));

    for now in [START, START + CODE_UPGRADE_TIMELOCK_SECONDS - 1] {
        f.env.ledger().set_timestamp(now);
        assert!(matches!(
            f.c().try_apply_code_upgrade(),
            Err(Ok(DisputeError::CodeUpgradeTimelockActive))
        ));
    }
    // A rejected apply leaves the proposal in place.
    assert!(f.c().pending_code_upgrade().is_some());
}

#[test]
fn apply_without_a_proposal_is_rejected() {
    let f = setup();
    assert!(matches!(
        f.c().try_apply_code_upgrade(),
        Err(Ok(DisputeError::NoPendingCodeUpgrade))
    ));
}

#[test]
fn cancel_drops_the_proposal_and_announces_it() {
    let f = setup();
    f.c().set_code(&f.hash(7));

    f.c().cancel_code_upgrade();

    // Read the event log first: it only holds the latest invocation.
    let cancelled = CodeUpgradeCancelled {
        admin: f.admin.clone(),
        cancelled_wasm_hash: f.hash(7),
    }
    .to_xdr(&f.env, &f.dispute);
    assert!(f.env.events().all().events().contains(&cancelled));
    assert!(f.c().pending_code_upgrade().is_none());

    // Nothing left to apply or cancel, even once the timelock would have ended.
    f.env
        .ledger()
        .set_timestamp(START + CODE_UPGRADE_TIMELOCK_SECONDS);
    assert!(matches!(
        f.c().try_apply_code_upgrade(),
        Err(Ok(DisputeError::NoPendingCodeUpgrade))
    ));
    assert!(matches!(
        f.c().try_cancel_code_upgrade(),
        Err(Ok(DisputeError::NoPendingCodeUpgrade))
    ));
}

#[test]
fn proposing_again_replaces_the_proposal_and_restarts_the_timelock() {
    let f = setup();
    f.c().set_code(&f.hash(1));
    let later = START + 500;
    f.env.ledger().set_timestamp(later);

    f.c().set_code(&f.hash(2));

    assert_eq!(
        f.c().pending_code_upgrade(),
        Some(PendingCodeUpgrade {
            new_wasm_hash: f.hash(2),
            effective_at: later + CODE_UPGRADE_TIMELOCK_SECONDS,
        })
    );
    // The first proposal's date no longer opens the window.
    f.env
        .ledger()
        .set_timestamp(START + CODE_UPGRADE_TIMELOCK_SECONDS);
    assert!(matches!(
        f.c().try_apply_code_upgrade(),
        Err(Ok(DisputeError::CodeUpgradeTimelockActive))
    ));
}

#[test]
fn the_timelock_ends_exactly_at_effective_at() {
    let f = setup();
    f.c().set_code(&f.hash(7));
    f.env
        .ledger()
        .set_timestamp(START + CODE_UPGRADE_TIMELOCK_SECONDS);

    // The hash was never installed, so the host refuses the swap itself; what
    // matters here is that the timelock check no longer does.
    let res = f.c().try_apply_code_upgrade();
    assert!(!matches!(
        res,
        Err(Ok(DisputeError::CodeUpgradeTimelockActive))
    ));
}

#[test]
fn upgrade_calls_before_init_are_rejected() {
    let env = Env::default();
    env.mock_all_auths();
    let admin = Address::generate(&env);
    let dispute = env.register(DisputeContract, (&admin,));
    let c = DisputeContractClient::new(&env, &dispute);
    let hash = BytesN::from_array(&env, &[7u8; 32]);

    assert!(matches!(
        c.try_set_code(&hash),
        Err(Ok(DisputeError::NotInitialized))
    ));
    assert!(matches!(
        c.try_apply_code_upgrade(),
        Err(Ok(DisputeError::NotInitialized))
    ));
    assert!(matches!(
        c.try_cancel_code_upgrade(),
        Err(Ok(DisputeError::NotInitialized))
    ));
}

#[test]
#[should_panic]
fn proposing_requires_admin_authorization() {
    let f = setup();
    f.env.set_auths(&[]);
    f.c().set_code(&f.hash(7));
}

#[test]
#[should_panic]
fn applying_requires_admin_authorization() {
    let f = setup();
    f.c().set_code(&f.hash(7));
    f.env
        .ledger()
        .set_timestamp(START + CODE_UPGRADE_TIMELOCK_SECONDS);
    f.env.set_auths(&[]);
    f.c().apply_code_upgrade();
}

#[test]
#[should_panic]
fn cancelling_requires_admin_authorization() {
    let f = setup();
    f.c().set_code(&f.hash(7));
    f.env.set_auths(&[]);
    f.c().cancel_code_upgrade();
}
