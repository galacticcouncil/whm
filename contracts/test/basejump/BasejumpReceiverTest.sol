// SPDX-License-Identifier: MIT
pragma solidity ^0.8.22;

import {Test} from "forge-std/Test.sol";
import {stdStorage, StdStorage} from "forge-std/StdStorage.sol";
import {ERC1967Proxy} from "@openzeppelin/contracts/proxy/ERC1967/ERC1967Proxy.sol";

import {MessageReceiver} from "../../src/MessageReceiver.sol";
import {BasejumpReceiver} from "../../src/basejump/BasejumpReceiver.sol";
import {IBasejumpPayload} from "../../src/basejump/interfaces/IBasejumpPayload.sol";
import {IBasejumpReceiver} from "../../src/basejump/interfaces/IBasejumpReceiver.sol";

import {MockWormhole} from "../mocks/MockWormhole.sol";

contract LandingStub {
    uint256 public delivered;

    function transfer(address, uint256, bytes32, bytes memory) external {
        delivered++;
    }
}

contract BasejumpReceiverTest is Test, MockWormhole {
    using stdStorage for StdStorage;

    uint16 constant ETHEREUM = 2;
    uint16 constant BASE = 30;

    BasejumpReceiver internal receiver;
    LandingStub internal landing;
    bytes32 internal emitter = bytes32(uint256(uint160(makeAddr("emitter"))));

    function setUp() public {
        receiver = BasejumpReceiver(
            address(
                new ERC1967Proxy(
                    address(new BasejumpReceiver()), abi.encodeCall(MessageReceiver.initialize, (address(this)))
                )
            )
        );
        landing = new LandingStub();
        receiver.setLanding(bytes32(uint256(uint160(address(landing)))));
    }

    function _payload(uint256 amount) internal pure returns (bytes memory) {
        return _payload(amount, 1);
    }

    function _payload(uint256 amount, uint64 transferSequence) internal pure returns (bytes memory) {
        return abi.encode(
            IBasejumpPayload.TransferPayload({
                sourceAsset: address(0xA),
                amount: amount,
                recipient: bytes32(uint256(0xB0B)),
                transferSequence: transferSequence,
                data: ""
            })
        );
    }

    /// @dev `envelope` stands in for the fields a re-observation changes; the sequence is the low 64 bits.
    function _vaa(uint16 chain, bytes32 from, uint64 sequence, uint256 envelope, bytes memory payload)
        internal
        pure
        returns (bytes memory)
    {
        return abi.encode(chain, from, payload, (envelope << 64) | sequence);
    }

    // ─── Source binding ──────────────────────────────────────────

    function testUnboundRefusesEveryMessage() public {
        vm.expectRevert(MessageReceiver.NotAuthorizedEmitter.selector);
        receiver.completeTransfer(_vaa(ETHEREUM, emitter, 1, 0, _payload(1e6)));
    }

    function testBindOnce() public {
        receiver.setAuthorizedEmitter(ETHEREUM, emitter);
        assertEq(receiver.sourceChain(), ETHEREUM);
        assertEq(receiver.authorizedEmitters(ETHEREUM), emitter);

        vm.expectRevert(IBasejumpReceiver.SourceEmitterAlreadySet.selector);
        receiver.setAuthorizedEmitter(ETHEREUM, bytes32(uint256(1)));

        vm.expectRevert(IBasejumpReceiver.SourceEmitterAlreadySet.selector);
        receiver.setAuthorizedEmitter(BASE, emitter);
    }

    function testBindRejectsZero() public {
        vm.expectRevert(abi.encodeWithSelector(IBasejumpReceiver.InvalidSource.selector, uint16(0), emitter));
        receiver.setAuthorizedEmitter(0, emitter);

        vm.expectRevert(abi.encodeWithSelector(IBasejumpReceiver.InvalidSource.selector, ETHEREUM, bytes32(0)));
        receiver.setAuthorizedEmitter(ETHEREUM, bytes32(0));
    }

    function testBindOwnerOnly() public {
        vm.prank(makeAddr("stranger"));
        vm.expectRevert(MessageReceiver.NotOwner.selector);
        receiver.setAuthorizedEmitter(ETHEREUM, emitter);
    }

    function testBoundRefusesOtherChain() public {
        receiver.setAuthorizedEmitter(ETHEREUM, emitter);

        vm.expectRevert(MessageReceiver.NotAuthorizedEmitter.selector);
        receiver.completeTransfer(_vaa(BASE, emitter, 1, 0, _payload(1e6)));

        vm.expectRevert(MessageReceiver.NotAuthorizedEmitter.selector);
        receiver.completeTransfer(_vaa(BASE, bytes32(0), 1, 0, _payload(1e6)));

        receiver.completeTransfer(_vaa(ETHEREUM, emitter, 1, 0, _payload(1e6)));
        assertEq(landing.delivered(), 1);
    }

    function testSourceChainAppendedAfterLanding() public {
        receiver.setAuthorizedEmitter(ETHEREUM, emitter);
        assertEq(uint256(vm.load(address(receiver), bytes32(uint256(4)))), uint160(address(landing)));
        assertEq(uint256(vm.load(address(receiver), bytes32(uint256(5)))), ETHEREUM);
    }

    // ─── Replay key ──────────────────────────────────────────────

    function testReobservedMessageRefused() public {
        receiver.setAuthorizedEmitter(ETHEREUM, emitter);
        receiver.completeTransfer(_vaa(ETHEREUM, emitter, 7, 1, _payload(1e6)));

        vm.expectRevert("VAA already processed");
        receiver.completeTransfer(_vaa(ETHEREUM, emitter, 7, 2, _payload(1e6)));
        assertEq(landing.delivered(), 1);
    }

    function testSameSequenceOtherPayloadDelivers() public {
        receiver.setAuthorizedEmitter(ETHEREUM, emitter);
        receiver.completeTransfer(_vaa(ETHEREUM, emitter, 7, 1, _payload(1e6)));
        receiver.completeTransfer(_vaa(ETHEREUM, emitter, 7, 1, _payload(2e6)));

        IBasejumpPayload.TransferPayload memory t = abi.decode(_payload(1e6), (IBasejumpPayload.TransferPayload));
        t.recipient = bytes32(uint256(0xCAFE));
        receiver.completeTransfer(_vaa(ETHEREUM, emitter, 7, 1, abi.encode(t)));
        t.sourceAsset = address(0xB);
        receiver.completeTransfer(_vaa(ETHEREUM, emitter, 7, 1, abi.encode(t)));
        t.data = hex"01";
        receiver.completeTransfer(_vaa(ETHEREUM, emitter, 7, 1, abi.encode(t)));
        assertEq(landing.delivered(), 5);
    }

    /// @dev Another user's NTT transfer moved in the reorg, so the same transfer has a new NTT sequence.
    function testReobservedWithOtherNttSequenceRefused() public {
        receiver.setAuthorizedEmitter(ETHEREUM, emitter);
        receiver.completeTransfer(_vaa(ETHEREUM, emitter, 7, 1, _payload(1e6, 1)));

        vm.expectRevert("VAA already processed");
        receiver.completeTransfer(_vaa(ETHEREUM, emitter, 7, 2, _payload(1e6, 2)));
        assertEq(landing.delivered(), 1);
    }

    function testEqualTransfersAtOtherSequencesDeliver() public {
        receiver.setAuthorizedEmitter(ETHEREUM, emitter);
        receiver.completeTransfer(_vaa(ETHEREUM, emitter, 7, 1, _payload(1e6, 1)));
        receiver.completeTransfer(_vaa(ETHEREUM, emitter, 8, 1, _payload(1e6, 2)));
        assertEq(landing.delivered(), 2);
    }

    function testHashKeyedMessageStillRefused() public {
        receiver.setAuthorizedEmitter(ETHEREUM, emitter);
        bytes memory vaa = _vaa(ETHEREUM, emitter, 7, 1, _payload(1e6));
        stdstore.target(address(receiver)).sig("processedVaas(bytes32)").with_key(keccak256(vaa)).checked_write(true);

        vm.expectRevert(abi.encodeWithSelector(IBasejumpReceiver.MessageAlreadyProcessed.selector, uint64(7)));
        receiver.completeTransfer(vaa);
        assertEq(landing.delivered(), 0);
    }
}
