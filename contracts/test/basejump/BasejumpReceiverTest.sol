// SPDX-License-Identifier: MIT
pragma solidity ^0.8.22;

import {Test} from "forge-std/Test.sol";
import {ERC1967Proxy} from "@openzeppelin/contracts/proxy/ERC1967/ERC1967Proxy.sol";

import {MessageReceiver} from "../../src/MessageReceiver.sol";
import {BasejumpReceiver} from "../../src/basejump/BasejumpReceiver.sol";
import {IBasejumpPayload} from "../../src/basejump/interfaces/IBasejumpPayload.sol";
import {IBasejumpReceiver} from "../../src/basejump/interfaces/IBasejumpReceiver.sol";

import {MockWormhole} from "../mocks/MockWormhole.sol";

/// @dev Stands in for the landing: records each `transfer` the receiver makes, or reverts on demand.
contract RecordingLanding {
    struct Call {
        address sourceAsset;
        uint256 amount;
        bytes32 recipient;
    }

    Call[] public calls;
    bool public fail;

    function setFail(bool f) external {
        fail = f;
    }

    function transfer(address sourceAsset, uint256 amount, bytes32 recipient, bytes calldata) external {
        require(!fail, "landing refused");
        calls.push(Call(sourceAsset, amount, recipient));
    }

    function count() external view returns (uint256) {
        return calls.length;
    }
}

/// @notice The receiver's source pin and replay key: one (chain, emitter) pair bound once, and a
///         delivery record keyed on (sequence, payload hash) next to the inherited hash key.
contract BasejumpReceiverTest is Test, MockWormhole {
    uint16 constant ETHEREUM = 2;
    uint16 constant OTHER = 30;
    bytes32 constant EMITTER = bytes32(uint256(0xE417));
    address constant ASSET = address(0xA55E7);
    bytes32 constant ALICE = bytes32(uint256(0xA11CE));

    BasejumpReceiver receiver;
    RecordingLanding landing;
    address stranger = makeAddr("stranger");

    function setUp() public {
        receiver = BasejumpReceiver(
            address(
                new ERC1967Proxy(
                    address(new BasejumpReceiver()), abi.encodeCall(MessageReceiver.initialize, (address(this)))
                )
            )
        );
        landing = new RecordingLanding();
        receiver.setLanding(bytes32(uint256(uint160(address(landing)))));
    }

    // ─── Helpers ────────────────────────────────────────────────

    function _payload(uint256 amount, uint64 nttSeq) internal pure returns (bytes memory) {
        return abi.encode(
            IBasejumpPayload.TransferPayload({
                sourceAsset: ASSET, amount: amount, recipient: ALICE, transferSequence: nttSeq, data: ""
            })
        );
    }

    /// @dev A VAA with a Wormhole sequence. `envelope` stands in for the envelope fields a
    ///      re-observation changes (timestamp, nonce): it alters the hash and nothing else.
    function _vaa(uint16 chain, bytes32 emitter, bytes memory payload, uint64 sequence, uint192 envelope)
        internal
        pure
        returns (bytes memory)
    {
        return abi.encode(chain, emitter, payload, (uint256(envelope) << 64) | sequence);
    }

    function _bind() internal {
        receiver.setSourceEmitter(ETHEREUM, EMITTER);
    }

    // ─── Binding ────────────────────────────────────────────────

    function testSetSourceEmitterBindsOnceAndEmits() public {
        vm.expectEmit(true, false, false, true, address(receiver));
        emit IBasejumpReceiver.SourceEmitterSet(ETHEREUM, EMITTER);
        _bind();

        assertEq(receiver.sourceChain(), ETHEREUM);
        assertEq(receiver.sourceEmitter(), EMITTER);
        assertEq(receiver.authorizedEmitters(ETHEREUM), EMITTER, "inherited check must pass for the bound pair");

        vm.expectRevert(IBasejumpReceiver.SourceEmitterAlreadySet.selector);
        receiver.setSourceEmitter(ETHEREUM, bytes32(uint256(0xBEEF)));
        vm.expectRevert(IBasejumpReceiver.SourceEmitterAlreadySet.selector);
        receiver.setSourceEmitter(OTHER, EMITTER);
    }

    function testSetSourceEmitterOnlyOwner() public {
        vm.prank(stranger);
        vm.expectRevert(MessageReceiver.NotOwner.selector);
        receiver.setSourceEmitter(ETHEREUM, EMITTER);
    }

    function testSetSourceEmitterRefusesZeroEmitter() public {
        vm.expectRevert(IBasejumpReceiver.ZeroEmitter.selector);
        receiver.setSourceEmitter(ETHEREUM, bytes32(0));
    }

    function testSetSourceEmitterRefusesChainZero() public {
        vm.expectRevert(abi.encodeWithSelector(IBasejumpReceiver.InvalidSourceChain.selector, uint16(0)));
        receiver.setSourceEmitter(0, EMITTER);
    }

    // ─── Source pin ─────────────────────────────────────────────

    function testUnboundReceiverRefusesEverything() public {
        // Before the bind the inherited mapping is zero everywhere, so a zero-emitter VAA passes the
        // inherited check on any chain. Only the pin stops it.
        bytes memory vaa = _vaa(ETHEREUM, bytes32(0), _payload(1e6, 1), 1, 0);
        vm.expectRevert(IBasejumpReceiver.SourceEmitterNotSet.selector);
        receiver.completeTransfer(vaa);

        // Even the inherited setter, which an owner can still call, does not open the receiver.
        receiver.setAuthorizedEmitter(ETHEREUM, EMITTER);
        vm.expectRevert(IBasejumpReceiver.SourceEmitterNotSet.selector);
        receiver.completeTransfer(_vaa(ETHEREUM, EMITTER, _payload(1e6, 1), 1, 0));
        assertEq(landing.count(), 0);
    }

    function testZeroEmitterOnUnboundChainRefused() public {
        _bind();
        // authorizedEmitters[OTHER] is still zero, so this passes the inherited check.
        vm.expectRevert(abi.encodeWithSelector(IBasejumpReceiver.UnexpectedEmitter.selector, OTHER, bytes32(0)));
        receiver.completeTransfer(_vaa(OTHER, bytes32(0), _payload(1e6, 1), 1, 0));
        assertEq(landing.count(), 0);
    }

    function testInheritedSetterCannotOpenASecondSource() public {
        _bind();
        bytes32 rogue = bytes32(uint256(0xBAD));
        // The shape of the 2026-12-03 oracle drain: an owner-level call binds a new emitter on
        // another chain. The inherited check now passes for it; the pin refuses it.
        receiver.setAuthorizedEmitter(OTHER, rogue);
        vm.expectRevert(abi.encodeWithSelector(IBasejumpReceiver.UnexpectedEmitter.selector, OTHER, rogue));
        receiver.completeTransfer(_vaa(OTHER, rogue, _payload(1e6, 1), 1, 0));

        // Rebinding the source chain itself in the inherited mapping refuses the rogue too, and
        // stops the bound emitter (the inherited check fails): delivery stops, it does not open.
        receiver.setAuthorizedEmitter(ETHEREUM, rogue);
        vm.expectRevert(abi.encodeWithSelector(IBasejumpReceiver.UnexpectedEmitter.selector, ETHEREUM, rogue));
        receiver.completeTransfer(_vaa(ETHEREUM, rogue, _payload(1e6, 1), 1, 0));
        vm.expectRevert(MessageReceiver.NotAuthorizedEmitter.selector);
        receiver.completeTransfer(_vaa(ETHEREUM, EMITTER, _payload(1e6, 1), 1, 0));
        assertEq(landing.count(), 0);
        assertEq(receiver.sourceEmitter(), EMITTER, "the pin does not move");
    }

    function testBoundEmitterDelivers() public {
        _bind();
        receiver.completeTransfer(_vaa(ETHEREUM, EMITTER, _payload(5e6, 7), 3, 0));
        assertEq(landing.count(), 1);
        (address asset, uint256 amount, bytes32 to) = landing.calls(0);
        assertEq(asset, ASSET);
        assertEq(amount, 5e6);
        assertEq(to, ALICE);
    }

    // ─── Replay key ─────────────────────────────────────────────

    function testReObservedMessageRefused() public {
        _bind();
        bytes memory payload = _payload(5e6, 7);
        receiver.completeTransfer(_vaa(ETHEREUM, EMITTER, payload, 3, 0));

        // Same sequence and payload, different envelope: a new VAA hash, so the inherited hash key
        // alone would pay it a second time.
        bytes memory again = _vaa(ETHEREUM, EMITTER, payload, 3, 1);
        assertTrue(keccak256(again) != keccak256(_vaa(ETHEREUM, EMITTER, payload, 3, 0)));
        vm.expectRevert(abi.encodeWithSelector(IBasejumpReceiver.MessageAlreadyProcessed.selector, uint64(3)));
        receiver.completeTransfer(again);
        assertEq(landing.count(), 1);
    }

    function testIdenticalVaaStillRefusedByHash() public {
        _bind();
        bytes memory vaa = _vaa(ETHEREUM, EMITTER, _payload(5e6, 7), 3, 0);
        receiver.completeTransfer(vaa);
        vm.expectRevert("VAA already processed");
        receiver.completeTransfer(vaa);
    }

    function testReorderedSequencesBothDeliver() public {
        _bind();
        // A reorg that swaps two messages swaps their sequences. Keyed on the sequence alone, the
        // second honest message would be refused; keyed on (sequence, payload) both land.
        receiver.completeTransfer(_vaa(ETHEREUM, EMITTER, _payload(5e6, 7), 3, 0));
        receiver.completeTransfer(_vaa(ETHEREUM, EMITTER, _payload(6e6, 8), 3, 1));
        receiver.completeTransfer(_vaa(ETHEREUM, EMITTER, _payload(5e6, 7), 4, 2));
        assertEq(landing.count(), 3);
    }

    function testLandingRevertLeavesMessageUnconsumed() public {
        _bind();
        bytes memory payload = _payload(5e6, 7);
        landing.setFail(true);
        vm.expectRevert("landing refused");
        receiver.completeTransfer(_vaa(ETHEREUM, EMITTER, payload, 3, 0));
        assertFalse(receiver.processedMessages(keccak256(abi.encode(uint64(3), keccak256(payload)))));

        landing.setFail(false);
        receiver.completeTransfer(_vaa(ETHEREUM, EMITTER, payload, 3, 0));
        assertTrue(receiver.processedMessages(keccak256(abi.encode(uint64(3), keccak256(payload)))));
        assertEq(landing.count(), 1);
    }
}
