//! Zcash, transparent addresses only — decoded by `near_common::address::zcash`, which the router
//! checks recipients with too — and the ZIP-317 fee.

use near_sdk::env;

pub use near_common::address::zcash::Network;

/// ZIP-317 marginal fee, zatoshi per logical action.
pub const ZIP317_MARGINAL_FEE: u128 = 5_000;
/// ZIP-317 grace actions — a transaction pays for at least this many.
pub const ZIP317_GRACE_ACTIONS: u128 = 2;

/// P2PKH → `OP_DUP OP_HASH160 <20> OP_EQUALVERIFY OP_CHECKSIG`, P2SH → `OP_HASH160 <20> OP_EQUAL`.
/// Panics `InvalidAddress` on anything else, including the other network's addresses.
pub fn script(network: Network, address: &str) -> Vec<u8> {
    near_common::address::zcash::script(network, address).unwrap_or_else(|_| env::panic_str("InvalidAddress"))
}

/// ZIP-317: transparent logical actions are the larger of inputs (150 bytes each, standard P2PKH)
/// and output bytes over 34. Every output here is P2PKH (34 bytes) or P2SH (32), so each counts as
/// one.
pub fn miner_fee(inputs: usize, outputs: usize) -> u128 {
    let actions = (inputs.max(outputs) as u128).max(ZIP317_GRACE_ACTIONS);
    ZIP317_MARGINAL_FEE * actions
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The connectors' change addresses, `get_config().change_address`.
    const MAINNET_CHANGE: &str = "t1KfwsnwJeNRVjQGBDZhwKskpQbih2qx5Ua";
    const TESTNET_CHANGE: &str = "tmQxGEDYQX7G71sG2KbTCvE6EMmj9zVEw2B";

    #[test]
    fn p2pkh_script() {
        assert_eq!(
            hex::encode(script(Network::Mainnet, MAINNET_CHANGE)),
            "76a91413bbd8bc8df03a5a9cda88103f583aa8bc043e2488ac"
        );
    }

    #[test]
    #[should_panic(expected = "InvalidAddress")]
    fn mainnet_rejects_testnet() {
        script(Network::Mainnet, TESTNET_CHANGE);
    }

    #[test]
    #[should_panic(expected = "InvalidAddress")]
    fn bad_checksum() {
        let mut address = MAINNET_CHANGE.to_string();
        address.pop();
        address.push('b');
        script(Network::Mainnet, &address);
    }

    #[test]
    fn zip317() {
        assert_eq!(miner_fee(1, 1), 10_000);
        assert_eq!(miner_fee(1, 2), 10_000);
        assert_eq!(miner_fee(3, 2), 15_000);
    }
}
