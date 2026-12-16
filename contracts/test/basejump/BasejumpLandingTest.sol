// SPDX-License-Identifier: MIT
pragma solidity ^0.8.22;

import {Test} from "forge-std/Test.sol";
import {ERC1967Proxy} from "@openzeppelin/contracts/proxy/ERC1967/ERC1967Proxy.sol";

import {BasejumpLanding} from "../../src/basejump/BasejumpLanding.sol";
import {IBasejumpLanding} from "../../src/basejump/interfaces/IBasejumpLanding.sol";

/// @dev Minimal ERC20 with mint
contract MockERC20 {
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;

    function mint(address to, uint256 amount) external {
        balanceOf[to] += amount;
    }

    function approve(address spender, uint256 amount) external returns (bool) {
        allowance[msg.sender][spender] = amount;
        return true;
    }

    function transfer(address to, uint256 amount) external returns (bool) {
        require(balanceOf[msg.sender] >= amount, "insufficient balance");
        balanceOf[msg.sender] -= amount;
        balanceOf[to] += amount;
        return true;
    }

    function transferFrom(address from, address to, uint256 amount) external returns (bool) {
        require(balanceOf[from] >= amount, "insufficient balance");
        balanceOf[from] -= amount;
        balanceOf[to] += amount;
        return true;
    }
}

contract BasejumpLandingTest is Test {
    BasejumpLanding public basejumpLanding;
    MockERC20 public usdc;
    MockERC20 public sourceUsdc;
    MockERC20 public eurc;
    MockERC20 public sourceEurc;

    address public bridge = makeAddr("bridge");
    address public recipientAddr = makeAddr("recipient");
    bytes32 public recipient;
    address public stranger = makeAddr("stranger");

    // Dispatch precompile address
    address constant DISPATCH_PRECOMPILE = 0x0000000000000000000000000000000000000401;

    uint256 constant POOL_AMOUNT = 100_000e6;

    function setUp() public {
        usdc = new MockERC20();
        sourceUsdc = new MockERC20();
        eurc = new MockERC20();
        sourceEurc = new MockERC20();

        // Convert address to bytes32 (right-padded, so we put address in low bits)
        recipient = bytes32(uint256(uint160(recipientAddr)));

        BasejumpLanding impl = new BasejumpLanding();
        ERC1967Proxy proxy = new ERC1967Proxy(
            address(impl),
            abi.encodeCall(BasejumpLanding.initialize, ())
        );
        basejumpLanding = BasejumpLanding(address(proxy));

        basejumpLanding.setAuthorizedBridge(bridge, true);
        basejumpLanding.setDestAsset(address(sourceUsdc), address(usdc));
        basejumpLanding.setDestAsset(address(sourceEurc), address(eurc));

        usdc.mint(address(basejumpLanding), POOL_AMOUNT);

        // Mock the dispatch precompile to succeed (empty return = success)
        vm.mockCall(DISPATCH_PRECOMPILE, bytes(""), bytes(""));
    }

    // ─── Deployment ──────────────────────────────────────────────

    function testDeployment() public view {
        assertEq(basejumpLanding.owner(), address(this));
        assertEq(basejumpLanding.authorizedBridges(bridge), true);
        assertEq(basejumpLanding.DISPATCH(), DISPATCH_PRECOMPILE);
        assertEq(basejumpLanding.CURRENCIES_PALLET_INDEX(), 79);
        assertEq(basejumpLanding.CURRENCIES_TRANSFER_INDEX(), 0);
    }

    function testCannotReinitialize() public {
        vm.expectRevert();
        basejumpLanding.initialize();
    }

    // ─── Transfer ──────────────────────────────────────────────

    function testTransfer() public {
        uint256 amount = 1_000e6;

        vm.prank(bridge);
        basejumpLanding.transfer(address(sourceUsdc), amount, recipient, "");

        // Pool balance reduced (used for balance check)
        assertEq(usdc.balanceOf(address(basejumpLanding)), POOL_AMOUNT);
    }

    function testTransferEmitsEvent() public {
        uint256 amount = 1_000e6;

        vm.expectEmit(true, true, true, true);
        emit IBasejumpLanding.TransferExecuted(address(sourceUsdc), address(usdc), recipient, amount);

        vm.prank(bridge);
        basejumpLanding.transfer(address(sourceUsdc), amount, recipient, "");
    }

    function testTransferCallsDispatch() public {
        uint256 amount = 1_000e6;

        // Expect a call to dispatch precompile (any calldata)
        vm.expectCall(DISPATCH_PRECOMPILE, bytes(""));

        vm.prank(bridge);
        basejumpLanding.transfer(address(sourceUsdc), amount, recipient, "");
    }

    function testTransferRevertsUnauthorized() public {
        vm.prank(stranger);
        vm.expectRevert(IBasejumpLanding.NotAuthorizedBridge.selector);
        basejumpLanding.transfer(address(sourceUsdc), 1_000e6, recipient, "");
    }

    function testTransferRevertsAssetNotConfigured() public {
        address unconfiguredSource = makeAddr("unconfiguredSource");

        vm.prank(bridge);
        vm.expectRevert(abi.encodeWithSelector(IBasejumpLanding.AssetNotConfigured.selector, unconfiguredSource));
        basejumpLanding.transfer(unconfiguredSource, 1_000e6, recipient, "");
    }

    function testTransferRevertsOnDispatchFailure() public {
        // Clear the mock and make dispatch revert
        vm.mockCallRevert(DISPATCH_PRECOMPILE, bytes(""), bytes("dispatch failed"));

        vm.prank(bridge);
        vm.expectRevert(IBasejumpLanding.DispatchFailed.selector);
        basejumpLanding.transfer(address(sourceUsdc), 1_000e6, recipient, "");
    }

    function testTransferQueuesWhenInsufficientBalance() public {
        uint256 overAmount = POOL_AMOUNT + 1e6;

        vm.expectEmit(true, true, true, true);
        emit IBasejumpLanding.TransferQueued(0, address(sourceUsdc), address(usdc), recipient, overAmount);

        vm.prank(bridge);
        basejumpLanding.transfer(address(sourceUsdc), overAmount, recipient, "");

        assertEq(usdc.balanceOf(address(basejumpLanding)), POOL_AMOUNT);
        (address srcAsset, uint128 amount, bytes32 rec) = basejumpLanding.payouts(address(usdc), 0);
        assertEq(srcAsset, address(sourceUsdc));
        assertEq(amount, overAmount);
        assertEq(rec, recipient);
        (uint64 head, uint64 tail) = basejumpLanding.lanes(address(usdc));
        assertEq(head, 0);
        assertEq(tail, 1);
    }

    function testTransferRevertsAmountTooLarge() public {
        uint256 amount = uint256(type(uint128).max) + 1;

        vm.prank(bridge);
        vm.expectRevert(abi.encodeWithSelector(IBasejumpLanding.AmountTooLarge.selector, amount));
        basejumpLanding.transfer(address(sourceUsdc), amount, recipient, "");
    }

    // ─── Lanes ────────────────────────────────────────────────────

    function _queue(MockERC20 source, uint256 amount) internal {
        vm.prank(bridge);
        basejumpLanding.transfer(address(source), amount, recipient, "");
    }

    function testFulfillPending() public {
        uint256 overAmount = POOL_AMOUNT + 1e6;
        _queue(sourceUsdc, overAmount);
        usdc.mint(address(basejumpLanding), 10e6);

        vm.expectCall(DISPATCH_PRECOMPILE, bytes(""));
        vm.expectEmit(true, true, true, true);
        emit IBasejumpLanding.PendingTransferFulfilled(0, address(sourceUsdc), address(usdc), recipient, overAmount);
        basejumpLanding.fulfillPending(address(usdc));

        (address srcAsset,,) = basejumpLanding.payouts(address(usdc), 0);
        assertEq(srcAsset, address(0));
        (uint64 head, uint64 tail) = basejumpLanding.lanes(address(usdc));
        assertEq(head, 1);
        assertEq(tail, 1);
    }

    function testFulfillPendingRevertsNoPending() public {
        vm.expectRevert(IBasejumpLanding.NoPendingTransfers.selector);
        basejumpLanding.fulfillPending(address(usdc));
    }

    function testFulfillPendingRevertsInsufficientBalance() public {
        _queue(sourceUsdc, POOL_AMOUNT + 1e6);

        vm.expectRevert(IBasejumpLanding.InsufficientBalance.selector);
        basejumpLanding.fulfillPending(address(usdc));

        (uint64 head,) = basejumpLanding.lanes(address(usdc));
        assertEq(head, 0);
    }

    function testFulfillPendingDispatchFailureKeepsHead() public {
        _queue(sourceUsdc, POOL_AMOUNT + 1e6);
        usdc.mint(address(basejumpLanding), 10e6);

        vm.mockCallRevert(DISPATCH_PRECOMPILE, bytes(""), bytes("dispatch failed"));
        vm.expectRevert(IBasejumpLanding.DispatchFailed.selector);
        basejumpLanding.fulfillPending(address(usdc));

        vm.mockCall(DISPATCH_PRECOMPILE, bytes(""), bytes(""));
        basejumpLanding.fulfillPending(address(usdc));
        (uint64 head,) = basejumpLanding.lanes(address(usdc));
        assertEq(head, 1);
    }

    function testFulfillPendingCannotDoubleFulfill() public {
        _queue(sourceUsdc, POOL_AMOUNT + 1e6);
        usdc.mint(address(basejumpLanding), 10e6);
        basejumpLanding.fulfillPending(address(usdc));

        vm.expectRevert(IBasejumpLanding.NoPendingTransfers.selector);
        basejumpLanding.fulfillPending(address(usdc));
    }

    function testLaneOrderPerAsset() public {
        _queue(sourceUsdc, POOL_AMOUNT + 1);
        _queue(sourceUsdc, POOL_AMOUNT + 5_000e6);
        _queue(sourceUsdc, POOL_AMOUNT + 3_000e6);

        usdc.mint(address(basejumpLanding), POOL_AMOUNT * 3 + 10_000e6);

        vm.expectEmit(true, true, true, true);
        emit IBasejumpLanding.PendingTransferFulfilled(0, address(sourceUsdc), address(usdc), recipient, POOL_AMOUNT + 1);
        basejumpLanding.fulfillPending(address(usdc));
        vm.expectEmit(true, true, true, true);
        emit IBasejumpLanding.PendingTransferFulfilled(
            1, address(sourceUsdc), address(usdc), recipient, POOL_AMOUNT + 5_000e6
        );
        basejumpLanding.fulfillPending(address(usdc));
        vm.expectEmit(true, true, true, true);
        emit IBasejumpLanding.PendingTransferFulfilled(
            2, address(sourceUsdc), address(usdc), recipient, POOL_AMOUNT + 3_000e6
        );
        basejumpLanding.fulfillPending(address(usdc));

        (uint64 head, uint64 tail) = basejumpLanding.lanes(address(usdc));
        assertEq(head, 3);
        assertEq(tail, 3);
    }

    /// @notice A payout behind a queued one of the same asset queues even when the pool covers it.
    function testLaneHeldPayoutQueuesWhenFunded() public {
        _queue(sourceUsdc, POOL_AMOUNT + 1e6);

        vm.expectEmit(true, true, true, true);
        emit IBasejumpLanding.TransferQueued(1, address(sourceUsdc), address(usdc), recipient, 1_000e6);
        _queue(sourceUsdc, 1_000e6);
    }

    function testUnfundedLaneDoesNotBlockAnother() public {
        _queue(sourceEurc, 1_000e6);
        (, uint64 eurcTail) = basejumpLanding.lanes(address(eurc));
        assertEq(eurcTail, 1);

        vm.expectEmit(true, true, true, true);
        emit IBasejumpLanding.TransferExecuted(address(sourceUsdc), address(usdc), recipient, 1_000e6);
        _queue(sourceUsdc, 1_000e6);

        _queue(sourceUsdc, POOL_AMOUNT + 1e6);
        usdc.mint(address(basejumpLanding), 10e6);
        vm.expectEmit(true, true, true, true);
        emit IBasejumpLanding.PendingTransferFulfilled(0, address(sourceUsdc), address(usdc), recipient, POOL_AMOUNT + 1e6);
        basejumpLanding.fulfillPending(address(usdc));

        vm.expectRevert(IBasejumpLanding.InsufficientBalance.selector);
        basejumpLanding.fulfillPending(address(eurc));
    }

    function testLaneIdsArePerAsset() public {
        _queue(sourceEurc, 1_000e6);

        vm.expectEmit(true, true, true, true);
        emit IBasejumpLanding.TransferQueued(0, address(sourceUsdc), address(usdc), recipient, POOL_AMOUNT + 1);
        _queue(sourceUsdc, POOL_AMOUNT + 1);
    }

    function testUnmappedSourceStillPaysFromItsLane() public {
        _queue(sourceUsdc, POOL_AMOUNT + 1e6);
        basejumpLanding.setDestAsset(address(sourceUsdc), address(0));
        usdc.mint(address(basejumpLanding), 10e6);

        vm.expectEmit(true, true, true, true);
        emit IBasejumpLanding.PendingTransferFulfilled(0, address(sourceUsdc), address(usdc), recipient, POOL_AMOUNT + 1e6);
        basejumpLanding.fulfillPending(address(usdc));
    }

    function testRemoveHead() public {
        _queue(sourceUsdc, POOL_AMOUNT + 1e6);
        _queue(sourceUsdc, POOL_AMOUNT + 2e6);

        vm.expectEmit(true, true, true, true);
        emit IBasejumpLanding.PendingTransferRemoved(0, address(sourceUsdc), address(usdc), recipient, POOL_AMOUNT + 1e6);
        basejumpLanding.removeHead(address(usdc));

        (uint64 head, uint64 tail) = basejumpLanding.lanes(address(usdc));
        assertEq(head, 1);
        assertEq(tail, 2);
        (address srcAsset,,) = basejumpLanding.payouts(address(usdc), 0);
        assertEq(srcAsset, address(0));
        assertEq(usdc.balanceOf(address(basejumpLanding)), POOL_AMOUNT);
    }

    function testRemoveHeadRevertsUnauthorized() public {
        _queue(sourceUsdc, POOL_AMOUNT + 1e6);

        vm.prank(stranger);
        vm.expectRevert(IBasejumpLanding.NotOwner.selector);
        basejumpLanding.removeHead(address(usdc));
    }

    function testRemoveHeadRevertsEmptyLane() public {
        vm.expectRevert(IBasejumpLanding.NoPendingTransfers.selector);
        basejumpLanding.removeHead(address(usdc));
    }

    // ─── Admin ───────────────────────────────────────────────────

    function testWithdraw() public {
        address dest = makeAddr("dest");
        basejumpLanding.withdraw(address(usdc), 50_000e6, dest);
        assertEq(usdc.balanceOf(dest), 50_000e6);
    }

    function testWithdrawEmitsEvent() public {
        address dest = makeAddr("dest");

        vm.expectEmit(true, true, false, true);
        emit IBasejumpLanding.Withdrawn(address(usdc), 50_000e6, dest);

        basejumpLanding.withdraw(address(usdc), 50_000e6, dest);
    }

    function testWithdrawRevertsUnauthorized() public {
        vm.prank(stranger);
        vm.expectRevert(IBasejumpLanding.NotOwner.selector);
        basejumpLanding.withdraw(address(usdc), 1, stranger);
    }

    function testSetAuthorizedBridge() public {
        address newBridge = makeAddr("newBridge");
        basejumpLanding.setAuthorizedBridge(newBridge, true);
        assertEq(basejumpLanding.authorizedBridges(newBridge), true);

        basejumpLanding.setAuthorizedBridge(newBridge, false);
        assertEq(basejumpLanding.authorizedBridges(newBridge), false);
    }

    function testSetAuthorizedBridgeRevertsUnauthorized() public {
        vm.prank(stranger);
        vm.expectRevert(IBasejumpLanding.NotOwner.selector);
        basejumpLanding.setAuthorizedBridge(bridge, false);
    }

    function testSetOwner() public {
        address newOwner = makeAddr("newOwner");
        basejumpLanding.setOwner(newOwner);
        assertEq(basejumpLanding.owner(), newOwner);
    }

    function testSetOwnerRevertsUnauthorized() public {
        vm.prank(stranger);
        vm.expectRevert(IBasejumpLanding.NotOwner.selector);
        basejumpLanding.setOwner(stranger);
    }

    // ─── Dest Asset Configuration ────────────────────────────────────

    function testSetDestAsset() public {
        address newSource = makeAddr("newSource");
        address newDest = makeAddr("newDest");

        assertEq(basejumpLanding.destAssetFor(newSource), address(0));

        vm.expectEmit(true, true, false, true);
        emit IBasejumpLanding.DestAssetUpdated(newSource, newDest);

        basejumpLanding.setDestAsset(newSource, newDest);
        assertEq(basejumpLanding.destAssetFor(newSource), newDest);

        // Can clear by setting to address(0)
        basejumpLanding.setDestAsset(newSource, address(0));
        assertEq(basejumpLanding.destAssetFor(newSource), address(0));
    }

    function testSetDestAssetRevertsUnauthorized() public {
        vm.prank(stranger);
        vm.expectRevert(IBasejumpLanding.NotOwner.selector);
        basejumpLanding.setDestAsset(address(sourceUsdc), address(usdc));
    }

    function testTransferAfterDestAssetCleared() public {
        // Clear the dest asset
        basejumpLanding.setDestAsset(address(sourceUsdc), address(0));

        // Transfer should now revert
        vm.prank(bridge);
        vm.expectRevert(abi.encodeWithSelector(IBasejumpLanding.AssetNotConfigured.selector, address(sourceUsdc)));
        basejumpLanding.transfer(address(sourceUsdc), 1_000e6, recipient, "");
    }

    // ─── AccountId32 Recipient ────────────────────────────────────

    function testTransferWithAccountId32() public {
        // A typical Polkadot AccountId32 (not a valid EVM address)
        bytes32 polkadotRecipient = bytes32(0x1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef);

        uint256 amount = 1_000e6;

        vm.expectEmit(true, true, true, true);
        emit IBasejumpLanding.TransferExecuted(address(sourceUsdc), address(usdc), polkadotRecipient, amount);

        vm.prank(bridge);
        basejumpLanding.transfer(address(sourceUsdc), amount, polkadotRecipient, "");
    }
}
