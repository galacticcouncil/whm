//! Base58check, as Zcash's transparent and Bitcoin's legacy addresses spell it: a version, a hash,
//! then the first 4 bytes of `sha256(sha256(version ‖ hash))`.

use near_sdk::env;

use super::InvalidAddress;

/// The payload — version and hash — of a base58check string `len` bytes long.
pub fn decode(address: &str, len: usize) -> Result<Vec<u8>, InvalidAddress> {
    let bytes = bs58::decode(address).into_vec().map_err(|_| InvalidAddress)?;
    if bytes.len() != len + 4 {
        return Err(InvalidAddress);
    }
    let (payload, checksum) = bytes.split_at(len);
    let digest = env::sha256_array(env::sha256_array(payload));
    if checksum != &digest[..4] {
        return Err(InvalidAddress);
    }
    Ok(payload.to_vec())
}

/// `payload` spelled in base58check — what tests build addresses with.
pub fn encode(payload: &[u8]) -> String {
    let digest = env::sha256_array(env::sha256_array(payload));
    bs58::encode([payload, &digest[..4]].concat()).into_string()
}
