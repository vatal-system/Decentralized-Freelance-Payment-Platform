//! The admin-controlled token allowlist (`set_allowed_token`).

#![cfg(test)]

use crate::{
    EscrowContract, EscrowContractClient, EscrowError, EscrowStatus, Milestone,
    TokenAllowlistUpdated,
};
use soroban_sdk::{
    testutils::{Address as _, Events as _, Ledger},
    token::{Client as TokenClient, StellarAssetClient},
    Address, Env, Event as _, Vec,
};

const ACCOUNT_ADDRESS: &str = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";
const ZERO_CONTRACT: &str = "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABSC4";

struct Fx {
    env: Env,
    escrow: Address,
    admin: Address,
    client: Address,
    freelancer: Address,
    /// Stand-ins for the configured USDC and XLM Stellar Asset Contracts.
    usdc: Address,
    xlm: Address,
}

fn setup() -> Fx {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().set_timestamp(1_000);
    let client = Address::generate(&env);
    let freelancer = Address::generate(&env);
    let usdc = env
        .register_stellar_asset_contract_v2(Address::generate(&env))
        .address();
    let xlm = env
        .register_stellar_asset_contract_v2(Address::generate(&env))
        .address();
    for token in [&usdc, &xlm] {
        StellarAssetClient::new(&env, token).mint(&client, &10_000);
    }
    let admin = Address::generate(&env);
    let escrow = env.register(EscrowContract, (&admin,));
    EscrowContractClient::new(&env, &escrow).init(&admin, &Address::generate(&env));
    Fx {
        env,
        escrow,
        admin,
        client,
        freelancer,
        usdc,
        xlm,
    }
}

impl Fx {
    fn c(&self) -> EscrowContractClient<'_> {
        EscrowContractClient::new(&self.env, &self.escrow)
    }

    fn milestones(&self) -> Vec<Milestone> {
        let mut milestones = Vec::new(&self.env);
        milestones.push_back(Milestone {
            amount: 500,
            released: false,
            released_amount: 0,
            deadline: 0,
        });
        milestones
    }

    fn try_create(
        &self,
        token: &Address,
    ) -> Result<u64, Result<EscrowError, soroban_sdk::InvokeError>> {
        match self.c().try_create(
            &self.client,
            &self.freelancer,
            token,
            &self.milestones(),
            &10_000,
        ) {
            Ok(Ok(id)) => Ok(id),
            Ok(Err(_)) => unreachable!("create returns a u64"),
            Err(e) => Err(e),
        }
    }

    fn create(&self, token: &Address) -> u64 {
        self.c().create(
            &self.client,
            &self.freelancer,
            token,
            &self.milestones(),
            &10_000,
        )
    }
}

#[test]
fn allowlist_is_inactive_until_a_token_is_listed() {
    let f = setup();
    assert!(!f.c().token_allowlist_active());
    assert!(f.c().is_token_allowed(&f.usdc));

    // An upgraded deployment keeps working before the admin configures it.
    f.create(&f.usdc);
    f.create(&f.xlm);

    // Removing a token that was never listed does not switch enforcement on.
    f.c().set_allowed_token(&f.usdc, &false);
    assert!(!f.c().token_allowlist_active());
}

#[test]
fn create_accepts_configured_tokens_and_rejects_the_rest() {
    let f = setup();
    f.c().set_allowed_token(&f.usdc, &true);
    f.c().set_allowed_token(&f.xlm, &true);
    assert!(f.c().token_allowlist_active());

    // Standard happy path for both configured assets.
    for token in [&f.usdc, &f.xlm] {
        let id = f.create(token);
        f.c().fund(&id);
        assert_eq!(f.c().get(&id).status, EscrowStatus::Active);
        assert_eq!(TokenClient::new(&f.env, token).balance(&f.escrow), 500);
    }

    let stranger = f
        .env
        .register_stellar_asset_contract_v2(Address::generate(&f.env))
        .address();
    assert!(!f.c().is_token_allowed(&stranger));
    assert!(matches!(
        f.try_create(&stranger),
        Err(Ok(EscrowError::UnsupportedToken))
    ));
    // Nothing was stored for the rejected token: the next id is still free.
    assert_eq!(f.create(&f.usdc), 2);
}

#[test]
fn removing_a_token_blocks_new_escrows_but_not_settlement() {
    let f = setup();
    f.c().set_allowed_token(&f.usdc, &true);
    f.c().set_allowed_token(&f.xlm, &true);
    let funded = f.create(&f.usdc);
    f.c().fund(&funded);
    let unfunded = f.create(&f.usdc);

    f.c().set_allowed_token(&f.usdc, &false);
    assert!(!f.c().is_token_allowed(&f.usdc));
    assert!(f.c().is_token_allowed(&f.xlm));

    assert!(matches!(
        f.try_create(&f.usdc),
        Err(Ok(EscrowError::UnsupportedToken))
    ));
    // An escrow created earlier cannot be funded once its token is delisted.
    assert!(matches!(
        f.c().try_fund(&unfunded),
        Err(Ok(EscrowError::UnsupportedToken))
    ));
    // Funds already held still settle.
    f.c().release_milestone(&funded, &0);
    assert_eq!(f.c().get(&funded).status, EscrowStatus::Completed);
    assert_eq!(
        TokenClient::new(&f.env, &f.usdc).balance(&f.freelancer),
        500
    );
}

#[test]
fn emptying_the_list_does_not_reopen_it() {
    let f = setup();
    f.c().set_allowed_token(&f.usdc, &true);
    f.c().set_allowed_token(&f.usdc, &false);

    assert!(f.c().token_allowlist_active());
    assert!(!f.c().is_token_allowed(&f.usdc));
    assert!(matches!(
        f.try_create(&f.usdc),
        Err(Ok(EscrowError::UnsupportedToken))
    ));
}

#[test]
fn listing_changes_are_announced_by_an_event() {
    let f = setup();
    f.c().set_allowed_token(&f.usdc, &true);
    let added = TokenAllowlistUpdated {
        admin: f.admin.clone(),
        token: f.usdc.clone(),
        allowed: true,
    }
    .to_xdr(&f.env, &f.escrow);
    assert!(f.env.events().all().events().contains(&added));

    f.c().set_allowed_token(&f.usdc, &false);
    let removed = TokenAllowlistUpdated {
        admin: f.admin.clone(),
        token: f.usdc.clone(),
        allowed: false,
    }
    .to_xdr(&f.env, &f.escrow);
    assert!(f.env.events().all().events().contains(&removed));
}

#[test]
fn only_contract_addresses_can_be_listed() {
    let f = setup();
    for bad in [
        Address::from_str(&f.env, ACCOUNT_ADDRESS),
        Address::from_str(&f.env, ZERO_CONTRACT),
        f.escrow.clone(),
    ] {
        assert!(matches!(
            f.c().try_set_allowed_token(&bad, &true),
            Err(Ok(EscrowError::UnsupportedToken))
        ));
    }
    assert!(!f.c().token_allowlist_active());
}

#[test]
fn set_allowed_token_before_init_is_rejected() {
    let env = Env::default();
    env.mock_all_auths();
    let admin = Address::generate(&env);
    let escrow = env.register(EscrowContract, (&admin,));
    let token = Address::generate(&env);
    let res = EscrowContractClient::new(&env, &escrow).try_set_allowed_token(&token, &true);
    assert!(matches!(res, Err(Ok(EscrowError::NotInitialized))));
}

#[test]
#[should_panic]
fn set_allowed_token_requires_admin_authorization() {
    let f = setup();
    f.env.set_auths(&[]);
    f.c().set_allowed_token(&f.usdc, &true);
}
