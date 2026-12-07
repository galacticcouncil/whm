//! The contract's decisions, on the PoC's real mainnet quotes. `v1.signer`, the core and
//! `intents.near` are not called here — the builders take what they return.

use super::*;
use near_sdk::serde_json;
use near_sdk::test_utils::{accounts, VMContextBuilder};
use near_sdk::testing_env;
use quote::tests::{fixture, ACCOUNT, ETH, MANAGER, ZEC};
use terms::tests::{sample, T_ADDR};

const CONTRACT: &str = "intents-router.hydration-whm.near";

/// A VAA envelope with no signatures — enough for parsing; only the core verifies.
fn vaa_bytes(timestamp: u32, chain: u16, emitter: [u8; 32], sequence: u64, payload: &[u8]) -> Vec<u8> {
    let mut out = vec![1];
    out.extend_from_slice(&5u32.to_be_bytes());
    out.push(0);
    out.extend_from_slice(&timestamp.to_be_bytes());
    out.extend_from_slice(&0u32.to_be_bytes());
    out.extend_from_slice(&chain.to_be_bytes());
    out.extend_from_slice(&emitter);
    out.extend_from_slice(&sequence.to_be_bytes());
    out.push(202);
    out.extend_from_slice(payload);
    out
}
const EMITTER: [u8; 32] = [0xe1; 32];
const SALT: [u8; 4] = [0xa1, 0xb2, 0xc3, 0xd4];

/// 1Click signed quote 0 at this time, quote 1 three minutes later.
const ISSUED_0: u64 = 1_792_585_081_239;
const ISSUED_1: u64 = 1_792_585_269_872;

/// Both fixtures sell 0.001 ETH; `A` holds exactly that unless a test says otherwise.
const BALANCE: u128 = 1_000_000_000_000_000;

fn set_ctx(predecessor: &str, deposit: u128, now_ms: u64) {
    let mut ctx = VMContextBuilder::new();
    ctx.current_account_id(CONTRACT.parse().unwrap())
        .predecessor_account_id(predecessor.parse().unwrap())
        .attached_deposit(NearToken::from_yoctonear(deposit))
        .block_timestamp(now_ms * 1_000_000)
        .block_height(1_000)
        .prepaid_gas(Gas::from_tgas(300));
    testing_env!(ctx.build());
}

fn params() -> Params {
    Params {
        price_validity: 900,
        max_quote_age: 120,
        min_quote_slippage_bps: 100,
        transfer_validity: 180,
        max_order_shortfall_bps: 100,
        min_refund: U128(100_000_000_000_000),
    }
}

/// Owned by `accounts(0)`, which stays the caller. ZEC is routed through `withdraw-zec` from 1 zat:
/// a withdrawal takes no other way.
fn contract() -> IntentRouter {
    set_ctx(accounts(0).as_str(), 1, ISSUED_0);
    let mut c = IntentRouter::new(
        accounts(0),
        "v1.signer".parse().unwrap(),
        "intents.near".parse().unwrap(),
        "contract.wormhole_crypto.near".parse().unwrap(),
        73,
        hex::encode(EMITTER),
        ETH.into(),
        vec![MANAGER.into()],
        params(),
    );
    c.set_utxo_route(ZEC.into(), Some(UtxoRoute { min_amount: U128(1), ..zec_route() }));
    c
}

/// `A` of the fixtures: the PoC account is the hex of its key.
fn key() -> [u8; 32] {
    hex::decode(ACCOUNT).unwrap().try_into().unwrap()
}

fn terms_bytes(t: &Terms) -> Vec<u8> {
    t.encode().unwrap()
}

/// An order for `terms`, published `age_s` seconds before `now_ms`.
fn order_vaa(terms: &[u8], now_ms: u64, age_s: u64, amount: u128, out_per_in: u128) -> Vec<u8> {
    let order = Order { auth_path: auth_path(terms), seq: 7, amount, out_per_in };
    vaa_bytes((now_ms / 1_000 - age_s) as u32, 73, EMITTER, 99, &order.encode())
}

/// The PoC's round: 0.001 ETH, 1.8 ZEC/ETH, the order 60 s old, quote 0 30 s old.
fn poc_swap(c: &IntentRouter, t: &Terms) -> Plan {
    let terms = terms_bytes(t);
    let now = ISSUED_0 + 30_000;
    set_ctx(accounts(1).as_str(), 1, now);
    c.build_swap(&terms, &order_vaa(&terms, now, 60, 10u128.pow(15), 180_000_000), &fixture(0), key(), SALT, BALANCE, now)
}

fn message(plan: &Plan) -> Value {
    serde_json::from_str(&plan.message).unwrap()
}

// =============== swap ===================================================================

#[test]
fn swap_signs_the_transfer_to_the_deposit_account() {
    let c = contract();
    let t = sample();
    let plan = poc_swap(&c, &t);
    let now = ISSUED_0 + 30_000;

    assert_eq!(
        message(&plan),
        json!({
            "signer_id": ACCOUNT,
            "deadline": time::format(now + 180_000),
            "intents": [{
                "intent": "transfer",
                "receiver_id": "2e2df80005fa3b4fa32252bdb010588ed8fb65d4c6f1f74474c9cad46495bdae",
                "tokens": { ETH: "1000000000000000" },
            }],
        })
    );

    let path = auth_path(&terms_bytes(&t));
    // The nonce's expiry is the order's time plus MAX_PRICE_VALIDITY, not the current param.
    let nonce_expiry = (now / 1_000 - 60 + MAX_PRICE_VALIDITY) * 1_000;
    assert_eq!(plan.nonce, versioned_nonce(SALT, nonce_expiry, entropy(&[b"swap", &path, &7u64.to_be_bytes()])));
    assert_eq!(plan.path, path);
    assert_eq!(plan.info.seq, Some(7));
    assert_eq!(plan.info.amount, U128(10u128.pow(15)));
    assert_eq!(plan.info.min_amount_out, Some(U128(189_133)));
}

/// Two quotes for one order — the PoC's two real ones, three minutes apart — sign the same nonce:
/// whichever executes first, the other cannot.
#[test]
fn one_fill_per_order() {
    let c = contract();
    let terms = terms_bytes(&sample());
    let vaa = order_vaa(&terms, ISSUED_0, 30, 10u128.pow(15), 180_000_000);

    set_ctx(accounts(1).as_str(), 1, ISSUED_0 + 10_000);
    let first = c.build_swap(&terms, &vaa, &fixture(0), key(), SALT, BALANCE, ISSUED_0 + 10_000);
    set_ctx(accounts(1).as_str(), 1, ISSUED_1 + 10_000);
    let second = c.build_swap(&terms, &vaa, &fixture(1), key(), SALT, BALANCE, ISSUED_1 + 10_000);

    assert_ne!(message(&first)["intents"][0]["receiver_id"], message(&second)["intents"][0]["receiver_id"]);
    assert_eq!(first.nonce, second.nonce);
}

/// The accepted residual, pinned: the nonce carries the verifier's live salt, so across a salt
/// rotation the same order signs a second, distinct nonce — one fill per order per salt.
#[test]
fn one_fill_per_order_per_salt() {
    let c = contract();
    let terms = terms_bytes(&sample());
    let vaa = order_vaa(&terms, ISSUED_0, 30, 10u128.pow(15), 180_000_000);
    set_ctx(accounts(1).as_str(), 1, ISSUED_0 + 10_000);
    let old = c.build_swap(&terms, &vaa, &fixture(0), key(), SALT, BALANCE, ISSUED_0 + 10_000);
    let rotated = c.build_swap(&terms, &vaa, &fixture(0), key(), [0xee; 4], BALANCE, ISSUED_0 + 10_000);
    assert_ne!(old.nonce, rotated.nonce);
}

#[test]
fn the_transfer_never_outlives_the_order() {
    let c = contract();
    let terms = terms_bytes(&sample());
    let now = ISSUED_0 + 30_000;
    // Published 850 s ago: 50 s of price left, less than the 180 s transfer validity.
    let plan = c.build_swap(&terms, &order_vaa(&terms, now, 850, 10u128.pow(15), 180_000_000), &fixture(0), key(), SALT, BALANCE, now);
    let order_expiry = (now / 1_000 - 850 + 900) * 1_000;
    assert_eq!(message(&plan)["deadline"], time::format(order_expiry));
}

/// Builds the PoC swap with one input changed and expects `err`.
fn refused(err: &str, change: impl FnOnce(&mut IntentRouter, &mut Terms, &mut Vec<u8>, &mut [u8; 32], &mut u64)) {
    let mut c = contract();
    let mut t = sample();
    let mut key = key();
    let mut now = ISSUED_0 + 30_000;
    let terms = terms_bytes(&t);
    let mut vaa = order_vaa(&terms, now, 60, 10u128.pow(15), 180_000_000);
    change(&mut c, &mut t, &mut vaa, &mut key, &mut now);
    set_ctx(accounts(1).as_str(), 1, now);
    let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        c.build_swap(&terms_bytes(&t), &vaa, &fixture(0), key, SALT, BALANCE, now);
    }));
    let message = result.err().map(|e| e.downcast_ref::<String>().cloned().unwrap_or_default()).unwrap_or_default();
    assert!(message.contains(err), "expected {err}, got {message:?}");
}

#[test]
fn swap_refusals() {
    // The order.
    refused("UnknownEmitter", |_, t, vaa, _, now| *vaa = vaa_bytes((*now / 1_000) as u32, 73, [1; 32], 1, &Order { auth_path: auth_path(&terms_bytes(t)), seq: 7, amount: 10u128.pow(15), out_per_in: 180_000_000 }.encode()));
    refused("UnknownEmitter", |_, t, vaa, _, now| *vaa = vaa_bytes((*now / 1_000) as u32, 2, EMITTER, 1, &Order { auth_path: auth_path(&terms_bytes(t)), seq: 7, amount: 10u128.pow(15), out_per_in: 180_000_000 }.encode()));
    refused("OrderForOtherTerms", |_, t, _, _, _| t.max_slippage_bps = 50);
    refused("OrderExpired", |_, _, vaa, _, now| *vaa = order_vaa(&terms_bytes(&sample()), *now, 900, 10u128.pow(15), 180_000_000));
    refused("OrderExpired", |_, t, vaa, _, now| {
        t.deadline = *now / 1_000;
        *vaa = order_vaa(&terms_bytes(t), *now, 60, 10u128.pow(15), 180_000_000);
    });
    refused("NotAnOrder", |_, _, vaa, _, now| *vaa = vaa_bytes((*now / 1_000) as u32, 73, EMITTER, 1, &[2; 73]));

    // The quote, against A and the clock.
    refused("WrongRecipient", |_, _, _, key, _| *key = [0xab; 32]);
    refused("QuoteTooOld", |_, _, vaa, _, now| {
        *now = ISSUED_0 + 121_000;
        *vaa = order_vaa(&terms_bytes(&sample()), *now, 60, 10u128.pow(15), 180_000_000);
    });
    refused("InvalidQuoteSignature", |c, _, _, _, _| c.quote_keys = vec![[7; 32]]);
    // The fixture was requested with 100 bps.
    refused("QuoteSlippageTooTight", |c, _, _, _, _| c.params.min_quote_slippage_bps = 101);

    // Price and size.
    // 2.0 ZEC/ETH less the terms' 1% = 198000, above the quote's 189133.
    refused("BelowFloor", |_, _, vaa, _, now| *vaa = order_vaa(&terms_bytes(&sample()), *now, 60, 10u128.pow(15), 200_000_000));
    refused("BelowHardFloor", |_, t, vaa, _, now| {
        t.min_out_per_in = 190_000_000;
        *vaa = order_vaa(&terms_bytes(t), *now, 60, 10u128.pow(15), 180_000_000);
    });
    // Cap 2 × 0.0004 ETH = 0.0008 ETH, below the quote's 0.001.
    refused("WrongFillAmount", |_, _, vaa, _, now| *vaa = order_vaa(&terms_bytes(&sample()), *now, 60, 4 * 10u128.pow(14), 180_000_000));
    // The quote's 189133 is one under the route's minimum.
    refused("BelowRouteMinimum", |c, _, _, _, _| {
        set_ctx(accounts(0).as_str(), 1, ISSUED_0);
        c.set_utxo_route(ZEC.into(), Some(UtxoRoute { min_amount: U128(189_134), ..zec_route() }));
    });
}

/// A swap's guaranteed output must reach the route's minimum — at it exactly is enough.
#[test]
fn swap_reaches_the_route_minimum() {
    let mut c = contract();
    c.set_utxo_route(ZEC.into(), Some(UtxoRoute { min_amount: U128(189_133), ..zec_route() }));
    assert_eq!(poc_swap(&c, &sample()).info.min_amount_out, Some(U128(189_133)));
}

#[test]
fn slippage_lowers_the_floor() {
    // 1.9 ZEC/ETH is above the quote's 189133 per 0.001 ETH: refused with no slippage, accepted
    // with the terms' 1% (188100).
    let c = contract();
    let now = ISSUED_0 + 30_000;
    let build = |slippage: u16| {
        let mut t = sample();
        t.max_slippage_bps = slippage;
        let terms = terms_bytes(&t);
        set_ctx(accounts(1).as_str(), 1, now);
        std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            c.build_swap(&terms, &order_vaa(&terms, now, 60, 10u128.pow(15), 190_000_000), &fixture(0), key(), SALT, BALANCE, now);
        }))
    };
    assert!(build(0).is_err());
    assert!(build(100).is_ok());
}

#[test]
#[should_panic(expected = "OrderExpired")]
fn swap_fails_fast_before_any_read() {
    let mut c = contract();
    let terms = terms_bytes(&sample());
    let now = ISSUED_0 + 30_000;
    set_ctx(accounts(1).as_str(), 1, now);
    let vaa = order_vaa(&terms, now, 1_000, 10u128.pow(15), 180_000_000);
    let _ = c.swap(Base64VecU8(terms), Base64VecU8(vaa), fixture(0));
}

#[test]
#[should_panic(expected = "Requires attached deposit of exactly 1 yoctoNEAR")]
fn swap_needs_the_signer_deposit() {
    let mut c = contract();
    let terms = terms_bytes(&sample());
    let now = ISSUED_0 + 30_000;
    set_ctx(accounts(1).as_str(), 0, now);
    let vaa = order_vaa(&terms, now, 60, 10u128.pow(15), 180_000_000);
    let _ = c.swap(Base64VecU8(terms), Base64VecU8(vaa), fixture(0));
}

#[test]
#[should_panic(expected = "SameAsset")]
fn eth_to_eth_is_refused() {
    let c = contract();
    let mut t = sample();
    t.destination_asset = ETH.into();
    c.swap_terms(&terms_bytes(&t));
}

/// The PoC swap with `A` holding `balance` and the order sending `order_amount`.
fn swap_with(balance: u128, order_amount: u128) -> std::thread::Result<Plan> {
    let c = contract();
    let terms = terms_bytes(&sample());
    let now = ISSUED_0 + 30_000;
    set_ctx(accounts(1).as_str(), 1, now);
    let vaa = order_vaa(&terms, now, 60, order_amount, 180_000_000);
    std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| c.build_swap(&terms, &vaa, &fixture(0), key(), SALT, balance, now)))
}

fn panic_text(result: std::thread::Result<Plan>) -> String {
    result.err().map(|e| e.downcast_ref::<String>().cloned().unwrap_or_default()).unwrap_or_default()
}

/// Finding 1 of the 2026-10-26 audit: a dust quote cannot spend the order's nonce.
#[test]
fn the_fill_is_a_s_whole_balance_up_to_the_cap() {
    // A holds 0.002 ETH, the cap is 2 × 0.001: the fill must be 0.002, the quote sells 0.001.
    assert!(panic_text(swap_with(2 * BALANCE, BALANCE)).contains("WrongFillAmount"));
    // A few wei more than the quote, within 1%: still the bot's fill.
    assert!(swap_with(BALANCE + BALANCE / 200, BALANCE).is_ok());
    // 2% more: a different fill, refused.
    assert!(panic_text(swap_with(BALANCE + BALANCE / 50, BALANCE)).contains("WrongFillAmount"));
}

/// The cap is the terms' own multiplier: an order of 0.0004 ETH with A holding 0.001.
#[test]
fn the_terms_multiplier_sets_the_cap() {
    let fill = |multiplier: u8| {
        let c = contract();
        let mut t = sample();
        t.max_fill_multiplier = multiplier;
        let terms = terms_bytes(&t);
        let now = ISSUED_0 + 30_000;
        set_ctx(accounts(1).as_str(), 1, now);
        let vaa = order_vaa(&terms, now, 60, 4 * 10u128.pow(14), 180_000_000);
        std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| c.build_swap(&terms, &vaa, &fixture(0), key(), SALT, BALANCE, now)))
    };
    // 2 × 0.0004 = 0.0008, below the fixture's 0.001.
    assert!(panic_text(fill(2)).contains("WrongFillAmount"));
    // 3 × 0.0004 = 0.0012: the fill is A's whole 0.001.
    assert!(fill(3).is_ok());
}

#[test]
fn the_orders_own_eth_must_have_arrived() {
    // The order sent 0.002 ETH; A holds 0.001 — e.g. dust someone credited before POA.
    assert!(panic_text(swap_with(BALANCE, 2 * BALANCE)).contains("OrderNotCredited"));
    // 2% short of the order: refused at a 1% shortfall.
    assert!(panic_text(swap_with(BALANCE, BALANCE * 100 / 98)).contains("OrderNotCredited"));
    // 1% short: exactly the shortfall allowed.
    assert!(swap_with(BALANCE, BALANCE * 100 / 99).is_ok());
}

/// Finding 2 of the 2026-10-26 audit: a param change does not re-sign an order.
#[test]
fn a_price_validity_change_keeps_the_nonce() {
    let mut c = contract();
    let terms = terms_bytes(&sample());
    let now = ISSUED_0 + 30_000;
    let vaa = order_vaa(&terms, now, 60, BALANCE, 180_000_000);
    set_ctx(accounts(1).as_str(), 1, now);
    let before = c.build_swap(&terms, &vaa, &fixture(0), key(), SALT, BALANCE, now).nonce;
    set_ctx(accounts(0).as_str(), 1, now);
    c.set_params(Params { price_validity: 1_800, ..params() });
    set_ctx(accounts(1).as_str(), 1, now);
    assert_eq!(c.build_swap(&terms, &vaa, &fixture(0), key(), SALT, BALANCE, now).nonce, before);
}

/// A withdrawal needs a NEP-141; the swap refuses to buy what delivery could not move.
#[test]
fn only_a_nep141_can_be_withdrawn() {
    let c = contract();
    let mut t = sample();
    t.destination_asset = "nep245:v2_1.omni.hot.tg:56_11111111111111111111".into();
    let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| c.swap_terms(&terms_bytes(&t))));
    let text = result.err().map(|e| e.downcast_ref::<String>().cloned().unwrap_or_default()).unwrap_or_default();
    assert!(text.contains("NotWithdrawable"), "{text}");

    // Into an intents account it is just a transfer.
    t.recipient_kind = RecipientKind::Intents;
    t.recipient = "alice.near".into();
    c.swap_terms(&terms_bytes(&t));
    payout(&c, &t, Payout::Deliver, 2_000_000, ISSUED_0);
}

/// Terms that cannot be delivered still parse, so their ETH refunds.
#[test]
fn undeliverable_terms_still_refund() {
    let mut t = sample();
    t.destination_asset = "nep245:v2_1.omni.hot.tg:56_11111111111111111111".into();
    payout(&contract(), &t, Payout::Refund, 10u128.pow(15), DEADLINE_MS + 1);
}

// =============== deliver and refund ======================================================

const DEADLINE_MS: u64 = 1_800_000_000_000;

fn payout(c: &IntentRouter, t: &Terms, payout: Payout, balance: u128, now_ms: u64) -> Plan {
    set_ctx(accounts(1).as_str(), 1, now_ms);
    c.build_payout(&terms_bytes(t), payout, key(), SALT, balance, now_ms, 1_000, a_utxo(c))
}

#[test]
fn deliver_withdraws_the_whole_balance_to_the_recipient() {
    let c = contract();
    let now = ISSUED_0;
    let plan = payout(&c, &sample(), Payout::Deliver, 3_817_820, now);
    assert_eq!(
        message(&plan)["intents"],
        json!([{ "intent": "ft_withdraw", "token": "zec.omft.near", "receiver_id": A_UTXO, "amount": "3817820" }])
    );
    assert_eq!(message(&plan)["deadline"], time::format(now + 180_000));
    assert_eq!(plan.info.action, "deliver");
    assert_eq!(plan.info.receiver, T_ADDR);
}

#[test]
fn deliver_to_an_intents_account() {
    let c = contract();
    let mut t = sample();
    t.recipient_kind = RecipientKind::Intents;
    t.recipient = "alice.near".into();
    let plan = payout(&c, &t, Payout::Deliver, 2_000_000, ISSUED_0);
    assert_eq!(
        message(&plan)["intents"],
        json!([{ "intent": "transfer", "receiver_id": "alice.near", "tokens": { ZEC: "2000000" } }])
    );
}

/// Before the deadline the batch threshold is the terms' `minDelivery` (1_000_000 in `sample`).
#[test]
#[should_panic(expected = "NothingToDeliver")]
fn deliveries_batch_before_the_deadline() {
    payout(&contract(), &sample(), Payout::Deliver, 999_999, ISSUED_0);
}

#[test]
fn after_the_deadline_any_balance_delivers() {
    let plan = payout(&contract(), &sample(), Payout::Deliver, 1, DEADLINE_MS + 1);
    assert_eq!(plan.info.amount, U128(1));
}

#[test]
#[should_panic(expected = "NothingToDeliver")]
fn nothing_to_deliver_from_an_empty_account() {
    payout(&contract(), &sample(), Payout::Deliver, 0, DEADLINE_MS + 1);
}

#[test]
fn refund_withdraws_eth_to_refund_to() {
    let plan = payout(&contract(), &sample(), Payout::Refund, 2 * 10u128.pow(15), DEADLINE_MS + 1);
    let to = eip55(&[0x22; 20]);
    assert_eq!(
        message(&plan)["intents"],
        json!([{ "intent": "ft_withdraw", "token": "eth.omft.near", "receiver_id": "eth.omft.near", "amount": "2000000000000000", "memo": format!("WITHDRAW_TO:{to}") }])
    );
    assert_eq!(plan.info.action, "refund");
    assert_eq!(plan.info.receiver, to);
}

#[test]
#[should_panic(expected = "BeforeDeadline")]
fn no_refund_before_the_deadline() {
    payout(&contract(), &sample(), Payout::Refund, 10u128.pow(18), DEADLINE_MS);
}

#[test]
#[should_panic(expected = "NothingToRefund")]
fn no_dust_refund() {
    payout(&contract(), &sample(), Payout::Refund, 10u128.pow(14) - 1, DEADLINE_MS + 1);
}

#[test]
fn payout_nonces_differ_by_action_block_and_amount() {
    let c = contract();
    let a = payout(&c, &sample(), Payout::Deliver, 2_000_000, DEADLINE_MS + 1);
    let b = payout(&c, &sample(), Payout::Deliver, 2_000_001, DEADLINE_MS + 1);
    let r = payout(&c, &sample(), Payout::Refund, 2_000_000 * 10u128.pow(9), DEADLINE_MS + 1);
    assert_ne!(a.nonce, b.nonce);
    assert_ne!(a.nonce, r.nonce);
}

#[test]
#[should_panic(expected = "BeforeDeadline")]
fn refund_fails_fast() {
    let mut c = contract();
    set_ctx(accounts(1).as_str(), 1, DEADLINE_MS);
    let _ = c.refund(Base64VecU8(terms_bytes(&sample())));
}

// =============== signing ================================================================

#[test]
fn on_signed_rejects_a_foreign_signature() {
    let c = contract();
    let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        let mut c = c;
        set_ctx(CONTRACT, 0, ISSUED_0);
        c.on_signed(
            "{}".into(),
            hex::encode([0u8; 32]),
            hex::encode(key()),
            poc_swap(&contract(), &sample()).info,
            Ok(SignatureResponse { scheme: "Ed25519".into(), signature: vec![0; 64] }),
        )
    }));
    assert!(result.is_err());
}

#[test]
fn path_of_is_the_terms_hash() {
    let c = contract();
    let terms = terms_bytes(&sample());
    assert_eq!(c.path_of(Base64VecU8(terms.clone())), path_string(&env::keccak256_array(&terms)));
}

// =============== admin ==================================================================

#[test]
#[should_panic(expected = "Unauthorized")]
fn only_the_owner_sets_params() {
    let mut c = contract();
    set_ctx(accounts(1).as_str(), 1, ISSUED_0);
    c.set_params(params());
}

#[test]
fn migrate_keeps_valid_state() {
    let c = contract();
    env::state_write(&c);
    assert_eq!(IntentRouter::migrate("00".into()).params, params());
}

/// A release that tightens a bound refuses state that no longer meets it.
#[test]
#[should_panic(expected = "InvalidOrderShortfall")]
fn migrate_rechecks_the_params() {
    let mut c = contract();
    c.params.max_order_shortfall_bps = MAX_ORDER_SHORTFALL_BPS + 1;
    env::state_write(&c);
    IntentRouter::migrate("00".into());
}

#[test]
fn param_bounds() {
    let bad = |p: Params, err: &str| {
        let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| contract().set_params(p)));
        let message = result.err().map(|e| e.downcast_ref::<String>().cloned().unwrap_or_default()).unwrap_or_default();
        assert!(message.contains(err), "expected {err}, got {message:?}");
    };
    bad(Params { price_validity: 0, ..params() }, "InvalidPriceValidity");
    bad(Params { max_quote_age: MAX_QUOTE_AGE + 1, ..params() }, "InvalidQuoteAge");
    bad(Params { min_quote_slippage_bps: MAX_MIN_QUOTE_SLIPPAGE_BPS + 1, ..params() }, "InvalidQuoteSlippage");
    bad(Params { transfer_validity: 0, ..params() }, "InvalidTransferValidity");
    bad(Params { min_refund: U128(0), ..params() }, "InvalidMinRefund");
    bad(Params { min_refund: U128(MAX_MIN_REFUND + 1), ..params() }, "InvalidMinRefund");
    bad(Params { max_order_shortfall_bps: MAX_ORDER_SHORTFALL_BPS + 1, ..params() }, "InvalidOrderShortfall");
}

#[test]
#[should_panic(expected = "NoQuoteKeys")]
fn a_key_set_is_never_empty() {
    contract().set_quote_keys(vec![]);
}

#[test]
fn ownership_moves_on_accept() {
    let mut c = contract();
    c.transfer_ownership(accounts(1));
    set_ctx(accounts(1).as_str(), 1, ISSUED_0);
    c.accept_ownership();
    assert_eq!(c.owner(), &accounts(1));
    assert_eq!(c.pending_owner(), None);
}

#[test]
#[should_panic(expected = "Unauthorized")]
fn only_the_owner_upgrades() {
    let mut c = contract();
    set_ctx(accounts(1).as_str(), 1, ISSUED_0);
    let _ = c.upgrade();
}

/// An intents recipient that is not an account id parses — the terms still refund — but is never
/// swapped into or delivered to.
#[test]
fn a_bad_intents_recipient_still_refunds() {
    let c = contract();
    let mut t = sample();
    t.recipient_kind = RecipientKind::Intents;
    t.recipient = "Not_An.Account".into();
    let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| c.swap_terms(&terms_bytes(&t))));
    let text = result.err().map(|e| e.downcast_ref::<String>().cloned().unwrap_or_default()).unwrap_or_default();
    assert!(text.contains("InvalidRecipient"), "{text}");
    payout(&c, &t, Payout::Refund, 10u128.pow(15), DEADLINE_MS + 1);
}

// =============== settle ==================================================================

/// The close's Hydration block time, and its countdown.
const CLOSED_S: u64 = 1_792_585_000;
const DELAY_S: u64 = 7_200;
/// When the countdown ends.
const SETTLES_MS: u64 = (CLOSED_S + DELAY_S) * 1_000;

fn close_vaa(terms: &[u8], delay: u64) -> Vec<u8> {
    let close = Close { auth_path: auth_path(terms), delay };
    vaa_bytes(CLOSED_S as u32, 73, EMITTER, 100, &close.encode())
}

fn settle(c: &IntentRouter, t: &Terms, eth: u128, out: u128, now_ms: u64) -> Vec<Plan> {
    let terms = terms_bytes(t);
    set_ctx(accounts(1).as_str(), 1, now_ms);
    c.build_settle(&terms, &close_vaa(&terms, DELAY_S), key(), SALT, eth, out, now_ms, 1_000, a_utxo(c))
}

/// After the countdown, everything moves, each its own payload: the destination to the recipient —
/// below `minDelivery` too — and the ETH to `refundTo`.
#[test]
fn settle_moves_everything_a_holds() {
    let t = sample();
    let plans = settle(&contract(), &t, BALANCE, 5, SETTLES_MS);
    assert_eq!(plans.len(), 2);
    assert_eq!(
        message(&plans[0])["intents"],
        json!([{ "intent": "ft_withdraw", "token": "zec.omft.near", "receiver_id": A_UTXO, "amount": "5" }])
    );
    assert_eq!(plans[0].info.action, "deliver");
    let refund_to = eip55(&t.refund_to);
    assert_eq!(
        message(&plans[1])["intents"],
        json!([{ "intent": "ft_withdraw", "token": "eth.omft.near", "receiver_id": "eth.omft.near", "amount": BALANCE.to_string(), "memo": format!("WITHDRAW_TO:{refund_to}") }])
    );
    assert_eq!(plans[1].info.action, "refund");
    assert_eq!(plans[1].info.receiver, refund_to);
    assert_ne!(plans[0].nonce, plans[1].nonce);
}

/// Only what there is: no ETH, no refund; ETH below `min_refund` stays, as for a refund.
#[test]
fn settle_moves_only_what_there_is() {
    let c = contract();
    let plans = settle(&c, &sample(), 0, 3_817_820, SETTLES_MS);
    assert_eq!((plans.len(), plans[0].info.action.as_str()), (1, "deliver"));
    let plans = settle(&c, &sample(), 10, 3_817_820, SETTLES_MS);
    assert_eq!((plans.len(), plans[0].info.action.as_str()), (1, "deliver"), "dust ETH stays");
    let plans = settle(&c, &sample(), BALANCE, 0, SETTLES_MS);
    assert_eq!((plans.len(), plans[0].info.action.as_str()), (1, "refund"));
}

#[test]
#[should_panic(expected = "NothingToSettle")]
fn settle_needs_something_to_move() {
    settle(&contract(), &sample(), 10, 0, SETTLES_MS);
}

/// Any time after the countdown — a year on too — and each settle its own payloads: what lands late
/// leaves with the next one.
#[test]
fn settle_any_time_after_the_countdown() {
    let c = contract();
    let first = settle(&c, &sample(), BALANCE, 5, SETTLES_MS);
    let later = settle(&c, &sample(), 0, 7, SETTLES_MS + 365 * 86_400_000);
    assert_ne!(first[0].nonce, later[0].nonce);
    assert_eq!(message(&later[0])["intents"][0]["amount"], "7");
}

/// Terms that cannot be delivered still settle their ETH.
#[test]
fn undeliverable_terms_still_settle_their_eth() {
    let mut t = sample();
    t.destination_asset = "nep245:v2_1.omni.hot.tg:56_11111111111111111111".into();
    let plans = settle(&contract(), &t, BALANCE, 5, SETTLES_MS);
    assert_eq!((plans.len(), plans[0].info.action.as_str()), (1, "refund"));
}

/// Terms whose destination is the ETH itself refund it once, never as a delivery too.
#[test]
fn eth_destination_settles_as_a_refund() {
    let mut t = sample();
    t.destination_asset = ETH.into();
    let plans = settle(&contract(), &t, BALANCE, BALANCE, SETTLES_MS);
    assert_eq!((plans.len(), plans[0].info.action.as_str()), (1, "refund"));
}

#[test]
fn settle_refusals() {
    let terms = terms_bytes(&sample());
    let refused = |err: &str, vaa: Vec<u8>, now_ms: u64| {
        let c = contract();
        set_ctx(accounts(1).as_str(), 1, now_ms);
        let result = std::panic::catch_unwind(|| c.build_settle(&terms, &vaa, key(), SALT, BALANCE, 5, now_ms, 1_000, None));
        let text = match result {
            Ok(_) => "no panic".to_string(),
            Err(e) => e.downcast_ref::<String>().cloned().unwrap_or_default(),
        };
        assert!(text.contains(err), "{err}: {text}");
    };
    refused("SettleNotYet", close_vaa(&terms, DELAY_S), SETTLES_MS - 1);
    let other = Close { auth_path: [9; 32], delay: DELAY_S }.encode();
    refused("CloseForOtherTerms", vaa_bytes(CLOSED_S as u32, 73, EMITTER, 100, &other), SETTLES_MS);
    let close = Close { auth_path: auth_path(&terms), delay: DELAY_S }.encode();
    refused("UnknownEmitter", vaa_bytes(CLOSED_S as u32, 73, [0xee; 32], 100, &close), SETTLES_MS);
    refused("UnknownEmitter", vaa_bytes(CLOSED_S as u32, 2, EMITTER, 100, &close), SETTLES_MS);
    refused("NotAClose", order_vaa(&terms, SETTLES_MS, 60, BALANCE, 180_000_000), SETTLES_MS);
}

/// A zero countdown settles at once.
#[test]
fn a_zero_countdown_settles_at_once() {
    let terms = terms_bytes(&sample());
    let c = contract();
    let now = CLOSED_S * 1_000;
    set_ctx(accounts(1).as_str(), 1, now);
    c.build_settle(&terms, &close_vaa(&terms, 0), key(), SALT, BALANCE, 5, now, 1_000, a_utxo(&c));
}

// =============== wNEAR ===================================================================

/// A withdrawal of wNEAR pays native NEAR to the recipient's NEAR account — as 1Click does — never
/// the POA withdrawal that would send it to `wrap.near` itself.
#[test]
fn wnear_withdraws_as_native_near() {
    let mut t = sample();
    t.destination_asset = "nep141:wrap.near".into();
    t.recipient = "alice.near".into();
    let plan = payout(&contract(), &t, Payout::Deliver, 2_000_000, ISSUED_0);
    assert_eq!(
        message(&plan)["intents"],
        json!([{ "intent": "native_withdraw", "receiver_id": "alice.near", "amount": "2000000" }])
    );
}

/// A wNEAR recipient must be a NEAR account id: a Zcash address is refused at delivery, and a
/// settle refunds the ETH instead.
#[test]
fn wnear_needs_a_near_account() {
    let mut t = sample();
    t.destination_asset = "nep141:wrap.near".into();
    let result = std::panic::catch_unwind(|| payout(&contract(), &t, Payout::Deliver, 2_000_000, ISSUED_0));
    assert!(result.is_err(), "T_ADDR is no NEAR account");
    let plans = settle(&contract(), &t, BALANCE, 5, SETTLES_MS);
    assert_eq!((plans.len(), plans[0].info.action.as_str()), (1, "refund"));
}

// =============== UTXO routes =============================================================

/// `A_utxo` as the withdraw contract derives it — any implicit account will do here.
const A_UTXO: &str = "3f5b1c0a9e8d7c6b5a49382716f5e4d3c2b1a0f9e8d7c6b5a493827160f5e4d3";

/// `A_UTXO`, derived under the ZEC route `c` has now — what the router's callbacks receive.
fn a_utxo(c: &IntentRouter) -> Option<UtxoAccount> {
    c.utxo_routes().get(ZEC).cloned().map(|route| (A_UTXO.parse().unwrap(), route))
}

fn zec_route() -> UtxoRoute {
    UtxoRoute {
        withdraw: "withdraw-zec.hydration-whm.near".parse().unwrap(),
        path_prefix: "zcash:v1:".into(),
        address_prefixes: vec!["t1".into(), "t3".into()],
        min_amount: U128(100_000),
    }
}

/// With ZEC routed through `withdraw-zec`.
fn routed() -> IntentRouter {
    let mut c = contract();
    c.set_utxo_route(ZEC.into(), Some(zec_route()));
    c
}

/// `c` with its route removed again — the test env keeps storage across contracts.
fn unrouted(mut c: IntentRouter) -> IntentRouter {
    set_ctx(accounts(0).as_str(), 1, ISSUED_0);
    c.set_utxo_route(ZEC.into(), None);
    c
}

fn utxo_payout(c: &IntentRouter, t: &Terms, balance: u128, now_ms: u64) -> Plan {
    set_ctx(accounts(1).as_str(), 1, now_ms);
    c.build_payout(&terms_bytes(t), Payout::Deliver, key(), SALT, balance, now_ms, 1_000, a_utxo(c))
}

/// On a route, a transparent address's delivery is a plain withdrawal to `A_utxo`, no memo; the
/// event names both the address and `A_utxo`.
#[test]
fn routed_delivery_goes_to_a_utxo() {
    let plan = utxo_payout(&routed(), &sample(), 2_000_000, ISSUED_0);
    assert_eq!(
        message(&plan)["intents"],
        json!([{ "intent": "ft_withdraw", "token": "zec.omft.near", "receiver_id": A_UTXO, "amount": "2000000" }])
    );
    assert_eq!(plan.info.receiver, T_ADDR);
    assert_eq!(plan.info.utxo_account.as_deref(), Some(A_UTXO));
}

#[test]
fn routes_match_the_token_kind_and_address() {
    let c = routed();
    assert_eq!(c.utxo_route(&sample()), Some(zec_route()));
    let mut shielded = sample();
    shielded.recipient = "zs1z7rejlpsa98s2rrrfkwmaxu53e4ue0ulcrw0h4x5g8jl04tak0d3mm47vdtahatqrlkngh9sly".into();
    assert_eq!(c.utxo_route(&shielded), None);
    let mut intents = sample();
    intents.recipient_kind = RecipientKind::Intents;
    assert_eq!(c.utxo_route(&intents), None);
    assert_eq!(unrouted(c).utxo_route(&sample()), None);
}

const SHIELDED: &str = "zs1z7rejlpsa98s2rrrfkwmaxu53e4ue0ulcrw0h4x5g8jl04tak0d3mm47vdtahatqrlkngh9sly";

fn panics_with(error: &str, f: impl FnOnce()) {
    let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(f));
    let text = result.err().and_then(|e| e.downcast_ref::<String>().cloned()).unwrap_or_default();
    assert!(text.contains(error), "{error}: {text}");
}

/// Nothing withdraws but through a route: not an address it does not accept — a shielded one — and
/// not a token without one. Such terms never swap, and a settle refunds their ETH.
#[test]
fn withdrawals_need_a_route() {
    let c = routed();
    let mut shielded = sample();
    shielded.recipient = SHIELDED.into();
    panics_with("NotWithdrawable", || {
        c.swap_terms(&terms_bytes(&shielded));
    });
    panics_with("NotWithdrawable", || {
        utxo_payout(&c, &shielded, 2_000_000, ISSUED_0);
    });
    let plans = settle(&c, &shielded, BALANCE, 2_000_000, SETTLES_MS);
    assert_eq!((plans.len(), plans[0].info.action.as_str()), (1, "refund"));

    let c = unrouted(c);
    panics_with("NotWithdrawable", || {
        c.swap_terms(&terms_bytes(&sample()));
    });
    panics_with("NotWithdrawable", || {
        utxo_payout(&c, &sample(), 2_000_000, ISSUED_0);
    });
}

/// The route's prefix with a broken checksum: the withdraw contract would never sign for it, so the
/// router neither swaps nor delivers — the ETH refunds after the deadline, or a settle returns it.
#[test]
fn an_address_the_withdraw_contract_rejects_never_routes() {
    let c = routed();
    let mut bad = sample();
    bad.recipient = format!("{}b", &T_ADDR[..T_ADDR.len() - 1]);
    assert!(bad.recipient.starts_with("t1") && bad.recipient != T_ADDR);
    assert_eq!(c.utxo_route(&bad), None);
    assert!(!c.is_deliverable(&bad));
    panics_with("NotWithdrawable", || {
        c.swap_terms(&terms_bytes(&bad));
    });
    panics_with("NotWithdrawable", || {
        utxo_payout(&c, &bad, 2_000_000, ISSUED_0);
    });
    payout(&c, &bad, Payout::Refund, 10u128.pow(15), DEADLINE_MS + 1);
    let plans = settle(&c, &bad, BALANCE, 2_000_000, SETTLES_MS);
    assert_eq!((plans.len(), plans[0].info.action.as_str()), (1, "refund"));
}

/// Below the route's minimum the output waits in `A` — after the deadline too; a settle refunds only
/// the ETH, and delivers once enough has landed.
#[test]
fn below_the_route_minimum_waits() {
    let c = routed();
    panics_with("BelowRouteMinimum", || {
        utxo_payout(&c, &sample(), 99_999, DEADLINE_MS + 1);
    });
    let plans = settle(&c, &sample(), BALANCE, 99_999, SETTLES_MS);
    assert_eq!((plans.len(), plans[0].info.action.as_str()), (1, "refund"));
    let plans = settle(&c, &sample(), 0, 100_000, SETTLES_MS);
    assert_eq!(message(&plans[0])["intents"][0]["receiver_id"], A_UTXO);
}

/// A settle delivers through the route too; its refund is untouched.
#[test]
fn settle_delivers_through_the_route() {
    let t = sample();
    let terms = terms_bytes(&t);
    let c = routed();
    set_ctx(accounts(1).as_str(), 1, SETTLES_MS);
    let plans = c.build_settle(
        &terms,
        &close_vaa(&terms, DELAY_S),
        key(),
        SALT,
        BALANCE,
        2_000_000,
        SETTLES_MS,
        1_000,
        a_utxo(&c),
    );
    assert_eq!(message(&plans[0])["intents"][0]["receiver_id"], A_UTXO);
    assert_eq!((plans[1].info.action.as_str(), plans[1].info.utxo_account.clone()), ("refund", None));
}

#[test]
fn owner_sets_and_removes_routes() {
    let mut c = routed();
    assert_eq!(c.utxo_routes().get(ZEC), Some(&zec_route()));
    c.set_utxo_route(ZEC.into(), None);
    assert!(c.utxo_routes().is_empty());
}

#[test]
#[should_panic(expected = "Unauthorized")]
fn only_the_owner_sets_routes() {
    let mut c = contract();
    set_ctx(accounts(1).as_str(), 1, ISSUED_0);
    c.set_utxo_route(ZEC.into(), Some(zec_route()));
}

#[test]
fn route_refusals() {
    for (token, route, error) in [
        (ETH, zec_route(), "UnsupportedToken"),
        ("nep141:wrap.near", zec_route(), "UnsupportedToken"),
        ("nep245:v2_1.omni.hot.tg:56_1", zec_route(), "UnsupportedToken"),
        (ZEC, UtxoRoute { path_prefix: "".into(), ..zec_route() }, "InvalidPathPrefix"),
        (ZEC, UtxoRoute { path_prefix: "zcash:v2:".into(), ..zec_route() }, "InvalidPathPrefix"),
        (ZEC, UtxoRoute { address_prefixes: vec![], ..zec_route() }, "InvalidAddressPrefixes"),
        (ZEC, UtxoRoute { address_prefixes: vec!["".into()], ..zec_route() }, "InvalidAddressPrefixes"),
        (ZEC, UtxoRoute { min_amount: U128(0), ..zec_route() }, "InvalidMinAmount"),
    ] {
        let result = std::panic::catch_unwind(move || contract().set_utxo_route(token.into(), Some(route)));
        let message = result.err().and_then(|e| e.downcast_ref::<String>().cloned()).unwrap_or_default();
        assert!(message.contains(error), "{token}: {message}");
    }
}

/// An owner route change between the derive and the build: a deliver refuses to send to the
/// `A_utxo` of the replaced route; a settle skips the delivery and still refunds.
#[test]
fn a_route_changed_after_the_derive_is_not_paid() {
    let mut c = routed();
    let stale = a_utxo(&c);
    set_ctx(accounts(0).as_str(), 1, ISSUED_0);
    c.set_utxo_route(ZEC.into(), Some(UtxoRoute { withdraw: "withdraw-zec-2.hydration-whm.near".parse().unwrap(), ..zec_route() }));
    let terms = terms_bytes(&sample());
    panics_with("RouteChanged", || {
        set_ctx(accounts(1).as_str(), 1, ISSUED_0);
        c.build_payout(&terms, Payout::Deliver, key(), SALT, 2_000_000, ISSUED_0, 1_000, stale.clone());
    });
    set_ctx(accounts(1).as_str(), 1, SETTLES_MS);
    let plans = c.build_settle(&terms, &close_vaa(&terms, DELAY_S), key(), SALT, BALANCE, 2_000_000, SETTLES_MS, 1_000, stale);
    assert_eq!((plans.len(), plans[0].info.action.as_str()), (1, "refund"));
}

/// A settle whose `A_utxo` derive failed still refunds the ETH.
#[test]
fn a_failed_derive_costs_only_the_delivery() {
    let c = routed();
    let terms = terms_bytes(&sample());
    set_ctx(accounts(1).as_str(), 1, SETTLES_MS);
    let plans = c.build_settle(&terms, &close_vaa(&terms, DELAY_S), key(), SALT, BALANCE, 2_000_000, SETTLES_MS, 1_000, None);
    assert_eq!((plans.len(), plans[0].info.action.as_str()), (1, "refund"));
}
