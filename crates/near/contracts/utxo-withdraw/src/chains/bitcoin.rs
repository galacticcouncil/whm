//! Bitcoin mainnet — addresses decoded by `near_common::address::bitcoin`, which the router checks
//! recipients with too — and the miner fee.
//!
//! The miner fee is a rate times an upper bound on the transaction's size. The owner sets the rate;
//! no caller names it, so none can make a user overpay. Above the rate a withdrawal waits in the
//! mempool until fees fall — delayed, not lost — so the relayer withdraws only while the mempool is
//! at or under it.

use near_sdk::env;

pub use near_common::address::bitcoin::PATH_PREFIX;

/// The connector's `get_config().chain`.
pub const CONNECTOR_CHAIN: &str = "BitcoinMainnet";

/// Sats per virtual byte until the owner sets a rate: 825 sat a withdrawal.
pub const DEFAULT_FEE_RATE: u64 = 5;
/// The highest rate the owner may set: 30 × 165 vB = 4,950 sat, under the connector's 5,000 cap.
pub const MAX_FEE_RATE: u64 = 30;
/// Virtual bytes: the version, locktime, counts and SegWit marker, rounded up; one P2WPKH input —
/// the connector's coins; one output of the largest standard kind (P2WSH, P2TR).
const VSIZE_BASE: u128 = 11;
const VSIZE_INPUT: u128 = 68;
const VSIZE_OUTPUT: u128 = 43;

/// The miner fee, at `fee_rate` sat/vB, of a transaction spending `inputs` coins into `outputs`
/// outputs.
pub fn miner_fee(fee_rate: u64, inputs: usize, outputs: usize) -> u128 {
    u128::from(fee_rate) * (VSIZE_BASE + VSIZE_INPUT * inputs as u128 + VSIZE_OUTPUT * outputs as u128)
}

/// The output script paying `address`. Panics `InvalidAddress` on anything else, including testnet
/// addresses, uppercase SegWit and witness versions past Taproot.
pub fn script(address: &str) -> Vec<u8> {
    near_common::address::bitcoin::script(address).unwrap_or_else(|_| env::panic_str("InvalidAddress"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn scripts() {
        assert_eq!(
            hex::encode(script("bc1qp42j7hn3lup7gck6y6eks6x2lmnp800t6gy7sk")),
            "00140d552f5e71ff03e462da26b36868cafee613bdeb"
        );
        assert_eq!(
            hex::encode(script("1BvBMSEYstWetqTFn5Au4m4GFg7xJaNVN2")),
            "76a91477bff20c60e522dfaa3350c39b030a5d004e839a88ac"
        );
    }

    #[test]
    #[should_panic(expected = "InvalidAddress")]
    fn refuses_a_changed_checksum() {
        script("bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t5");
    }

    /// One coin in, the user and change out: 165 vB — 825 sat at the default rate, 4,950 at the
    /// highest, both inside the connector's 100..=5000.
    #[test]
    fn fee_by_rate() {
        assert_eq!(miner_fee(DEFAULT_FEE_RATE, 1, 2), 825);
        assert_eq!(miner_fee(DEFAULT_FEE_RATE, 1, 1), 610);
        assert_eq!(miner_fee(MAX_FEE_RATE, 1, 2), 4_950);
        assert_eq!(miner_fee(1, 1, 2), 165);
    }
}
