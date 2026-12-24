// SPDX-License-Identifier: BUSL-1.1
pragma solidity ^0.7.6;

import "../interfaces/ITokenConverter.sol";
import "../libraries/FullMath.sol";

interface IAggregatorV3 {
    function decimals() external view returns (uint8);
    function latestRoundData()
        external
        view
        returns (uint80 roundId, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 answeredInRound);
}

/// A second, independent USD price for a token. See UniswapV3TwapSource.
interface IUsdPriceSource {
    /// @return priceE18 USD per whole token, 18 decimals. Reverts, or returns 0, when it has no price.
    /// @return updatedAt when that price was true
    function priceUsd(address token) external view returns (uint256 priceE18, uint256 updatedAt);
}

/// The two functions of Dex223Oracle.sol that the margin module calls.
interface IDex223PoolOracle {
    function getAmountOut(address buy, address sell, uint256 amountToSell) external view returns (uint256);
    function findPoolWithHighestLiquidity(address tokenA, address tokenB)
        external
        view
        returns (address poolAddress, uint128 liquidity, uint24 fee);
}

/// @title Oracle that values collateral at outside prices and uses Dex223's own pools only as a check
/// @notice Dex223Oracle.sol prices a pair from Dex223 pools alone. Its TWAP defeats a price moved for a
///         moment, not one held for longer than the window: on Sepolia, WETH sat at $23,149 for weeks with
///         ETH near $1,500. Here the price is each token's Chainlink feed, and it counts only while a second
///         source agrees with it and Dex223's own pool is close to it.
/// @dev Two valuations, because refusing to answer is safe for one use and unsafe for the other:
///      - getAmountOut is strict. It reverts unless every check passes. For anything that adds risk: a new
///        loan, or taking collateral out.
///      - getLiquidationAmountOut keeps answering. A fresh Chainlink price is always the liquidation price:
///        neither Dex223's pool nor the second source can move it or stop it, because anyone with capital
///        can push a pool, and a TWAP lags in a crash. Only when the feed itself is down does the second
///        source stand in, after `liquidationGrace`.
///      A token with no feed has no price here, so it cannot be collateral or a loan asset.
///      Give a TWAP second source a window no longer than `liquidationGrace`, so that one push of its pool
///      cannot last through the grace period.
///      The margin module needs a new version before this contract is its oracle. Today it calls
///      getAmountOut for liquidations and closing too, and it requires a forced sale to return 95% of the
///      oracle's quote. That quote no longer follows the Dex223 pool down, so holding the pool 5% low would
///      stop every forced sale: the new version needs a sale floor or a route that does not depend on it.
contract AnchoredOracle {
    enum Status { Ok, NoFeed, FeedDown, SecondDown, SecondDisagrees, PoolDown, PoolDisagrees }

    struct TokenConfig {
        address token;             // the ERC-20 address this config is stored under
        address feed;              // Chainlink-style TOKEN / USD aggregator. Zero: token not supported.
        uint32 feedMaxAge;         // seconds after which the feed's answer is stale: its heartbeat plus slack
        uint8 feedDecimals;
        uint8 tokenDecimals;
        address second;            // IUsdPriceSource. Zero: no second source is required for this token.
        uint32 secondMaxAge;
        uint16 maxDeviationBps;    // largest accepted gap between the two, as a share of the feed's price
    }

    struct Incident {
        uint64 since;              // first poke() that saw the token's feed down
        uint64 lastSeen;           // latest one
        uint64 blindSince;         // first of the latest run of them that saw the second source down (or absent) too
    }

    uint256 private constant BPS = 10000;
    uint256 private constant MAX_PRICE_E18 = 1e36;
    uint8 private constant MAX_DECIMALS = 24;
    uint32 private constant MAX_AGE = 2 days;
    uint16 private constant MAX_DEVIATION_BPS = 2000;
    /// @notice An incident counts as continuous only while pokes are at most this far apart, so a record
    ///         left over from an old one cannot skip the grace period of a new one.
    uint256 public constant INCIDENT_GAP = 15 minutes;
    /// @notice Wait before a change that open positions rely on. See setToken and setMaxPoolDeviation.
    uint256 public constant CHANGE_DELAY = 2 days;
    /// @notice How long both sources of a token must have been down before setToken skips the wait. Longer than
    ///         a TWAP window (UniswapV3TwapSource allows two hours; keep any other source well below six), so that one push of the second source's pool cannot make it look down for all of it.
    uint256 public constant BLIND_DELAY = 6 hours;
    /// @dev Gas for reading one source. A call that cannot give this much is refused, so that nobody can make a
    ///      working source look down by running it out of gas. A TWAP read is under 100,000 on Ethereum; the
    ///      rest is room for chains where storage reads cost more.
    uint256 private constant SOURCE_GAS = 1000000;
    /// @notice A change not carried out this long after its delay has to be queued again.
    uint256 public constant CHANGE_WINDOW = 7 days;

    IDex223PoolOracle public immutable poolOracle;
    ITokenStandardConverter public immutable converter;
    /// @notice How long a feed must have been down before liquidations use the second source.
    uint256 public immutable liquidationGrace;

    /// @notice Largest accepted gap between a pair's outside price and Dex223's own pool TWAP.
    uint16 public maxPoolDeviationBps;
    /// @notice The last limit set during setup or after the wait. Going back up to it needs no new wait, until a
    ///         lower limit has stood for CHANGE_DELAY and takes its place.
    uint16 public approvedPoolDeviationBps;
    /// @notice Since when maxPoolDeviationBps has been below the approved limit. Zero: it is not.
    uint64 public poolDeviationLoweredAt;

    mapping(address => TokenConfig) public tokens;
    mapping(address => Incident) public incidents;
    /// @notice Tokens configured at any time, including removed ones.
    mapping(address => bool) public known;
    bool public setupFinished;
    /// @notice When each pending change was queued, by change id (see ChangeQueued).
    mapping(bytes32 => uint256) public queuedAt;
    /// @notice Changes applied so far, by token (zero address: the pool limit). Part of every change id, so
    ///         applying one change voids the others still queued for the same token.
    mapping(address => uint256) public changeCount;

    address public owner;
    address public pendingOwner;

    event OwnershipTransferStarted(address indexed previousOwner, address indexed newOwner);
    event OwnershipTransferred(address indexed previousOwner, address indexed newOwner);
    event TokenSet(address indexed token, address feed, uint32 feedMaxAge, address second, uint32 secondMaxAge, uint16 maxDeviationBps);
    event TokenRemoved(address indexed token);
    event MaxPoolDeviationSet(uint16 bps);
    event ChangeQueued(address indexed token, bytes32 indexed id, uint256 readyAt);
    event SetupFinished();
    event ChangeCancelled(bytes32 indexed id);
    event IncidentSeen(address indexed token, uint64 since);
    event IncidentCleared(address indexed token);

    modifier onlyOwner() {
        require(msg.sender == owner, "AO: not owner");
        _;
    }

    constructor(address _poolOracle, address _converter, uint256 _liquidationGrace, uint16 _maxPoolDeviationBps) {
        require(_hasCode(_poolOracle) && _hasCode(_converter), "AO: not a contract");
        require(_liquidationGrace >= INCIDENT_GAP && _liquidationGrace <= 1 days, "AO: bad grace");
        poolOracle = IDex223PoolOracle(_poolOracle);
        converter = ITokenStandardConverter(_converter);
        liquidationGrace = _liquidationGrace;
        _setMaxPoolDeviation(_maxPoolDeviationBps);
        approvedPoolDeviationBps = _maxPoolDeviationBps;
        owner = msg.sender;
        emit OwnershipTransferred(address(0), msg.sender);
    }

    /* Owner */

    function transferOwnership(address newOwner) external onlyOwner {
        require(newOwner != address(0), "AO: zero owner");
        pendingOwner = newOwner;
        emit OwnershipTransferStarted(owner, newOwner);
    }

    function acceptOwnership() external {
        require(msg.sender == pendingOwner, "AO: not pending owner");
        emit OwnershipTransferred(owner, msg.sender);
        owner = msg.sender;
        pendingOwner = address(0);
    }

    /// @notice After finishSetup a higher limit is queued and delayed like a token change. A lower one is
    ///         immediate: it can only refuse more, and is the quick answer to a pool being pushed. So is going
    ///         back up to the last approved limit, so a mistake or a short tightening can be undone.
    function setMaxPoolDeviation(uint16 bps) external onlyOwner {
        require(bps > 0 && bps <= MAX_DEVIATION_BPS, "AO: bad deviation");
        if (poolDeviationLoweredAt != 0 && block.timestamp >= poolDeviationLoweredAt + CHANGE_DELAY) {
            approvedPoolDeviationBps = maxPoolDeviationBps;
            poolDeviationLoweredAt = 0;
        }
        if (!setupFinished) {
            approvedPoolDeviationBps = bps;
        } else if (bps > approvedPoolDeviationBps) {
            if (!_changeReady(address(0), keccak256(abi.encode("maxPoolDeviation", bps)))) return;
            approvedPoolDeviationBps = bps;
        }
        // Further changes below the approved limit do not restart the clock, or they could keep it alive forever.
        if (bps >= approvedPoolDeviationBps) poolDeviationLoweredAt = 0;
        else if (poolDeviationLoweredAt == 0) poolDeviationLoweredAt = uint64(block.timestamp);
        changeCount[address(0)]++;
        _setMaxPoolDeviation(bps);
    }

    /// @notice Support `token` (its ERC-20 address; the ERC-223 version follows through the converter).
    /// @dev Immediate for a new token until finishSetup. After that, and for any token configured before, the
    ///      first call only queues the change and the same call after CHANGE_DELAY carries it out, so nobody
    ///      can reprice open positions, or add a worthless token that a live order accepts, at once.
    ///      One exception: a token that nothing can price (see _stuck) gets its new sources at once. The owner
    ///      is trusted with that price, because the alternative is positions nobody can close for two days.
    ///      Check the feed's aggregator before adding it: one that stops at a minimum or maximum answer keeps
    ///      reporting that limit as a fresh price.
    ///      Refused unless the sources answer and agree at that moment.
    function setToken(
        address token,
        uint8 tokenDecimals,
        address feed,
        uint32 feedMaxAge,
        address second,
        uint32 secondMaxAge,
        uint16 maxDeviationBps
    ) external onlyOwner {
        require(token != address(0) && _hasCode(feed), "AO: not a contract");
        require(tokenDecimals <= MAX_DECIMALS, "AO: bad decimals");
        require(feedMaxAge > 0 && feedMaxAge <= MAX_AGE, "AO: bad age");
        if (second != address(0)) {
            require(_hasCode(second), "AO: not a contract");
            require(secondMaxAge > 0 && secondMaxAge <= MAX_AGE, "AO: bad age");
            require(maxDeviationBps > 0 && maxDeviationBps <= MAX_DEVIATION_BPS, "AO: bad deviation");
        } else {
            require(secondMaxAge == 0 && maxDeviationBps == 0, "AO: no second source");
        }
        _checkDecimals(token, tokenDecimals);
        _checkVersion(token);
        bool delayed = (setupFinished || known[token]) && !_stuck(token, tokenDecimals);
        if (delayed && !_changeReady(token, keccak256(abi.encode(
            "set", token, tokenDecimals, feed, feedMaxAge, second, secondMaxAge, maxDeviationBps
        )))) return;
        _store(token, tokenDecimals, feed, feedMaxAge, second, secondMaxAge, maxDeviationBps);
    }

    function _store(
        address token,
        uint8 tokenDecimals,
        address feed,
        uint32 feedMaxAge,
        address second,
        uint32 secondMaxAge,
        uint16 maxDeviationBps
    ) internal {
        uint8 feedDecimals = IAggregatorV3(feed).decimals();
        require(feedDecimals <= MAX_DECIMALS, "AO: bad decimals");

        tokens[token] = TokenConfig(token, feed, feedMaxAge, feedDecimals, tokenDecimals, second, secondMaxAge, maxDeviationBps);
        delete incidents[token];
        known[token] = true;
        changeCount[token]++;
        (Status status, , ) = _tokenPrices(tokens[token]);
        require(status == Status.Ok, "AO: sources not ready");
        emit TokenSet(token, feed, feedMaxAge, second, secondMaxAge, maxDeviationBps);
    }

    /// @notice Stop pricing `token`. Every position holding it can then be neither valued nor liquidated,
    ///         so close those first. Queued and delayed like a change.
    function removeToken(address token) external onlyOwner {
        require(tokens[token].feed != address(0), "AO: unknown token");
        if (!_changeReady(token, keccak256(abi.encode("remove", token)))) return;
        delete tokens[token];
        delete incidents[token];
        changeCount[token]++;
        emit TokenRemoved(token);
    }

    /// @notice From now on new tokens and setMaxPoolDeviation wait CHANGE_DELAY as well. One way. A deployment is
    ///         not complete without it: call it once the tokens are set, before the margin module uses this
    ///         oracle, and check that setupFinished() is true.
    function finishSetup() external onlyOwner {
        setupFinished = true;
        emit SetupFinished();
    }

    function cancelChange(bytes32 id) external onlyOwner {
        require(queuedAt[id] != 0, "AO: not queued");
        delete queuedAt[id];
        emit ChangeCancelled(id);
    }

    /* Valuation */

    /// @notice Value of `amountToSell` units of `sell` in units of `buy`, rounded down. Reverts unless the
    ///         outside sources and Dex223's own pool all agree.
    function getAmountOut(address buy, address sell, uint256 amountToSell) external view returns (uint256) {
        require(amountToSell > 0, "AO: zero amount");
        (Status status, uint256 out) = _strict(buy, sell, amountToSell);
        _requireOk(status);
        return out;
    }

    /// @notice As getAmountOut, for liquidations: at the feeds' prices, whatever Dex223's pool and the second
    ///         source say. A feed that is down is replaced by its second source once it has been down for
    ///         `liquidationGrace`. Reverts before that, and when neither works.
    function getLiquidationAmountOut(address buy, address sell, uint256 amountToSell) external view returns (uint256) {
        require(amountToSell > 0, "AO: zero amount");
        (address buy20, address sell20) = _pair(buy, sell);
        TokenConfig memory b = tokens[buy20];
        TokenConfig memory s = tokens[sell20];
        return _value(amountToSell, s, _liquidationPrice(sell20, s), b, _liquidationPrice(buy20, b));
    }

    /// @notice Why getAmountOut would refuse this pair now, or Ok. For the app, the bots and monitoring.
    function status(address buy, address sell) external view returns (Status s) {
        (s, ) = _strict(buy, sell, 1);
    }

    /// @notice The pool a forced sale goes through. Unchanged: Dex223Oracle.sol picks it.
    function findPoolWithHighestLiquidity(address tokenA, address tokenB)
        external
        view
        returns (address poolAddress, uint128 liquidity, uint24 fee)
    {
        return poolOracle.findPoolWithHighestLiquidity(tokenA, tokenB);
    }

    /// @notice Record whether `token`'s feed is down. Anyone may call it. The grace period counts from the
    ///         first of a run of calls at most INCIDENT_GAP apart, so a liquidator has to keep calling it for
    ///         as long as the trouble lasts.
    function poke(address token) external {
        address token20 = _erc20Of(token);
        TokenConfig memory c = tokens[token20];
        require(c.feed != address(0), "AO: no feed");
        Incident storage incident = incidents[token20];
        if (_feedPrice(c) != 0) {
            if (incident.since != 0) {
                delete incidents[token20];
                emit IncidentCleared(token20);
            }
            return;
        }
        if (incident.since == 0 || block.timestamp - incident.lastSeen > INCIDENT_GAP) {
            incident.since = uint64(block.timestamp);
            incident.blindSince = 0;
        }
        if (_secondPrice(c) != 0) incident.blindSince = 0;
        else if (incident.blindSince == 0) incident.blindSince = uint64(block.timestamp);
        incident.lastSeen = uint64(block.timestamp);
        emit IncidentSeen(token20, incident.since);
    }

    /* Internal */

    function _strict(address buy, address sell, uint256 amountToSell) internal view returns (Status, uint256 out) {
        (address buy20, address sell20) = _pair(buy, sell);
        TokenConfig memory b = tokens[buy20];
        TokenConfig memory s = tokens[sell20];
        (Status st, uint256 buyPrice, ) = _tokenPrices(b);
        if (st != Status.Ok) return (st, 0);
        uint256 sellPrice;
        (st, sellPrice, ) = _tokenPrices(s);
        if (st != Status.Ok) return (st, 0);

        // The pool oracle values linearly in the amount, so a large round amount compares the two prices
        // without the rounding a dust-sized position would add.
        uint256 probe = 10 ** (uint256(s.tokenDecimals) + 9);
        uint256 anchored = _value(probe, s, sellPrice, b, buyPrice);
        try poolOracle.getAmountOut(buy, sell, probe) returns (uint256 pooled) {
            if (!_close(anchored, pooled, maxPoolDeviationBps)) return (Status.PoolDisagrees, 0);
        } catch {
            return (Status.PoolDown, 0);
        }
        return (Status.Ok, _value(amountToSell, s, sellPrice, b, buyPrice));
    }

    /// @dev Both USD prices of a token, 18 decimals; 0 for a source that is down or not configured.
    function _tokenPrices(TokenConfig memory c) internal view returns (Status, uint256 feedPrice, uint256 secondPrice) {
        if (c.feed == address(0)) return (Status.NoFeed, 0, 0);
        feedPrice = _feedPrice(c);
        if (c.second == address(0)) return (feedPrice == 0 ? Status.FeedDown : Status.Ok, feedPrice, 0);
        secondPrice = _secondPrice(c);
        if (feedPrice == 0) return (Status.FeedDown, 0, secondPrice);
        if (secondPrice == 0) return (Status.SecondDown, feedPrice, 0);
        return (_close(feedPrice, secondPrice, c.maxDeviationBps) ? Status.Ok : Status.SecondDisagrees, feedPrice, secondPrice);
    }

    function _liquidationPrice(address token20, TokenConfig memory c) internal view returns (uint256 price) {
        require(c.feed != address(0), "AO: no feed");
        price = _feedPrice(c);
        if (price != 0) return price;
        if (c.second != address(0)) price = _secondPrice(c);
        require(price != 0, "AO: no working source");
        require(_graceOver(token20), "AO: liquidation grace");
    }

    /// @dev True when the change was queued long enough ago; otherwise queues it, or reverts while it waits.
    function _changeReady(address token, bytes32 change) internal returns (bool) {
        bytes32 id = keccak256(abi.encode(change, changeCount[token]));
        uint256 queued = queuedAt[id];
        if (queued == 0 || block.timestamp > queued + CHANGE_DELAY + CHANGE_WINDOW) {
            queuedAt[id] = block.timestamp;
            emit ChangeQueued(token, id, block.timestamp + CHANGE_DELAY);
            return false;
        }
        require(block.timestamp >= queued + CHANGE_DELAY, "AO: change waiting");
        delete queuedAt[id];
        return true;
    }

    /// @dev The other version of a configured token is not a new token: its own entry would be read first. A token
    ///      that already has its own entry (set before its wrapper was) can still be changed.
    function _checkVersion(address token) internal view {
        if (tokens[token].feed != address(0)) return;
        address erc20 = _erc20VersionOf(token);
        require(erc20 == address(0) || !known[erc20], "AO: use the ERC-20 address");
    }

    /// @dev True when nothing can value the positions in `token`: its feed and its second source (if any) are
    ///      down now, and every poke for the grace period (BLIND_DELAY with a second source) saw both down. While the second source works,
    ///      liquidations do too, and a new feed waits even if it agrees with that source: a feed that agrees now
    ///      can report anything a block later. Never for a change of decimals, which no outage explains.
    function _stuck(address token, uint8 tokenDecimals) internal view returns (bool) {
        TokenConfig memory c = tokens[token];
        if (c.feed == address(0) || c.tokenDecimals != tokenDecimals) return false;
        Incident memory i = incidents[token];
        uint256 wait = c.second == address(0) || liquidationGrace > BLIND_DELAY ? liquidationGrace : BLIND_DELAY;
        return _heldFor(i.blindSince, i.lastSeen, wait) && _feedPrice(c) == 0 && _secondPrice(c) == 0;
    }

    /// @dev A token that reports its decimals must report these. Liquidation values have no other check on them.
    function _checkDecimals(address token, uint8 tokenDecimals) internal view {
        (bool ok, bytes memory data) = token.staticcall(abi.encodeWithSignature("decimals()"));
        if (ok && data.length == 32) require(abi.decode(data, (uint256)) == tokenDecimals, "AO: bad decimals");
    }

    function _read(address source, bytes memory call) internal view returns (bool, bytes memory) {
        // A call passes on at most 63/64 of the gas that is left.
        require(gasleft() > SOURCE_GAS * 64 / 63 + 10000, "AO: low gas");
        return source.staticcall{gas: SOURCE_GAS}(call);
    }

    /// @dev Both prices are read with a plain call: in this Solidity version try/catch still reverts when the
    ///      source has no code or returns too little data, and a source that does that is simply down.
    function _feedPrice(TokenConfig memory c) internal view returns (uint256) {
        (bool ok, bytes memory data) = _read(c.feed, abi.encodeWithSelector(IAggregatorV3.latestRoundData.selector));
        if (!ok || data.length < 160) return 0;
        (, int256 answer, , uint256 updatedAt, ) = abi.decode(data, (uint256, int256, uint256, uint256, uint256));
        if (answer <= 0 || !_fresh(updatedAt, c.feedMaxAge)) return 0;
        // Bounded before scaling, so the multiplication cannot overflow.
        if (uint256(answer) > MAX_PRICE_E18) return 0;
        uint256 price = FullMath.mulDiv(uint256(answer), 1e18, 10 ** uint256(c.feedDecimals));
        return price > MAX_PRICE_E18 ? 0 : price;
    }

    /// @dev Zero as well when no second source is configured.
    function _secondPrice(TokenConfig memory c) internal view returns (uint256) {
        if (c.second == address(0)) return 0;
        (bool ok, bytes memory data) = _read(c.second, abi.encodeWithSelector(IUsdPriceSource.priceUsd.selector, c.token));
        if (!ok || data.length < 64) return 0;
        (uint256 price, uint256 updatedAt) = abi.decode(data, (uint256, uint256));
        return price > MAX_PRICE_E18 || !_fresh(updatedAt, c.secondMaxAge) ? 0 : price;
    }

    function _fresh(uint256 updatedAt, uint256 maxAge) internal view returns (bool) {
        return updatedAt != 0 && updatedAt <= block.timestamp && block.timestamp - updatedAt <= maxAge;
    }

    function _close(uint256 base, uint256 other, uint256 bps) internal pure returns (bool) {
        uint256 gap = base > other ? base - other : other - base;
        // Rounded up, so a gap just past the limit is never let through.
        if (base == 0 || gap > base) return false;
        return FullMath.mulDivRoundingUp(gap, BPS, base) <= bps;
    }

    function _value(uint256 amount, TokenConfig memory s, uint256 sellPrice, TokenConfig memory b, uint256 buyPrice)
        internal
        pure
        returns (uint256)
    {
        // Prices are at most 1e36 and 10**decimals at most 1e24, so both products fit.
        return FullMath.mulDiv(amount, sellPrice * 10 ** uint256(b.tokenDecimals), buyPrice * 10 ** uint256(s.tokenDecimals));
    }

    function _graceOver(address token20) internal view returns (bool) {
        Incident memory i = incidents[token20];
        return _heldFor(i.since, i.lastSeen, liquidationGrace);
    }

    function _heldFor(uint256 since, uint256 lastSeen, uint256 wait) internal view returns (bool) {
        return since != 0 && block.timestamp - lastSeen <= INCIDENT_GAP && block.timestamp - since >= wait;
    }

    function _pair(address buy, address sell) internal view returns (address buy20, address sell20) {
        buy20 = _erc20Of(buy);
        sell20 = _erc20Of(sell);
        require(buy20 != sell20, "AO: identical tokens");
    }

    /// @dev The configured address for either version of a token.
    function _erc20Of(address token) internal view returns (address) {
        if (tokens[token].feed != address(0)) return token;
        address erc20 = _erc20VersionOf(token);
        return erc20 == address(0) ? token : erc20;
    }

    /// @dev The ERC-20 address of an ERC-223 token, or zero.
    function _erc20VersionOf(address token) internal view returns (address erc20) {
        erc20 = converter.getERC20OriginFor(token);
        // A token created as ERC-223 has an ERC-20 wrapper instead of an ERC-20 origin.
        if (erc20 == address(0)) erc20 = converter.getERC20WrapperFor(token);
    }

    function _requireOk(Status s) internal pure {
        if (s == Status.Ok) return;
        if (s == Status.NoFeed) revert("AO: no feed");
        if (s == Status.FeedDown) revert("AO: feed down");
        if (s == Status.SecondDown) revert("AO: second source down");
        if (s == Status.SecondDisagrees) revert("AO: sources disagree");
        if (s == Status.PoolDown) revert("AO: no pool price");
        revert("AO: pool price off");
    }

    function _setMaxPoolDeviation(uint16 bps) internal {
        require(bps > 0 && bps <= MAX_DEVIATION_BPS, "AO: bad deviation");
        maxPoolDeviationBps = bps;
        emit MaxPoolDeviationSet(bps);
    }

    function _hasCode(address a) internal view returns (bool) {
        uint256 size;
        assembly { size := extcodesize(a) }
        return size > 0;
    }
}
