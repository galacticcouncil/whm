// SPDX-License-Identifier: MIT
pragma solidity ^0.8.22;

import {Test} from "forge-std/Test.sol";
import {ERC1967Proxy} from "@openzeppelin/contracts/proxy/ERC1967/ERC1967Proxy.sol";
import {ERC1967Utils} from "@openzeppelin/contracts/proxy/ERC1967/ERC1967Utils.sol";
import {Initializable} from "@openzeppelin/contracts/proxy/utils/Initializable.sol";

import {NttPauser} from "../../src/ntt/NttPauser.sol";
import {INttManager} from "../../src/ntt/interfaces/INttManager.sol";
import {INttPauser} from "../../src/ntt/interfaces/INttPauser.sol";
import {MockPausableNttManager} from "../mocks/MockPausableNttManager.sol";

contract NttPauserTest is Test {
    uint256 internal constant MANAGER_COUNT = 4;

    address internal owner = makeAddr("emergencyAdmin");
    address internal alice = makeAddr("alice");
    address internal bob = makeAddr("bob");
    address internal stranger = makeAddr("stranger");

    NttPauser internal pauser;
    MockPausableNttManager[] internal mocks;

    function setUp() public {
        address predicted = vm.computeCreateAddress(address(this), vm.getNonce(address(this)) + MANAGER_COUNT + 1);
        for (uint256 i; i < MANAGER_COUNT; ++i) {
            mocks.push(new MockPausableNttManager(owner, predicted));
        }

        pauser = _deploy(owner, _pair(alice, bob));
        assertEq(address(pauser), predicted, "pauser address prediction");
    }

    // ─── Initialization ──────────────────────────────────────────

    function test_initialize_setsState() public view {
        assertEq(pauser.owner(), owner);
        assertEq(pauser.members(), _pair(alice, bob));
        assertTrue(pauser.isMember(alice));
        assertTrue(pauser.isMember(bob));
        assertFalse(pauser.isMember(owner));
    }

    function test_storageLocation_matchesErc7201() public pure {
        bytes32 expected =
            keccak256(abi.encode(uint256(keccak256("hydration.storage.NttPauser")) - 1)) & ~bytes32(uint256(0xff));
        assertEq(expected, 0x725e3c58210934c95c5c3164ed8f1b81b5c48e5d1c7bc4ce191b478b79e4ef00);
    }

    function test_initialize_rejectsZeroOwner() public {
        NttPauser impl = new NttPauser();
        vm.expectRevert(INttPauser.ZeroAddress.selector);
        new ERC1967Proxy(address(impl), abi.encodeCall(NttPauser.initialize, (address(0), _one(alice))));
    }

    function test_initialize_rejectsEmptyMembers() public {
        NttPauser impl = new NttPauser();
        vm.expectRevert(INttPauser.EmptyList.selector);
        new ERC1967Proxy(address(impl), abi.encodeCall(NttPauser.initialize, (owner, new address[](0))));
    }

    function test_initialize_onlyOnce() public {
        vm.expectRevert(Initializable.InvalidInitialization.selector);
        pauser.initialize(stranger, _one(stranger));
    }

    function test_implementation_isLocked() public {
        NttPauser impl = new NttPauser();
        vm.expectRevert(Initializable.InvalidInitialization.selector);
        impl.initialize(owner, _one(alice));
    }

    // ─── pause ───────────────────────────────────────────────────

    function test_pause_memberPausesEveryManager() public {
        for (uint256 i; i < MANAGER_COUNT; ++i) {
            vm.expectEmit(address(pauser));
            emit INttPauser.ManagerPaused(address(mocks[i]), alice);
        }
        vm.expectEmit(address(pauser));
        emit INttPauser.Paused(alice, MANAGER_COUNT, 0, 0);

        vm.prank(alice);
        (uint256 paused, uint256 skipped, uint256 failed) = pauser.pause(_managerList());

        assertEq(paused, MANAGER_COUNT);
        assertEq(skipped, 0);
        assertEq(failed, 0);
        _assertAllPaused();
    }

    function test_pause_singleManager() public {
        vm.expectEmit(address(pauser));
        emit INttPauser.ManagerPaused(address(mocks[3]), bob);
        vm.expectEmit(address(pauser));
        emit INttPauser.Paused(bob, 1, 0, 0);

        vm.prank(bob);
        pauser.pause(_one(address(mocks[3])));

        assertTrue(mocks[3].isPaused());
        assertFalse(mocks[0].isPaused());
    }

    function test_pause_ownerMayCall() public {
        vm.prank(owner);
        pauser.pause(_managerList());
        _assertAllPaused();
    }

    function test_pause_nonMemberReverts() public {
        address[] memory list = _managerList();
        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(INttPauser.NotMember.selector, stranger));
        pauser.pause(list);
    }

    function test_pause_emptyListReverts() public {
        vm.prank(alice);
        vm.expectRevert(INttPauser.EmptyList.selector);
        pauser.pause(new address[](0));
    }

    function test_pause_skipsAlreadyPaused() public {
        vm.prank(owner);
        mocks[1].pause();

        vm.expectEmit(address(pauser));
        emit INttPauser.ManagerPaused(address(mocks[0]), alice);
        vm.expectEmit(address(pauser));
        emit INttPauser.AlreadyPaused(address(mocks[1]));

        vm.prank(alice);
        (uint256 paused, uint256 skipped, uint256 failed) = pauser.pause(_managerList());

        assertEq(paused, MANAGER_COUNT - 1);
        assertEq(skipped, 1);
        assertEq(failed, 0);
        _assertAllPaused();
    }

    /// @dev Pausing a manager flips it, so the second copy of a repeated entry is skipped.
    function test_pause_duplicateEntrySkipped() public {
        vm.prank(alice);
        (uint256 paused, uint256 skipped, uint256 failed) = pauser.pause(_pair(address(mocks[0]), address(mocks[0])));

        assertEq(paused, 1);
        assertEq(skipped, 1);
        assertEq(failed, 0);
    }

    /// @dev A manager whose pauser role was never handed over must not block the others.
    function test_pause_continuesPastManagerWithoutRole() public {
        vm.prank(owner);
        mocks[2].transferPauserCapability(owner);

        vm.expectEmit(address(pauser));
        emit INttPauser.PauseFailed(
            address(mocks[2]), abi.encodeWithSelector(MockPausableNttManager.InvalidPauser.selector, address(pauser))
        );

        vm.prank(alice);
        (uint256 paused,, uint256 failed) = pauser.pause(_managerList());

        assertEq(paused, MANAGER_COUNT - 1);
        assertEq(failed, 1);
        assertFalse(mocks[2].isPaused());
        assertTrue(mocks[0].isPaused());
        assertTrue(mocks[3].isPaused());
    }

    function test_pause_continuesPastUnrelatedRevert() public {
        bytes memory reason = abi.encodeWithSignature("Error(string)", "broken");
        mocks[0].setPauseRevertData(reason);

        vm.expectEmit(address(pauser));
        emit INttPauser.PauseFailed(address(mocks[0]), reason);

        vm.prank(bob);
        (uint256 paused,, uint256 failed) = pauser.pause(_managerList());

        assertEq(paused, MANAGER_COUNT - 1);
        assertEq(failed, 1);
        assertFalse(mocks[0].isPaused());
    }

    /// @dev An address without code would revert outside the `catch`; it is reported instead.
    function test_pause_reportsAddressWithoutCode() public {
        address eoa = makeAddr("eoa");
        address[] memory list = _pair(eoa, address(mocks[1]));

        vm.expectEmit(address(pauser));
        emit INttPauser.PauseFailed(eoa, "");

        vm.prank(alice);
        (uint256 paused,, uint256 failed) = pauser.pause(list);
        assertEq(paused, 1);
        assertEq(failed, 1);
        assertTrue(mocks[1].isPaused());
    }

    /// @dev The already-paused selector only counts as skipped when it is the whole revert payload.
    function test_pause_selectorWithTrailingDataIsFailure() public {
        bytes memory reason = abi.encodePacked(INttManager.RequireContractIsNotPaused.selector, uint256(1));
        mocks[0].setPauseRevertData(reason);

        vm.prank(alice);
        (, uint256 skipped, uint256 failed) = pauser.pause(_managerList());

        assertEq(skipped, 0);
        assertEq(failed, 1);
    }

    function test_pause_pausedManagerBlocksGuardedCalls() public {
        vm.prank(alice);
        pauser.pause(_managerList());

        vm.expectRevert(INttManager.RequireContractIsNotPaused.selector);
        mocks[0].guarded();
    }

    function test_pause_secondCallSkipsEverything() public {
        address[] memory list = _managerList();
        vm.startPrank(alice);
        pauser.pause(list);
        (uint256 paused, uint256 skipped, uint256 failed) = pauser.pause(list);
        vm.stopPrank();

        assertEq(paused, 0);
        assertEq(skipped, MANAGER_COUNT);
        assertEq(failed, 0);
    }

    // ─── Roles stay with the manager owner ───────────────────────

    function test_onlyManagerOwnerUnpauses() public {
        vm.prank(alice);
        pauser.pause(_managerList());

        vm.prank(address(pauser));
        vm.expectRevert(
            abi.encodeWithSelector(MockPausableNttManager.OwnableUnauthorizedAccount.selector, address(pauser))
        );
        mocks[0].unpause();

        vm.prank(owner);
        mocks[0].unpause();
        assertFalse(mocks[0].isPaused());
    }

    /// @dev No passthrough exists, so neither a member nor the owner can make the pauser move roles or resume.
    function test_noRolePassthrough() public {
        bytes[3] memory calls = [
            abi.encodeWithSignature("transferPauserCapability(address)", stranger),
            abi.encodeWithSignature("unpause()"),
            abi.encodeWithSignature("execute(address,bytes)", address(mocks[0]), "")
        ];
        for (uint256 i; i < calls.length; ++i) {
            vm.prank(owner);
            (bool ok,) = address(pauser).call(calls[i]);
            assertFalse(ok);
        }

        vm.deal(owner, 1);
        vm.prank(owner);
        (bool sent,) = address(pauser).call{value: 1}("");
        assertFalse(sent, "accepts value");

        for (uint256 i; i < MANAGER_COUNT; ++i) {
            assertEq(mocks[i].pauser(), address(pauser));
        }
    }

    // ─── setMembers ──────────────────────────────────────────────

    function test_setMembers_replacesSet() public {
        address carol = makeAddr("carol");

        vm.expectEmit(address(pauser));
        emit INttPauser.MembersSet(_pair(bob, carol));
        vm.prank(owner);
        pauser.setMembers(_pair(bob, carol));

        assertEq(pauser.members(), _pair(bob, carol));
        assertFalse(pauser.isMember(alice));
        assertTrue(pauser.isMember(bob));
        assertTrue(pauser.isMember(carol));

        address[] memory list = _managerList();
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(INttPauser.NotMember.selector, alice));
        pauser.pause(list);

        vm.prank(carol);
        pauser.pause(list);
        _assertAllPaused();
    }

    function test_setMembers_onlyOwner() public {
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(INttPauser.NotOwner.selector, alice));
        pauser.setMembers(_one(stranger));
    }

    function test_setMembers_rejectsInvalidLists() public {
        vm.startPrank(owner);

        vm.expectRevert(INttPauser.EmptyList.selector);
        pauser.setMembers(new address[](0));

        vm.expectRevert(INttPauser.ZeroAddress.selector);
        pauser.setMembers(_pair(alice, address(0)));

        vm.expectRevert(abi.encodeWithSelector(INttPauser.Duplicate.selector, alice));
        pauser.setMembers(_pair(alice, alice));

        address[] memory tooMany = new address[](pauser.MAX_MEMBERS() + 1);
        for (uint256 i; i < tooMany.length; ++i) {
            // forge-lint: disable-next-line(unsafe-typecast)
            tooMany[i] = address(uint160(i + 1));
        }
        vm.expectRevert(
            abi.encodeWithSelector(INttPauser.TooManyMembers.selector, tooMany.length, pauser.MAX_MEMBERS())
        );
        pauser.setMembers(tooMany);

        vm.stopPrank();
        assertEq(pauser.members(), _pair(alice, bob), "rejected list left state untouched");
    }

    function test_setMembers_acceptsCap() public {
        address[] memory full = new address[](pauser.MAX_MEMBERS());
        for (uint256 i; i < full.length; ++i) {
            // forge-lint: disable-next-line(unsafe-typecast)
            full[i] = address(uint160(i + 1));
        }
        vm.prank(owner);
        pauser.setMembers(full);
        assertEq(pauser.members().length, full.length);
    }

    // ─── Upgrade ─────────────────────────────────────────────────

    function test_upgrade_onlyOwner() public {
        address next = address(new NttPauser());

        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(INttPauser.NotOwner.selector, alice));
        pauser.upgradeToAndCall(next, "");

        vm.prank(owner);
        pauser.upgradeToAndCall(next, "");

        bytes32 implementation = vm.load(address(pauser), ERC1967Utils.IMPLEMENTATION_SLOT);
        assertEq(address(uint160(uint256(implementation))), next);
        assertEq(pauser.owner(), owner, "state survives upgrade");
        assertEq(pauser.members(), _pair(alice, bob));
    }

    // ─── Fuzz ────────────────────────────────────────────────────

    function testFuzz_onlyMembersAndOwnerPause(address[8] memory raw, uint256 n, address caller) public {
        n = bound(n, 1, raw.length);
        address[] memory candidates = new address[](n);
        uint256 count;
        for (uint256 i; i < n; ++i) {
            if (raw[i] == address(0) || _contains(candidates, count, raw[i])) continue;
            candidates[count++] = raw[i];
        }
        vm.assume(count > 0);
        assembly ("memory-safe") {
            mstore(candidates, count)
        }

        vm.prank(owner);
        pauser.setMembers(candidates);

        bool allowed = caller == owner || _contains(candidates, count, caller);
        address[] memory list = _managerList();

        vm.prank(caller);
        if (!allowed) vm.expectRevert(abi.encodeWithSelector(INttPauser.NotMember.selector, caller));
        pauser.pause(list);

        assertEq(mocks[0].isPaused(), allowed);
    }

    // ─── Helpers ─────────────────────────────────────────────────

    function _deploy(address owner_, address[] memory members_) internal returns (NttPauser) {
        NttPauser impl = new NttPauser();
        return
            NttPauser(
                address(new ERC1967Proxy(address(impl), abi.encodeCall(NttPauser.initialize, (owner_, members_))))
            );
    }

    function _assertAllPaused() internal view {
        for (uint256 i; i < MANAGER_COUNT; ++i) {
            assertTrue(mocks[i].isPaused());
        }
    }

    function _managerList() internal view returns (address[] memory list) {
        list = new address[](mocks.length);
        for (uint256 i; i < mocks.length; ++i) {
            list[i] = address(mocks[i]);
        }
    }

    function _contains(address[] memory list, uint256 count, address account) internal pure returns (bool) {
        for (uint256 i; i < count; ++i) {
            if (list[i] == account) return true;
        }
        return false;
    }

    function _one(address a) internal pure returns (address[] memory list) {
        list = new address[](1);
        list[0] = a;
    }

    function _pair(address a, address b) internal pure returns (address[] memory list) {
        list = new address[](2);
        list[0] = a;
        list[1] = b;
    }
}
