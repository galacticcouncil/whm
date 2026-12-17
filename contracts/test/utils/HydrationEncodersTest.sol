// SPDX-License-Identifier: MIT
pragma solidity ^0.8.22;

import {Test} from "forge-std/Test.sol";

import {HydrationIntent} from "../../src/utils/hydration/HydrationIntent.sol";
import {HydrationMultiPayment} from "../../src/utils/hydration/HydrationMultiPayment.sol";
import {HydrationRouter} from "../../src/utils/hydration/HydrationRouter.sol";

contract HydrationEncodersTest is Test {
    // Router.Routes(43, 222) as stored on Hydration: [Stableswap(143): 43 → 222]
    bytes constant PRIME_HOLLAR_ROUTE = hex"04028f0000002b000000de000000";

    function _forwardData() internal pure returns (bytes memory data) {
        data = new bytes(300);
        for (uint256 i; i < data.length; i++) {
            data[i] = bytes1(uint8(i));
        }
    }

    // The bytes `encodeSubmitIntent` in common/evm/intents.ts produces for the same intent.
    function test_submitDca_matchesTsEncoder() public pure {
        bytes memory encoded = HydrationIntent.encodeSubmitDca(
            HydrationIntent.Dca({
                assetIn: 222,
                assetOut: 20,
                amountIn: 1000e18,
                amountOut: 5e17,
                slippage: 30_000,
                budget: 10_000e18,
                period: 7200
            }),
            0x2C967d7e00a18C1C926fd77dE733A27C3fdb3F2B,
            _forwardData()
        );

        bytes memory expected = abi.encodePacked(
            hex"620001de000000140000000000a0dec5adc93536000000000000000000b2d3595bf00600000000000000003075000001",
            hex"000040b2bac9e0191e02000000000000201c00000001002c967d7e00a18c1c926fd77de733a27c3fdb3f2bb104",
            _forwardData()
        );
        assertEq(encoded, expected);
    }

    function test_submitDca_shortForwardData() public pure {
        bytes memory encoded = HydrationIntent.encodeSubmitDca(
            HydrationIntent.Dca({
                assetIn: 1, assetOut: 2, amountIn: 3, amountOut: 4, slippage: 5, budget: 6, period: 7
            }),
            address(0x1111111111111111111111111111111111111111),
            hex"abcd"
        );
        assertEq(
            encoded,
            abi.encodePacked(
                hex"6200", // pallet, call
                hex"01", // Dca
                hex"01000000",
                hex"02000000",
                hex"03000000000000000000000000000000",
                hex"04000000000000000000000000000000",
                hex"05000000", // slippage
                hex"01", // budget: Some
                hex"06000000000000000000000000000000",
                hex"07000000", // period
                hex"00", // deadline: None
                hex"0100", // on_resolved: Some(Forward
                hex"1111111111111111111111111111111111111111",
                hex"08abcd" // Vec<u8>, compact length 2
            )
        );
    }

    function test_removeIntent() public pure {
        assertEq(
            HydrationIntent.encodeRemoveIntent(0x0102030405060708090a0b0c0d0e0f10),
            hex"6201100f0e0d0c0b0a090807060504030201"
        );
    }

    function test_setCurrency() public pure {
        assertEq(HydrationMultiPayment.encodeSetCurrency(222), hex"cb00de000000");
    }

    function test_sellStableswap() public pure {
        bytes memory encoded = HydrationRouter.encodeSellStableswap(143, 43, 222, 1_000_000_000, 990e18);
        assertEq(
            encoded,
            abi.encodePacked(
                hex"4300",
                hex"2b000000",
                hex"de000000",
                hex"00ca9a3b000000000000000000000000",
                hex"0000b854c18a02ab3500000000000000",
                PRIME_HOLLAR_ROUTE
            )
        );
    }
}
