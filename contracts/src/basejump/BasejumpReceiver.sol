// SPDX-License-Identifier: MIT
pragma solidity ^0.8.22;

import {IWormhole} from "wormhole-solidity-sdk/interfaces/IWormhole.sol";

import {MessageReceiver} from "../MessageReceiver.sol";

import {IBasejumpLanding} from "./interfaces/IBasejumpLanding.sol";
import {IBasejumpPayload} from "./interfaces/IBasejumpPayload.sol";
import {IBasejumpReceiver} from "./interfaces/IBasejumpReceiver.sol";

/// @title BasejumpReceiver — Hydration end of the direct corridor
/// @notice Verifies the fast-path VAA published by a source BasejumpEmitter and delivers it through
///         the landing pool on this chain.
/// @dev Initialized through the inherited `MessageReceiver.initialize(wormhole)`. Delivery is
///      same-chain, so a landing revert unwinds `receiveMessage` and `processedVaas` is never
///      written — the VAA stays redeemable and no owner power to replay one is needed.
contract BasejumpReceiver is MessageReceiver, IBasejumpReceiver, IBasejumpPayload {
    /// @notice Landing pool on this chain.
    bytes32 public landing;

    /// @notice The one source chain; zero until bound, which refuses every message.
    uint16 public sourceChain;

    /// @inheritdoc IBasejumpReceiver
    function completeTransfer(bytes memory vaa) external {
        receiveMessage(vaa);
    }

    // ─── Internal ────────────────────────────────────────────────

    function _processMessage(IWormhole.VM memory vm) internal override {
        if (landing == bytes32(0)) revert LandingNotSet();

        TransferPayload memory transfer = abi.decode(vm.payload, (TransferPayload));

        IBasejumpLanding(address(uint160(uint256(landing)))).transfer(
            transfer.sourceAsset, transfer.amount, transfer.recipient, transfer.data
        );

        emit TransferProcessed(transfer.sourceAsset, transfer.amount, transfer.recipient);
    }

    function _onlyAuthorizedEmitter(uint16 chain, bytes32 emitter) internal view override {
        if (chain != sourceChain) revert NotAuthorizedEmitter();
        super._onlyAuthorizedEmitter(chain, emitter);
    }

    /// @dev A VAA re-signed after a source reorg keeps its sequence and transfer and is refused. The
    ///      NTT sequence is left out: any transfer on the shared manager moves it. A reorg that
    ///      reorders, drops or inserts the emitter's own transfers is not caught. Keys written as the
    ///      VAA hash still refuse their VAA.
    function _replayKey(IWormhole.VM memory vm) internal view override returns (bytes32) {
        if (processedVaas[vm.hash]) revert MessageAlreadyProcessed(vm.sequence);
        TransferPayload memory transfer = abi.decode(vm.payload, (TransferPayload));
        transfer.transferSequence = 0;
        return keccak256(abi.encode(vm.sequence, transfer));
    }

    // ─── Admin ───────────────────────────────────────────────────

    /// @notice Bind the corridor's one source: set once, non-zero chain and emitter.
    function setAuthorizedEmitter(uint16 chain, bytes32 emitter) public override onlyOwner {
        if (sourceChain != 0) revert SourceEmitterAlreadySet();
        if (chain == 0 || emitter == bytes32(0)) revert InvalidSource(chain, emitter);
        sourceChain = chain;
        super.setAuthorizedEmitter(chain, emitter);
    }

    function setLanding(bytes32 _landing) external onlyOwner {
        landing = _landing;
    }
}
