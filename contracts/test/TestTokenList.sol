// SPDX-License-Identifier: MIT
pragma solidity =0.7.6;

/// @notice Token list contract whose answers can be changed, standing in for an autolisting contract.
contract TestTokenList {
    mapping(address => bool) private listed;
    bool public broken;

    function set(address token, bool value) external {
        listed[token] = value;
    }

    function setBroken(bool value) external {
        broken = value;
    }

    function isListed(address token) external view returns (bool) {
        require(!broken, "broken list");
        return listed[token];
    }
}
