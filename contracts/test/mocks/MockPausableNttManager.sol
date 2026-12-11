// SPDX-License-Identifier: MIT
pragma solidity ^0.8.22;

/// @notice Mock NTT manager reproducing only the pause surface of NTT's `PausableOwnable`
/// @dev Same guards and errors as the deployed managers: `pause` is owner-or-pauser and reverts when
///      already paused, `unpause` is owner-only, either role may move the pauser role.
contract MockPausableNttManager {
    address public owner;
    address public pauser;
    bool internal paused;

    /// @dev When set, `pause()` reverts with exactly these bytes, modelling an unrelated failure.
    bytes internal pauseRevertData;

    error InvalidPauser(address account);
    error OwnableUnauthorizedAccount(address account);
    error RequireContractIsNotPaused();
    error RequireContractIsPaused();

    event Paused(bool paused);
    event NotPaused(bool notPaused);
    event PauserTransferred(address indexed oldPauser, address indexed newPauser);

    constructor(address owner_, address pauser_) {
        owner = owner_;
        pauser = pauser_;
    }

    function pause() external {
        if (msg.sender != pauser && msg.sender != owner) revert InvalidPauser(msg.sender);
        bytes memory data = pauseRevertData;
        if (data.length != 0) {
            assembly ("memory-safe") {
                revert(add(data, 0x20), mload(data))
            }
        }
        if (paused) revert RequireContractIsNotPaused();
        paused = true;
        emit Paused(true);
    }

    function unpause() external {
        if (msg.sender != owner) revert OwnableUnauthorizedAccount(msg.sender);
        if (!paused) revert RequireContractIsPaused();
        paused = false;
        emit NotPaused(false);
    }

    function transferPauserCapability(address newPauser) external {
        if (msg.sender != pauser && msg.sender != owner) revert InvalidPauser(msg.sender);
        emit PauserTransferred(pauser, newPauser);
        pauser = newPauser;
    }

    function isPaused() external view returns (bool) {
        return paused;
    }

    /// @dev Stands in for a guarded entry point such as `transfer`.
    function guarded() external view {
        if (paused) revert RequireContractIsNotPaused();
    }

    // ─── Test controls ───────────────────────────────────────────

    function setPauseRevertData(bytes calldata data) external {
        pauseRevertData = data;
    }
}
