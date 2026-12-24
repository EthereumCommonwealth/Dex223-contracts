// SPDX-License-Identifier: MIT
pragma solidity =0.7.6;

/// @notice Token list contract whose answers can be changed, standing in for an autolisting contract.
contract TestTokenList {
    mapping(address => bool) public isListed;

    function set(address token, bool listed) external {
        isListed[token] = listed;
    }
}
