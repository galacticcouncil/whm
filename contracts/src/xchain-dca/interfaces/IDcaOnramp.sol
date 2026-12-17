// SPDX-License-Identifier: MIT
pragma solidity ^0.8.22;

import {IDcaAccount} from "./IDcaAccount.sol";

interface IDcaOnramp {
    // ─── Events ──────────────────────────────────────────────────

    /// @notice Everything `DcaAccountFactory.deployAndStart` needs once the PRIME has arrived.
    event Entered(
        address indexed account,
        address indexed user,
        address depositAddress,
        uint256 usdc,
        uint64 sequence,
        IDcaAccount.DcaParams params,
        bytes signature
    );

    // ─── Errors ──────────────────────────────────────────────────

    error ManagerTokenMismatch(address expected, address actual);
    error ZeroAmount();
    error InvalidDepositAddress();
    error InvalidSignature();
    error WrongDeliveryValue(uint256 value, uint256 price);
    error UsdcAboveMax(uint256 usdc, uint256 maxUsdc);
    error MintMismatch();
    error GasDropHasDust(uint256 gasDrop);

    // ─── Core ────────────────────────────────────────────────────

    /// @notice Mints exactly `params.amount` PRIME from the caller's USDC through wYLDS and sends it
    ///         over the PRIME NTT to the caller's DCA account on Hydration. `signature` is the caller's
    ///         EIP-712 `Start(depositAddress)` for that account, the one `DcaAccount.start` checks.
    ///         A non-zero `gasDrop` of ETH, a multiple of 1e10 wei, goes over the WETH NTT to the caller's
    ///         own address on Hydration as WETH, the gas for `cancel` and `withdraw` there. `msg.value`
    ///         must equal the PRIME NTT delivery price, plus, with a `gasDrop`, the WETH NTT delivery
    ///         price and `gasDrop`.
    function enter(
        IDcaAccount.DcaParams calldata params,
        address depositAddress,
        bytes calldata signature,
        uint256 maxUsdc,
        uint256 gasDrop
    ) external payable returns (address account, uint64 sequence);

    // ─── Views ───────────────────────────────────────────────────

    /// @notice USDC that `enter` takes for `amount` PRIME at the current NAV.
    function quoteUsdc(uint256 amount) external view returns (uint256);

    /// @notice The DCA account `DcaAccountFactory` deploys on Hydration for `(user, params)`.
    function accountOf(address user, IDcaAccount.DcaParams calldata params) external view returns (address);
}
