// SPDX-License-Identifier: MIT
pragma solidity ^0.8.22;

import {Test} from "forge-std/Test.sol";
import {ERC1967Proxy} from "@openzeppelin/contracts/proxy/ERC1967/ERC1967Proxy.sol";
import {Initializable} from "@openzeppelin/contracts/proxy/utils/Initializable.sol";
import {UUPSUpgradeable} from "@openzeppelin/contracts/proxy/utils/UUPSUpgradeable.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

import {BasejumpLanding} from "../../src/basejump/BasejumpLanding.sol";
import {IBasejumpLanding} from "../../src/basejump/interfaces/IBasejumpLanding.sol";

import {MockERC20} from "../mocks/MockERC20.sol";

/// @dev The single-queue landing's storage and queue, as deployed before lanes.
contract BasejumpLandingSingleQueue is Initializable, UUPSUpgradeable {
    struct PendingTransfer {
        address sourceAsset;
        uint256 amount;
        bytes32 recipient;
    }

    address public owner;
    mapping(address => bool) public authorizedBridges;
    mapping(address => address) public destAssetFor;
    uint256 public pendingHead;
    uint256 public pendingTail;
    mapping(uint256 => PendingTransfer) public pendingTransfers;

    constructor() {
        _disableInitializers();
    }

    function initialize() public initializer {
        owner = msg.sender;
    }

    function transfer(address sourceAsset, uint256 amount, bytes32 recipient, bytes memory) external {
        require(authorizedBridges[msg.sender]);
        address destAsset = destAssetFor[sourceAsset];
        if (IERC20(destAsset).balanceOf(address(this)) < amount) {
            pendingTransfers[pendingTail++] = PendingTransfer({sourceAsset: sourceAsset, amount: amount, recipient: recipient});
        }
    }

    function fulfillPending() external {
        require(pendingHead < pendingTail);
        delete pendingTransfers[pendingHead++];
    }

    function setAuthorizedBridge(address bridge, bool enabled) external {
        authorizedBridges[bridge] = enabled;
    }

    function setDestAsset(address sourceAsset, address destAsset) external {
        destAssetFor[sourceAsset] = destAsset;
    }

    function _authorizeUpgrade(address) internal view override {
        require(msg.sender == owner);
    }
}

contract BasejumpLandingUpgradeTest is Test {
    address constant DISPATCH_PRECOMPILE = 0x0000000000000000000000000000000000000401;

    BasejumpLandingSingleQueue internal old;
    MockERC20 internal usdc;
    address internal sourceUsdc = makeAddr("sourceUsdc");
    address internal bridge = makeAddr("bridge");
    bytes32 internal recipient = bytes32(uint256(0xB0B));

    function setUp() public {
        usdc = new MockERC20();
        old = BasejumpLandingSingleQueue(
            address(
                new ERC1967Proxy(
                    address(new BasejumpLandingSingleQueue()),
                    abi.encodeCall(BasejumpLandingSingleQueue.initialize, ())
                )
            )
        );
        old.setAuthorizedBridge(bridge, true);
        old.setDestAsset(sourceUsdc, address(usdc));

        vm.startPrank(bridge);
        old.transfer(sourceUsdc, 1e6, recipient, "");
        old.transfer(sourceUsdc, 2e6, recipient, "");
        vm.stopPrank();

        vm.mockCall(DISPATCH_PRECOMPILE, bytes(""), bytes(""));
    }

    function _upgrade() internal returns (BasejumpLanding landing) {
        old.upgradeToAndCall(address(new BasejumpLanding()), abi.encodeCall(BasejumpLanding.initializeLanes, ()));
        landing = BasejumpLanding(address(old));
    }

    function testUpgradeKeepsSlotsZeroToFive() public {
        old.fulfillPending();
        old.fulfillPending();

        bytes32[6] memory before;
        for (uint256 i; i < 6; i++) before[i] = vm.load(address(old), bytes32(i));
        assertEq(uint256(before[3]), 2);
        assertEq(uint256(before[4]), 2);

        BasejumpLanding landing = _upgrade();

        for (uint256 i; i < 6; i++) assertEq(vm.load(address(landing), bytes32(i)), before[i]);
        assertEq(landing.owner(), address(this));
        assertTrue(landing.authorizedBridges(bridge));
        assertEq(landing.destAssetFor(sourceUsdc), address(usdc));
        (uint64 head, uint64 tail) = landing.lanes(address(usdc));
        assertEq(head, 0);
        assertEq(tail, 0);

        usdc.mint(address(landing), 5e6);
        vm.expectEmit(true, true, true, true);
        emit IBasejumpLanding.TransferExecuted(sourceUsdc, address(usdc), recipient, 5e6);
        vm.prank(bridge);
        landing.transfer(sourceUsdc, 5e6, recipient, "");
    }

    function testUpgradeRefusesNonEmptyQueue() public {
        old.fulfillPending();

        address impl = address(new BasejumpLanding());
        vm.expectRevert(IBasejumpLanding.QueueNotEmpty.selector);
        old.upgradeToAndCall(impl, abi.encodeCall(BasejumpLanding.initializeLanes, ()));
    }

    function testInitializeLanesRunsOnce() public {
        old.fulfillPending();
        old.fulfillPending();
        BasejumpLanding landing = _upgrade();

        vm.expectRevert(Initializable.InvalidInitialization.selector);
        landing.initializeLanes();
    }
}
