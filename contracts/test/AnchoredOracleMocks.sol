// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.7.6;

contract MockUsdFeed {
    uint8 public immutable decimals;
    int256 public answer;
    uint256 public updatedAt;
    bool public broken;

    constructor(uint8 _decimals, int256 _answer) {
        decimals = _decimals;
        set(_answer);
    }

    function set(int256 _answer) public {
        answer = _answer;
        updatedAt = block.timestamp;
    }

    function setUpdatedAt(uint256 t) external { updatedAt = t; }
    function setBroken(bool b) external { broken = b; }

    function latestRoundData() external view returns (uint80, int256, uint256, uint256, uint80) {
        require(!broken, "No data present");
        return (1, answer, updatedAt, updatedAt, 1);
    }
}

contract MockUsdSource {
    uint256 public price;
    uint256 public updatedAt;
    bool public broken;

    constructor(uint256 _price) { set(_price); }

    function set(uint256 _price) public {
        price = _price;
        updatedAt = block.timestamp;
    }

    function setUpdatedAt(uint256 t) external { updatedAt = t; }
    function setBroken(bool b) external { broken = b; }

    function priceUsd(address) external view returns (uint256, uint256) {
        require(!broken, "broken");
        return (price, updatedAt);
    }
}

/// A pool oracle with a settable price: `num / den` base units of `buy` for one base unit of `sell`.
contract MockPoolOracle {
    mapping(address => mapping(address => uint256[2])) public rate;
    bool public broken;

    function set(address buy, address sell, uint256 num, uint256 den) external { rate[buy][sell] = [num, den]; }
    function setBroken(bool b) external { broken = b; }

    function getAmountOut(address buy, address sell, uint256 amount) external view returns (uint256) {
        require(!broken && rate[buy][sell][1] != 0, "Oracle: no pool found");
        return amount * rate[buy][sell][0] / rate[buy][sell][1];
    }

    function findPoolWithHighestLiquidity(address, address) external view returns (address, uint128, uint24) {
        return (address(this), 7, 3000);
    }
}

contract MockOriginConverter {
    mapping(address => address) public getERC20OriginFor;
    mapping(address => address) public getERC20WrapperFor;
    function set(address erc223, address erc20) external { getERC20OriginFor[erc223] = erc20; }
    function setWrapper(address erc223, address erc20) external { getERC20WrapperFor[erc223] = erc20; }
}

contract MockDecimalsToken {
    uint8 public immutable decimals;
    constructor(uint8 _decimals) { decimals = _decimals; }
}

/// A Uniswap V3 pool whose price tick and in-range liquidity have been constant for `age` seconds.
contract MockObservedPool {
    address public immutable token0;
    address public immutable token1;
    int24 public tick;
    uint128 public liquidity;
    uint32 public age;

    constructor(address _token0, address _token1) {
        token0 = _token0;
        token1 = _token1;
    }

    function set(int24 _tick, uint128 _liquidity, uint32 _age) external {
        tick = _tick;
        liquidity = _liquidity;
        age = _age;
    }

    function observe(uint32[] calldata secondsAgos)
        external
        view
        returns (int56[] memory tickCumulatives, uint160[] memory secondsPerLiquidityCumulativeX128s)
    {
        tickCumulatives = new int56[](secondsAgos.length);
        secondsPerLiquidityCumulativeX128s = new uint160[](secondsAgos.length);
        for (uint256 i = 0; i < secondsAgos.length; i++) {
            require(secondsAgos[i] <= age, "OLD");
            uint32 t = age - secondsAgos[i];
            tickCumulatives[i] = int56(tick) * int56(t);
            secondsPerLiquidityCumulativeX128s[i] = (uint160(t) << 128) / (liquidity > 0 ? liquidity : 1);
        }
    }
}
