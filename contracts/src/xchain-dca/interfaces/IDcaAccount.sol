// SPDX-License-Identifier: MIT
pragma solidity ^0.8.22;

import {IIntentDispatcher} from "../../intents-v2/interfaces/IIntentDispatcher.sol";

interface IDcaAccount {
    // ─── Types ───────────────────────────────────────────────────

    /// @param amount PRIME the account starts with, 6 decimals
    /// @param minWethPerPrime WETH wei per 1e6 PRIME: each trade's hard floor
    /// @param feeReserve PRIME held back from `amount` for the forward fees. Must still cover PRIME's
    ///        existential deposit at the last trade, or that trade's forward fails.
    /// @param maxRelayFee intents v2 relay ceiling per order, wei
    /// @param periodBlocks Blocks between trades
    /// @param slippagePpm ICE oracle slippage per trade
    /// @param tranches Number of trades
    /// @param terms intents v2 terms; `owner` is ignored, the account owns them
    struct DcaParams {
        uint128 amount;
        uint128 minWethPerPrime;
        uint128 feeReserve;
        uint128 maxRelayFee;
        uint32 periodBlocks;
        uint32 slippagePpm;
        uint16 tranches;
        IIntentDispatcher.Quote terms;
    }

    // ─── Events ──────────────────────────────────────────────────

    event Started(address depositAddress, uint256 prime, uint256 budget, uint256 perTranche);
    event Cancelled(uint128 intentId);
    event Withdrawn(address indexed token, address indexed to, uint256 amount);
    event Resent(uint256 weth, uint64 seq);
    event Closed(uint256 prime, uint256 weth);

    // ─── Errors ──────────────────────────────────────────────────

    error NotFactory();
    error NotUser();
    error ParamsMismatch();
    error AlreadyStarted();
    error NotStarted();
    error AlreadyCancelled();
    error InvalidDepositAddress();
    error InvalidSignature();
    error PrimeNotArrived(uint256 balance, uint256 amount);
    error ScheduleExceedsDeadline(uint256 end, uint64 deadline);
    error ReserveAboveAmount(uint256 feeReserve, uint256 amount);
    error ForwardTooLong(uint256 length);
    error DispatchFailed(uint8 pallet, uint8 call);
    error NothingToResend();
    error NotExpired(uint64 deadline);
    error NothingToClose();

    // ─── Lifecycle ───────────────────────────────────────────────

    function initialize(address user, bytes32 paramsHash) external;

    /// @notice Submits the DCA, PRIME into WETH: each trade sells one slice, the first one at once.
    ///         Anyone may call it with the user's signature over `startDigest(depositAddress)`.
    function start(DcaParams calldata params, address depositAddress, bytes calldata signature) external;

    /// @notice User only. Removes the DCA intent when `intentId` is non-zero and, once started,
    ///         closes the terms on the dispatcher with `closeDelay`. A non-zero `intentId` must name a
    ///         live intent: once the DCA has completed, pass 0.
    function cancel(DcaParams calldata params, uint128 intentId, uint64 closeDelay) external payable;

    /// @notice User only. Sends the account's whole balance of `token` to `to`.
    function withdraw(address token, address to) external;

    /// @notice Anyone, any time. Sends all the WETH, whoever sent it, as one order to the bound deposit
    ///         address, priced when it is called.
    function resend(DcaParams calldata params) external;

    /// @notice Anyone, after `terms.deadline`. Removes the intent when `intentId` is non-zero (a live
    ///         intent; 0 once the DCA has completed) and sends the PRIME and WETH left, unsold, to the
    ///         user's own address on Hydration.
    function close(DcaParams calldata params, uint128 intentId) external;

    // ─── Views ───────────────────────────────────────────────────

    /// @notice EIP-712 digest of `Start(address depositAddress)`, domain
    ///         ("Hydration DCA", "1", chainId 1, this account).
    function startDigest(address depositAddress) external view returns (bytes32);

    function user() external view returns (address);

    function paramsHash() external view returns (bytes32);

    function depositAddress() external view returns (address);

    function started() external view returns (bool);

    function cancelled() external view returns (bool);
}
