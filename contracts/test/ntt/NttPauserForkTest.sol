// SPDX-License-Identifier: MIT
pragma solidity ^0.8.22;

import {Test} from "forge-std/Test.sol";
import {ERC1967Proxy} from "@openzeppelin/contracts/proxy/ERC1967/ERC1967Proxy.sol";

import {NttPauser} from "../../src/ntt/NttPauser.sol";
import {INttManager} from "../../src/ntt/interfaces/INttManager.sol";

/// @dev The deployed managers' owner and inbound surface, beyond what `INttManager` declares.
interface ILiveNttManager {
    struct NttManagerMessage {
        bytes32 id;
        bytes32 sender;
        bytes payload;
    }

    function owner() external view returns (address);

    function pauser() external view returns (address);

    function isPaused() external view returns (bool);

    function unpause() external;

    function transferPauserCapability(address newPauser) external;

    function getTransceivers() external view returns (address[] memory);

    function attestationReceived(
        uint16 sourceChainId,
        bytes32 sourceNttManagerAddress,
        NttManagerMessage memory payload
    ) external;
}

/// @title NttPauser against every live Hydration NTT manager
/// @notice The unit suite runs against a mock of NTT's pause surface. This one hands the real
///         managers' pauser role to a fresh NttPauser exactly as the setup motion will, then checks
///         that one member call stops outbound and inbound on all of them and that only the owner
///         resumes.
/// @dev `prevrandao` is unset in Hydration's EVM headers, so it is stamped after the fork.
contract NttPauserForkTest is Test {
    address internal constant EMERGENCY_ADMIN = 0xAA7e0000000000000000000000000000000AA7E1;

    /// @dev Hydration managers per token `deployment.json`; `pause.ts` and the probe carry the same list.
    address internal constant DAI = 0xcFd576F88C90844AEBF45378Fd09931281D8b14d;
    address internal constant EURC = 0x8dd1286A29dF5a2785FB638d6fB1598144Cfbc4C;
    address internal constant HDX = 0x16Ac5B8d9078ed4cf5A522F907fd9dDb6C8841f1; // locking
    address internal constant HOLLAR = 0x4188f147eec68921C1ee2d72898a263722a76844; // locking
    address internal constant HYPE = 0x76FA328577Ee8A0E1872eD182c1bcd0A2dB47750;
    address internal constant JITOSOL = 0xcE73C15B9ED02413066DE5B904A36F8e8f9B5331;
    address internal constant NEAR = 0x374E5239a2342Be6Bf31B410EC03984D03A8b7dE;
    address internal constant PRIME = 0xFCaF4aA069C565d25539028970703F01e47D3E0B;
    address internal constant SOL = 0x9e200C0f28D92D296b201D96C8269d3CAFFfA9FF;
    address internal constant SPY = 0x4382cC762FdbB90d756FF5F2f099a76281f1A2aF;
    address internal constant SUI = 0x978443f00cAB6b09445140321EC73a221ebFF5F8;
    address internal constant SUSDS = 0x1973E7044d9A7C7bB2d6ea1693A296a9e4B7E448;
    address internal constant USDC = 0xEcEab64542A875C4472671D9Ed1E690cdD4e28fC;
    address internal constant USDT = 0x5E6C488103b47F804824AE15861638af4C436795;
    address internal constant WBTC = 0x6BFca089916c045b0Ca4A09B655aF9F926189993;
    address internal constant WETH = 0xB5cEf790D52A57fa619eD96eDd64c5328F3DCFb7; // NttManagerWithPayload
    address internal constant ZEC = 0xe20cED5f5798cD4FeBc7aE182309b9f51345e0cC;

    uint16 internal constant ETHEREUM_WORMHOLE_CHAIN = 2;

    NttPauser internal pauser;
    address[] internal managerList;
    address internal member = makeAddr("member");

    bool internal forked;

    modifier onFork() {
        if (!forked) {
            vm.skip(true);
        }
        _;
    }

    function setUp() public {
        // `rpcUrl` is resolved before the call it feeds, so its revert has to be caught separately
        // or an unset RPC_HYDRATION fails setUp instead of skipping the suite.
        try vm.rpcUrl("hydration") returns (string memory url) {
            try vm.createSelectFork(url) {
                forked = true;
            } catch {
                return;
            }
        } catch {
            return;
        }
        vm.prevrandao(bytes32(uint256(1)));

        managerList =
            [DAI, EURC, HDX, HOLLAR, HYPE, JITOSOL, NEAR, PRIME, SOL, SPY, SUI, SUSDS, USDC, USDT, WBTC, WETH, ZEC];
        address[] memory members = new address[](1);
        members[0] = member;

        pauser = NttPauser(
            address(
                new ERC1967Proxy(
                    address(new NttPauser()), abi.encodeCall(NttPauser.initialize, (EMERGENCY_ADMIN, members))
                )
            )
        );
    }

    /// @dev The design's premise: every manager is owned by EmergencyAdmin, so a TC motion can hand
    ///      over the pauser role and unpause.
    function test_everyManagerOwnedByEmergencyAdmin() public onFork {
        for (uint256 i; i < managerList.length; ++i) {
            assertEq(ILiveNttManager(managerList[i]).owner(), EMERGENCY_ADMIN, vm.toString(managerList[i]));
        }
    }

    function test_memberPausesEveryLiveManager() public onFork {
        uint256 alreadyPaused = _handOverPauserRole();

        vm.prank(member);
        (uint256 paused, uint256 skipped, uint256 failed) = pauser.pause(managerList);

        assertEq(failed, 0, "failed");
        assertEq(skipped, alreadyPaused, "skipped");
        assertEq(paused + skipped, managerList.length, "covered");
        for (uint256 i; i < managerList.length; ++i) {
            assertTrue(ILiveNttManager(managerList[i]).isPaused(), vm.toString(managerList[i]));
        }
    }

    /// @dev Outbound stops on a burning leg and on a locking leg where Hydration is the hub.
    function test_pausedManagersRejectOutbound() public onFork {
        _handOverPauserRole();
        vm.prank(member);
        pauser.pause(managerList);

        address[2] memory routes = [WETH, HDX];
        for (uint256 i; i < routes.length; ++i) {
            vm.expectRevert(INttManager.RequireContractIsNotPaused.selector);
            INttManager(routes[i]).transfer(1, ETHEREUM_WORMHOLE_CHAIN, bytes32(uint256(uint160(member))));
        }
    }

    /// @dev Inbound delivery from the manager's own transceiver reverts; the transceiver marks the
    ///      VAA consumed in the same call, so the message stays redeemable after unpause.
    function test_pausedManagersRejectInbound() public onFork {
        _handOverPauserRole();
        vm.prank(member);
        pauser.pause(managerList);

        address[2] memory routes = [USDC, HOLLAR];
        for (uint256 i; i < routes.length; ++i) {
            address transceiver = ILiveNttManager(routes[i]).getTransceivers()[0];
            vm.prank(transceiver);
            vm.expectRevert(INttManager.RequireContractIsNotPaused.selector);
            ILiveNttManager(routes[i])
                .attestationReceived(
                    ETHEREUM_WORMHOLE_CHAIN, bytes32(0), ILiveNttManager.NttManagerMessage(bytes32(0), bytes32(0), "")
                );
        }
    }

    function test_onlyOwnerResumes() public onFork {
        _handOverPauserRole();
        vm.prank(member);
        pauser.pause(managerList);

        ILiveNttManager manager = ILiveNttManager(USDT);

        vm.prank(address(pauser));
        vm.expectRevert();
        manager.unpause();

        vm.prank(member);
        vm.expectRevert();
        manager.unpause();

        vm.prank(EMERGENCY_ADMIN);
        manager.unpause();
        assertFalse(manager.isPaused());
        assertEq(manager.pauser(), address(pauser), "role stays with the pauser after resume");
    }

    /// @dev Mirrors the setup motion: EmergencyAdmin calls `transferPauserCapability` on each manager.
    /// @return alreadyPaused Managers paused on mainnet at the fork block.
    function _handOverPauserRole() internal returns (uint256 alreadyPaused) {
        for (uint256 i; i < managerList.length; ++i) {
            ILiveNttManager manager = ILiveNttManager(managerList[i]);
            vm.prank(EMERGENCY_ADMIN);
            manager.transferPauserCapability(address(pauser));
            assertEq(manager.pauser(), address(pauser));
            if (manager.isPaused()) ++alreadyPaused;
        }
    }
}
