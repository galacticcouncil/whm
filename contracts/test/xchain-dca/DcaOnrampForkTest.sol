// SPDX-License-Identifier: MIT
pragma solidity ^0.8.22;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

import {INttManager} from "../../src/ntt/interfaces/INttManager.sol";
import {IDcaAccount} from "../../src/xchain-dca/interfaces/IDcaAccount.sol";

import {DcaOnrampBase} from "./DcaOnrampTest.sol";

/// @dev Mainnet fork: the real USDC → wYLDS → PRIME vaults, minted from a contract caller, and the real
///      WETH hub. The Ethereum PRIME hub is a mock until it is deployed.
///      Run with: forge test --match-contract DcaOnrampForkTest
contract DcaOnrampForkTest is DcaOnrampBase {
    address constant PRIME = 0x19ebb35279A16207Ec4ba82799CC64715065F7F6;
    address constant WYLDS = 0x6aD038cA6C04e885630851278ca0a856Ad9a66Cc;
    address constant USDC = 0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48;
    address constant WETH = 0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2;
    address constant WETH_HUB = 0x283B14B5Dd352e32154Df014EA96834F395E04b6;

    function setUp() public {
        vm.createSelectFork("mainnet");
        _deployOnramp(PRIME, WETH_HUB);
        deal(USDC, user, 10_000_000e6);
    }

    function test_fork_readsVaultChain() public view {
        assertEq(address(onramp.wylds()), WYLDS);
        assertEq(address(onramp.usdc()), USDC);
        assertEq(address(onramp.weth()), WETH);
    }

    function test_fork_gasDropOverTheWethHub() public {
        IDcaAccount.DcaParams memory p = _params(1_000e6);
        uint256 quote = onramp.quoteUsdc(p.amount);
        bytes memory signature = _signedBy(userKey, user, p);
        (, uint256 price) = INttManager(WETH_HUB).quoteDeliveryPrice(HYDRATION, hex"00");
        uint256 locked = IERC20(WETH).balanceOf(WETH_HUB);
        vm.deal(user, 1 ether);

        vm.startPrank(user);
        IERC20(USDC).approve(address(onramp), quote);
        onramp.enter{value: price + 0.002 ether}(p, depositAddress, signature, quote, 0.002 ether);
        vm.stopPrank();

        assertEq(IERC20(WETH).balanceOf(WETH_HUB) - locked, 0.002 ether);
        assertEq(ntt.getTransfer(0).amount, p.amount);
        _assertHoldsNothing();
    }

    function test_fork_mintsExactAmounts() public {
        uint128[4] memory amounts = [uint128(1), 1e6, 10_000e6, 1_000_000e6];
        for (uint256 i; i < amounts.length; i++) {
            IDcaAccount.DcaParams memory p = _params(amounts[i]);
            uint256 quote = onramp.quoteUsdc(p.amount);
            uint256 before = IERC20(USDC).balanceOf(user);
            uint256 locked = IERC20(PRIME).balanceOf(address(ntt));

            address account = _enter(p, quote);

            assertEq(account, factory.accountOf(user, p));
            assertEq(IERC20(PRIME).balanceOf(address(ntt)) - locked, p.amount);
            assertEq(ntt.getTransfer(uint64(i)).amount, p.amount);
            assertEq(before - IERC20(USDC).balanceOf(user), quote);
            assertGt(quote, p.amount);
            _assertHoldsNothing();
        }
    }
}
