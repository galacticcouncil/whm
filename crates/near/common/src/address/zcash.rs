//! Zcash, transparent addresses only: base58check P2PKH and P2SH (`t1`/`t3` on mainnet, `tm`/`t2` on
//! testnet).

use super::{base58check, InvalidAddress};

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Network {
    Mainnet,
    Testnet,
}

impl Network {
    /// Prefix of every derivation path. A different prefix derives a disjoint set of accounts, so a
    /// released one never changes.
    pub fn path_prefix(self) -> &'static str {
        match self {
            Network::Mainnet => "zcash:v1:",
            Network::Testnet => "zcash-testnet:v1:",
        }
    }

    /// The connector's `get_config().chain`.
    pub fn connector_chain(self) -> &'static str {
        match self {
            Network::Mainnet => "ZcashMainnet",
            Network::Testnet => "ZcashTestnet",
        }
    }

    /// Base58check version bytes: (P2PKH, P2SH).
    fn prefixes(self) -> ([u8; 2], [u8; 2]) {
        match self {
            Network::Mainnet => ([0x1c, 0xb8], [0x1c, 0xbd]), // t1, t3
            Network::Testnet => ([0x1d, 0x25], [0x1c, 0xba]), // tm, t2
        }
    }
}

/// P2PKH → `OP_DUP OP_HASH160 <20> OP_EQUALVERIFY OP_CHECKSIG`, P2SH → `OP_HASH160 <20> OP_EQUAL`.
/// Anything else is invalid, including the other network's addresses.
pub fn script(network: Network, address: &str) -> Result<Vec<u8>, InvalidAddress> {
    let (p2pkh, p2sh) = network.prefixes();
    let (prefix, hash) = decode(address)?;
    if prefix == p2pkh {
        Ok([&[0x76, 0xa9, 0x14][..], &hash, &[0x88, 0xac]].concat())
    } else if prefix == p2sh {
        Ok([&[0xa9, 0x14][..], &hash, &[0x87]].concat())
    } else {
        Err(InvalidAddress)
    }
}

/// Base58check with a 2-byte version and a 20-byte hash.
fn decode(address: &str) -> Result<([u8; 2], [u8; 20]), InvalidAddress> {
    let payload = base58check::decode(address, 22)?;
    let mut hash = [0u8; 20];
    hash.copy_from_slice(&payload[2..]);
    Ok(([payload[0], payload[1]], hash))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The connectors' change addresses, `get_config().change_address`.
    const MAINNET_CHANGE: &str = "t1KfwsnwJeNRVjQGBDZhwKskpQbih2qx5Ua";
    const TESTNET_CHANGE: &str = "tmQxGEDYQX7G71sG2KbTCvE6EMmj9zVEw2B";

    fn encode(prefix: [u8; 2], hash: [u8; 20]) -> String {
        base58check::encode(&[&prefix[..], &hash].concat())
    }

    #[test]
    fn p2pkh_script() {
        assert_eq!(
            hex::encode(script(Network::Mainnet, MAINNET_CHANGE).unwrap()),
            "76a91413bbd8bc8df03a5a9cda88103f583aa8bc043e2488ac"
        );
    }

    #[test]
    fn p2sh_script() {
        let address = encode([0x1c, 0xbd], [0x11; 20]);
        assert!(address.starts_with("t3"));
        assert_eq!(hex::encode(script(Network::Mainnet, &address).unwrap()), format!("a914{}87", "11".repeat(20)));
    }

    #[test]
    fn testnet_addresses() {
        assert!(hex::encode(script(Network::Testnet, TESTNET_CHANGE).unwrap()).starts_with("76a914"));
        let p2sh = encode([0x1c, 0xba], [0x22; 20]);
        assert!(p2sh.starts_with("t2"));
        assert_eq!(hex::encode(script(Network::Testnet, &p2sh).unwrap()), format!("a914{}87", "22".repeat(20)));
    }

    #[test]
    fn refusals() {
        assert_eq!(script(Network::Mainnet, TESTNET_CHANGE), Err(InvalidAddress));
        assert_eq!(script(Network::Testnet, MAINNET_CHANGE), Err(InvalidAddress));
        let mut changed = MAINNET_CHANGE.to_string();
        changed.pop();
        changed.push('b');
        assert_eq!(script(Network::Mainnet, &changed), Err(InvalidAddress));
        assert_eq!(script(Network::Mainnet, "t1-not-an-address"), Err(InvalidAddress));
        assert_eq!(script(Network::Mainnet, ""), Err(InvalidAddress));
    }
}
