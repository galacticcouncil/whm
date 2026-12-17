// SPDX-License-Identifier: MIT
pragma solidity ^0.8.22;

import {ScaleCodec} from "../ScaleCodec.sol";

/// @title HydrationMultiPayment — encoders for "multiTransactionPayment" pallet.
library HydrationMultiPayment {
    uint8 internal constant PALLET = 203;

    uint8 internal constant SET_CURRENCY = 0; // multiTransactionPayment.set_currency

    /// @dev multiTransactionPayment.set_currency(currency)
    function encodeSetCurrency(uint32 currency) internal pure returns (bytes memory) {
        return abi.encodePacked(PALLET, SET_CURRENCY, ScaleCodec.u32Le(currency));
    }
}
