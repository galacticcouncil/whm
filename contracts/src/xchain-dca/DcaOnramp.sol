// SPDX-License-Identifier: MIT
pragma solidity ^0.8.22;

import {IERC4626} from "@openzeppelin/contracts/interfaces/IERC4626.sol";
import {Clones} from "@openzeppelin/contracts/proxy/Clones.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";

import {INttManager} from "../ntt/interfaces/INttManager.sol";
import {HydrationConsts} from "../utils/hydration/HydrationConsts.sol";

import {DcaStart} from "./DcaStart.sol";
import {IDcaAccount} from "./interfaces/IDcaAccount.sol";
import {IDcaOnramp} from "./interfaces/IDcaOnramp.sol";
import {IWETH9} from "./interfaces/IWETH9.sol";

contract DcaOnramp is IDcaOnramp {
    using SafeERC20 for IERC20;

    uint256 internal constant TRIM_UNIT = 1e10;

    IERC4626 public immutable prime;
    IERC4626 public immutable wylds;
    IERC20 public immutable usdc;
    INttManager public immutable nttManager;

    /// @notice WETH NTT manager that carries `gasDrop` to the caller on Hydration
    INttManager public immutable wethNtt;
    IWETH9 public immutable weth;

    /// @notice Hydration's DcaAccountFactory and its implementation: the CREATE2 inputs of every account
    address public immutable factory;
    address public immutable implementation;

    constructor(address _prime, address _nttManager, address _wethNtt, address _factory, address _implementation) {
        address managed = INttManager(_nttManager).token();
        if (managed != _prime) revert ManagerTokenMismatch(_prime, managed);

        prime = IERC4626(_prime);
        wylds = IERC4626(prime.asset());
        usdc = IERC20(wylds.asset());
        nttManager = INttManager(_nttManager);
        wethNtt = INttManager(_wethNtt);
        weth = IWETH9(wethNtt.token());
        factory = _factory;
        implementation = _implementation;
    }

    // ─── Core ────────────────────────────────────────────────────

    function enter(
        IDcaAccount.DcaParams calldata params,
        address depositAddress,
        bytes calldata signature,
        uint256 maxUsdc,
        uint256 gasDrop
    ) external payable returns (address account, uint64 sequence) {
        if (params.amount == 0) revert ZeroAmount();
        if (depositAddress == address(0)) revert InvalidDepositAddress();
        if (gasDrop % TRIM_UNIT != 0) revert GasDropHasDust(gasDrop);

        // Checked before the USDC is spent: without it the account can never start.
        account = accountOf(msg.sender, params);
        if (ECDSA.recover(DcaStart.digest(account, depositAddress), signature) != msg.sender) {
            revert InvalidSignature();
        }

        uint256 price = _checkValue(gasDrop);
        uint256 usdcIn = _mint(params.amount, maxUsdc);

        IERC20(address(prime)).forceApprove(address(nttManager), params.amount);
        // The 3-arg transfer never queues: a rate-limit breach reverts and the user keeps the USDC.
        sequence = nttManager.transfer{value: price}(
            params.amount, HydrationConsts.WORMHOLE_CHAIN_ID, bytes32(uint256(uint160(account)))
        );
        if (gasDrop != 0) _sendGas(gasDrop, msg.value - price - gasDrop);

        emit Entered(account, msg.sender, depositAddress, usdcIn, sequence, params, signature);
    }

    // ─── Views ───────────────────────────────────────────────────

    function quoteUsdc(uint256 amount) external view returns (uint256) {
        return wylds.previewMint(prime.previewMint(amount));
    }

    function accountOf(address user, IDcaAccount.DcaParams calldata params) public view returns (address) {
        bytes32 salt = keccak256(abi.encode(user, keccak256(abi.encode(params))));
        return Clones.predictDeterministicAddress(implementation, salt, factory);
    }

    // ─── Internal ────────────────────────────────────────────────

    /// @return price The PRIME NTT delivery price; the rest of `msg.value` is the gas drop and its price
    function _checkValue(uint256 gasDrop) internal view returns (uint256 price) {
        (, price) = nttManager.quoteDeliveryPrice(HydrationConsts.WORMHOLE_CHAIN_ID, hex"00");
        uint256 total = price;
        if (gasDrop != 0) {
            (, uint256 dropPrice) = wethNtt.quoteDeliveryPrice(HydrationConsts.WORMHOLE_CHAIN_ID, hex"00");
            total += dropPrice + gasDrop;
        }
        if (msg.value != total) revert WrongDeliveryValue(msg.value, total);
    }

    function _sendGas(uint256 amount, uint256 price) internal {
        weth.deposit{value: amount}();
        IERC20(address(weth)).forceApprove(address(wethNtt), amount);
        wethNtt.transfer{value: price}(amount, HydrationConsts.WORMHOLE_CHAIN_ID, bytes32(uint256(uint160(msg.sender))));
    }

    function _mint(uint256 amount, uint256 maxUsdc) internal returns (uint256 usdcIn) {
        uint256 wyldsIn = prime.previewMint(amount);
        usdcIn = wylds.previewMint(wyldsIn);
        if (usdcIn > maxUsdc) revert UsdcAboveMax(usdcIn, maxUsdc);

        usdc.safeTransferFrom(msg.sender, address(this), usdcIn);
        usdc.forceApprove(address(wylds), usdcIn);
        if (wylds.mint(wyldsIn, address(this)) != usdcIn) revert MintMismatch();
        IERC20(address(wylds)).forceApprove(address(prime), wyldsIn);
        if (prime.mint(amount, address(this)) != wyldsIn) revert MintMismatch();
    }
}
