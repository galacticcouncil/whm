// SPDX-License-Identifier: MIT
pragma solidity ^0.8.22;

import {Test} from "forge-std/Test.sol";
import {ERC1967Proxy} from "@openzeppelin/contracts/proxy/ERC1967/ERC1967Proxy.sol";

import {MessageReceiver} from "../../src/MessageReceiver.sol";
import {BasejumpReceiver} from "../../src/basejump/BasejumpReceiver.sol";
import {IBasejumpPayload} from "../../src/basejump/interfaces/IBasejumpPayload.sol";
import {IBasejumpReceiver} from "../../src/basejump/interfaces/IBasejumpReceiver.sol";

import {MockWormhole} from "../mocks/MockWormhole.sol";
import {BasejumpReceiverV1} from "./BasejumpReceiverV1.sol";
import {RecordingLanding} from "./BasejumpReceiverTest.sol";

/// @notice Upgrading a live receiver (the code at whm 5cfe0b8) to the pinned one, the way the TC
///         does it: `upgradeToAndCall(impl, setSourceEmitter(chain, emitter))`, one call.
contract BasejumpReceiverUpgradeTest is Test, MockWormhole {
    uint16 constant ETHEREUM = 2;
    bytes32 constant EMITTER = bytes32(uint256(0xE417));
    address constant ASSET = address(0xA55E7);
    bytes32 constant ALICE = bytes32(uint256(0xA11CE));

    address proxy;
    RecordingLanding landing;
    bytes delivered;

    function _payload(uint256 amount, uint64 nttSeq) internal pure returns (bytes memory) {
        return abi.encode(
            IBasejumpPayload.TransferPayload({
                sourceAsset: ASSET, amount: amount, recipient: ALICE, transferSequence: nttSeq, data: ""
            })
        );
    }

    function _vaa(bytes memory payload, uint64 sequence, uint192 envelope) internal pure returns (bytes memory) {
        return abi.encode(ETHEREUM, EMITTER, payload, (uint256(envelope) << 64) | sequence);
    }

    function setUp() public {
        proxy = address(
            new ERC1967Proxy(
                address(new BasejumpReceiverV1()), abi.encodeCall(MessageReceiver.initialize, (address(this)))
            )
        );
        landing = new RecordingLanding();
        BasejumpReceiverV1 v1 = BasejumpReceiverV1(proxy);
        v1.setAuthorizedEmitter(ETHEREUM, EMITTER);
        v1.setLanding(bytes32(uint256(uint160(address(landing)))));

        // One message delivered under the old code.
        delivered = _vaa(_payload(5e6, 1), 1, 0);
        v1.completeTransfer(delivered);
        assertEq(landing.count(), 1);
    }

    function _upgradeAndBind() internal returns (BasejumpReceiver r) {
        BasejumpReceiver impl = new BasejumpReceiver();
        BasejumpReceiver(proxy)
            .upgradeToAndCall(address(impl), abi.encodeCall(BasejumpReceiver.setSourceEmitter, (ETHEREUM, EMITTER)));
        r = BasejumpReceiver(proxy);
    }

    function testUpgradePreservesStateAndBindsInOneCall() public {
        bytes32[5] memory before;
        for (uint256 i = 0; i < 5; i++) {
            before[i] = vm.load(proxy, bytes32(i));
        }
        for (uint256 i = 5; i < 8; i++) {
            assertEq(vm.load(proxy, bytes32(i)), bytes32(0), "new slots must be empty on a live proxy");
        }

        vm.expectEmit(true, false, false, true, proxy);
        emit IBasejumpReceiver.SourceEmitterSet(ETHEREUM, EMITTER);
        BasejumpReceiver r = _upgradeAndBind();

        for (uint256 i = 0; i < 5; i++) {
            assertEq(vm.load(proxy, bytes32(i)), before[i], "slots 0-4 must not move");
        }
        assertEq(r.owner(), address(this));
        assertEq(address(r.wormhole()), address(this));
        assertEq(r.landing(), bytes32(uint256(uint160(address(landing)))));
        assertEq(r.authorizedEmitters(ETHEREUM), EMITTER);
        assertEq(r.sourceChain(), ETHEREUM);
        assertEq(r.sourceEmitter(), EMITTER);
        assertTrue(r.processedVaas(keccak256(delivered)), "pre-upgrade hash record kept");

        // The pre-upgrade message is still refused by its hash; a new one lands.
        vm.expectRevert("VAA already processed");
        r.completeTransfer(delivered);
        r.completeTransfer(_vaa(_payload(6e6, 2), 2, 0));
        assertEq(landing.count(), 2);
    }

    function testUpgradeWithoutBindLeavesReceiverDark() public {
        BasejumpReceiver impl = new BasejumpReceiver();
        BasejumpReceiver(proxy).upgradeToAndCall(address(impl), "");
        BasejumpReceiver r = BasejumpReceiver(proxy);

        // The inherited mapping still names the emitter, but nothing is accepted until the bind.
        vm.expectRevert(IBasejumpReceiver.SourceEmitterNotSet.selector);
        r.completeTransfer(_vaa(_payload(6e6, 2), 2, 0));

        r.setSourceEmitter(ETHEREUM, EMITTER);
        r.completeTransfer(_vaa(_payload(6e6, 2), 2, 0));
        assertEq(landing.count(), 2);
    }

    function testOnlyOwnerUpgrades() public {
        BasejumpReceiver impl = new BasejumpReceiver();
        vm.prank(makeAddr("stranger"));
        vm.expectRevert(MessageReceiver.NotOwner.selector);
        BasejumpReceiver(proxy)
            .upgradeToAndCall(address(impl), abi.encodeCall(BasejumpReceiver.setSourceEmitter, (ETHEREUM, EMITTER)));
    }
}
