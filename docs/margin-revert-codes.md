# MarginModule revert codes

`Dex223MarginModule.sol` reverts with short codes instead of sentences so the module stays under the
EIP-170 size limit (24,576 bytes) with lender protection included. The code is the revert reason
string; Etherscan and wallets show it as, for example, `MM23`. Codes are stable: a new reason gets the
next number, and a removed one is not reused.

| Code | Meaning                                         |
| ---- | ----------------------------------------------- |
| MM01 | REENTRANCY                                      |
| MM02 | Oracle has no code                              |
| MM03 | Unsupported oracle                              |
| MM04 | Order has active positions                      |
| MM05 | Order needs a collateral                        |
| MM06 | Order is expired                                |
| MM07 | Not position owner                              |
| MM08 | Insufficient order balance                      |
| MM09 | Deposit must exceed zero                        |
| MM10 | Orders whitelist is empty                       |
| MM11 | Collaterals error                               |
| MM12 | Minloan error                                   |
| MM13 | Balance error                                   |
| MM14 | Collateral error                                |
| MM15 | Leverage error                                  |
| MM16 | ETH reception error                             |
| MM17 | ETH reward reception error                      |
| MM18 | Excess ETH                                      |
| MM19 | Position opens liquidatable                     |
| MM20 | Swap makes position liquidatable                |
| MM21 | Too little received                             |
| MM22 | Position is closed                              |
| MM23 | Not liquidatable                                |
| MM24 | Freeze and liquidate: same block                |
| MM25 | Asset not found in position                     |
| MM26 | Not frozen                                      |
| MM27 | Liquidatable                                    |
| MM28 | Position is not open                            |
| MM29 | Not authorized to close                         |
| MM30 | Subject to liquidation                          |
| MM31 | Insufficient funds to close                     |
| MM32 | Position still open                             |
| MM33 | No balance to withdraw                          |
| MM34 | ERC20 transfer failed                           |
| MM35 | No ERC223 deposit                               |
| MM36 | Order has active positions (maintenance margin) |
| MM37 | Maintenance margin out of range                 |
| MM38 | Lender-only window: loss liquidation            |
| MM39 | Order terms changed since they were read        |
| MM40 | Reward must be ETH or the base asset            |

`MM36`-`MM38` were added with `orderSetLenderProtection`: a per-order maintenance margin
(`orderMaintenanceMarginBps`, 0 = the default 10%, else 10-50%, only changeable while the order has no
open positions) and a keeper (`orderLiquidationKeeper`). Once a position is worth less than its debt
(`positionUnderwaterSince` is set by `liquidate()`), only the lender or its keeper may complete the
liquidation for 24 hours; inside the 10% buffer and after the window, anyone may.

`takeLoan(orderId, amount, collateralIdx, collateralAmount, terms)` takes the order's fingerprint,
`orderTerms(orderId)`, and reverts with `MM39` if it is no longer current. Every change by `modifyOrder`,
`orderSetCollaterals` or the maintenance margin gives the order a new one. Read the fingerprint in the same
block as the terms shown to the borrower (one multicall, or the same block number), and never fetch a fresh
one when the loan is sent: that would accept whatever the terms have become.

An order may use a listing contract as its token list. Its answers can change without a new fingerprint. They only
decide what may be bought or deposited: a holding that leaves the list can still be sold.

`MM40`: `createOrder` and `modifyOrder` accept only ETH or the order's base asset as the liquidation reward.
The reward is paid out when a position closes, so another token could keep it from closing.

`MM02` is also the constructor's answer to an oracle whose `liquidationGrace` is zero. An oracle without
that function (`Dex223Oracle` on its own) makes the deployment revert without a code.

`liquidateBuy` uses the same codes as `liquidateStep`: `MM23`, `MM25`, `MM26` (not frozen; the lender may also
buy from a loan that is past its deadline and not yet covered), `MM34` (payment refused by the token) and `MM38`.

## Liquidating without the pool

`liquidate` and `liquidateStep` sell in the Dex223 pool for at least 95% of the oracle price. When the pool
cannot pay that, use `liquidateBuy(positionId, asset, amount)`: the caller pays the position 97% of the
oracle's liquidation price in the base asset and receives the holding. An amount above the holding buys all
of it. Approve the base asset to the module first.

- Send the last `liquidateBuy` and the closing `liquidate` in one `multicall`, so nobody else can take the
  reward in between.
- Do not remove a token from the oracle while an open order lists it: a position that holds it can then not
  be valued, so it can be neither liquidated nor, unless its base asset covers the debt, closed.
- After the deadline of an unpaid loan the lender may also buy without a freeze, but only as much as the
  base asset still lacks to cover the debt. Send `liquidateBuy` and `positionClose` in one `multicall`,
  because interest runs on. During a live freeze the lender uses `liquidateBuy` and `liquidate` like anyone else;
  if the position has recovered meanwhile (`MM23`), put `unfreeze` before `liquidateBuy` and `positionClose`.
- New loans, deposits of other tokens and an owner's swaps into another token need the oracle's strict price.
  An owner may always swap the last other holding completely back to the base asset, and may sell any part
  of a holding into the base asset for at least 97% of the liquidation price.
- A position whose base asset covers the debt closes without a price, except while a freeze is live (one hour).
