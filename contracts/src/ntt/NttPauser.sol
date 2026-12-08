// SPDX-License-Identifier: MIT
pragma solidity ^0.8.22;

import {Initializable} from "@openzeppelin/contracts/proxy/utils/Initializable.sol";
import {UUPSUpgradeable} from "@openzeppelin/contracts/proxy/utils/UUPSUpgradeable.sol";

import {INttManager} from "./interfaces/INttManager.sol";
import {INttPauser} from "./interfaces/INttPauser.sol";

/// @title NttPauser — any one Technical Committee seat pauses every Hydration NTT manager
/// @notice Each manager names this proxy as its `pauser` while its owner stays the EmergencyAdmin
///         account. A manager's pauser can only `pause()` and `transferPauserCapability()`; this
///         contract exposes the first and never the second, so a compromised member can only pause.
///         Resuming, member changes and upgrades all take an owner call, i.e. a TC motion. The caller
///         names the managers; holding no list means a new token needs no change here, only its own
///         `transferPauserCapability`.
/// @dev The EVM cannot read `TechnicalCommittee.Members`, so the member set is a copy that the
///      owner keeps in sync off-chain.
contract NttPauser is Initializable, UUPSUpgradeable, INttPauser {
    /// @notice Upper bound on the member set, so a full replacement stays well inside a block.
    uint256 public constant MAX_MEMBERS = 64;

    /// @custom:storage-location erc7201:hydration.storage.NttPauser
    struct PauserStorage {
        /// @dev Set once at initialization; there is no setter. An upgrade is the only way to change it.
        address owner;
        address[] members;
        mapping(address => bool) isMember;
    }

    bytes32 private constant PAUSER_STORAGE_LOCATION =
        0x725e3c58210934c95c5c3164ed8f1b81b5c48e5d1c7bc4ce191b478b79e4ef00;

    modifier onlyOwner() {
        if (msg.sender != _getPauserStorage().owner) revert NotOwner(msg.sender);
        _;
    }

    modifier onlyMemberOrOwner() {
        PauserStorage storage $ = _getPauserStorage();
        if (!$.isMember[msg.sender] && msg.sender != $.owner) revert NotMember(msg.sender);
        _;
    }

    /// @dev Locks the implementation; the proxy must initialize atomically at deployment.
    constructor() {
        _disableInitializers();
    }

    /// @inheritdoc INttPauser
    function initialize(address owner_, address[] calldata members_) external initializer {
        if (owner_ == address(0)) revert ZeroAddress();

        _getPauserStorage().owner = owner_;
        _setMembers(members_);
    }

    /// @inheritdoc INttPauser
    function pause(address[] calldata managers)
        external
        onlyMemberOrOwner
        returns (uint256 paused, uint256 skipped, uint256 failed)
    {
        uint256 count = managers.length;
        if (count == 0) revert EmptyList();

        for (uint256 i; i < count; ++i) {
            address manager = managers[i];

            // A call to an address without code reverts outside the `catch`, so it is classed here.
            if (manager.code.length == 0) {
                ++failed;
                emit PauseFailed(manager, "");
                continue;
            }

            try INttManager(manager).pause() {
                ++paused;
                emit ManagerPaused(manager, msg.sender);
            } catch (bytes memory reason) {
                // forge-lint: disable-next-line(unsafe-typecast)
                if (reason.length == 4 && bytes4(reason) == INttManager.RequireContractIsNotPaused.selector) {
                    ++skipped;
                    emit AlreadyPaused(manager);
                } else {
                    ++failed;
                    emit PauseFailed(manager, reason);
                }
            }
        }

        emit Paused(msg.sender, paused, skipped, failed);
    }

    /// @inheritdoc INttPauser
    function setMembers(address[] calldata members_) external onlyOwner {
        _setMembers(members_);
    }

    /// @inheritdoc INttPauser
    function owner() external view returns (address) {
        return _getPauserStorage().owner;
    }

    /// @inheritdoc INttPauser
    function isMember(address account) external view returns (bool) {
        return _getPauserStorage().isMember[account];
    }

    /// @inheritdoc INttPauser
    function members() external view returns (address[] memory) {
        return _getPauserStorage().members;
    }

    /// @dev The owner also owns the Hydration managers, so upgrading grants it nothing new over them.
    function _authorizeUpgrade(address) internal view override onlyOwner {}

    function _setMembers(address[] calldata list) private {
        uint256 count = list.length;
        if (count == 0) revert EmptyList();
        if (count > MAX_MEMBERS) revert TooManyMembers(count, MAX_MEMBERS);

        PauserStorage storage $ = _getPauserStorage();
        _clear($.members, $.isMember);

        for (uint256 i; i < count; ++i) {
            address account = list[i];
            if (account == address(0)) revert ZeroAddress();
            if ($.isMember[account]) revert Duplicate(account);

            $.isMember[account] = true;
            $.members.push(account);
        }

        emit MembersSet(list);
    }

    function _clear(address[] storage list, mapping(address => bool) storage listed) private {
        for (uint256 i = list.length; i > 0; --i) {
            delete listed[list[i - 1]];
            list.pop();
        }
    }

    function _getPauserStorage() private pure returns (PauserStorage storage $) {
        assembly ("memory-safe") {
            $.slot := PAUSER_STORAGE_LOCATION
        }
    }
}
