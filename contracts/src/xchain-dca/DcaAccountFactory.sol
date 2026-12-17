// SPDX-License-Identifier: MIT
pragma solidity ^0.8.22;

import {Clones} from "@openzeppelin/contracts/proxy/Clones.sol";

import {DcaAccount} from "./DcaAccount.sol";
import {IDcaAccount} from "./interfaces/IDcaAccount.sol";

contract DcaAccountFactory {
    address public immutable implementation;

    event AccountDeployed(address indexed account, address indexed user, IDcaAccount.DcaParams params);

    constructor(address dispatcher, address wethNtt, uint32 feeAsset) {
        implementation = address(new DcaAccount(dispatcher, wethNtt, feeAsset));
    }

    // ─── Core ────────────────────────────────────────────────────

    function deploy(address user, IDcaAccount.DcaParams calldata params) public returns (address account) {
        bytes32 paramsHash = keccak256(abi.encode(params));
        bytes32 accountSalt = salt(user, paramsHash);
        account = Clones.predictDeterministicAddress(implementation, accountSalt);
        // A CREATE2 collision burns all forwarded gas.
        if (account.code.length != 0) return account;

        Clones.cloneDeterministic(implementation, accountSalt);
        IDcaAccount(account).initialize(user, paramsHash);
        emit AccountDeployed(account, user, params);
    }

    function deployAndStart(
        address user,
        IDcaAccount.DcaParams calldata params,
        address depositAddress,
        bytes calldata signature
    ) external returns (address account) {
        account = deploy(user, params);
        IDcaAccount(account).start(params, depositAddress, signature);
    }

    // ─── Views ───────────────────────────────────────────────────

    function accountOf(address user, IDcaAccount.DcaParams calldata params) external view returns (address) {
        return Clones.predictDeterministicAddress(implementation, salt(user, keccak256(abi.encode(params))));
    }

    function salt(address user, bytes32 paramsHash) public pure returns (bytes32) {
        return keccak256(abi.encode(user, paramsHash));
    }
}
