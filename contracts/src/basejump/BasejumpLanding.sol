// SPDX-License-Identifier: MIT
pragma solidity ^0.8.22;

import {Initializable} from "@openzeppelin/contracts/proxy/utils/Initializable.sol";
import {UUPSUpgradeable} from "@openzeppelin/contracts/proxy/utils/UUPSUpgradeable.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ScaleCodec} from "../utils/ScaleCodec.sol";

import {IBasejumpLanding} from "./interfaces/IBasejumpLanding.sol";

/// @title BasejumpLanding - Instant token delivery for cross-chain bridges on Hydration
/// @notice Pre-funded liquidity pool. Authorized bridges call transfer() to
///         deliver tokens instantly via currencies.transfer extrinsic.
///         Fees are deducted on the Basejump side. Replay protection is
///         handled by the bridge layer (MessageReceiver.processedVaas).
///         A payout the pool cannot cover queues in its destination asset's FIFO lane.
contract BasejumpLanding is Initializable, UUPSUpgradeable, IBasejumpLanding {
    using SafeERC20 for IERC20;
    /// @notice Hydration dispatch precompile at 0x0401 (1025 decimal)
    address public constant DISPATCH = 0x0000000000000000000000000000000000000401;

    /// @notice Currencies pallet index on Hydration runtime
    uint8 public constant CURRENCIES_PALLET_INDEX = 79;

    /// @notice Transfer call index within currencies pallet
    uint8 public constant CURRENCIES_TRANSFER_INDEX = 0;

    address public owner;
    mapping(address => bool) public authorizedBridges;
    mapping(address => address) public destAssetFor;

    struct PendingTransfer {
        address sourceAsset;
        uint256 amount;
        bytes32 recipient;
    }

    /// @dev Unused; kept so the slots after them stay put. Empty at the upgrade to lanes.
    uint256 public pendingHead;
    uint256 public pendingTail;
    mapping(uint256 => PendingTransfer) public pendingTransfers;

    /// @notice One FIFO per destination asset.
    mapping(address destAsset => Lane) public lanes;
    mapping(address destAsset => mapping(uint64 id => Payout)) public payouts;

    // ─── Modifiers ───────────────────────────────────────────────

    modifier onlyOwner() {
        _onlyOwner();
        _;
    }

    modifier onlyAuthorizedBridge() {
        _onlyAuthorizedBridge();
        _;
    }

    function _onlyOwner() internal view {
        if (msg.sender != owner) revert NotOwner();
    }

    function _onlyAuthorizedBridge() internal view {
        if (!authorizedBridges[msg.sender]) revert NotAuthorizedBridge();
    }

    // ─── Init ────────────────────────────────────────────────────

    constructor() {
        _disableInitializers();
    }

    function initialize() public initializer {
        owner = msg.sender;
    }

    /// @notice Run by the upgrade to lanes; refuses while the single queue still holds entries.
    function initializeLanes() external reinitializer(2) {
        if (pendingHead != pendingTail) revert QueueNotEmpty();
    }

    // ─── Core ────────────────────────────────────────────────────

    /// @notice Pay now if this asset's lane is empty and the pool covers it; else queue.
    /// @param sourceAsset The source chain asset address (destAsset derived from destAssetFor mapping)
    /// @param amount The amount to transfer
    /// @param recipient The recipient as bytes32 (AccountId32)
    /// @param /* data */ Opaque bytes from the originating Basejump VAA. Ignored on Hydration —
    ///        recipients are AccountId32 substrate accounts without contract callback semantics.
    function transfer(address sourceAsset, uint256 amount, bytes32 recipient, bytes memory /* data */)
        external
        onlyAuthorizedBridge
    {
        address destAsset = destAssetFor[sourceAsset];
        if (destAsset == address(0)) revert AssetNotConfigured(sourceAsset);
        if (amount > type(uint128).max) revert AmountTooLarge(amount);
        // forge-lint: disable-next-line(unsafe-typecast)
        uint128 value = uint128(amount);

        Lane storage lane = lanes[destAsset];
        if (lane.head == lane.tail && _balance(destAsset) >= value) {
            _executeTransfer(destAsset, value, recipient);
            emit TransferExecuted(sourceAsset, destAsset, recipient, amount);
            return;
        }

        uint64 id = lane.tail++;
        payouts[destAsset][id] = Payout({sourceAsset: sourceAsset, amount: value, recipient: recipient});
        emit TransferQueued(id, sourceAsset, destAsset, recipient, amount);
    }

    /// @notice Pay the head of `destAsset`'s lane once the pool covers it. Permissionless.
    function fulfillPending(address destAsset) external {
        (uint64 id, Payout memory p) = _popHead(destAsset);
        if (_balance(destAsset) < p.amount) revert InsufficientBalance();

        _executeTransfer(destAsset, p.amount, p.recipient);
        emit PendingTransferFulfilled(id, p.sourceAsset, destAsset, p.recipient, p.amount);
    }

    function _popHead(address destAsset) internal returns (uint64 id, Payout memory p) {
        Lane storage lane = lanes[destAsset];
        if (lane.head == lane.tail) revert NoPendingTransfers();
        id = lane.head++;
        p = payouts[destAsset][id];
        delete payouts[destAsset][id];
    }

    function _balance(address asset) internal view returns (uint256) {
        return IERC20(asset).balanceOf(address(this));
    }

    /// @notice Execute currencies.transfer via dispatch precompile
    function _executeTransfer(address asset, uint128 amount, bytes32 recipient) internal {
        bytes memory encodedCall = _encodeCurrenciesTransfer(asset, recipient, amount);
        (bool success,) = DISPATCH.call(encodedCall);
        if (!success) revert DispatchFailed();
    }

    /// @notice Encode a currencies.transfer extrinsic
    /// @dev Format: pallet_index + call_index + dest (AccountId32) + currency_id (u32 LE) + amount (Compact<u128>)
    function _encodeCurrenciesTransfer(address asset, bytes32 recipient, uint128 amount) internal pure returns (bytes memory) {
        // Currency ID is derived from the last 4 bytes of the asset address
        uint32 currencyId = uint32(uint160(asset));

        return abi.encodePacked(
            CURRENCIES_PALLET_INDEX,
            CURRENCIES_TRANSFER_INDEX,
            recipient,                              // dest: AccountId32 (raw 32 bytes)
            ScaleCodec.u32Le(currencyId),           // currency_id: u32 (little-endian)
            ScaleCodec.compactU128(amount)          // amount: Compact<u128>
        );
    }

    // ─── Upgrade ─────────────────────────────────────────────────

    function _authorizeUpgrade(address) internal view override {
        if (msg.sender != owner) revert NotOwner();
    }

    // ─── Admin ───────────────────────────────────────────────────

    function setOwner(address newOwner) external onlyOwner {
        owner = newOwner;
    }

    function setAuthorizedBridge(address bridge, bool enabled) external onlyOwner {
        authorizedBridges[bridge] = enabled;
    }

    /// @notice Drop the head of `destAsset`'s lane; governance settles it off-queue.
    function removeHead(address destAsset) external onlyOwner {
        (uint64 id, Payout memory p) = _popHead(destAsset);
        emit PendingTransferRemoved(id, p.sourceAsset, destAsset, p.recipient, p.amount);
    }

    function setDestAsset(address sourceAsset, address destAsset) external onlyOwner {
        destAssetFor[sourceAsset] = destAsset;
        emit DestAssetUpdated(sourceAsset, destAsset);
    }

    /// @notice Emergency withdrawal of ERC20 tokens
    function withdraw(address asset, uint256 amount, address to) external onlyOwner {
        IERC20(asset).safeTransfer(to, amount);
        emit Withdrawn(asset, amount, to);
    }
}
