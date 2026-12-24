// SPDX-License-Identifier: BUSL-1.1
pragma solidity ^0.7.6;

import "../dex-periphery/base/OracleLibrary.sol";

interface ITwapPoolTokens {
    function token0() external view returns (address);
    function token1() external view returns (address);
}

interface ITwapTokenDecimals {
    function decimals() external view returns (uint8);
}

/// @title USD price of one token from a Uniswap V3 pool against a dollar stablecoin
/// @notice A second source for AnchoredOracle, independent of Chainlink and of Dex223's own pools. Point it
///         at a deep mainnet pool, such as WETH/USDC 0.05%.
/// @dev It counts the stablecoin as exactly one dollar. If the stablecoin loses its peg this price moves away
///      from the token's Chainlink feed, and AnchoredOracle stops new loans, which is the wanted result. If
///      the token's feed is down at the same time, liquidations use this price with the peg error in it.
contract UniswapV3TwapSource {
    address public immutable pool;
    address public immutable token;
    address public immutable stable;
    uint32 public immutable window;
    /// @notice Harmonic-mean liquidity the pool must have held over the window. Below it there is no price.
    uint128 public immutable minLiquidity;
    /// @dev Quoted amount: 1e12 whole tokens, so that a very cheap token is not rounded to the stablecoin's unit.
    uint128 private immutable baseAmount;
    uint256 private immutable quoteUnit;

    constructor(address _pool, address _token, uint32 _window, uint128 _minLiquidity) {
        require(_window >= 10 minutes && _window <= 2 hours, "TS: bad window");
        require(_minLiquidity > 0, "TS: no liquidity floor");
        address t0 = ITwapPoolTokens(_pool).token0();
        address t1 = ITwapPoolTokens(_pool).token1();
        require(_token == t0 || _token == t1, "TS: token not in pool");
        address _stable = _token == t0 ? t1 : t0;
        uint8 tokenDecimals = ITwapTokenDecimals(_token).decimals();
        uint8 stableDecimals = ITwapTokenDecimals(_stable).decimals();
        require(tokenDecimals <= 24 && stableDecimals <= 18, "TS: bad decimals");
        pool = _pool;
        token = _token;
        stable = _stable;
        window = _window;
        minLiquidity = _minLiquidity;
        baseAmount = uint128(10 ** (uint256(tokenDecimals) + 12));
        quoteUnit = 10 ** (uint256(stableDecimals) + 12);
    }

    /// @notice Mean price over the last `window` seconds. Reverts when the pool's history is too short.
    function priceUsd(address _token) external view returns (uint256 priceE18, uint256 updatedAt) {
        require(_token == token, "TS: other token");
        (int24 tick, uint128 liquidity) = OracleLibrary.consult(pool, window);
        require(liquidity >= minLiquidity, "TS: thin pool");
        uint256 quote = OracleLibrary.getQuoteAtTick(tick, baseAmount, token, stable);
        return (FullMath.mulDiv(quote, 1e18, quoteUnit), block.timestamp);
    }
}
