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
///      same-chain, so a landing revert unwinds `receiveMessage` and both replay records are never
///      written — the VAA stays redeemable and no owner power to replay one is needed.
///
///      One receiver serves one corridor: one source chain and one emitter, bound once by
///      `setSourceEmitter` and never changed by any call on this contract. The inherited
///      `setAuthorizedEmitter` cannot be overridden (the shared base declares it non-virtual), so
///      the pin lives here: `_processMessage` accepts only the bound pair, whatever the inherited
///      mapping holds. An owner writing the mapping can therefore stop delivery (the inherited check
///      then refuses the bound emitter) but cannot open a second source; only an upgrade can.
///
///      Storage is append-only: slots 0-4 (`wormhole`, `owner`, `authorizedEmitters`,
///      `processedVaas`, `landing`) are unchanged from the first deployment; 5-7 are new and empty on
///      a live proxy until `setSourceEmitter` runs, so an upgraded proxy delivers nothing until it is
///      bound. The governance upgrade binds it in the same call:
///      `upgradeToAndCall(impl, setSourceEmitter(chain, emitter))`.
contract BasejumpReceiver is MessageReceiver, IBasejumpReceiver, IBasejumpPayload {
    /// @notice Landing pool on this chain.
    bytes32 public landing;

    /// @notice The one Wormhole chain this receiver accepts messages from. Zero until bound.
    uint16 public sourceChain;

    /// @notice The one emitter on `sourceChain` this receiver accepts. Zero until bound, then fixed.
    bytes32 public sourceEmitter;

    /// @notice Delivered messages, keyed on (sequence, payload hash). See `_consume`.
    mapping(bytes32 => bool) public processedMessages;

    /// @inheritdoc IBasejumpReceiver
    function completeTransfer(bytes memory vaa) external {
        receiveMessage(vaa);
    }

    // ─── Internal ────────────────────────────────────────────────

    function _processMessage(IWormhole.VM memory vm) internal override {
        // The inherited check compares against `authorizedEmitters[chain]`, which is bytes32(0) for
        // every chain nobody bound, so a VAA carrying a zero emitter passes it on any unbound chain.
        // Refusing everything before the bind and accepting only the bound pair after it closes that,
        // and closes any later write to the inherited mapping, without touching the shared base.
        bytes32 emitter = sourceEmitter;
        if (emitter == bytes32(0)) revert SourceEmitterNotSet();
        if (vm.emitterChainId != sourceChain || vm.emitterAddress != emitter) {
            revert UnexpectedEmitter(vm.emitterChainId, vm.emitterAddress);
        }
        _consume(vm);

        if (landing == bytes32(0)) revert LandingNotSet();

        TransferPayload memory transfer = abi.decode(vm.payload, (TransferPayload));

        IBasejumpLanding(address(uint160(uint256(landing)))).transfer(
            transfer.sourceAsset, transfer.amount, transfer.recipient, transfer.data
        );

        emit TransferProcessed(transfer.sourceAsset, transfer.amount, transfer.recipient);
    }

    /// @dev The inherited `processedVaas` is keyed on the VAA hash, which covers the envelope: a
    ///      source-chain reorg that re-includes the same transfer in another block produces a second
    ///      VAA (same sequence, same payload, new timestamp, so a new hash) that the hash key alone
    ///      would pay again. Keyed on the payload as well as the sequence, as the PSM facilitator
    ///      does: a reorg that reorders two messages swaps their sequences, and a key on the sequence
    ///      alone would refuse the honest one. The payload carries the settlement leg's NTT
    ///      sequence, so two distinct transfers never share it.
    ///
    ///      Messages delivered before this key existed are recorded only by hash. Those are final on
    ///      the source chain, so no second VAA can be observed for them.
    function _consume(IWormhole.VM memory vm) private {
        bytes32 id = keccak256(abi.encode(vm.sequence, keccak256(vm.payload)));
        if (processedMessages[id]) revert MessageAlreadyProcessed(vm.sequence);
        processedMessages[id] = true;
    }

    // ─── Admin ───────────────────────────────────────────────────

    /// @notice Bind the corridor's source: one chain and one emitter, once. Also writes the
    ///         inherited mapping so the inherited check passes for the bound pair.
    function setSourceEmitter(uint16 chain, bytes32 emitter) external onlyOwner {
        if (sourceEmitter != bytes32(0)) revert SourceEmitterAlreadySet();
        if (chain == 0) revert InvalidSourceChain(chain);
        if (emitter == bytes32(0)) revert ZeroEmitter();

        sourceChain = chain;
        sourceEmitter = emitter;
        authorizedEmitters[chain] = emitter;

        emit SourceEmitterSet(chain, emitter);
    }

    function setLanding(bytes32 _landing) external onlyOwner {
        landing = _landing;
    }
}
