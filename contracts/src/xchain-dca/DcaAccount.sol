// SPDX-License-Identifier: MIT
pragma solidity ^0.8.22;

import {Initializable} from "@openzeppelin/contracts/proxy/utils/Initializable.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {SafeCast} from "@openzeppelin/contracts/utils/math/SafeCast.sol";

import {IntentCodec} from "../intents-v2/IntentCodec.sol";
import {IIntentDispatcher} from "../intents-v2/interfaces/IIntentDispatcher.sol";
import {INttManager} from "../ntt/interfaces/INttManager.sol";
import {HydrationConsts} from "../utils/hydration/HydrationConsts.sol";
import {HydrationIntent} from "../utils/hydration/HydrationIntent.sol";
import {HydrationMultiPayment} from "../utils/hydration/HydrationMultiPayment.sol";
import {HydrationRouter} from "../utils/hydration/HydrationRouter.sol";

import {DcaStart} from "./DcaStart.sol";
import {IDcaAccount} from "./interfaces/IDcaAccount.sol";

contract DcaAccount is Initializable, IDcaAccount {
    using SafeERC20 for IERC20;
    using SafeCast for uint256;

    uint32 public constant PRIME_ID = 43;
    uint32 public constant HOLLAR_ID = 222;
    uint32 public constant PRIME_POOL = 143;

    /// @notice HOLLAR's ERC20, which asset 222 is bound to
    address public constant HOLLAR = 0x531a654d1696ED52e7275A8cede955E82620f99a;

    /// @notice Leftovers below these stay unsold on close
    uint256 public constant MIN_PRIME_SALE = 1e4;
    uint256 public constant MIN_HOLLAR_SALE = 1e16;

    /// @notice Block time the schedule is sized at against `terms.deadline`
    uint256 public constant MAX_BLOCK_TIME_MS = 3000;

    /// @notice Gas `close` keeps back from each leftover sale for the WETH bridge
    uint256 public constant CLOSE_BRIDGE_GAS = 1_000_000;

    uint256 internal constant PRIME_UNIT = 1e6;
    uint256 internal constant HOLLAR_UNIT = 1e18;
    uint256 internal constant MAX_FORWARD_DATA = 512;
    uint16 internal constant ETHEREUM_WORMHOLE_ID = 2;
    uint256 internal constant TRIM_UNIT = 1e10;
    bytes internal constant NO_INSTRUCTIONS = hex"00";

    address public immutable factory;
    IIntentDispatcher public immutable dispatcher;
    INttManager public immutable wethNtt;
    uint32 public immutable feeAsset;

    address public user;
    bool public started;
    bool public cancelled;
    bytes32 public paramsHash;
    address public depositAddress;

    /// @notice WETH bought for fees at start, kept back from `resend`
    uint256 public wethReserve;

    constructor(address _dispatcher, address _wethNtt, uint32 _feeAsset) {
        if (_feeAsset != HOLLAR_ID && _feeAsset != HydrationConsts.WETH_ID) revert UnsupportedFeeAsset(_feeAsset);
        factory = msg.sender;
        dispatcher = IIntentDispatcher(_dispatcher);
        wethNtt = INttManager(_wethNtt);
        feeAsset = _feeAsset;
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
        _checkSchedule(params);

        uint256 prime = _token(PRIME_ID).balanceOf(address(this));
        if (prime < params.amount) revert PrimeNotArrived(prime, params.amount);

        started = true;
        depositAddress = _depositAddress;

        _dispatch(
            HydrationRouter.encodeSellStableswap(
                PRIME_POOL,
                PRIME_ID,
                HOLLAR_ID,
                params.amount,
                _floor(params.amount, params.minHollarPerPrime, PRIME_UNIT)
            )
        );

        uint256 hollar = IERC20(HOLLAR).balanceOf(address(this));
        if (hollar <= params.feeReserve) revert InsufficientHollar(hollar, params.feeReserve);
        if (feeAsset == HydrationConsts.WETH_ID) _buyWethReserve(params);

        // Pinned once the fee asset is held: a killed token account unpins a currency with no balance.
        _dispatch(HydrationMultiPayment.encodeSetCurrency(feeAsset));
        _submit(params, _depositAddress, hollar);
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
        uint256 balance = weth.balanceOf(address(this));
        if (balance <= wethReserve) revert NothingToResend();
        uint256 amount = balance - wethReserve;

        weth.forceApprove(address(dispatcher), amount);
        uint64 seq = dispatcher.dispatch(amount, depositAddress, params.maxRelayFee, _terms(params));

        emit Resent(amount, seq);
    }

    function close(DcaParams calldata params, uint128 intentId) external {
        _checkParams(params);
        if (block.timestamp <= params.terms.deadline) revert NotExpired(params.terms.deadline);

        if (intentId != 0) _dispatch(HydrationIntent.encodeRemoveIntent(intentId));
        _sellLeftovers(params);

        IERC20 weth = _token(HydrationConsts.WETH_ID);
        uint256 balance = weth.balanceOf(address(this));
        (, uint256 price) = wethNtt.quoteDeliveryPrice(ETHEREUM_WORMHOLE_ID, NO_INSTRUCTIONS);
        uint256 amount = balance > price ? balance - price : 0;
        amount -= amount % TRIM_UNIT;
        if (amount == 0) revert NothingToClose(balance, price);

        weth.forceApprove(address(wethNtt), amount);
        uint64 seq = wethNtt.transfer{value: price}(amount, ETHEREUM_WORMHOLE_ID, bytes32(uint256(uint160(user))));

        emit Closed(amount, seq);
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

    function _buyWethReserve(DcaParams calldata params) internal {
        _dispatch(
            HydrationRouter.encodeSell(
                HOLLAR_ID,
                HydrationConsts.WETH_ID,
                params.feeReserve,
                _floor(params.feeReserve, params.minWethPerHollar, HOLLAR_UNIT)
            )
        );
        wethReserve = _token(HydrationConsts.WETH_ID).balanceOf(address(this));
    }

    function _submit(DcaParams calldata params, address _depositAddress, uint256 hollar) internal {
        uint256 perTranche = (hollar - params.feeReserve) / params.tranches;
        uint256 budget = perTranche * params.tranches;

        HydrationIntent.Dca memory dca = HydrationIntent.Dca({
            assetIn: HOLLAR_ID,
            assetOut: HydrationConsts.WETH_ID,
            amountIn: perTranche.toUint128(),
            amountOut: _floor(perTranche, params.minWethPerHollar, HOLLAR_UNIT),
            slippage: params.slippagePpm,
            budget: budget.toUint128(),
            period: params.periodBlocks
        });
        _dispatch(HydrationIntent.encodeSubmitDca(dca, address(dispatcher), _forwardData(params, _depositAddress)));

        emit Started(_depositAddress, params.amount, hollar, budget, perTranche);
    }

    function _sellLeftovers(DcaParams calldata params) internal {
        uint256 prime = _token(PRIME_ID).balanceOf(address(this));
        if (prime >= MIN_PRIME_SALE) {
            _trySell(
                PRIME_ID,
                prime,
                HydrationRouter.encodeSellStableswap(
                    PRIME_POOL,
                    PRIME_ID,
                    HOLLAR_ID,
                    prime.toUint128(),
                    _floor(prime, params.minHollarPerPrime, PRIME_UNIT)
                )
            );
        }

        uint256 hollar = IERC20(HOLLAR).balanceOf(address(this));
        if (hollar >= MIN_HOLLAR_SALE) {
            _trySell(
                HOLLAR_ID,
                hollar,
                HydrationRouter.encodeSell(
                    HOLLAR_ID, HydrationConsts.WETH_ID, hollar, _floor(hollar, params.minWethPerHollar, HOLLAR_UNIT)
                )
            );
        }
    }

    // A failed dispatch consumes all the gas it is given.
    function _trySell(uint32 assetIn, uint256 amount, bytes memory call) internal {
        bool ok;
        uint256 gas = gasleft();
        if (gas > CLOSE_BRIDGE_GAS) {
            (ok,) = HydrationConsts.DISPATCH_PRECOMPILE.call{gas: gas - CLOSE_BRIDGE_GAS}(call);
        }
        if (!ok) emit SaleSkipped(assetIn, amount);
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

    function _floor(uint256 amount, uint256 rate, uint256 unit) internal pure returns (uint128) {
        return (amount * rate / unit).toUint128();
    }
}
