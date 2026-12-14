// SPDX-License-Identifier: MIT
pragma solidity ^0.8.22;

/// @title Single-seat emergency pause for Hydration NTT managers
/// @notice Holds the manager `pauser` role. Any member pauses; only the owner, the EmergencyAdmin
///         account driven by a Technical Committee motion, adds or removes a member or upgrades.
///         Resuming stays with each manager's owner.
interface INttPauser {
    error ZeroAddress();
    error EmptyList();
    error NotOwner(address caller);
    error NotMember(address caller);

    event MemberSet(address indexed account, bool allowed);
    event ManagerPaused(address indexed manager, address indexed caller);
    event AlreadyPaused(address indexed manager);
    event PauseFailed(address indexed manager, bytes reason);
    event Paused(address indexed caller, uint256 paused, uint256 skipped, uint256 failed);

    /// @notice Atomically configures a freshly deployed ERC-1967 proxy.
    /// @param owner The only account that can add or remove members or upgrade; there is no setter.
    /// @param members Accounts allowed to pause; may be empty, the owner can always pause.
    function initialize(address owner, address[] calldata members) external;

    /// @notice Pauses each given manager, best effort: one failing manager never blocks the rest.
    /// @dev Member or owner only. A manager that is already paused counts as skipped; any other
    ///      revert, including an address without code or one that does not name this contract as
    ///      its pauser, counts as failed and is reported in `PauseFailed`.
    /// @param managers NTT managers to pause; non-empty.
    /// @return paused Managers this call paused.
    /// @return skipped Managers that were already paused.
    /// @return failed Managers whose `pause()` reverted for another reason.
    function pause(address[] calldata managers) external returns (uint256 paused, uint256 skipped, uint256 failed);

    /// @notice Adds or removes one member. Owner only.
    /// @param account The member's EVM address; not the zero address.
    /// @param allowed True to add, false to remove.
    function setMember(address account, bool allowed) external;

    function owner() external view returns (address);

    function isMember(address account) external view returns (bool);
}
