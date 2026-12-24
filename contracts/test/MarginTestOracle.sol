// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.7.6;

import "../dex-core/Dex223Oracle.sol";

/// The pool oracle with the liquidation functions the margin module needs, at the same price as its strict
/// one. For the margin tests that are about the module and not about AnchoredOracle.
contract MarginTestOracle is Oracle {
    uint256 public constant liquidationGrace = 1;

    constructor(address _factory, uint32 _twapWindow) Oracle(_factory, _twapWindow) {}

    function getLiquidationAmountOut(address buy, address sell, uint256 amountToSell) external view returns (uint256) {
        return getAmountOut(buy, sell, amountToSell);
    }
}
