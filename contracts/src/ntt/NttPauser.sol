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
///      owner keeps in sync off-chain, one seat at a time. It is not listed on-chain; read
///      `MemberSet` events to rebuild it.
contract NttPauser is Initializable, UUPSUpgradeable, INttPauser {
    /// @dev Set once at initialization; there is no setter. An upgrade is the only way to change it.
    address public owner;
    mapping(address => bool) public isMember;

    modifier onlyOwner() {
        if (msg.sender != owner) revert NotOwner(msg.sender);
        _;
    }

    modifier onlyMemberOrOwner() {
        if (!isMember[msg.sender] && msg.sender != owner) revert NotMember(msg.sender);
        _;
    }

    /// @dev Locks the implementation; the proxy must initialize atomically at deployment.
    constructor() {
        _disableInitializers();
    }

    /// @inheritdoc INttPauser
    function initialize(address owner_, address[] calldata members_) external initializer {
        if (owner_ == address(0)) revert ZeroAddress();

        owner = owner_;
        for (uint256 i; i < members_.length; ++i) {
            _setMember(members_[i], true);
        }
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

    /// @dev The owner also owns the Hydration managers, so upgrading grants it nothing new over them.
    function _authorizeUpgrade(address) internal view override onlyOwner {}

    /// @inheritdoc INttPauser
    function setMember(address account, bool allowed) external onlyOwner {
        _setMember(account, allowed);
    }

    function _setMember(address account, bool allowed) private {
        if (account == address(0)) revert ZeroAddress();

        isMember[account] = allowed;
        emit MemberSet(account, allowed);
    }
}
