//! UTXO chain addresses — the one decoder the withdraw contracts sign with and the router checks
//! recipients with, so the two can never disagree on an address.

pub mod base58check;
pub mod bitcoin;
pub mod zcash;

/// An address its chain rejects.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct InvalidAddress;

/// The output script paying `address` on the chain whose derivation paths start with
/// `path_prefix` — `None` for a prefix of no chain here.
pub fn script_for(path_prefix: &str, address: &str) -> Option<Result<Vec<u8>, InvalidAddress>> {
    use zcash::Network;
    if path_prefix == Network::Mainnet.path_prefix() {
        Some(zcash::script(Network::Mainnet, address))
    } else if path_prefix == Network::Testnet.path_prefix() {
        Some(zcash::script(Network::Testnet, address))
    } else if path_prefix == bitcoin::PATH_PREFIX {
        Some(bitcoin::script(address))
    } else {
        None
    }
}

/// Whether `path_prefix` is a chain this module decodes.
pub fn is_known(path_prefix: &str) -> bool {
    script_for(path_prefix, "").is_some()
}

/// Whether `address` is valid on the chain of `path_prefix`; never for an unknown prefix.
pub fn is_valid(path_prefix: &str, address: &str) -> bool {
    matches!(script_for(path_prefix, address), Some(Ok(_)))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn by_path_prefix() {
        assert!(is_valid("zcash:v1:", "t1KfwsnwJeNRVjQGBDZhwKskpQbih2qx5Ua"));
        assert!(is_valid("zcash-testnet:v1:", "tmQxGEDYQX7G71sG2KbTCvE6EMmj9zVEw2B"));
        assert!(is_valid("bitcoin:v1:", "bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4"));
        // The right prefix, a changed checksum character.
        assert!(!is_valid("zcash:v1:", "t1KfwsnwJeNRVjQGBDZhwKskpQbih2qx5Ub"));
        assert!(!is_valid("bitcoin:v1:", "bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t5"));
        // Another chain's address, and a chain this module does not know.
        assert!(!is_valid("bitcoin:v1:", "t1KfwsnwJeNRVjQGBDZhwKskpQbih2qx5Ua"));
        assert!(!is_valid("litecoin:v1:", "t1KfwsnwJeNRVjQGBDZhwKskpQbih2qx5Ua"));
    }

    #[test]
    fn known_prefixes() {
        assert!(is_known("zcash:v1:") && is_known("zcash-testnet:v1:") && is_known("bitcoin:v1:"));
        assert!(!is_known("zcash:v2:") && !is_known(""));
    }
}
