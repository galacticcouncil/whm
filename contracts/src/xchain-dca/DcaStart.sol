// SPDX-License-Identifier: MIT
pragma solidity ^0.8.22;

import {MessageHashUtils} from "@openzeppelin/contracts/utils/cryptography/MessageHashUtils.sol";

library DcaStart {
    // The user signs on Ethereum.
    uint256 internal constant SIGNING_CHAIN_ID = 1;
    bytes32 internal constant DOMAIN_TYPEHASH =
        keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)");
    bytes32 internal constant START_TYPEHASH = keccak256("Start(address depositAddress)");
    bytes32 internal constant NAME_HASH = keccak256("Hydration DCA");
    bytes32 internal constant VERSION_HASH = keccak256("1");

    /// @notice EIP-712 digest of `Start(depositAddress)`, domain ("Hydration DCA", "1", chainId 1, account)
    function digest(address account, address depositAddress) internal pure returns (bytes32) {
        bytes32 domain = keccak256(abi.encode(DOMAIN_TYPEHASH, NAME_HASH, VERSION_HASH, SIGNING_CHAIN_ID, account));
        return MessageHashUtils.toTypedDataHash(domain, keccak256(abi.encode(START_TYPEHASH, depositAddress)));
    }
}
