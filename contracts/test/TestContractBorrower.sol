// SPDX-License-Identifier: MIT
pragma solidity =0.7.6;

/// @notice A contract account that cannot receive ETH: it has neither receive() nor a payable fallback.
contract TestContractBorrower {
    function exec(address target, bytes calldata data) external {
        (bool ok, bytes memory result) = target.call(data);
        if (!ok) assembly { revert(add(result, 32), mload(result)) }
    }
}
