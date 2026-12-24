// SPDX-License-Identifier: BUSL-1.1
pragma solidity >=0.7.6;
pragma abicoder v2;

import './interfaces/IDex223Factory.sol';
import './interfaces/IDex223Autolisting.sol';
import '../interfaces/ITokenConverter.sol';
import '../interfaces/IERC20Minimal.sol';
import '../interfaces/ISwapRouter.sol';
import '../libraries/TickMath.sol';
import '../tokens/interfaces/IERC223.sol';

// TODO: Add new function that displays Pools for existing assets in a position

interface IOrderParams
{
    struct OrderParams
    {
        bytes32 whitelistId;
        uint256 interestRate;
        uint256 duration;
        uint256 minLoan;
        uint256 liquidationRewardAmount;
        address liquidationRewardAsset;
        address asset;
        uint32 deadline;
        uint16 currencyLimit;
        uint8 leverage;
        address oracle;
        address[] collateral;
    }
}

/// The price oracle, see Dex223AnchoredOracle.sol.
interface IMarginOracle
{
    /// Strict: reverts unless every source agrees. For what adds risk.
    function getAmountOut(address buy, address sell, uint256 amountToSell) external view returns (uint256);
    /// Keeps answering while the Dex223 pool or the second source is off. For liquidating and closing.
    function getLiquidationAmountOut(address buy, address sell, uint256 amountToSell) external view returns (uint256);
    function findPoolWithHighestLiquidity(address tokenA, address tokenB) external view returns (address poolAddress, uint128 liquidity, uint24 fee);
    function liquidationGrace() external view returns (uint256);
}

interface IDex223Pool
{
    function token0() external view returns (address, address);
    function token1() external view returns (address, address);
    function swapExactInput(
        address recipient,
        bool zeroForOne,
        int256 amountSpecified,
        uint256 amountOutMinimum,
        uint160 sqrtPriceLimitX96,
        bool prefer223,
        bytes memory data,
        uint256 deadline
    ) external returns (uint256 amountOut);
}

// WETH9 surface used by orderDepositWETH9: https://etherscan.io/address/0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2
interface IWETH9
{
    function balanceOf(address) external view returns (uint256);
    function deposit() external payable;
    function withdraw(uint wad) external;
}

contract MarginModule is IOrderParams
{
    uint256 constant private MAX_FREEZE_DURATION = 1 hours;
    // Swaps the module performs on a position's behalf during liquidate() and positionClose()
    // (see _swapToBaseAsset) must return at least this share of the order oracle's quote. Without a
    // floor those swaps ran with amountOutMinimum = 0 and no price limit, so anyone watching the
    // mempool could sandwich a liquidation and the lender absorbed the difference.
    // 10000 = 100%. Liquidation has no way around it: marginSwap() is owner-only. If the Dex223 pool
    // is further than this below the oracle, or too thin, the liquidator buys the holdings itself with
    // liquidateBuy(); a position holding only the base asset liquidates without any swap.
    uint256 constant private FORCED_SWAP_MIN_OUT_BPS = 9500;
    // What a liquidator pays, as a share of the oracle's price, when it buys holdings itself (liquidateBuy).
    // The outside price does not follow the Dex223 pool down, so a pool held more than the floor above
    // below the market would otherwise stop every forced sale.
    uint256 constant private LIQUIDATION_BUY_BPS = 9700;
    // A position is liquidatable once its holdings, valued through the order oracle, are worth less
    // than the debt plus this share of it (10000 = 100%). Liquidation used to start only when the
    // holdings no longer covered the debt at all, so every cost of the forced sale came out of the
    // lender: the FORCED_SWAP_MIN_OUT_BPS slippage, pool fees, the block between the freeze and the
    // sale, and any gap between the oracle and the price actually obtained. With the buffer the sale
    // starts while the position still holds that much more than it owes. takeLoan() rejects a loan
    // that would open inside the buffer, so an order's leverage is capped in practice at
    // 1 + 10000 / MAINTENANCE_MARGIN_BPS (11x at 10%); marginSwap() keeps the same rule, so an owner
    // cannot trade into the buffer either.
    uint256 public constant MAINTENANCE_MARGIN_BPS = 1000;
    // A lender may raise its order's buffer up to this (50%), never below the default.
    uint256 constant private MAX_MAINTENANCE_MARGIN_BPS = 5000;
    // Once a position is worth less than its debt, any sale realizes a loss for the lender. For this
    // long after that is first seen, only the lender (or the keeper it names) may complete the
    // liquidation, so the lender decides between taking the loss now and waiting for the price;
    // afterwards anyone may, so a position cannot stay frozen if the lender is away.
    uint256 constant private LENDER_WINDOW = 24 hours;
    uint256 constant private INTEREST_RATE_PRECISION = 10000;
    IDex223Factory public factory;
    ISwapRouter public router;
    // The only price oracle an order may name. Orders used to carry any oracle the lender chose,
    // and that oracle alone decides solvency and the forced-sale floor, so a lender could point it
    // at a contract that reports a crash, liquidate healthy positions and sell their assets at any
    // price. Set once in the constructor and never written again (there is no setter); moving to a
    // new oracle means deploying a new module. Plain storage rather than `immutable`, which would
    // inline 32 bytes at every read and push this contract over the EIP-170 size limit.
    address public priceOracle;

    mapping (uint256 => Order) public orders;
    mapping (uint256 => OrderStatus) public order_status;
    mapping (uint256 => Position) public positions;
    mapping (address => mapping(address => uint256)) public erc223deposit;
    mapping (bytes32 => Tokenlist) public tokenlists;
    mapping (uint256 => address)  public positionInitialCollateral;
    // Debt (principal plus interest) that liquidations of an order's positions could not recover,
    // summed per order. The order balance only ever receives what a sale actually returned, so this
    // is the lender's realised loss; see LiquidationShortfall for the per-position figure.
    mapping (uint256 => uint256)  public orderShortfall;
    // Per-order maintenance margin in basis points; 0 means MAINTENANCE_MARGIN_BPS.
    mapping (uint256 => uint256)  public orderMaintenanceMarginBps;
    // Address the lender allows to complete loss liquidations during LENDER_WINDOW.
    mapping (uint256 => address)  public orderLiquidationKeeper;
    // When liquidate() first saw the position worth less than its debt; 0 while it is not.
    mapping (uint256 => uint256)  public positionUnderwaterSince;

    // Fingerprint of an order's terms. takeLoan() takes the one the borrower saw and refuses any other, so
    // the lender cannot change the terms just before a loan is taken.
    mapping (uint256 => bytes32)  public orderTerms;

    uint256 public orderIndex;
    uint256 public positionIndex;

    // Reentrancy guard. Every fund-moving entry point below hands control to untrusted code at some
    // point - `_receiveAsset` pulls a caller-chosen token, `_sendAsset` on an ERC-223 asset invokes the
    // recipient's `tokenReceived`, and `_sendEth` uses call{value:} with all gas.
    //
    // NOTE: the internal swap body (`_swap`) is not guarded: `_liquidate` and `positionClose` reach it
    // via `_swapToBaseAsset` while already holding the guard. The public `marginSwap` is guarded and
    // restricted to the position owner, and `marginSwap223` goes through it.
    bool private _entered;

    function _nonReentrantBefore() private {
        _check(!_entered, 1);
        _entered = true;
    }

    modifier nonReentrant() {
        _nonReentrantBefore();
        _;
        _entered = false;
    }

    event OrderCreated(
        uint256 indexed orderId,
        address indexed owner,
        address indexed baseAsset,
        bytes32 whitelistId,
        uint256 interestRate,
        uint256 duration,
        uint256 minLoan,
        uint8 leverage,
        address oracle
    );

    event OrderModified(
        uint256 indexed orderId,
        address indexed owner,
        address indexed baseAsset,
        bytes32 tokenWhitelist,
        uint256 interestRate,
        uint256 duration,
        uint256 minLoan,
        uint8 leverage,
        address oracle
    );

    event OrderAliveStatus(
        uint256 indexed orderId,
        bool alive
    );

    event OrderDeposit(
        uint256 indexed orderId,
        address indexed asset,
        uint256 amount
    );

    event OrderWithdraw(
        uint256 indexed orderId,
        address indexed asset,
        uint256 amount
    );

    event TokenlistAdded(bytes32 indexed hash, bool is_contract, address[] tokens);

    event PositionOpened(
        uint256 indexed positionId,
        address indexed owner,
        uint256 loanAmount,
        address baseAsset, 
        address collateral, 
        uint256 collateral_amount
    );

    // `leverage` is scaled by 100: 250 means 2.5x. It used to be the integer-divided ratio, which
    // reported a position opened at 1.99x as 1x and any 2.5x position as 2x.
    event InitialLeverage(
        uint256 positionId,
        uint256 leverage
    );

    // The freeze placed by liquidate() was lifted because the position is no longer liquidatable.
    event PositionUnfrozen(
        uint256 indexed positionId,
        address by
    );

    // A liquidation sold everything the position held and still fell `amount` short of the debt.
    event LiquidationShortfall(
        uint256 indexed positionId,
        uint256 indexed orderId,
        uint256 amount
    );

    event PositionDeposit(
        uint256 indexed positionId,
        address indexed asset,
        uint256 amount
    );

    event PositionFrozen(
        uint256 indexed positionId,
        address indexed liquidator,
        uint256 timestamp
    );
    
    event PositionLiquidated(
        uint256 indexed positionId,
        address indexed liquidator,
        uint256 rewardAmount
    );

    event MarginSwap(
        uint256 indexed positionId,
        address assetIn,
        address assetOut,
        uint256 amountIn,
        uint256 amountOut
    );

    event OrderCollateralsSet(uint256 indexed orderId, address[] collaterals);

    event Liquidation(uint256 indexed positionId,
                      uint256 indexed orderId,
                      address indexed liquidator,
                      address feeReceiver);

    event PositionWithdrawal(uint256 indexed positionId,
                             address indexed asset,
                             uint256 quantity);

    event PositionClosed(uint256 indexed positionId,
                        address  closedBy);

    event NewAsset(uint256 positionId,
                   address asset);

    event AssetRemoved(uint256 positionId,
                       address asset);
   
    struct Tokenlist {
        bool exists;
        bool isContract;
        address[] tokens;
    }

    // TODO: Rename for better readability
    //       liquidation parameters are not related
    //       to the "end of orders lifecycle".
    struct OrderExpiration {
        uint256 liquidationRewardAmount;
        address liquidationRewardAsset;
        uint32 deadline;
    } 

    struct Order {
        address owner;
        uint256 id;
        bytes32 whitelist;
        // interestRate equal 55 means 0,55% or interestRate equal 3500 means 35%
        uint256 interestRate;
        uint256 duration;
        uint256 minLoan; // Protection of liquidation process from overload.
        address baseAsset;
        uint16 currencyLimit;
        uint8 leverage;
        address oracle;
        uint256 balance;
        OrderExpiration expirationData;
        address[] collateralAssets;
    }

    struct OrderStatus
    {
        bool alive;
        // Open positions on the order. Was uint8 and incremented unchecked (solc 0.7), so the 256th
        // position wrapped it to 0: modifyOrder/orderSetCollaterals, which require 0, then let the
        // lender change the liquidation reward under live positions and collect it from the
        // module's pooled balance. uint248 keeps the struct in one slot.
        uint248 positions;
    }

    struct Position {
        uint256 orderId;
        address owner;

        address[] assets;
        uint256[] balances;

        uint256 deadline;
        uint256 createdAt;

        uint256 initialBalance;
        uint256 interest;
        bool open;
        uint256 frozenTime;
        address liquidator;
    }

    struct SwapCallbackData {
        bytes path;
        address payer;
    }

    struct Token {
        address erc20;
        address erc223;
    }

    modifier onlyOrderOwner(uint256 _orderId)
    {
        _requireOrderOwner(_orderId);
        _;
    }

    /// @dev require(ok, "MMnn") with the text built in one place: a copy at every check costs about 50 bytes.
    function _check(bool ok, uint256 code) private pure {
        if (!ok) revert(string(abi.encodePacked("MM", bytes1(uint8(48 + code / 10)), bytes1(uint8(48 + code % 10)))));
    }

    function _requireOrderOwner(uint256 _orderId) private view {
        require(orders[_orderId].owner == msg.sender);
    }

    /// @dev Every change of what a borrower agrees to goes through here: only without open positions, and it gives
    /// the order a new fingerprint. Chained over the caller and the full call data, so the same fingerprint
    /// always means the same terms.
    function _changeTerms(uint256 _orderId) private {
        _check(order_status[_orderId].positions == 0, 4);
        orderTerms[_orderId] = keccak256(abi.encode(orderTerms[_orderId], msg.sender, msg.data));
    }

    /// @dev The reward is paid out when a position closes, so a token the lender controls could refuse the
    /// transfer and keep the borrower from ever closing. ETH or the base asset only.
    function _requireRewardAsset(address reward, address base) private pure {
        _check(reward == address(0) || reward == base, 40);
    }

    /// @notice Runs several calls on this module in one transaction.
    /// @dev Deliberately not payable, unlike the shared Multicall. Each sub-call is a delegatecall
    /// that sees the same msg.value, so orderDepositEth, orderDepositWETH9 and takeLoan each counted
    /// one payment again per sub-call: an order could be credited N times for one deposit, and the
    /// surplus withdrawn from Ether held for other orders and positions.
    function multicall(bytes[] calldata data) external returns (bytes[] memory results) {
        results = new bytes[](data.length);
        for (uint256 i = 0; i < data.length; i++) {
            (bool success, bytes memory result) = address(this).delegatecall(data[i]);
            if (!success) {
                assembly { revert(add(result, 32), mload(result)) }
            }
            results[i] = result;
        }
    }

    constructor(address _factory, address _router, address _priceOracle) {
        uint256 oracleCodeSize;
        assembly { oracleCodeSize := extcodesize(_priceOracle) }
        _check(oracleCodeSize > 0, 2);
        factory = IDex223Factory(_factory);
        router = ISwapRouter(_router);
        // Refuses an oracle without a liquidation price, such as Dex223Oracle on its own: loans would open and
        // then could never be liquidated or closed.
        _check(IMarginOracle(_priceOracle).liquidationGrace() > 0, 2);
        priceOracle = _priceOracle;
    }

    function _requirePriceOracle(address _oracle) private view {
        _check(_oracle == priceOracle, 3);
    }

    // NOTE: deliberately no `receive()`. Every ETH inflow already arrives through a payable entry
    // point that credits an order or position - orderDepositEth and orderDepositWETH9 - and nothing
    // here unwraps WETH back into bare ETH (orderDepositWETH9 only ever calls deposit()). A bare
    // `receive()` would accept ETH that no order or position is credited for, leaving it stranded,
    // and it also makes `MarginModule(address)` a compile error at every call site in this file
    // because the type gains a payable fallback.

    // getPositionActualPools(positionId, feeTiers) used to live here. It was removed to keep the
    // module under EIP-170 once liquidateStep()/unfreeze() were added, and it was wrong anyway: it
    // wrote pool `(asset i, tier j)` to slot `i + j`, so with more than one asset the slots
    // overlapped and most pools were overwritten. Callers (the liquidation bot) derive the pools
    // themselves from getPositionAssets(), orders(id).baseAsset and factory.getPool().

    function getCollaterals(uint256 _orderId) public view returns(address[] memory _collaterals)
    {
        return orders[_orderId].collateralAssets;
    }
    
    function addTokenlist(address[] calldata tokens, bool isContract) public returns(bytes32) {
        //tokenlists.push(list);
        bytes32 _hash = keccak256(abi.encode(isContract, tokens));
        if(tokenlists[_hash].exists) { return _hash; }  // No need to waste gas if the same exact list already exists.
        tokenlists[_hash] = Tokenlist(true, isContract, tokens);

        emit TokenlistAdded(_hash, isContract, tokens);
        return _hash;
    }

    function getTokenlist(bytes32 _hash) public view returns(address[] memory _tokens)
    {
        return tokenlists[_hash].tokens;
    }

    function createOrder(
        /*
        bytes32 whitelistId,
        uint256 interestRate,
        uint256 duration,
        uint256 minLoan,
        uint256 liquidationRewardAmount,
        address liquidationRewardAsset,
        address asset,
        uint32 deadline,
        uint16 currencyLimit,
        uint8 leverage,
        address oracle
        */
        OrderParams memory params
    ) public returns (uint256 orderId){

        require(params.leverage > 1);
        require(params.deadline > block.timestamp);
        _requirePriceOracle(params.oracle);
        _requireRewardAsset(params.liquidationRewardAsset, params.asset);
        _changeTerms(orderIndex);

        OrderExpiration memory expirationData = OrderExpiration(
            params.liquidationRewardAmount,
            params.liquidationRewardAsset,
            params.deadline
        );

        orders[orderIndex] = Order(
            msg.sender,
            orderIndex,
            params.whitelistId,
            params.interestRate,
            params.duration,
            params.minLoan,
            params.asset,
            params.currencyLimit,
            params.leverage,
            params.oracle,
            0,
            expirationData,
            params.collateral
        );

        order_status[orderIndex] = OrderStatus(
            true,
            0
        );

        emit OrderCreated(orderIndex, msg.sender, params.asset, params.whitelistId, params.interestRate, params.duration, params.minLoan, params.leverage, params.oracle);
        emit OrderCollateralsSet(orderIndex, params.collateral);
        orderIndex++;
        return orderIndex - 1;
    }
    
    function orderSetCollaterals(uint256 _orderId, address[] calldata collateral) public onlyOrderOwner(_orderId) {
        _changeTerms(_orderId);
        _check(collateral.length > 0, 5);

        orders[_orderId].collateralAssets = collateral;
        emit OrderCollateralsSet(_orderId, collateral);
    }

    /// @notice Lender protection for an order: its maintenance margin (0 = the default 10 percent,
    /// else 10-50 percent; only while the order has no open positions, so live loans keep their terms)
    /// and the keeper allowed to complete loss liquidations during LENDER_WINDOW (address(0) = none).
    function orderSetLenderProtection(uint256 _orderId, uint256 _maintenanceMarginBps, address _keeper)
        public onlyOrderOwner(_orderId)
    {
        if (_maintenanceMarginBps != orderMaintenanceMarginBps[_orderId]) {
            _check(order_status[_orderId].positions == 0, 36);
            _changeTerms(_orderId);
            // 0 (the default) or 10-50 percent: subtracting the floor wraps 1-999 above the range.
            _check(_maintenanceMarginBps == 0
                || _maintenanceMarginBps - MAINTENANCE_MARGIN_BPS <= MAX_MAINTENANCE_MARGIN_BPS - MAINTENANCE_MARGIN_BPS, 37);
            orderMaintenanceMarginBps[_orderId] = _maintenanceMarginBps;
        }
        orderLiquidationKeeper[_orderId] = _keeper;
    }

    function setOrderStatus(uint256 _orderId, bool _status) public onlyOrderOwner(_orderId)
    {
        order_status[_orderId].alive = _status;
        emit OrderAliveStatus(_orderId, _status);
    }

    function modifyOrder(uint256 _orderId,
                         bytes32 _whitelist,
                         uint256 _interestRate,
                         uint256 _duration,
                         uint256 _minLoan,
                         uint16 _currencyLimit,
                         uint8 _leverage,
                         address _oracle,
                         uint256 _liquidationRewardAmount,
                         address _liquidationRewardAsset,
                         uint32 _deadline) 
            public 
            onlyOrderOwner(_orderId)
    {
        Order storage order = orders[_orderId];
        _changeTerms(_orderId);
        _requirePriceOracle(_oracle);
        _requireRewardAsset(_liquidationRewardAsset, order.baseAsset);

        order.whitelist     = _whitelist;
        order.interestRate  = _interestRate;
        order.duration      = _duration;
        order.minLoan       = _minLoan;
        order.currencyLimit = _currencyLimit;
        order.leverage      = _leverage;
        order.oracle        = _oracle;
        order.expirationData = OrderExpiration(_liquidationRewardAmount, _liquidationRewardAsset, _deadline);
        /*
        

    event OrderModified(
        uint256 indexed orderId,
        address indexed owner,
        address indexed baseAsset,
        uint256 interestRate,
        uint256 duration,
        uint256 minLoan,
        uint8 leverage,
        bool alive,
        address oracle
    );
    */
        //emit OrderModified(_orderId, msg.sender, order.baseAsset, order.interestRate, order.duration, order.minLoan, order.leverage, order_status[_orderId].alive, order.oracle);
        emit OrderModified(_orderId, msg.sender, order.baseAsset, _whitelist, _interestRate, _duration, _minLoan, _leverage, _oracle);
    }

    function orderDepositEth(uint256 _orderId) public payable nonReentrant onlyOrderOwner(_orderId) {
        _requireOrderOpen(_orderId);
        require(orders[_orderId].baseAsset == address(0));

        orders[_orderId].balance += msg.value;
        emit OrderDeposit(_orderId, address(0), msg.value);
    }

    function orderDepositWETH9(uint256 _orderId, address _WETH9) public payable 
        nonReentrant onlyOrderOwner(_orderId)
    {
        _requireOrderOpen(_orderId);
        require(orders[_orderId].baseAsset == _WETH9);

        uint256 _balanceBefore = IWETH9(_WETH9).balanceOf(address(this));
        IWETH9(_WETH9).deposit{value: msg.value}();  // Execute deposit to WETH contract and track the received amount.
        uint256 _balanceDelta  = IWETH9(_WETH9).balanceOf(address(this)) - _balanceBefore;

        orders[_orderId].balance += _balanceDelta;
        //orders[_orderId].balance += msg.value;
        emit OrderDeposit(_orderId, address(0), _balanceDelta);
    }

    function orderDepositToken(uint256 _orderId, uint256 amount) public nonReentrant onlyOrderOwner(_orderId) {
        _requireOrderOpen(_orderId);
        require(orders[_orderId].baseAsset != address(0));

        _receiveAsset(orders[_orderId].baseAsset, amount);
        orders[_orderId].balance += amount;
        emit OrderDeposit(_orderId, orders[_orderId].baseAsset, amount);
    }

    function isOrderOpen(uint256 id) internal view returns(bool) {
        Order storage order = orders[id];
        ( , , uint32 deadline) = getOrderExpirationData(id);
        bool isActivated = order.collateralAssets.length > 0;
        bool isNotExpired = deadline > block.timestamp;

        return isActivated && isNotExpired && order_status[id].alive;
    }

    /// @dev One copy of each check instead of one per entry point; modifiers inline their body.
    function _requireOrderOpen(uint256 id) internal view {
        _check(isOrderOpen(id), 6);
    }

    function _requirePositionOwner(uint256 id) internal view {
        _check(positions[id].owner == msg.sender, 7);
    }

    // @audit-fix V7: nonReentrant guard, and a balance check that carries a reason.
    //
    // NOTE: this PR also required order_status[_orderId].positions == 0 here, to stop order funds
    // being drained while borrowers depend on them. That is dropped: taking a loan already debits
    // orders[_orderId].balance, so whatever balance remains is unlent and free to withdraw - the
    // lender is not touching borrowed capital. Requiring zero open positions would instead lock a
    // lender out of their own uncommitted funds for as long as any position stays open, and it
    // breaks the existing guard-release test, which withdraws while two positions are live.
    function orderWithdraw(uint256 _orderId, uint256 amount) public nonReentrant onlyOrderOwner(_orderId) {
        _check(orders[_orderId].balance >= amount, 8);

        orders[_orderId].balance -= amount;
        _transferOut(orders[_orderId].baseAsset, amount, msg.sender);

        emit OrderWithdraw(_orderId, orders[_orderId].baseAsset, amount);
    }

    // TODO: Anyone can deposit funds to a position, not only the owner of the position.
    function positionDeposit(uint256 positionId, address asset, uint256 idInWhitelist,  uint256 amount) public nonReentrant {
        _requirePositionOwner(positionId);
        _check(amount > 0, 9);

        _validateAsset(positionId, asset, idInWhitelist);
        _receiveAsset(asset, amount);

        addAsset(positionId, asset, amount);
        // Every holding is valued through the oracle (_positionValue), so an asset it cannot price
        // would make the position impossible to value, close or liquidate. A non-base deposit therefore
        // needs the strict price, which also needs a usable pool to sell it in; a base-asset top-up needs
        // no price (bounty #95, from PR #190 by cyczzhao-lab). A top-up that brings the value back above
        // the debt ends an underwater spell, so a later dip starts a fresh LENDER_WINDOW (unfreeze()
        // cannot clear it inside the buffer).
        Position storage position = positions[positionId];
        if (asset != position.assets[0]) _quote(true, position.assets[0], asset, amount);
        if (positionUnderwaterSince[positionId] != 0) {
            bool covered = _baseCoversDebt(position);
            if (!covered) {
                (uint256 debt, uint256 value) = _positionValue(positionId, false);
                covered = value >= debt;
            }
            if (covered) positionUnderwaterSince[positionId] = 0;
        }
        emit PositionDeposit(positionId, asset, amount);
    }

    function getAssetId(uint256 positionId, address asset) public view returns (uint256) {
        address[] storage assets = positions[positionId].assets;

        for (uint256 i = 0; i < assets.length; i++) {
            if (assets[i] == asset) return i;
        }
        return assets.length;
    }

    function addAsset(uint256 _positionIndex, address _asset, uint256 _amount) internal {
        Position storage position = positions[_positionIndex];
        require(position.open);

        address[] storage assets = position.assets;
        uint256[] storage balances = position.balances;

        // base asset
        if (assets.length > 0 && assets[0] == _asset) {
            balances[0] += _amount;
        } else {
            uint256 id = getAssetId(_positionIndex, _asset);
            if (id < assets.length) {
                balances[id] += _amount;
            } else {
                require(checkCurrencyLimit(_positionIndex));
                require(_amount > 0);

                assets.push(_asset);
                balances.push(_amount);
                emit NewAsset(_positionIndex, _asset);
            }
        }
    }

    function reduceAsset(uint256 _positionIndex, address _asset, uint256 _amount) internal {
        uint256 id = getAssetId(_positionIndex, _asset);
        Position storage position = positions[_positionIndex];
        address[] storage assets = position.assets;
        uint256[] storage balances = position.balances;

        require(id < assets.length);
        require(balances[id] >= _amount);

        balances[id] -= _amount;

        if (balances[id] == 0) {
            emit AssetRemoved(_positionIndex, _asset);
            removeAsset(_positionIndex, id);
        }
    }

    function removeAsset(uint256 _positionIndex, uint256 _idx) internal {
        // base asset is not deleted, even if it is empty
        if (_idx == 0) return;

        Position storage position = positions[_positionIndex];
        address[] storage assets = position.assets;
        uint256[] storage balances = position.balances;
        uint256 lastId = assets.length - 1;

        assets[_idx] = assets[lastId];
        assets.pop();
        balances[_idx] = balances[lastId];
        balances.pop();
    }

    // @audit-fix V1: nonReentrant guard on loan creation
    /// @param _terms orderTerms(_orderId), read in the same block as the terms shown to the borrower
    function takeLoan(uint256 _orderId, uint256 _amount, uint256 _collateralIdx, uint256 _collateralAmount, bytes32 _terms) public payable nonReentrant
    {
        _check(_terms == orderTerms[_orderId], 39);
        // Make sure that both collateralToken and LiquidationRewardToken are approved
        // in sufficient quantity.
        _requireOrderOpen(_orderId);

        Order storage order = orders[_orderId];
        _check(tokenlists[order.whitelist].tokens.length != 0, 10);

        _check(_collateralIdx < order.collateralAssets.length, 11);
        //address _collateralAsset = order.collateralAssets[_collateralIdx];  // Commented out to avoid "stack too deep" error.
                                                                              // Have to read order.collateralAssets[..] every time to bypass EVM limitations.

        _check(order.minLoan <= _amount, 12);
        _check(order.balance >= _amount, 13);

        // leverage validation:
        // (collateral + loaned_asset) / collateral <= order.leverage
        // Checked as a multiplication so nothing is truncated: the old integer division rounded
        // the ratio down, so a 3x order accepted (collateral + loan) up to just under 4x collateral.
        uint256 collateralEquivalentInBaseAsset = order.collateralAssets[_collateralIdx] == order.baseAsset
            ? _collateralAmount
            : _quote(true, order.baseAsset, order.collateralAssets[_collateralIdx], _collateralAmount);
        _check(collateralEquivalentInBaseAsset > 0, 14);
        _check(collateralEquivalentInBaseAsset + _amount <= uint256(order.leverage) * collateralEquivalentInBaseAsset, 15);

        address[] memory _assets;
        uint256[] memory _balances;

        /* struct Position {
        uint256 orderId;
        address owner;

        address[] assets;
        uint256[] balances;

        uint256 deadline;
        uint256 createdAt;

        uint256 initialBalance;
        uint256 interest;
        bool open;
        uint256 frozenTime;
        address liquidator;
    } */

        Position memory _newPosition = Position(
            _orderId,
            msg.sender,
            _assets,
            _balances,

            block.timestamp + order.duration,
            block.timestamp,
            _amount,
            order.interestRate,
            true,
            0,
            address(0));

        // SECURITY: claim this position's id and advance the counter BEFORE the _receiveAsset calls
        // below. Those pull a caller-chosen collateral / reward asset, so a malicious token can hand
        // control back here (ERC-20 transferFrom, or an ERC-223 tokenReceived hook) and re-enter
        // takeLoan. `positionIndex` used to be incremented only as the final statement of this
        // function, so the nested call reused the same id: it overwrote positions[id], appended its
        // assets onto the same record via addAsset(), and debited order.balance a second time.
        uint256 _positionId = positionIndex;
        positionIndex++;

        positionInitialCollateral[_positionId] = order.collateralAssets[_collateralIdx];
        positions[_positionId] = _newPosition;

        // Counted before any token call: an open position is what keeps the order's terms fixed (MM04).
        order_status[_orderId].positions++;
        order.balance -= _amount;
        addAsset(_positionId, order.baseAsset, _amount);
        addAsset(_positionId, order.collateralAssets[_collateralIdx], _collateralAmount);

        // Scoped so receivedEth / rewardAmount / rewardAsset are released before the emits below;
        // without this the extra `_positionId` local pushes the function over the EVM stack limit.
        {
            uint256 receivedEth = msg.value;

            // Deposit collateral
            // In case the collateral asset is Ether
            if (order.collateralAssets[_collateralIdx] == address(0)) {
                _check(receivedEth >= _collateralAmount, 16);
                receivedEth -= _collateralAmount;
            // or ERC-20
            } else {
                _receiveAsset(order.collateralAssets[_collateralIdx], _collateralAmount);
            }

            // Deposit the liquidation reward
            // In case the reward asset is Ether
            (uint256 rewardAmount, address rewardAsset, ) = getOrderExpirationData(_orderId);
            if (rewardAsset == address(0)) {
                _check(receivedEth >= rewardAmount, 17);
                receivedEth -= rewardAmount;
            // or ERC-20
            } else {
                _receiveAsset(rewardAsset, rewardAmount);
            }

            // Whatever was not consumed as collateral or reward would otherwise stay in the
            // contract with no one able to claim it.
            _check(receivedEth == 0, 18);
        }

        // Make sure position is not subject to liquidation right after it was created.
        // Revert otherwise.
        // This automatically checks if all the collateral that was paid satisfies the criteria set by the lender.

        _check(!subjectToLiquidation(_positionId), 19);

        emit PositionOpened(_positionId, msg.sender, _amount, order.baseAsset, order.collateralAssets[_collateralIdx], _collateralAmount);
        emit InitialLeverage(_positionId, ((collateralEquivalentInBaseAsset + _amount) * 100 / collateralEquivalentInBaseAsset));
        emit NewAsset(_positionId, order.baseAsset);
        if (order.collateralAssets[_collateralIdx] != order.baseAsset)
        {
            emit NewAsset(_positionId, order.collateralAssets[_collateralIdx]);
        }
    }

    // @audit-fix V1: nonReentrant guard on margin swaps
    // @audit-fix V5: Refactored to use an internal function so that
    //   _swapToBaseAsset (called from liquidate/positionClose) doesn't hit
    //   the nonReentrant guard or the msg.sender ownership check.
    function marginSwap(
        uint256 _positionId,
        uint256 _assetId1,
        uint256 _whitelistId1, // Index of the asset sold in the token list; ignored for an auto-listing contract.
        uint256 _whitelistId2, // Index of _asset2 in the token list; ignored for an auto-listing contract.
        uint256 _amount,
        address _asset2,
        uint24 _feeTier,
        uint256 _minAmountOut,
        uint160 _priceLimitX96
    ) public nonReentrant {

        // Owner only. A liquidator used to be allowed here after the freeze, with their own
        // amountOutMinimum: that let them sell the position's assets into a pool they had skewed and
        // keep the difference. Liquidation now always sells through _swapToBaseAsset and its floor.
        _requirePositionOwner(_positionId);
        address _asset1 = positions[_positionId].assets[_assetId1];
        _validateSold(_positionId, _asset1, _whitelistId1);
        _validateAsset(_positionId, _asset2, _whitelistId2);
        (uint256 amountIn, uint256 amountOut) = _swap(_positionId, _asset1, _amount, _asset2, _feeTier, _minAmountOut, _priceLimitX96);
        _requireSolventAfterSwap(_positionId, !_isFairSale(_positionId, _asset1, _asset2, amountIn, amountOut));
    }

    /// @dev An owner's swap must not leave the position liquidatable. Otherwise the owner could sell
    /// the borrowed funds into a pool they control at any price and walk away with the loan, leaving
    /// the lender with only the collateral. What the position still holds is valued at the strict price,
    /// as for a new loan: at the liquidation price, a token whose feed is wrong could stand in for the
    /// loan. A swap that leaves only the base asset needs no price, and a fair sale (_isFairSale) moves at
    /// most 3% of what it sells out, so the liquidation price is enough for what is left.
    function _requireSolventAfterSwap(uint256 _positionId, bool strict) private {
        (uint256 debt, uint256 value) = _positionValue(_positionId, strict);
        _check(value >= _liquidationThreshold(positions[_positionId].orderId, debt), 20);
        positionUnderwaterSince[_positionId] = 0;
    }

    /// @dev A sale into the base asset for at least LIQUIDATION_BUY_BPS of the liquidation price. It lets an
    /// owner reduce risk one holding at a time while the strict price of another holding is unavailable.
    function _isFairSale(uint256 positionId, address asset, address buy, uint256 amountIn, uint256 amountOut) private view returns (bool) {
        if (buy != positions[positionId].assets[0]) return false;
        try IMarginOracle(priceOracle).getLiquidationAmountOut(buy, asset, amountIn) returns (uint256 fair) {
            return amountOut >= fair * LIQUIDATION_BUY_BPS / 10000;
        } catch {
            return false;
        }
    }

    /// @dev Swap up to `_amount` of the position's `_asset1` (either version of the token) for `_asset2`.
    /// We only allow direct swaps for security reasons currently. reduceAsset refuses to take more than
    /// the position has.
    function _swap(
        uint256 _positionId,
        address _asset1,
        uint256 _amount,
        address _asset2,
        uint24 _feeTier,
        uint256 _minAmountOut,
        uint160 _priceLimitX96
    ) internal returns (uint256 amountInUsed, uint256 amountOut) {
        address pool = factory.getPool(_asset1, _asset2, _feeTier);
        require(pool != address(0));

        uint256 balInBefore = IERC20Minimal(_asset1).balanceOf(address(this));
        if (_isErc223SideOf(pool, _asset1)) {
            // The pool is called directly on this path, and it takes no price limit from here.
            require(_priceLimitX96 == 0);
            amountOut = _execute223Swap(pool, _asset1, _asset2, _feeTier, _amount);
        } else {
            amountOut = _execute20Swap(pool, _asset1, _asset2, _feeTier, _amount, _minAmountOut, _priceLimitX96);
        }
        require(amountOut > 0);
        _check(amountOut >= _minAmountOut, 21);
        amountInUsed = balInBefore - IERC20Minimal(_asset1).balanceOf(address(this));
        // add new (received) asset to Position
        addAsset(_positionId, _asset2, amountOut);
        reduceAsset(_positionId, _asset1, amountInUsed);

        emit MarginSwap(_positionId, _asset1, _asset2, amountInUsed, amountOut);
    }

    /// @dev ERC-20 leg of _swap, through the router.
    function _execute20Swap(
        address pool,
        address _asset1,
        address _asset2,
        uint24 _feeTier,
        uint256 _amount,
        uint256 _minAmountOut,
        uint160 _priceLimitX96
    ) private returns (uint256 amountOut) {
        (, address tokenOut20) = _poolErc20Pair(pool, _asset1);
        _approveRouter(_asset1, _amount);
        amountOut = ISwapRouter(router).exactInputSingle(ISwapRouter.ExactInputSingleParams({
            tokenIn: _asset1,
            tokenOut: tokenOut20,
            fee: _feeTier,
            recipient: address(this),
            deadline: block.timestamp,
            amountIn: _amount,
            amountOutMinimum: _minAmountOut,
            sqrtPriceLimitX96: _priceLimitX96,
            prefer223Out: _isErc223SideOf(pool, _asset2)
        }));
        // A partial fill (a price limit, or a pool out of liquidity) leaves the rest of the allowance standing,
        // and a token like USDT then refuses the next approve, which would block every later sale of it.
        if (IERC20Minimal(_asset1).allowance(address(this), address(router)) != 0) _approveRouter(_asset1, 0);
    }

    function _approveRouter(address asset, uint256 amount) private {
        _tokenCall(asset, abi.encodeWithSelector(IERC20Minimal.approve.selector, address(router), amount));
    }

    function _poolErc20Pair(address pool, address asset1) private view returns (address a1_20, address a2_20) {
        (address t0_20, address t0_223) = IDex223Pool(pool).token0();
        (address t1_20, ) = IDex223Pool(pool).token1();
        return (asset1 == t0_20 || asset1 == t0_223) ? (t0_20, t1_20) : (t1_20, t0_20);
    }

    /// @notice marginSwap for an ERC-223 holding, without a price limit. Kept for its callers: marginSwap takes
    /// either version of a token.
    function marginSwap223(uint256 _positionId,
        uint256 _assetId1,
        uint256 _whitelistId1,
        uint256 _whitelistId2,
        uint256 _amount,
        address _asset2,
        uint24 _feeTier,
        uint256 _minAmountOut) public {
        marginSwap(_positionId, _assetId1, _whitelistId1, _whitelistId2, _amount, _asset2, _feeTier, _minAmountOut, 0);
    }

    /// @dev ERC-223 leg of a margin swap, split out of _swap to keep that
    /// function within the EVM stack limit. Resolves the pool's ERC-20 addresses for both sides
    /// and swaps `_amount` of `_asset1` (ERC-223) through `pool`.
    function _execute223Swap(address pool, address _asset1, address _asset2, uint24 _feeTier, uint256 _amount) internal returns (uint256) {
        (address a1_20, address a2_20) = _poolErc20Pair(pool, _asset1);
        bool zeroForOne = (a1_20 < a2_20);
        bytes memory _data = abi.encodeWithSignature(
            "swap(address,bool,int256,uint160,bool,bytes)",
            address(this),
            zeroForOne,
            int256(_amount),
            zeroForOne ? TickMath.MIN_SQRT_RATIO + 1 : TickMath.MAX_SQRT_RATIO - 1,
            _isErc223SideOf(pool, _asset2),
            SwapCallbackData({path: abi.encodePacked(a1_20, _feeTier, a2_20), payer: address(this)})
        );
        uint256 balanceBefore = IERC20Minimal(_asset2).balanceOf(address(this));
        require(IERC223(_asset1).transfer(pool, _amount, _data));
        return IERC20Minimal(_asset2).balanceOf(address(this)) - balanceBefore;
    }
    

    /// @dev The oracle's value of `amount` of `asset` in `base`: strict for a new loan, an owner's swap and a
    /// deposit, the liquidation price for everything that protects the lender. Every order names priceOracle (_requirePriceOracle).
    function _quote(bool strict, address base, address asset, uint256 amount) private view returns (uint256) {
        IMarginOracle oracle = IMarginOracle(priceOracle);
        return (strict ? oracle.getAmountOut : oracle.getLiquidationAmountOut)(base, asset, amount);
    }

    /// @dev A position that was never frozen has frozenTime 0, which is long past.
    function _freezeLive(Position storage position) private view returns (bool) {
        return block.timestamp - position.frozenTime <= MAX_FREEZE_DURATION;
    }

    function _baseCoversDebt(Position storage position) private view returns (bool) {
        return position.balances[0] >= calculateDebtAmount(position);
    }

    /// @dev Debt owed (principal plus accrued interest) and the position's holdings valued in the
    /// base asset through the order's oracle. Shared by every solvency check so the valuation rule
    /// exists in one place.
    function _positionValue(uint256 positionId, bool strict) internal view returns (uint256 requiredAmount, uint256 totalValueInBaseAsset) {
        Position storage position = positions[positionId];

        requiredAmount = calculateDebtAmount(position);
        // base asset is always at index 0
        totalValueInBaseAsset = position.balances[0];
        address baseAsset = position.assets[0];

        for (uint256 i = 1; i < position.assets.length; i++) {
            totalValueInBaseAsset += _quote(strict, baseAsset, position.assets[i], position.balances[i]);
        }
    }

    function getPositionStatus(uint256 positionId) public view returns(uint256 expected_balance, uint256 actual_balance)
    {
        return _positionValue(positionId, false);
    }

    // Price must be taken from the price source specified by the order owner.
    /// @dev The holdings value below which a position with this debt is liquidatable: the debt plus
    /// the maintenance margin, rounded up so `value < threshold` means exactly
    /// `value * 10000 < debt * (10000 + MAINTENANCE_MARGIN_BPS)`.
    function _liquidationThreshold(uint256 orderId, uint256 requiredAmount) internal view returns (uint256) {
        return (requiredAmount * (10000 + _maintenanceMarginBps(orderId)) + 9999) / 10000;
    }

    function _maintenanceMarginBps(uint256 orderId) internal view returns (uint256 bps) {
        bps = orderMaintenanceMarginBps[orderId];
        if (bps == 0) bps = MAINTENANCE_MARGIN_BPS;
    }

    function subjectToLiquidation(uint256 positionId) public view returns (bool) {
        (uint256 requiredAmount, uint256 totalValueInBaseAsset) = _positionValue(positionId, false);
        return totalValueInBaseAsset < _liquidationThreshold(positions[positionId].orderId, requiredAmount);
    }

    function subjectToLiquidationExtended(uint256 positionId) public view returns (bool _subjectToLiquidation, address liquidator, uint256 frozenTimestamp, bool liquidated, uint256 insolvensy_expected_time)
    {
        Position storage position = positions[positionId];
        (uint256 requiredAmount, uint256 totalValueInBaseAsset) = _positionValue(positionId, false);
        uint256 threshold = _liquidationThreshold(position.orderId, requiredAmount);

        // insolvensy_expected_time is the moment interest alone would make the position
        // liquidatable at today's prices. 0 means "never": an interest-free loan (or an empty one)
        // only becomes liquidatable through price moves. Without this branch the division below
        // reverted for every zero-interest position, and so did any caller of this view, such as
        // the liquidation bot polling it.
        // The threshold grows (10000 + MAINTENANCE_MARGIN_BPS) / 10000 times as fast as the debt.
        if(totalValueInBaseAsset > threshold && position.interest > 0 && position.initialBalance > 0)
        {
            uint256 _insolvency_time_delta = ((totalValueInBaseAsset - threshold) * 10000 * 10000 * 30 days) / (position.interest * position.initialBalance * (10000 + _maintenanceMarginBps(position.orderId)));
            insolvensy_expected_time = _insolvency_time_delta + block.timestamp;
        }
        return (totalValueInBaseAsset < threshold, position.liquidator, position.frozenTime, !position.open, insolvensy_expected_time);
    }

    // The borrower must repay both the principal amount and the accrued interest.
    // @audit-fix V8: Reorder multiplication to reduce overflow risk.
    //   Original: (initialBalance * interest * elapsedSecs) could overflow for large values.
    //   Now: divide by INTEREST_RATE_PRECISION first before multiplying by elapsedSecs,
    //   and perform the division by 30 days at the end to maintain precision.
    function calculateDebtAmount(Position storage position) internal view returns (uint256) {
        uint256 elapsedSecs = block.timestamp - position.createdAt;

        // Reorder: divide by precision early to reduce intermediate overflow risk
        // interest_per_period = initialBalance * interest / INTEREST_RATE_PRECISION
        // requiredAmount = interest_per_period * elapsedSecs / 30 days + initialBalance
        uint256 interestComponent = position.initialBalance * position.interest;
        uint256 requiredAmount = (interestComponent / INTEREST_RATE_PRECISION) * elapsedSecs / 30 days;
        requiredAmount += position.initialBalance;

        return requiredAmount;
    }

    // @audit-fix V1, V6: nonReentrant guard + strict frozen time comparison.
    //   Previously `frozenTime < block.timestamp` could be true in the same block
    //   if a miner manipulates timestamp. Now we require at least 1 full second to pass.
    /// @dev subjectToLiquidation(), plus recording when the position is first seen worth less than
    /// its debt (cleared when it is seen above it again), which starts LENDER_WINDOW.
    function _requireLiquidatable(uint256 positionId) internal {
        (uint256 debt, uint256 value) = _positionValue(positionId, false);
        _check(value < _liquidationThreshold(positions[positionId].orderId, debt), 23);
        if (value >= debt) positionUnderwaterSince[positionId] = 0;
        else if (positionUnderwaterSince[positionId] == 0) positionUnderwaterSince[positionId] = block.timestamp;
    }

    function _isLossLiquidator(uint256 orderId, address who) private view returns (bool) {
        return who == orders[orderId].owner || who == orderLiquidationKeeper[orderId];
    }

    /// @dev Selling a position worth less than its debt realizes a loss for the lender. During
    /// LENDER_WINDOW only the lender or its keeper may do it; inside the buffer (value still above
    /// the debt) and after the window, anyone may, unless the sale itself leaves the lender short
    /// (_requireMayRealizeSaleLoss).
    function _requireMayRealizeLoss(uint256 positionId) internal view returns (bool inWindow) {
        uint256 since = positionUnderwaterSince[positionId];
        inWindow = since != 0 && block.timestamp < since + LENDER_WINDOW;
        if (inWindow) {
            _check(_isLossLiquidator(positions[positionId].orderId, msg.sender), 38);
        }
    }

    /// @dev A forced sale may fill below the oracle's price (FORCED_SWAP_MIN_OUT_BPS, LIQUIDATION_BUY_BPS), so a position valued
    /// just above its debt can still leave the lender short once its holdings are sold. That sale
    /// realizes a loss as surely as one under water, so it starts the spell here and LENDER_WINDOW
    /// applies (bounty #94). A third party's attempt reverts, so the timestamp is kept only when the
    /// lender or its keeper goes ahead.
    function _requireMayRealizeSaleLoss(uint256 positionId) internal {
        if (positionUnderwaterSince[positionId] == 0) positionUnderwaterSince[positionId] = block.timestamp;
        _requireMayRealizeLoss(positionId);
    }

    function liquidate(uint256 positionId, address receiver) public nonReentrant {
        Position storage position = positions[positionId];

        _check(position.open, 22);
        _requireLiquidatable(positionId);

        // A live freeze (placed earlier and not yet lapsed) completes the liquidation; otherwise this
        // call places or renews the freeze.
        if (_freezeLive(position))
        {
            _check(block.timestamp > position.frozenTime, 24);
            _requireMayRealizeLoss(positionId);
            _liquidate(positionId, receiver);
            emit Liquidation(positionId, position.orderId, msg.sender, receiver);
        }
        else
        {
            position.frozenTime = block.timestamp;
            position.liquidator = msg.sender;
            emit PositionFrozen(positionId, msg.sender, block.timestamp);
        }
    }

    /// @notice Sell `amount` of one of a frozen, liquidatable position's holdings into the base asset,
    /// through the same floored swap liquidate() uses, without closing the position. A position
    /// whose holdings are too large for the pool to absorb in one sale at FORCED_SWAP_MIN_OUT_BPS of
    /// the oracle's price can be sold in parts, while arbitrage brings the pool back after each one.
    /// liquidate() then finishes with whatever is left; it pays the reward to that final caller.
    ///
    /// Steps are allowed only to the liquidator who placed the freeze and only while that freeze is
    /// live (within MAX_FREEZE_DURATION, at least one block old), exactly like the final sale: a
    /// lapsed freeze must be renewed with liquidate() first, which restores the block between the
    /// trigger and the sale, and the freezer's hour of exclusivity keeps steps from being used by
    /// others to pull value out of a position they do not liquidate. The
    /// one exception is LENDER_WINDOW: while the position is under water only the lender or its
    /// keeper may sell, and either may take over a freeze someone else placed.
    function liquidateStep(uint256 positionId, address asset, uint256 amount) public {
        _liquidateStep(positionId, asset, amount, false);
    }

    /// @notice As liquidateStep, but the caller buys the holdings itself, at LIQUIDATION_BUY_BPS of the
    /// oracle's price, instead of selling them into a Dex223 pool. It works whatever the pool's price or
    /// depth. The caller needs the base asset approved to this contract (or deposited, for ERC-223).
    /// Once everything is bought, liquidate() closes the position without any swap.
    ///
    /// Anyone may buy while a freeze is live, not only the freezer: the price is fixed, and a borrower could
    /// otherwise freeze its own position and leave no exit while the pool is off. LENDER_WINDOW still
    /// applies. An amount above the holding buys all of it, so a deposit made just before cannot leave a
    /// rest behind; send the purchases and liquidate() in one multicall to be sure of the reward.
    ///
    /// The lender may also buy from an expired loan that is not repaid, without a freeze, but only as much as
    /// the base asset still lacks to cover the debt, and then close it (in one multicall, as interest runs on).
    /// During a live freeze the lender buys like anyone else, or calls
    /// unfreeze() first in the same multicall if the position has recovered. Without this,
    /// a healthy position could not be closed while the pool is off.
    function liquidateBuy(uint256 positionId, address asset, uint256 amount) public {
        _liquidateStep(positionId, asset, amount, true);
    }

    function _buyPrice(address base, address asset, uint256 amount) private view returns (uint256) {
        return _quote(false, base, asset, amount) * LIQUIDATION_BUY_BPS / 10000 + 1;
    }

    function _liquidateStep(uint256 positionId, address asset, uint256 amount, bool buy) private nonReentrant {
        Position storage position = positions[positionId];

        bool expired = buy && position.open && block.timestamp >= position.deadline
            && msg.sender == orders[position.orderId].owner && !_freezeLive(position) && !_baseCoversDebt(position);
        if (!expired) {
            _check(
                position.open && _freezeLive(position) && block.timestamp > position.frozenTime,
                26
            );
            _requireLiquidatable(positionId);
            // Under water during LENDER_WINDOW only the lender or its keeper may sell (MM38 above). If
            // someone else holds the freeze (a bot, the borrower, or a liquidator who began stepping
            // while the position was still above its debt), the lender or keeper takes it over;
            // otherwise steps stay with the freezer.
            if (_requireMayRealizeLoss(positionId) && !_isLossLiquidator(position.orderId, position.liquidator)) {
                position.liquidator = msg.sender;
            } else {
                _check(buy || msg.sender == position.liquidator, 26);
            }
        }
        uint256 id = getAssetId(positionId, asset);
        // index 0 is the base asset, which is never sold. The swap itself rejects an amount above
        // the position's balance and a zero amount.
        _check(id > 0 && id < position.assets.length, 25);

        if (buy) {
            address base = position.assets[0];
            if (amount > position.balances[id]) amount = position.balances[id];
            // Rounded up, so that no amount is free.
            uint256 price = _buyPrice(base, asset, amount);
            if (expired) {
                // No more than the debt still needs: the rest belongs to the borrower.
                uint256 missing = calculateDebtAmount(position) - position.balances[0];
                if (price > missing) {
                    amount = amount * missing / price + 1; // at most the amount before, as missing < price
                    price = _buyPrice(base, asset, amount);
                    if (price < missing) price = missing; // rounding must not leave the debt a unit short
                }
            }
            reduceAsset(positionId, asset, amount);
            addAsset(positionId, base, price);
            _receiveAsset(base, price);
            emit MarginSwap(positionId, asset, base, amount, price);
            _transferOut(asset, amount, msg.sender);
        } else {
            _swapToBaseAsset(positionId, asset, amount);
        }
        (uint256 debt, uint256 value) = _positionValue(positionId, false);
        if (value < debt) _requireMayRealizeSaleLoss(positionId);
    }

    /// @notice Lift a freeze from a position that is no longer liquidatable. A freeze was never
    /// cleared before, so a position frozen during a brief dip could not be closed once the price
    /// recovered: liquidate() reverted ("Not liquidatable") and positionClose() reverted ("Position
    /// frozen"), and the lender's funds stayed locked while the borrower could have repaid in full.
    /// Anyone can call this; liquidate() places a fresh freeze if the position dips again.
    function unfreeze(uint256 positionId) public {
        Position storage position = positions[positionId];

        _check(position.open && position.frozenTime > 0, 26);
        _check(!subjectToLiquidation(positionId), 27);

        position.frozenTime = 0;
        position.liquidator = address(0);
        positionUnderwaterSince[positionId] = 0;
        emit PositionUnfrozen(positionId, msg.sender);
    }

    // @audit-fix V1: nonReentrant guard on position closing
    // @audit-fix V4: autoWithdraw loop was modifying position.assets via reduceAsset/removeAsset
    //   while iterating, causing elements to be skipped. Now we snapshot assets first.
    // @audit-fix V9: safe decrement of order_status positions counter.
    function positionClose(uint256 positionId, bool autoWithdraw) public nonReentrant {
        Position storage position = positions[positionId];
        Order storage order = orders[position.orderId];
        _check(position.open, 28);

        // Only position owner can close, or order owner after deadline
        if (msg.sender != position.owner) {
            bool isExpired = position.deadline <= block.timestamp;
            _check(isExpired && msg.sender == order.owner, 29);
        }

        // A freeze on its own no longer blocks closing: the only thing a freeze protects is a
        // liquidation that is still due, and that is what the check below guards. A position that
        // recovered after being frozen repays the lender in full here instead of staying locked.
        // A position that already holds the whole debt in the base asset repays it without any sale, so it
        // needs no price and can close while the oracle has none. Not while a freeze is live: the borrower
        // could then take the reward from a liquidator who has just sold or bought its holdings.
        _check((!_freezeLive(position) && _baseCoversDebt(position)) || !subjectToLiquidation(positionId), 30);

        // Sell other holdings only until the base asset covers the debt, then the debt must be
        // repaid in full. The liquidation fee goes back to the closer.
        _check(_settle(positionId, msg.sender, false) == 0, 31);

        emit PositionClosed(positionId, msg.sender);

        // @audit-fix V4: Snapshot the asset addresses to avoid iteration-while-modifying bug.
        //   reduceAsset() uses swap-and-pop which reorders the array, causing items to be skipped
        //   when iterating forward. By snapshotting we ensure every asset is withdrawn.
        if(autoWithdraw)
        {
            for (uint256 i = position.assets.length; i > 0; )
            {
                i--;
                uint256 amount = position.balances[i];
                if (amount > 0) {
                    address asset = position.assets[i];
                    reduceAsset(positionId, asset, amount);
                    emit PositionWithdrawal(positionId, asset, amount);
                    _transferOut(asset, amount, position.owner);
                }
            }
        }
    }

    function positionWithdraw(uint256 positionId, address asset) public nonReentrant {
        _positionWithdraw(positionId, asset);
    }

    /// @dev Body of positionWithdraw. positionClose() calls this directly because it already holds the
    /// reentrancy guard; going through the public entry point would deadlock.
    function _positionWithdraw(uint256 positionId, address asset) internal {
        Position storage position = positions[positionId];
        _requirePositionOwner(positionId);
        _check(!position.open, 32);

        uint256 id = getAssetId(positionId, asset);
        _check(id < position.assets.length, 25);

        uint256[] storage balances = position.balances;
        uint256 amount = balances[id];
        _check(amount > 0, 33);

        reduceAsset(positionId, asset, amount);
        emit PositionWithdrawal(positionId, asset, amount);
        _transferOut(asset, amount, msg.sender);
    }

    // @audit-fix V3: After liquidation, remaining base asset is returned to position owner
    //   so funds are not permanently locked in the contract.
    // @audit-fix V9: Safe decrement of order_status positions counter.
    function _liquidate(uint256 positionId, address _receiver) internal {
        // Every non-base holding is sold; whatever the sale does not recover is the lender's loss.
        uint256 shortfall = _settle(positionId, _receiver, true);
        if (shortfall > 0) {
            _requireMayRealizeSaleLoss(positionId);
            orderShortfall[positions[positionId].orderId] += shortfall;
            emit LiquidationShortfall(positionId, positions[positionId].orderId, shortfall);
        }
    }

    /// @dev Shared tail of positionClose() and _liquidate(): sell the position's non-base holdings
    /// into the base asset (all of them when `sellAll`, otherwise only until the base asset covers
    /// the debt), repay the order, close the position and pay out the liquidation reward. Returns
    /// the part of the debt the base asset could not cover.
    ///
    /// Walk the assets from the end: a fully sold asset is removed by swap-and-pop
    /// (reduceAsset -> removeAsset), which moves the last element into the freed slot, so a forward
    /// walk skipped one asset whenever a position held three or more. Index 0 is the base asset and
    /// is never sold. The position must still be open here: the swap credits proceeds through
    /// addAsset(), which requires it. Settle once, after the swaps: settling before and again after
    /// charged the debt twice, because _paybackBaseAsset recomputes the full amount each time.
    ///
    /// SECURITY: the position is closed and the order's counter decremented BEFORE the reward is
    /// paid. The reward goes to a caller-supplied receiver and both payout paths hand control to it
    /// (`_sendEth` uses call{value:} with all gas, `_sendAsset` on an ERC-223 asset invokes the
    /// recipient's `tokenReceived`). With the flags set afterwards, that receiver could re-enter
    /// liquidate(): `position.open` was still true and `subjectToLiquidation` still returned true
    /// (the base balance is zeroed by _paybackBaseAsset while calculateDebtAmount still reports the
    /// full debt), so the reward was paid again on every re-entry and `positions--` underflowed,
    /// permanently blocking modifyOrder/orderSetCollaterals, which require positions == 0.
    function _settle(uint256 positionId, address rewardReceiver, bool sellAll) internal returns (uint256 shortfall) {
        Position storage position = positions[positionId];
        uint256 debt = calculateDebtAmount(position);

        for (uint256 i = position.assets.length; i > 1 && (sellAll || position.balances[0] < debt); ) {
            i--;
            uint256 balance = position.balances[i];
            if (balance == 0) continue;
            _swapToBaseAsset(positionId, position.assets[i], balance);
        }
        shortfall = _paybackBaseAsset(position);

        position.open = false;
        // A closed position is not frozen: positionClose() may settle a position that was frozen
        // and then recovered, and the indexer and bot read these fields.
        position.frozenTime = 0;
        position.liquidator = address(0);
        // Safe decrement: the counter must never underflow.
        if (order_status[position.orderId].positions > 0) {
            order_status[position.orderId].positions--;
        }
        _payReward(position.orderId, rewardReceiver);
    }

    /* Internal functions */

    function _paybackBaseAsset(Position storage position) internal returns(uint256) {
        // baseAsset is always at index 0 in the assets array
        uint256 baseBalance = position.balances[0];
        uint256 requiredAmount = calculateDebtAmount(position);

        Order storage order = orders[position.orderId];

        // checking whether the base asset balance is sufficient to repay the loan
        if (baseBalance >= requiredAmount) {
            position.balances[0] -= requiredAmount;
            order.balance += requiredAmount;
            requiredAmount = 0;
        } else {
            position.balances[0] = 0;
            order.balance += baseBalance;
            requiredAmount -= baseBalance;
        }
        return requiredAmount;
    }

    /// @dev A position's own holding was checked when it came in, and must stay sellable if a listing contract,
    /// which the lender may control, drops it since. A fixed list never drops a token; there the check catches
    /// a holding index that has come to point at another token (removeAsset moves the last one).
    function _validateSold(uint256 positionId, address asset, uint256 idInWhitelist) private view {
        if (!tokenlists[orders[positions[positionId].orderId].whitelist].isContract) _validateAsset(positionId, asset, idInWhitelist);
    }

    function _validateAsset(uint256 positionId, address asset, uint256 idInWhitelist) internal view {
        Position storage position = positions[positionId];
        Order storage order = orders[position.orderId];
        // First, so that a listing contract that reverts cannot stop a top-up or a sale into the base asset.
        if (order.baseAsset == asset || positionInitialCollateral[positionId] == asset) return;
        Tokenlist storage whitelist = tokenlists[order.whitelist];

        if (whitelist.isContract == true) {
            // Optimization: contract address stored as first element instead of separate var
            address _contract = whitelist.tokens[0];
            require(IDex223Autolisting(_contract).isListed(asset));
        } else {
            require(whitelist.tokens[idInWhitelist] == asset);
        }
    }

    // @audit-fix V2: Check ERC-20 transfer return value to prevent silent failures.
    //   Some tokens return false instead of reverting on failed transfers.
    //
    // NOTE: this PR also carried `require(amount > 0)` here. That is dropped: zero is a legitimate
    // amount on these paths - positionClose(autoWithdraw) and _liquidate walk every asset of a
    // position, including ones whose balance is already zero - so the guard reverted normal closes
    // and liquidations. It surfaced as "reverted without a reason string" rather than the message,
    // because this contract is compiled with debug.revertStrings: "strip" to fit under EIP-170.
    function _sendAsset(address asset, uint256 amount, address receiver) internal {
        require(asset != address(0)); // _transferOut routes address(0) to _sendEth

        _tokenCall(asset, abi.encodeWithSelector(IERC20Minimal.transfer.selector, receiver, amount));
    }

    /// @dev Calls a token and accepts either answer an ERC-20 gives: true, or nothing at all (USDT and
    /// other tokens that predate the standard's return value). A typed call reverted on the empty
    /// answer, so such a token could be swapped into a position but never sold, liquidated, withdrawn
    /// or closed out (bounty #56).
    function _tokenCall(address token, bytes memory data) private {
        (bool success, bytes memory ret) = token.call(data);
        _check(success && (ret.length == 0 || abi.decode(ret, (bool))), 34);
    }

    function _sendEth(uint256 amount, address receiver) internal {
        (bool success, ) = payable(receiver).call{value: amount}("");
        require(success);
    }

    /// @dev address(0) is Ether everywhere in this module; anything else is an ERC-20 surface.
    function _transferOut(address asset, uint256 amount, address receiver) internal {
        if (asset == address(0)) {
            _sendEth(amount, receiver);
        } else {
            _sendAsset(asset, amount, receiver);
        }
    }

    /// @dev Pays the order's liquidation reward to `receiver`. Callers must have already closed the
    /// position and updated the order counters: the payout hands control to `receiver`.
    function _payReward(uint256 orderId, address receiver) internal {
        (uint256 rewardAmount, address rewardAsset, ) = getOrderExpirationData(orderId);
        // A zero payout would still call the receiver, and a contract that refuses it could never close.
        if (rewardAmount > 0) _transferOut(rewardAsset, rewardAmount, receiver);
    }

    function _receiveAsset(address asset, uint256 amount) internal {
        require(asset != address(0));
        
        // erc223
        if (erc223deposit[msg.sender][asset] > 0) {
            require(erc223deposit[msg.sender][asset] >= amount);
            erc223deposit[msg.sender][asset] -= amount;

        // erc20
        } else {
            uint256 balance = IERC20Minimal(asset).balanceOf(address(this));
            _tokenCall(asset, abi.encodeWithSelector(IERC20Minimal.transferFrom.selector, msg.sender, address(this), amount));
            require(IERC20Minimal(asset).balanceOf(address(this)) >= balance + amount);
        }
    }

    function checkCurrencyLimit(uint256 _positionId) internal view returns (bool) {
        return positions[_positionId].assets.length + 1 <= orders[positions[_positionId].orderId].currencyLimit;
    }

    function tokenReceived(address user, uint256 value, bytes memory /*data*/) public returns (bytes4) {
        // ERC-223 tokens that arrive while the module is inside one of its own guarded calls are the
        // output of a margin swap or a forced sale, already accounted for by the balance delta that
        // call measures. Crediting them here too left a phantom erc223deposit[pool][token] that
        // nobody could withdraw and that misstated what the module held.
        if (!_entered) {
            erc223deposit[user][msg.sender] += value;
        }
        return 0x8943ec02;
    }

    // @audit-fix V1: nonReentrant guard on ERC-223 withdrawals
    function withdraw223(address asset) public nonReentrant {
        uint256 amount = erc223deposit[msg.sender][asset]; 
        _check(amount > 0, 35);

        erc223deposit[msg.sender][asset] = 0;
        require(IERC223(asset).transfer(msg.sender, amount));
    }
    

    /// @dev True when `asset` is the ERC-223 address of one of `pool`'s two tokens.
    function _isErc223SideOf(address pool, address asset) internal view returns (bool) {
        (, address token0) = IDex223Pool(pool).token0();
        (, address token1) = IDex223Pool(pool).token1();
        return token0 == asset || token1 == asset;
    }

    // @audit-fix V5: Use internal swap functions instead of public ones to avoid
    //   reentrancy guard conflicts and msg.sender ownership check failures
    //   when called from _liquidate or positionClose.
    function _swapToBaseAsset(uint256 positionId, address asset, uint256 amount) internal returns (uint256) {
        Position storage position = positions[positionId];
        Order storage order = orders[position.orderId];

        // findPoolWithHighestLiquidity reverts with "Oracle: no pool found" when nothing is eligible.
        (,, uint24 fee) = IMarginOracle(priceOracle).findPoolWithHighestLiquidity(asset, order.baseAsset);

        // Floor the output at FORCED_SWAP_MIN_OUT_BPS of the oracle's quote for this amount.
        uint256 minOut = _quote(false, order.baseAsset, asset, amount) * FORCED_SWAP_MIN_OUT_BPS / 10000;

        // No list check: the position already holds the asset, and one that has left the list since (an
        // autolisting can drop it) must still be sellable.
        _swap(positionId, asset, amount, order.baseAsset, fee, minOut, 0);

        // Return new base asset balance
        return position.balances[0]; 
    }

    // view functions
/*
    function getTokenlistsLength() public view returns (uint256) {
        return tokenlists.length;
    }
*/


    function getPositionAssets(uint256 id) public view returns (address[] memory) {
        return positions[id].assets;
    }

    function getPositionBalances(uint256 id) public view returns (uint256[] memory) {
        return positions[id].balances;
    }

/*
    function getOrderCollateralAssets(uint256 id) public view returns (address[] memory) {
        return orders[id].collateralAssets;
    }
*/

    function getOrderExpirationData(uint256 id) public view returns(uint256, address, uint32) {
        OrderExpiration storage data = orders[id].expirationData;

        return (data.liquidationRewardAmount, data.liquidationRewardAsset, data.deadline);
    }

/*
    // getOrdersLength() and getPositionsLength() were removed for EIP-170 headroom: they returned
    // orderIndex and positionIndex, which have public getters, and nothing called them.
*/

    function getIdFromTokenlist(bytes32 _listId, address asset) public view returns(uint256 assetId) {
        Tokenlist storage list = tokenlists[_listId];

        if (list.isContract == true) {
            return 0;
        }

        assetId = _listIndex(_listId, asset);
        require(list.tokens[assetId] == asset);
    }

    /// @dev Index of `asset` in the list's tokens, or 0 when it is not there (always 0 for an
    /// autolisting list, whose only entry is the listing contract). _validateAsset still decides.
    function _listIndex(bytes32 _listId, address asset) internal view returns (uint256) {
        address[] storage tokens = tokenlists[_listId].tokens;
        for (uint256 i = 0; i < tokens.length; i++) {
            if (tokens[i] == asset) return i;
        }
        return 0;
    }


}
