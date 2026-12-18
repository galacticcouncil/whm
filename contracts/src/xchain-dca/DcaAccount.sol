// SPDX-License-Identifier: MIT
pragma solidity ^0.8.22;

import {Initializable} from "@openzeppelin/contracts/proxy/utils/Initializable.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {SafeCast} from "@openzeppelin/contracts/utils/math/SafeCast.sol";

import {IntentCodec} from "../intents-v2/IntentCodec.sol";
import {IIntentDispatcher} from "../intents-v2/interfaces/IIntentDispatcher.sol";
import {HydrationConsts} from "../utils/hydration/HydrationConsts.sol";
import {HydrationIntent} from "../utils/hydration/HydrationIntent.sol";
import {HydrationMultiPayment} from "../utils/hydration/HydrationMultiPayment.sol";

import {DcaStart} from "./DcaStart.sol";
import {IDcaAccount} from "./interfaces/IDcaAccount.sol";

contract DcaAccount is Initializable, IDcaAccount {
    using SafeERC20 for IERC20;
    using SafeCast for uint256;

    uint32 public constant PRIME_ID = 43;

    /// @notice Block time the schedule is sized at against `terms.deadline`
    uint256 public constant MAX_BLOCK_TIME_MS = 3000;

    uint256 internal constant PRIME_UNIT = 1e6;
    uint256 internal constant MAX_FORWARD_DATA = 512;

    address public immutable factory;
    IIntentDispatcher public immutable dispatcher;

    address public user;
    bool public started;
    bool public cancelled;
    bytes32 public paramsHash;
    address public depositAddress;

    constructor(address _dispatcher) {
        factory = msg.sender;
        dispatcher = IIntentDispatcher(_dispatcher);
        _disableInitializers();
    }

    function initialize(address _user, bytes32 _paramsHash) external initializer {
        if (msg.sender != factory) revert NotFactory();
        user = _user;
        paramsHash = _paramsHash;
    }

    // ─── Lifecycle ───────────────────────────────────────────────

    function start(DcaParams calldata params, address _depositAddress, bytes calldata signature) external {
        _checkParams(params);
        if (started) revert AlreadyStarted();
        if (cancelled) revert AlreadyCancelled();
        if (_depositAddress == address(0)) revert InvalidDepositAddress();
        if (ECDSA.recover(startDigest(_depositAddress), signature) != user) revert InvalidSignature();
        if (params.feeReserve >= params.amount) revert ReserveAboveAmount(params.feeReserve, params.amount);
        _checkSchedule(params);

        uint256 prime = _token(PRIME_ID).balanceOf(address(this));
        if (prime < params.amount) revert PrimeNotArrived(prime, params.amount);

        started = true;
        depositAddress = _depositAddress;

        _dispatch(HydrationMultiPayment.encodeSetCurrency(PRIME_ID));
        _submit(params, _depositAddress);
    }

    function cancel(DcaParams calldata params, uint128 intentId, uint64 closeDelay) external payable {
        _checkParams(params);
        if (msg.sender != user) revert NotUser();

        cancelled = true;
        if (intentId != 0) _dispatch(HydrationIntent.encodeRemoveIntent(intentId));
        if (started) dispatcher.close{value: msg.value}(_terms(params), closeDelay);

        emit Cancelled(intentId);
    }

    function withdraw(address token, address to) external {
        if (msg.sender != user) revert NotUser();

        uint256 amount = IERC20(token).balanceOf(address(this));
        IERC20(token).safeTransfer(to, amount);

        emit Withdrawn(token, to, amount);
    }

    function resend(DcaParams calldata params) external {
        _checkParams(params);
        if (!started) revert NotStarted();
        if (cancelled) revert AlreadyCancelled();

        IERC20 weth = _token(HydrationConsts.WETH_ID);
        uint256 amount = weth.balanceOf(address(this));
        if (amount == 0) revert NothingToResend();

        weth.forceApprove(address(dispatcher), amount);
        uint64 seq = dispatcher.dispatch(amount, depositAddress, params.maxRelayFee, _terms(params));

        emit Resent(amount, seq);
    }

    function close(DcaParams calldata params, uint128 intentId) external {
        _checkParams(params);
        if (block.timestamp <= params.terms.deadline) revert NotExpired(params.terms.deadline);

        if (intentId != 0) _dispatch(HydrationIntent.encodeRemoveIntent(intentId));
        uint256 prime = _return(PRIME_ID);
        uint256 weth = _return(HydrationConsts.WETH_ID);
        if (intentId == 0 && prime == 0 && weth == 0) revert NothingToClose();

        emit Closed(prime, weth);
    }

    // ─── Views ───────────────────────────────────────────────────

    function startDigest(address _depositAddress) public view returns (bytes32) {
        return DcaStart.digest(address(this), _depositAddress);
    }

    // ─── Internal ────────────────────────────────────────────────

    function _checkParams(DcaParams calldata params) internal view {
        if (keccak256(abi.encode(params)) != paramsHash) revert ParamsMismatch();
    }

    function _checkSchedule(DcaParams calldata params) internal view {
        uint256 end = block.timestamp + uint256(params.tranches) * params.periodBlocks * MAX_BLOCK_TIME_MS / 1000;
        if (end > params.terms.deadline) revert ScheduleExceedsDeadline(end, params.terms.deadline);
    }

    function _submit(DcaParams calldata params, address _depositAddress) internal {
        uint256 perTranche = (params.amount - params.feeReserve) / params.tranches;
        uint256 budget = perTranche * params.tranches;

        HydrationIntent.Dca memory dca = HydrationIntent.Dca({
            assetIn: PRIME_ID,
            assetOut: HydrationConsts.WETH_ID,
            amountIn: perTranche.toUint128(),
            amountOut: (perTranche * params.minWethPerPrime / PRIME_UNIT).toUint128(),
            slippage: params.slippagePpm,
            budget: budget.toUint128(),
            period: params.periodBlocks
        });
        _dispatch(HydrationIntent.encodeSubmitDca(dca, address(dispatcher), _forwardData(params, _depositAddress)));

        emit Started(_depositAddress, params.amount, budget, perTranche);
    }

    function _return(uint32 assetId) internal returns (uint256 amount) {
        IERC20 token = _token(assetId);
        amount = token.balanceOf(address(this));
        if (amount != 0) token.safeTransfer(user, amount);
    }

    function _terms(DcaParams calldata params) internal view returns (IIntentDispatcher.Quote memory terms) {
        terms = params.terms;
        terms.owner = address(this);
    }

    function _forwardData(DcaParams calldata params, address _depositAddress)
        internal
        view
        returns (bytes memory data)
    {
        data = abi.encode(_depositAddress, uint256(params.maxRelayFee), IntentCodec.encodeQuote(_terms(params)));
        if (data.length > MAX_FORWARD_DATA) revert ForwardTooLong(data.length);
    }

    function _dispatch(bytes memory call) internal {
        (bool ok,) = HydrationConsts.DISPATCH_PRECOMPILE.call(call);
        if (!ok) revert DispatchFailed(uint8(call[0]), uint8(call[1]));
    }

    function _token(uint32 assetId) internal pure returns (IERC20) {
        return IERC20(HydrationConsts.toErc20(assetId));
    }
}
