// SPDX-License-Identifier: MIT
pragma solidity ^0.8.22;

import {ScaleCodec} from "../ScaleCodec.sol";

/// @title HydrationIntent — encoders for "intent" pallet.
library HydrationIntent {
    uint8 internal constant PALLET = 98;

    uint8 internal constant SUBMIT_INTENT = 0; // intent.submit_intent
    uint8 internal constant REMOVE_INTENT = 1; // intent.remove_intent

    uint8 internal constant DATA_DCA = 1; // IntentDataInput::Dca
    uint8 internal constant ON_RESOLVED_FORWARD = 0; // OnResolved::Forward

    /// @dev ice_support::DcaParams with `budget: Some(budget)`. `slippage` is Permill.
    struct Dca {
        uint32 assetIn;
        uint32 assetOut;
        uint128 amountIn;
        uint128 amountOut;
        uint32 slippage;
        uint128 budget;
        uint32 period;
    }

    /// @dev intent.submit_intent({ data: Dca, deadline: None, on_resolved: Some(Forward { contract, data }) })
    function encodeSubmitDca(Dca memory dca, address forwardTo, bytes memory forwardData)
        internal
        pure
        returns (bytes memory)
    {
        bytes memory data = abi.encodePacked(
            DATA_DCA,
            ScaleCodec.u32Le(dca.assetIn),
            ScaleCodec.u32Le(dca.assetOut),
            ScaleCodec.u128Le(dca.amountIn),
            ScaleCodec.u128Le(dca.amountOut),
            ScaleCodec.u32Le(dca.slippage)
        );
        data = abi.encodePacked(data, uint8(0x01), ScaleCodec.u128Le(dca.budget), ScaleCodec.u32Le(dca.period));

        return abi.encodePacked(
            PALLET,
            SUBMIT_INTENT,
            data,
            uint8(0x00), // deadline: None
            uint8(0x01), // on_resolved: Some
            ON_RESOLVED_FORWARD,
            forwardTo,
            ScaleCodec.encodeVecU8(forwardData)
        );
    }

    /// @dev intent.remove_intent(id)
    function encodeRemoveIntent(uint128 id) internal pure returns (bytes memory) {
        return abi.encodePacked(PALLET, REMOVE_INTENT, ScaleCodec.u128Le(id));
    }
}
